import { getAddress, getHL, HL_NETWORK_LABEL, HL_WS_URL } from "./hyperliquid";

export interface MarketInfo {
	symbol: string;
	szDecimals: number;
	maxLeverage: number;
	mid: string | null;
}

export interface MarketsSnapshot {
	network: string;
	address: string;
	/** Network-matched market-data WebSocket endpoint (single source of truth). */
	wsUrl: string;
	markets: MarketInfo[];
}

interface UniverseEntry {
	name: string;
	szDecimals: number;
	maxLeverage: number;
	isDelisted?: boolean;
}

/**
 * The Hyperliquid `/info` endpoint sits on the far side of a high-latency
 * link (~0.7-1.3s per round trip here), so hitting it on every page visit
 * makes the trade form feel sluggish. Market metadata barely changes, and
 * mids only feed the fallback price (the live price comes over the
 * WebSocket), so both are cached in memory and refreshed in the background.
 */
const META_TTL = 5 * 60_000;
const MIDS_TTL = 5_000;
// Never serve metadata older than this without at least trying to refresh.
const META_MAX_STALE = 30 * 60_000;

interface CacheEntry<T> {
	value: T;
	at: number;
}

interface MarketsCacheState {
	meta: CacheEntry<UniverseEntry[]> | null;
	mids: CacheEntry<Record<string, string>> | null;
	metaInflight: Promise<UniverseEntry[]> | null;
	midsInflight: Promise<Record<string, string>> | null;
}

// Keep the state on `globalThis`: the startup warm-up and the API route can be
// bundled into different chunks (with separate module instances), and they
// must still share one cache.
const STATE_KEY = "__btc_hl_markets_cache__";
const g = globalThis as typeof globalThis & {
	[STATE_KEY]?: MarketsCacheState;
};

function initState(): MarketsCacheState {
	if (!g[STATE_KEY]) {
		g[STATE_KEY] = {
			meta: null,
			mids: null,
			metaInflight: null,
			midsInflight: null,
		};
	}
	return g[STATE_KEY];
}

const state = initState();

function refreshMeta(): Promise<UniverseEntry[]> {
	if (!state.metaInflight) {
		state.metaInflight = (async () => {
			try {
				const meta = await getHL().info.meta();
				const universe = (meta.universe as UniverseEntry[]).filter(
					(u) => !u.isDelisted,
				);
				state.meta = { value: universe, at: Date.now() };
				return universe;
			} finally {
				state.metaInflight = null;
			}
		})();
	}
	return state.metaInflight;
}

function refreshMids(): Promise<Record<string, string>> {
	if (!state.midsInflight) {
		state.midsInflight = (async () => {
			try {
				const mids = (await getHL().info.allMids()) as Record<string, string>;
				state.mids = { value: mids, at: Date.now() };
				return mids;
			} finally {
				state.midsInflight = null;
			}
		})();
	}
	return state.midsInflight;
}

async function getUniverse(): Promise<UniverseEntry[]> {
	const now = Date.now();
	const cached = state.meta;
	if (cached && now - cached.at < META_TTL) {
		return cached.value;
	}
	if (cached && now - cached.at < META_MAX_STALE) {
		// Stale-while-revalidate: answer immediately, refresh behind the scenes.
		void refreshMeta().catch((e) =>
			console.error("Failed to refresh Hyperliquid meta:", e),
		);
		return cached.value;
	}
	return refreshMeta();
}

async function getMids(): Promise<Record<string, string>> {
	const now = Date.now();
	const cached = state.mids;
	if (cached && now - cached.at < MIDS_TTL) {
		return cached.value;
	}
	if (cached) {
		void refreshMids().catch((e) =>
			console.error("Failed to refresh Hyperliquid mids:", e),
		);
		return cached.value;
	}
	return refreshMids();
}

export async function getMarketsSnapshot(): Promise<MarketsSnapshot> {
	const [universe, mids, address] = await Promise.all([
		getUniverse(),
		getMids(),
		getAddress(),
	]);

	const markets: MarketInfo[] = universe
		.map((u) => ({
			symbol: u.name,
			szDecimals: u.szDecimals,
			maxLeverage: u.maxLeverage,
			mid: mids[u.name] ?? null,
		}))
		.sort((a, b) => a.symbol.localeCompare(b.symbol));

	return {
		network: HL_NETWORK_LABEL,
		address,
		wsUrl: HL_WS_URL,
		markets,
	};
}

/**
 * Prime the caches at server startup so the first visit to the trade page
 * doesn't pay the full upstream round trip. Failures are non-fatal (e.g. the
 * private key isn't configured yet) and are simply logged.
 */
export async function warmMarketsCache(): Promise<void> {
	try {
		const snapshot = await getMarketsSnapshot();
		console.log(
			`[markets] Hyperliquid cache warmed (${snapshot.markets.length} markets, ${snapshot.network})`,
		);
	} catch (e) {
		console.error("Hyperliquid markets cache warm-up failed:", e);
	}
}
