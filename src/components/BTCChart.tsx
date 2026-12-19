import {
	type CandlestickData,
	CandlestickSeries,
	createChart,
	type HistogramData,
	HistogramSeries,
	type IChartApi,
	type ISeriesApi,
	LineSeries,
	type MouseEventParams,
	type UTCTimestamp,
} from "lightweight-charts";
import {
	createEffect,
	createMemo,
	createSignal,
	Errored,
	For,
	onSettled,
	Show,
	untrack,
} from "solid-js";
import { HL_INTERVAL_MAP, SUPPORTED_ASSETS } from "../lib/constants";
import {
	moveFavoriteAsset,
	pinFavoriteAsset,
	sortIntervalsAsc,
} from "../lib/favorites-order";
import { formatCryptoPrice } from "../lib/format";
import {
	applySRChannelColors,
	computeSRChannelLevels,
	DEFAULT_SR_CHANNEL_OPTIONS,
	reclassifySRChannels,
	type SRChannel,
} from "../lib/indicators/sr-channel";
import { SRChannelPrimitive } from "../lib/indicators/sr-channel-primitive";
import {
	getSettings,
	primeSettings,
	readSettingsSnapshot,
} from "../lib/settings-client";
import type { AssetConfig, Interval } from "../lib/types";

type BTCData = CandlestickData<UTCTimestamp> & {
	volume?: number;
};

interface TooltipData {
	x: number;
	y: number;
	time: string;
	open: string;
	high: string;
	low: string;
	close: string;
	volume: string;
	changeColor: string;
	snapY: number;
	currencySymbol: string;
	changeVal?: string;
	changePct?: string;
	/** Raw numeric open price — used to compute live change vs currentPrice() */
	openRaw?: number;
	/** Raw numeric close price — used to display the K-line's close price */
	closeRaw?: number;
}

const INDICATOR_KEYS = ["volume", "srChannel"] as const;

const normalizeIndicators = (raw: unknown): Record<string, boolean> => {
	const source =
		raw && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	const next: Record<string, boolean> = { volume: true, srChannel: false };
	for (const key of INDICATOR_KEYS) {
		if (typeof source[key] === "boolean") next[key] = source[key];
	}
	// Ignore stale keys from older snapshots so legacy settings hydrate cleanly
	// with the current indicator defaults.
	return next;
};

/** Every interval this chart can load, shared by the dropdown and validation. */
const intervals: { label: string; value: Interval }[] = [
	{ label: "1m", value: "1m" },
	{ label: "3m", value: "3m" },
	{ label: "5m", value: "5m" },
	{ label: "15m", value: "15m" },
	{ label: "30m", value: "30m" },
	{ label: "1h", value: "1h" },
	{ label: "2h", value: "2h" },
	{ label: "4h", value: "4h" },
	{ label: "12h", value: "12h" },
	{ label: "1d", value: "1d" },
	{ label: "3d", value: "3d" },
	{ label: "1w", value: "1w" },
	{ label: "1M", value: "1M" },
];

const isInterval = (value: unknown): value is Interval =>
	intervals.some((option) => option.value === value);

const sanitizeIntervals = (value: unknown): Interval[] =>
	sortIntervalsAsc(
		Array.isArray(value) ? value.filter(isInterval) : ([] as Interval[]),
	);

const SUPPORTED_ASSET_SYMBOLS = new Set(
	SUPPORTED_ASSETS.map((asset) => asset.symbol),
);

const sanitizeFavoriteAssets = (value: unknown): string[] => {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const symbols: string[] = [];
	for (const item of value) {
		if (
			typeof item !== "string" ||
			seen.has(item) ||
			!SUPPORTED_ASSET_SYMBOLS.has(item)
		) {
			continue;
		}
		seen.add(item);
		symbols.push(item);
	}
	return symbols;
};

const STAR_PATH =
	"M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z";

/**
 * Close a socket without the browser's "closed before the connection is
 * established" console warning: one still handshaking is closed as soon as it
 * settles instead of being aborted mid-connect.
 */
const closeSocketQuietly = (socket: WebSocket | undefined) => {
	if (!socket) return;
	if (socket.readyState === WebSocket.CONNECTING) {
		const drop = () => {
			try {
				socket.close();
			} catch {
				// already closed
			}
		};
		socket.addEventListener("open", drop, { once: true });
		socket.addEventListener("error", drop, { once: true });
		return;
	}
	try {
		socket.close();
	} catch {
		// already closed
	}
};

// Latest-window snapshots contain an in-progress candle. Keep the client copy
// short and still validate the time bucket before reusing it.
const HISTORY_CACHE_TTL_MS = 12 * 1000;
const HISTORY_CACHE_MAX_ENTRIES = 12;
const TAIL_SYNC_BARS = 200;
const HISTORY_RETRY_DELAY_MS = 350;
const HISTORY_MAX_ATTEMPTS = 2;
const HISTORY_REQUEST_TIMEOUT_MS = 20_000;
const historyCache = new Map<string, { data: BTCData[]; timestamp: number }>();

type HistoryLoadResult =
	| { status: "ready"; data: BTCData[] }
	| { status: "error"; message: string };

type HistoryFetchResult = {
	data: BTCData[];
	stale: boolean;
};

const cloneCandles = (data: readonly BTCData[]): BTCData[] =>
	data.map((candle) => ({ ...candle }));

const sameCandle = (a: BTCData, b: BTCData) =>
	a.open === b.open &&
	a.high === b.high &&
	a.low === b.low &&
	a.close === b.close &&
	(a.volume ?? 0) === (b.volume ?? 0);

/**
 * Merge a REST tail refresh into local candles. REST rows win for older bars
 * (correcting stale snapshot closes and inserting gaps); a live WS update on
 * the last bar is kept when it arrived while the request was in flight.
 */
const mergeTailCandles = (
	local: readonly BTCData[],
	incoming: readonly BTCData[],
	preferLocalLast: boolean,
): BTCData[] | null => {
	if (incoming.length === 0) return null;
	if (local.length === 0) {
		return [...incoming].sort(
			(a, b) => (a.time as number) - (b.time as number),
		);
	}
	const localByTime = new Map<number, BTCData>();
	for (const candle of local) {
		localByTime.set(candle.time as number, candle);
	}
	const localLastTime = local[local.length - 1].time as number;
	const merged = new Map<number, BTCData>();
	for (const candle of local) {
		merged.set(candle.time as number, candle);
	}
	let changed = false;
	for (const candle of incoming) {
		const t = candle.time as number;
		if (preferLocalLast && t === localLastTime) continue;
		const existing = localByTime.get(t);
		if (!existing) {
			merged.set(t, candle);
			changed = true;
		} else if (!sameCandle(existing, candle)) {
			merged.set(t, candle);
			changed = true;
		}
	}
	if (!changed) return null;
	return [...merged.values()].sort(
		(a, b) => (a.time as number) - (b.time as number),
	);
};

const createAbortError = () => new DOMException("Aborted", "AbortError");

const isAbortError = (err: unknown) =>
	err instanceof DOMException && err.name === "AbortError";

const abortableDelay = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(createAbortError());
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onAbort = () => {
			if (timer !== undefined) clearTimeout(timer);
			reject(createAbortError());
		};
		signal.addEventListener("abort", onAbort, { once: true });
		timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
	});

const describeHistoryError = (err: unknown, symbol: string): string => {
	const raw = err instanceof Error ? err.message : String(err);
	if (/429|rate limited|rate-limit/i.test(raw)) {
		return `Market data provider is rate limiting requests for ${symbol}. Please retry in a moment.`;
	}
	if (/timeout|timed out/i.test(raw)) {
		return `Loading ${symbol} took too long. Please retry.`;
	}
	if (/\b5\d\d\b|temporarily unavailable|request failed/i.test(raw)) {
		return `Market data service is temporarily unavailable for ${symbol}. Please retry.`;
	}
	if (/no market data|empty/i.test(raw)) {
		return `No market data was returned for ${symbol}. Please retry.`;
	}
	if (/failed to fetch|network|load failed/i.test(raw)) {
		return `Network error while loading ${symbol}. Check your connection and retry.`;
	}
	return raw && raw !== "[object Object]"
		? `Unable to load ${symbol} chart data: ${raw}`
		: `Unable to load ${symbol} chart data.`;
};

const readHistoryCache = (key: string) => {
	const entry = historyCache.get(key);
	if (!entry || !Array.isArray(entry.data) || entry.data.length === 0) {
		return undefined;
	}
	// Refresh recency so the LRU keeps recently viewed markets.
	historyCache.delete(key);
	historyCache.set(key, entry);
	return entry;
};

const trimHistoryCache = () => {
	while (historyCache.size > HISTORY_CACHE_MAX_ENTRIES) {
		const oldest = historyCache.keys().next().value;
		if (oldest === undefined) break;
		historyCache.delete(oldest);
	}
};

const writeHistoryCache = (key: string, data: BTCData[]) => {
	// Never cache failures or empty responses; the stored snapshot is cloned
	// so live WebSocket mutations of `btcData` cannot corrupt the cache.
	if (!Array.isArray(data) || data.length === 0) return;
	const snapshot = cloneCandles(data);
	historyCache.delete(key);
	historyCache.set(key, { data: snapshot, timestamp: Date.now() });
	trimHistoryCache();
};

const refreshHistoryCacheTail = (key: string, incoming: BTCData[]) => {
	const entry = historyCache.get(key);
	if (!entry || !Array.isArray(entry.data) || entry.data.length === 0) {
		return;
	}
	const merged = mergeTailCandles(entry.data, incoming, false);
	if (!merged) return;
	historyCache.delete(key);
	historyCache.set(key, {
		data: cloneCandles(merged),
		timestamp: Date.now(),
	});
	trimHistoryCache();
};

const IconPulse = () => (
	<span class="relative flex h-2.5 w-2.5 mr-2">
		<span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
		<span class="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500"></span>
	</span>
);

const IconWifiOff = () => (
	<svg
		class="w-4 h-4 text-gray-400 mr-2"
		fill="none"
		viewBox="0 0 24 24"
		stroke="currentColor"
	>
		<title>Offline</title>
		<path
			stroke-linecap="round"
			stroke-linejoin="round"
			stroke-width="2"
			d="M6 18L18 6M6 6l12 12"
		/>
	</svg>
);

const IconChevronDown = () => (
	<svg
		class="w-4 h-4 ml-1"
		fill="none"
		viewBox="0 0 24 24"
		stroke="currentColor"
	>
		<title>Expand</title>
		<path
			stroke-linecap="round"
			stroke-linejoin="round"
			stroke-width="2"
			d="M19 9l-7 7-7-7"
		/>
	</svg>
);

export default function BTCChart() {
	let chartContainer: HTMLDivElement | undefined;
	let chart: IChartApi | undefined;
	let candlestickSeries: ISeriesApi<"Candlestick"> | undefined;
	let volumeSeries: ISeriesApi<"Histogram"> | undefined;
	let srChannelPrimitive: SRChannelPrimitive | undefined;
	let srChannels: SRChannel[] = [];
	let srStructureKey = "";
	let srAttached = false;

	let ws: WebSocket | undefined;
	let wsPingInterval: number | undefined;
	let wsReconnectTimer: number | undefined;
	let wsReconnectAttempt = 0;
	let disposed = false;
	let loadingMoreRef = false;
	let lastLoadedSymbol = "";
	let lastLoadedInterval = "";
	let wsCurrentAssetSymbol = "";
	let wsCurrentInterval = "";
	let wsCurrentChartInterval: Interval = "4h";
	let lastPriceUpdate = 0;
	let lastRenderedTs = 0;
	let lastLiveBarTs = 0;
	let wsUpdateSeq = 0;

	// Live candle stream is kept in a plain array: every existing reader used
	// untrack(btcData()), so the signal only caused a full 3000-item copy per tick.
	let btcData: BTCData[] = [];
	// Wall-clock data generation, bumped on every symbol/interval reset so stale
	// pagination responses and socket callbacks can be dropped.
	let dataGeneration = 0;
	let loadMoreAbort: AbortController | undefined;
	let tailSyncAbort: AbortController | undefined;
	let tailSyncInFlight = false;
	let tailSyncPending = false;
	let legendHoveredTime: number | null = null;
	let indicatorRafId: number | null = null;
	let errorScope: "history" | "pagination" = "history";

	// Coalesce all chart work triggered by socket messages into one frame.
	let liveFlushHandle: number | null = null;
	let liveFlushMode: "raf" | "timeout" | null = null;
	let liveDirty = false;

	const [isLoadingMore, setIsLoadingMore] = createSignal(false);
	const [wsConnected, setWsConnected] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);
	const [historyRetry, setHistoryRetry] = createSignal(0);

	// Volume tracking for aggregated intervals
	const lastSubVols = new Map<number, number>();

	// Last known settings, read synchronously from the client snapshot. This
	// chart is `clientOnly`, so seeding its first render from here cannot
	// desync hydration - it just saves the wasted "default interval, then the
	// real one" history pair on every visit.
	const bootSettings = readSettingsSnapshot();
	const bootInterval = isInterval(bootSettings?.interval)
		? bootSettings.interval
		: "4h";
	const bootFavorites = sanitizeIntervals(bootSettings?.favoriteIntervals);

	const [interval, setInterval] = createSignal<Interval>(bootInterval);

	const initialAsset: AssetConfig = (() => {
		try {
			const saved = localStorage.getItem("btc_active_asset");
			if (saved) {
				const parsed = JSON.parse(saved);
				const found = SUPPORTED_ASSETS.find((a) => a.symbol === parsed.symbol);
				if (found) return found;
			}
		} catch {
			// ignore
		}
		// No local choice yet (or storage blocked): the snapshot already knows
		// the saved market, which saves the first `/api/history` round trip.
		const snapshotAsset = SUPPORTED_ASSETS.find(
			(a) => a.symbol === bootSettings?.activeAsset,
		);
		return snapshotAsset ?? SUPPORTED_ASSETS[0];
	})();

	const [activeAsset, setActiveAsset] = createSignal<AssetConfig>(initialAsset);
	// Overlays only. The layout itself is chosen in CSS (`sm:`), but the asset and
	// interval menus are big enough that mounting the hidden copy too would double
	// their DOM, so the panel is still gated by the breakpoint.
	const [isCompact, setIsCompact] = createSignal(false);

	// Dropdown States
	const [showAssetMenu, setShowAssetMenu] = createSignal(false);
	const [assetSearchQuery, setAssetSearchQuery] = createSignal("");
	const [showIndicatorMenu, setShowIndicatorMenu] = createSignal(false);

	const writeFavoriteAssetsLocal = (symbols: string[]) => {
		try {
			if (typeof localStorage !== "undefined") {
				localStorage.setItem("btc_favorite_assets", JSON.stringify(symbols));
			}
		} catch {
			// ignore
		}
	};

	const initialFavorites: string[] = (() => {
		if (Array.isArray(bootSettings?.favoriteAssets)) {
			return sanitizeFavoriteAssets(bootSettings.favoriteAssets);
		}
		try {
			if (typeof localStorage !== "undefined") {
				const saved = localStorage.getItem("btc_favorite_assets");
				if (saved) {
					const parsed = JSON.parse(saved);
					if (Array.isArray(parsed)) return sanitizeFavoriteAssets(parsed);
				}
			}
		} catch {
			// ignore
		}
		return ["BTC", "ETH", "SOL"];
	})();

	const [favoriteAssets, setFavoriteAssets] =
		createSignal<string[]>(initialFavorites);

	const getFavoriteAssets = (): string[] => {
		const raw = favoriteAssets();
		return Array.isArray(raw) ? raw : [];
	};

	const [favoriteToast, setFavoriteToast] = createSignal<string | null>(null);
	let favoriteToastTimer: number | undefined;
	let favoriteSaveSeq = 0;
	let suppressAssetClickUntil = 0;

	const showFavoriteToast = (message: string) => {
		setFavoriteToast(message);
		if (favoriteToastTimer !== undefined)
			window.clearTimeout(favoriteToastTimer);
		favoriteToastTimer = window.setTimeout(() => {
			favoriteToastTimer = undefined;
			setFavoriteToast(null);
		}, 5_000);
	};

	const persistFavoriteAssets = (
		candidate: readonly string[],
		previous: readonly string[],
	) => {
		const next = sanitizeFavoriteAssets(candidate);
		const prev = sanitizeFavoriteAssets(previous);
		const unchanged =
			next.length === prev.length && next.every((s, i) => s === prev[i]);
		if (unchanged) return;

		// Optimistic, synchronous UI + local persistence. The server response
		// only confirms this write; a failure rolls the same snapshot back.
		setFavoriteAssets(next);
		writeFavoriteAssetsLocal(next);
		primeSettings({ favoriteAssets: next });

		const seq = ++favoriteSaveSeq;
		void (async () => {
			try {
				const res = await fetch("/api/settings", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ favoriteAssets: next }),
				});
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
			} catch (err) {
				console.error("Failed to save favorite assets", err);
				if (seq !== favoriteSaveSeq) return;
				const current = getFavoriteAssets();
				const stillOptimistic =
					current.length === next.length &&
					current.every((s, i) => s === next[i]);
				if (!stillOptimistic) return;
				setFavoriteAssets(prev);
				writeFavoriteAssetsLocal(prev);
				primeSettings({ favoriteAssets: prev });
				showFavoriteToast(
					"Could not save favorite markets. Restored the previous order.",
				);
			}
		})();
	};

	const applyLoadedFavoriteAssets = (value: unknown) => {
		const next = sanitizeFavoriteAssets(value);
		setFavoriteAssets(next);
		writeFavoriteAssetsLocal(next);
		primeSettings({ favoriteAssets: next });
	};

	// The asset menu holds 90+ rows; filtering it inline in JSX re-read the query
	// (and rebuilt a fresh array) for every row on every keystroke. One memo per
	// concern computes it once per change, and the menu only mounts while open.
	const assetQuery = createMemo(() => assetSearchQuery().trim().toLowerCase());
	const visibleAssets = createMemo(() => {
		const query = assetQuery();
		if (!query) return SUPPORTED_ASSETS;
		return SUPPORTED_ASSETS.filter(
			(asset) =>
				asset.symbol.toLowerCase().includes(query) ||
				asset.name.toLowerCase().includes(query),
		);
	});
	const favoriteAssetRows = createMemo(() => {
		const query = assetQuery();
		const rows: AssetConfig[] = [];
		for (const symbol of getFavoriteAssets()) {
			const asset = SUPPORTED_ASSETS.find((a) => a.symbol === symbol);
			if (!asset) continue;
			if (
				query &&
				!asset.symbol.toLowerCase().includes(query) &&
				!asset.name.toLowerCase().includes(query)
			) {
				continue;
			}
			rows.push(asset);
		}
		return rows;
	});

	const toggleFavorite = (symbol: string) => {
		const current = getFavoriteAssets();
		const next = current.includes(symbol)
			? current.filter((s) => s !== symbol)
			: [...current, symbol];
		persistFavoriteAssets(next, current);
	};

	const pinFavorite = (symbol: string) => {
		const current = getFavoriteAssets();
		if (current[0] === symbol) return;
		persistFavoriteAssets(pinFavoriteAsset(current, symbol), current);
	};

	const reorderFavorite = (fromIndex: number, toIndex: number) => {
		const current = getFavoriteAssets();
		const next = moveFavoriteAsset(current, fromIndex, toIndex);
		persistFavoriteAssets(next, current);
	};

	// Pointer-events drag state for the FAVORITES section (works on touch too;
	// HTML5 drag-and-drop alone never fires on mobile).
	const [draggingAsset, setDraggingAsset] = createSignal<string | null>(null);
	const [dragOverAsset, setDragOverAsset] = createSignal<string | null>(null);
	const [dragOffsetY, setDragOffsetY] = createSignal(0);
	let assetDrag:
		| {
				symbol: string;
				pointerId: number;
				startY: number;
				moved: boolean;
				target: string | null;
				captureEl: HTMLElement | null;
		  }
		| undefined;

	const findFavoriteDropTarget = (
		clientY: number,
		draggingSymbol: string,
	): string | null => {
		const rows = Array.from(
			document.querySelectorAll<HTMLElement>("[data-favorite-row]"),
		).filter((el) => el.getClientRects().length > 0);
		let closest: { symbol: string; distance: number } | null = null;
		for (const row of rows) {
			const symbol = row.dataset.favoriteSymbol;
			if (!symbol || symbol === draggingSymbol) continue;
			const rect = row.getBoundingClientRect();
			const distance =
				clientY < rect.top
					? rect.top - clientY
					: clientY > rect.bottom
						? clientY - rect.bottom
						: 0;
			if (!closest || distance < closest.distance) {
				closest = { symbol, distance };
			}
		}
		return closest?.symbol ?? null;
	};

	const detachAssetDragListeners = () => {
		window.removeEventListener("pointermove", handleAssetDragMove);
		window.removeEventListener("pointerup", handleAssetDragEnd);
		window.removeEventListener("pointercancel", handleAssetDragCancel);
	};

	const clearAssetDragState = () => {
		detachAssetDragListeners();
		const drag = assetDrag;
		assetDrag = undefined;
		if (drag?.captureEl) {
			try {
				drag.captureEl.releasePointerCapture(drag.pointerId);
			} catch {
				// capture already released
			}
		}
		setDraggingAsset(null);
		setDragOverAsset(null);
		setDragOffsetY(0);
	};

	const cancelAssetDrag = () => {
		if (!assetDrag) return;
		clearAssetDragState();
	};

	const handleAssetDragMove = (event: PointerEvent) => {
		const drag = assetDrag;
		if (!drag || event.pointerId !== drag.pointerId) return;
		event.preventDefault();
		const delta = event.clientY - drag.startY;
		if (!drag.moved && Math.abs(delta) > 4) drag.moved = true;
		if (!drag.moved) return;
		setDragOffsetY(delta);
		const target = findFavoriteDropTarget(event.clientY, drag.symbol);
		drag.target = target;
		setDragOverAsset(target);
	};

	const handleAssetDragEnd = (event: PointerEvent) => {
		const drag = assetDrag;
		if (!drag || event.pointerId !== drag.pointerId) return;
		event.preventDefault();
		const moved = drag.moved;
		const symbol = drag.symbol;
		const target = drag.target;
		clearAssetDragState();
		if (!moved) return;
		// The pointerup that concludes a drag must not select a market.
		suppressAssetClickUntil = Date.now() + 300;
		if (!target || target === symbol) return;
		const current = getFavoriteAssets();
		const fromIndex = current.indexOf(symbol);
		const toIndex = current.indexOf(target);
		if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;
		reorderFavorite(fromIndex, toIndex);
	};

	const handleAssetDragCancel = (event: PointerEvent) => {
		const drag = assetDrag;
		if (!drag || event.pointerId !== drag.pointerId) return;
		clearAssetDragState();
	};

	const beginAssetDrag = (event: PointerEvent, symbol: string) => {
		if (!event.isPrimary) return;
		if (event.pointerType === "mouse" && event.button !== 0) return;
		event.preventDefault();
		event.stopPropagation();
		cancelAssetDrag();
		const captureEl = event.currentTarget as HTMLElement | null;
		try {
			captureEl?.setPointerCapture(event.pointerId);
		} catch {
			// pointer capture is best-effort
		}
		assetDrag = {
			symbol,
			pointerId: event.pointerId,
			startY: event.clientY,
			moved: false,
			target: null,
			captureEl,
		};
		setDraggingAsset(symbol);
		setDragOverAsset(null);
		setDragOffsetY(0);
		window.addEventListener("pointermove", handleAssetDragMove, {
			passive: false,
		});
		window.addEventListener("pointerup", handleAssetDragEnd);
		window.addEventListener("pointercancel", handleAssetDragCancel);
	};

	const selectAsset = (asset: AssetConfig) => {
		if (Date.now() < suppressAssetClickUntil) return;
		setActiveAsset(asset);
		setShowAssetMenu(false);
		setAssetSearchQuery("");
		cancelAssetDrag();
	};

	const closeAssetMenu = () => {
		cancelAssetDrag();
		setShowAssetMenu(false);
		setAssetSearchQuery("");
	};

	const [currentPrice, setCurrentPrice] = createSignal<number>(0);
	const [chartReady, setChartReady] = createSignal(false);

	const [indicators, setIndicators] = createSignal<Record<string, boolean>>(
		normalizeIndicators(bootSettings?.indicators),
	);

	// Track initial settings load to prevent layout shift
	const [settingsLoaded, setSettingsLoaded] = createSignal(false);
	// False until the saved interval is known: a first visit has no snapshot, so
	// the chart waits for the (shared) settings response instead of loading
	// history twice with two different intervals.
	const [settingsReady, setSettingsReady] = createSignal(bootSettings !== null);

	// Favorite intervals
	const [favoriteIntervals, setFavoriteIntervals] = createSignal<Interval[]>(
		bootFavorites.length > 0 ? bootFavorites : ["4h"],
	);
	const sortedFavoriteIntervals = createMemo(() =>
		sortIntervalsAsc(favoriteIntervals()),
	);
	const toggleFavoriteInterval = (value: Interval) => {
		setFavoriteIntervals((current) => {
			const list = Array.isArray(current) ? current : [];
			const next = list.includes(value)
				? list.filter((item) => item !== value)
				: [...list, value];
			return sortIntervalsAsc(next);
		});
	};
	const [showIntervalDropdown, setShowIntervalDropdown] = createSignal(false);
	let compactIntervalRef: HTMLDivElement | undefined;
	let wideIntervalRef: HTMLDivElement | undefined;

	createEffect(
		() => showIntervalDropdown(),
		(open) => {
			if (!open) return;
			const handler = (e: MouseEvent) => {
				const target = e.target as Node;
				// Both headers stay mounted, so containment is checked against
				// both wrappers instead of one shared ref.
				const inside =
					(compactIntervalRef?.contains(target) ?? false) ||
					(wideIntervalRef?.contains(target) ?? false);
				if (!inside) setShowIntervalDropdown(false);
			};
			document.addEventListener("mousedown", handler);
			return () => {
				document.removeEventListener("mousedown", handler);
			};
		},
	);

	// Persistence: Fetch initial indicators & settings
	onSettled(() => {
		void (async () => {
			try {
				// Shared, deduplicated client cache: the nav bar asks for the same
				// payload, so this is still a single request per boot.
				const settingsData = await getSettings();

				if (settingsData.indicators) {
					const normalized = normalizeIndicators(settingsData.indicators);
					setIndicators(normalized);
					// Drop stale keys from older snapshots while keeping the boot
					// snapshot in sync with the normalized indicator state.
					primeSettings({ indicators: normalized });
				}
				if (settingsData.activeAsset) {
					const asset = SUPPORTED_ASSETS.find(
						(a) => a.symbol === settingsData.activeAsset,
					);
					if (asset) setActiveAsset(asset);
				}
				if (isInterval(settingsData.interval)) {
					setInterval(settingsData.interval);
				}
				const savedFavorites = sanitizeIntervals(
					settingsData.favoriteIntervals,
				);
				if (savedFavorites.length > 0) setFavoriteIntervals(savedFavorites);

				if (Array.isArray(settingsData.favoriteAssets)) {
					applyLoadedFavoriteAssets(settingsData.favoriteAssets);
				} else {
					// Legacy rows have no ordered favorite_assets JSON yet: migrate
					// their favorite markets from the old table without writing a
					// POST back during the first render.
					const favoritesRes = await fetch("/api/favorites").catch(() => null);
					if (favoritesRes?.ok) {
						const favData = await favoritesRes.json();
						if (Array.isArray(favData.favorites)) {
							applyLoadedFavoriteAssets(favData.favorites);
						}
					}
				}
			} catch (e) {
				console.error("Failed to load settings from DB", e);
			} finally {
				// Release the first history request even if the fetch failed, so a
				// broken settings endpoint can never leave the chart blank.
				setSettingsReady(true);
				setSettingsLoaded(true);
			}
		})();
	});

	// Persistence: Save settings when changed (only after loading is complete).
	// The first effect run after load records the saved state instead of POSTing
	// it back: every page load used to write the same three fields to a remote DB.
	let persistedSettings: string | null = null;
	createEffect(
		() => ({
			loaded: settingsLoaded(),
			currentIndicators: indicators(),
			currentInterval: interval(),
			currentAssetSymbol: activeAsset().symbol,
		}),
		({ loaded, currentIndicators, currentInterval, currentAssetSymbol }) => {
			if (!loaded) return;
			const signature = JSON.stringify([
				currentIndicators,
				currentInterval,
				currentAssetSymbol,
			]);
			// First run after load: this is the value we just read from the DB,
			// so record it instead of writing it straight back.
			if (persistedSettings === null) {
				persistedSettings = signature;
				return;
			}
			if (signature === persistedSettings) return;
			persistedSettings = signature;
			primeSettings({
				indicators: currentIndicators,
				interval: currentInterval,
				activeAsset: currentAssetSymbol,
			});
			fetch("/api/settings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					indicators: currentIndicators,
					interval: currentInterval,
					activeAsset: currentAssetSymbol,
				}),
			}).catch((err) => console.error("Failed to save settings", err));
		},
	);

	// Persistence: Save favorite intervals when changed
	let persistedFavorites: string | null = null;
	createEffect(
		() => ({
			loaded: settingsLoaded(),
			currentFavorites: sortedFavoriteIntervals(),
		}),
		({ loaded, currentFavorites }) => {
			if (!loaded) return;
			const signature = JSON.stringify(currentFavorites);
			if (persistedFavorites === null) {
				persistedFavorites = signature;
				return;
			}
			if (signature === persistedFavorites) return;
			persistedFavorites = signature;
			primeSettings({ favoriteIntervals: currentFavorites });
			fetch("/api/settings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					favoriteIntervals: currentFavorites,
				}),
			}).catch((err) =>
				console.error("Failed to save favorite intervals", err),
			);
		},
	);

	// Persistence: remember the selected market locally + in the boot snapshot,
	// so the next visit paints the right chart without a settings round trip.
	createEffect(
		() => ({ loaded: settingsLoaded(), symbol: activeAsset().symbol }),
		({ loaded, symbol }) => {
			if (!loaded) return;
			try {
				localStorage.setItem("btc_active_asset", JSON.stringify({ symbol }));
			} catch {
				// ignore
			}
			primeSettings({ activeAsset: symbol });
		},
	);

	const [legendData, setLegendData] = createSignal<TooltipData | null>(null);

	const indicatorConfig = [
		{
			key: "volume",
			label: "Volume",
			color: "bg-teal-500/50",
			textColor: "text-teal-400",
			borderColor: "border-teal-500/20",
		},
		{
			key: "srChannel",
			label: "SR Channel",
			color: "bg-sky-500/70",
			textColor: "text-sky-400",
			borderColor: "border-sky-500/20",
		},
	];

	const INTERVAL_SECONDS: Record<Interval, number> = {
		"1m": 60,
		"3m": 180,
		"5m": 300,
		"15m": 900,
		"30m": 1800,
		"1h": 3600,
		"2h": 7200,
		"4h": 14400,
		"12h": 43200,
		"1d": 86400,
		"3d": 259200,
		"1w": 604800,
		"1M": 0,
	};

	const isCandleClosed = (
		candleTime: number,
		intervalValue: Interval,
		now = Date.now(),
	) => {
		if (intervalValue === "1M") {
			const start = new Date(candleTime * 1000);
			const nextMonth = new Date(
				Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1),
			);
			return now >= nextMonth.getTime();
		}

		if (intervalValue === "1w") {
			const start = new Date(candleTime * 1000);
			const nextWeek = new Date(
				start.getTime() + INTERVAL_SECONDS["1w"] * 1000,
			);
			return now >= nextWeek.getTime();
		}

		const intervalSeconds = INTERVAL_SECONDS[intervalValue];
		if (!intervalSeconds) return true;
		return now >= (candleTime + intervalSeconds) * 1000;
	};

	const isCacheWithinCurrentBucket = (
		intervalValue: Interval,
		lastCandleTs: number,
		now = Date.now(),
	) => {
		let bucketStart: number;
		if (intervalValue === "1M") {
			const date = new Date(now);
			bucketStart = Math.floor(
				Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000,
			);
		} else if (intervalValue === "1w") {
			const date = new Date(now);
			const day = date.getUTCDay();
			const diff = day === 0 ? 6 : day - 1;
			bucketStart = Math.floor(
				Date.UTC(
					date.getUTCFullYear(),
					date.getUTCMonth(),
					date.getUTCDate() - diff,
				) / 1000,
			);
		} else {
			const intervalSeconds = INTERVAL_SECONDS[intervalValue];
			if (!intervalSeconds) return true;
			bucketStart = Math.floor(now / 1000 / intervalSeconds) * intervalSeconds;
		}
		return lastCandleTs >= bucketStart;
	};

	const hasCandleGap = (
		previousTs: number,
		nextTs: number,
		intervalValue: Interval,
	) => {
		if (nextTs <= previousTs) return false;
		if (intervalValue === "1M") {
			const date = new Date(previousTs * 1000);
			const expectedNext = Math.floor(
				Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000,
			);
			return nextTs > expectedNext;
		}
		const intervalSeconds = INTERVAL_SECONDS[intervalValue];
		if (!intervalSeconds) return false;
		return nextTs - previousTs > intervalSeconds;
	};

	/**
	 * Number of bars that are closed at the end of `data`. Pivots only depend on
	 * closed candles, so realtime ticks on the current candle never trigger a
	 * full SR channel rescan.
	 */
	const getStableCount = (data: BTCData[]) => {
		if (data.length < 2) return data.length;
		const lastTime = data[data.length - 1].time as number;
		return isCandleClosed(
			lastTime,
			untrack(() => interval()),
		)
			? data.length
			: data.length - 1;
	};

	const getSRStructureKey = (data: BTCData[], stableCount: number) => {
		if (stableCount <= 0) return "0";
		const last = data[stableCount - 1];
		return `${stableCount}:${last.time}:${last.open}:${last.high}:${last.low}:${last.close}`;
	};

	const detachSRChannel = () => {
		if (!srAttached || !candlestickSeries || !srChannelPrimitive) return;
		srChannelPrimitive.clear();
		candlestickSeries.detachPrimitive(srChannelPrimitive);
		srAttached = false;
	};

	const clearSRChannelForHistory = () => {
		srChannels = [];
		srStructureKey = "";
		srChannelPrimitive?.clear();
	};

	/**
	 * Keep the SR Channel primitive in sync with the current bars.
	 * - Indicator off: detach the primitive and do zero computation.
	 * - Same closed-candle structure: only reclassify <= 6 channels in O(1).
	 * - New history / pagination / closed candle: recompute the channel levels.
	 */
	const syncSRChannels = (data: BTCData[], forceRecompute = false) => {
		const enabled = !!untrack(() => indicators()).srChannel;
		if (!enabled) {
			detachSRChannel();
			srChannels = [];
			srStructureKey = "";
			return;
		}
		if (!chart || !candlestickSeries) return;

		if (!srChannelPrimitive) srChannelPrimitive = new SRChannelPrimitive();
		if (!srAttached) {
			candlestickSeries.attachPrimitive(srChannelPrimitive);
			srAttached = true;
			srStructureKey = "";
		}

		const stableCount = getStableCount(data);
		const latestClose = data[data.length - 1]?.close;
		const stableClose =
			stableCount > 0 ? data[stableCount - 1].close : undefined;
		const close = latestClose ?? stableClose;
		if (close === undefined) {
			srChannels = [];
			srStructureKey = "0";
			srChannelPrimitive.setChannels(srChannels);
			return;
		}

		const structureKey = getSRStructureKey(data, stableCount);
		if (forceRecompute || structureKey !== srStructureKey) {
			const stableData =
				stableCount === data.length ? data : data.slice(0, stableCount);
			const levels = computeSRChannelLevels(
				stableData,
				DEFAULT_SR_CHANNEL_OPTIONS,
			);
			srChannels = applySRChannelColors(levels, close);
			srStructureKey = structureKey;
			srChannelPrimitive.setChannels(srChannels);
			return;
		}

		const next = reclassifySRChannels(srChannels, close);
		if (next.changed) {
			srChannels = next.channels as SRChannel[];
			srChannelPrimitive.setChannels(srChannels);
		}
	};

	// --- Modified Fetch History ---
	const fetchHistoricalData = async (
		activeInterval: Interval,
		currency: string,
		assetSymbol: string,
		options: {
			toTimestamp?: number;
			signal?: AbortSignal;
			tail?: number;
		} = {},
	): Promise<HistoryFetchResult> => {
		const { toTimestamp, signal, tail } = options;
		let url = `/api/history?interval=${activeInterval}&currency=${currency}&symbol=${assetSymbol}`;
		if (toTimestamp) {
			url += `&to=${toTimestamp}`;
		}
		if (tail) {
			url += `&tail=${tail}`;
		}

		const controller = new AbortController();
		let timedOut = false;
		const timeoutId = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, HISTORY_REQUEST_TIMEOUT_MS);
		const forwardAbort = () => controller.abort();
		if (signal) {
			if (signal.aborted) controller.abort();
			else signal.addEventListener("abort", forwardAbort, { once: true });
		}

		try {
			const response = await fetch(url, { signal: controller.signal });
			if (!response.ok) {
				let detail = "";
				try {
					const payload: unknown = await response.json();
					if (
						payload &&
						typeof payload === "object" &&
						typeof (payload as { error?: unknown }).error === "string"
					) {
						detail = (payload as { error: string }).error;
					}
				} catch {
					// Non-JSON error body: fall back to the HTTP status below.
				}
				throw new Error(detail || `Failed to fetch: ${response.status}`);
			}

			const data: unknown = await response.json();
			if (!Array.isArray(data)) {
				if (
					data &&
					typeof data === "object" &&
					typeof (data as { error?: unknown }).error === "string"
				) {
					throw new Error((data as { error: string }).error);
				}
				throw new Error("Invalid history response");
			}

			const seen = new Set<number>();
			const mappedData: BTCData[] = [];

			for (const item of data) {
				if (!Array.isArray(item) || item.length < 6) continue;
				const ts = Math.floor(Number(item[0]));
				const open = Number(item[1]);
				const high = Number(item[2]);
				const low = Number(item[3]);
				const close = Number(item[4]);
				const volume = Number(item[5]);
				if (![ts, open, high, low, close, volume].every(Number.isFinite)) {
					continue;
				}
				if (!seen.has(ts)) {
					seen.add(ts);
					mappedData.push({
						time: ts as UTCTimestamp,
						open,
						high,
						low,
						close,
						volume,
					});
				}
			}

			const stale = response.headers.get("X-History-Stale") === "1";
			mappedData.sort(
				(a: BTCData, b: BTCData) => (a.time as number) - (b.time as number),
			);
			return { data: mappedData, stale };
		} catch (err) {
			if (signal?.aborted) throw createAbortError();
			if (timedOut) {
				throw new Error(`Loading ${assetSymbol} timed out`);
			}
			throw err;
		} finally {
			clearTimeout(timeoutId);
			signal?.removeEventListener("abort", forwardAbort);
		}
	};

	/** Fetch history with one short-backoff retry for transient failures. */
	const fetchHistoryWithRetry = async (
		activeInterval: Interval,
		assetSymbol: string,
		toTimestamp: number | undefined,
		signal: AbortSignal,
	): Promise<HistoryFetchResult> => {
		let lastError: unknown;
		for (let attempt = 0; attempt < HISTORY_MAX_ATTEMPTS; attempt++) {
			try {
				const result = await fetchHistoricalData(
					activeInterval,
					"USD",
					assetSymbol,
					{ toTimestamp, signal },
				);
				// Initial loads must produce candles; an empty page is a
				// transient failure, never a valid blank chart.
				if (toTimestamp === undefined && result.data.length === 0) {
					throw new Error(`No market data returned for ${assetSymbol}`);
				}
				return result;
			} catch (err) {
				if (signal.aborted) throw createAbortError();
				lastError = err;
			}
			if (attempt < HISTORY_MAX_ATTEMPTS - 1) {
				await abortableDelay(HISTORY_RETRY_DELAY_MS, signal);
			}
		}
		throw lastError instanceof Error
			? lastError
			: new Error(`Failed to load ${assetSymbol} history`);
	};

	// --- Fetch More Historical Data (Infinite Scroll) ---
	let loadMoreTimer: ReturnType<typeof setTimeout> | null = null;
	const fetchMoreHistoricalData = async () => {
		if (loadingMoreRef) return;
		const currentData = btcData;
		if (currentData.length === 0) return;

		const targetSymbol = untrack(() => activeAsset().symbol);
		const targetInterval = untrack(() => interval());
		if (
			targetSymbol !== lastLoadedSymbol ||
			targetInterval !== lastLoadedInterval
		) {
			return;
		}

		const generation = dataGeneration;
		const hlSymbol = untrack(
			() => activeAsset().hlSymbol || activeAsset().symbol,
		);
		const earliestCandle = currentData[0];
		const earliestTimeMs = (earliestCandle.time as number) * 1000;

		loadMoreAbort?.abort();
		const controller = new AbortController();
		loadMoreAbort = controller;

		loadingMoreRef = true;
		setIsLoadingMore(true);
		try {
			const olderResult = await fetchHistoryWithRetry(
				targetInterval,
				hlSymbol,
				earliestTimeMs,
				controller.signal,
			);
			const olderData = olderResult.data;

			// Symbol/interval changed while paging: discard the stale response.
			if (controller.signal.aborted || generation !== dataGeneration) {
				return;
			}
			if (
				untrack(() => activeAsset().symbol) !== lastLoadedSymbol ||
				untrack(() => interval()) !== lastLoadedInterval
			) {
				return;
			}
			if (olderData.length === 0) return;

			const existingTimes = new Set(btcData.map((d) => d.time as number));
			const newData = olderData.filter(
				(d) => !existingTimes.has(d.time as number),
			);

			if (newData.length === 0) return;

			const mergedData = [...newData, ...btcData].sort(
				(a, b) => (a.time as number) - (b.time as number),
			);

			if (candlestickSeries) {
				candlestickSeries.setData(mergedData);
			}
			if (volumeSeries) {
				const volumeData = mergedData.map((d) => ({
					time: d.time,
					value: d.volume || 0,
					color:
						d.close >= d.open
							? "rgba(0, 243, 171, 0.5)"
							: "rgba(241, 45, 89, 0.5)",
				}));
				volumeSeries.setData(volumeData);
			}

			btcData = mergedData;
			lastRenderedTs = mergedData[mergedData.length - 1].time as number;
			syncAllIndicators();
		} catch (err) {
			if (controller.signal.aborted) return;
			if (generation !== dataGeneration) return;
			errorScope = "pagination";
			setError(describeHistoryError(err, targetSymbol));
		} finally {
			if (loadMoreAbort === controller) {
				loadMoreAbort = undefined;
				loadingMoreRef = false;
				setIsLoadingMore(false);
			}
		}
	};

	// --- Coalesced live updates (one frame = at most one legend/SR pass) ---
	const flushLiveUpdate = () => {
		liveFlushHandle = null;
		liveFlushMode = null;
		if (!liveDirty) return;
		liveDirty = false;
		updateIndicatorRealtime(btcData);
	};

	const scheduleLiveUpdate = () => {
		liveDirty = true;
		if (liveFlushHandle !== null) return;
		// Hidden tabs pause rAF; fall back to a timer so state stays fresh and the
		// tab does not accumulate thousands of pending frames.
		if (document.hidden) {
			liveFlushMode = "timeout";
			liveFlushHandle = window.setTimeout(flushLiveUpdate, 250);
			return;
		}
		liveFlushMode = "raf";
		liveFlushHandle = requestAnimationFrame(flushLiveUpdate);
	};

	const cancelLiveUpdate = () => {
		if (liveFlushHandle === null) return;
		if (liveFlushMode === "raf") cancelAnimationFrame(liveFlushHandle);
		else window.clearTimeout(liveFlushHandle);
		liveFlushHandle = null;
		liveFlushMode = null;
	};

	const cancelTailSync = () => {
		const controller = tailSyncAbort;
		tailSyncAbort = undefined;
		tailSyncInFlight = false;
		tailSyncPending = false;
		controller?.abort();
	};

	// --- Tail history recovery (WS reconnect / gap / stale snapshot) ---
	const syncHistoryTail = async () => {
		if (disposed) return;
		if (tailSyncInFlight) {
			tailSyncPending = true;
			return;
		}
		const targetSymbol = lastLoadedSymbol;
		const targetInterval = lastLoadedInterval;
		if (!targetSymbol || !targetInterval) return;
		const currentAsset = untrack(() => activeAsset());
		if (
			currentAsset.symbol !== targetSymbol ||
			untrack(() => interval()) !== targetInterval
		) {
			return;
		}
		const hlSymbol = currentAsset.hlSymbol || currentAsset.symbol;
		const generation = dataGeneration;
		const wsSeqAtStart = wsUpdateSeq;
		const controller = new AbortController();
		tailSyncAbort = controller;
		tailSyncInFlight = true;
		try {
			const result = await fetchHistoricalData(
				targetInterval,
				"USD",
				hlSymbol,
				{
					signal: controller.signal,
					tail: TAIL_SYNC_BARS,
				},
			);
			if (
				controller.signal.aborted ||
				disposed ||
				generation !== dataGeneration ||
				result.stale ||
				result.data.length === 0
			) {
				return;
			}
			if (
				lastLoadedSymbol !== targetSymbol ||
				lastLoadedInterval !== targetInterval ||
				untrack(() => activeAsset().symbol) !== targetSymbol ||
				untrack(() => interval()) !== targetInterval ||
				!candlestickSeries ||
				btcData.length === 0
			) {
				return;
			}
			const merged = mergeTailCandles(
				btcData,
				result.data,
				wsUpdateSeq !== wsSeqAtStart,
			);
			if (!merged) return;

			// series.update() cannot modify an older bar: rebuild the series via
			// setData and keep the user's current logical viewport stable.
			const timeScale = chart?.timeScale();
			const visibleRange = timeScale?.getVisibleLogicalRange();
			candlestickSeries.setData(merged);
			if (volumeSeries) {
				volumeSeries.setData(
					merged.map((d) => ({
						time: d.time,
						value: d.volume || 0,
						color:
							d.close >= d.open
								? "rgba(0, 243, 171, 0.5)"
								: "rgba(241, 45, 89, 0.5)",
					})),
				);
			}
			btcData = merged;
			lastRenderedTs = merged[merged.length - 1].time as number;
			if (
				timeScale &&
				visibleRange &&
				Number.isFinite(visibleRange.from) &&
				Number.isFinite(visibleRange.to)
			) {
				timeScale.setVisibleLogicalRange(visibleRange);
			}
			refreshHistoryCacheTail(`${targetInterval}:${targetSymbol}`, result.data);
			syncAllIndicators();
			updateLegendToLatest(merged);
		} catch (err) {
			if (controller.signal.aborted || isAbortError(err)) return;
			// Tail recovery is best effort: keep the live stream running.
		} finally {
			if (tailSyncAbort === controller) {
				tailSyncAbort = undefined;
				tailSyncInFlight = false;
				if (tailSyncPending && !disposed) {
					tailSyncPending = false;
					void syncHistoryTail();
				}
			}
		}
	};

	// --- Hyperliquid WebSocket Connection ---
	const clearWsReconnect = () => {
		if (wsReconnectTimer === undefined) return;
		window.clearTimeout(wsReconnectTimer);
		wsReconnectTimer = undefined;
	};

	const disconnectWebSocket = () => {
		clearWsReconnect();
		if (wsPingInterval !== undefined) {
			window.clearInterval(wsPingInterval);
			wsPingInterval = undefined;
		}
		const socket = ws;
		ws = undefined;
		wsCurrentAssetSymbol = "";
		wsCurrentInterval = "";
		wsCurrentChartInterval = "4h";
		setWsConnected(false);
		cancelTailSync();
		closeSocketQuietly(socket);
	};

	const scheduleWsReconnect = () => {
		if (disposed || wsReconnectTimer !== undefined) return;
		const delay = Math.min(
			30_000,
			1_000 * 2 ** Math.min(wsReconnectAttempt, 5),
		);
		wsReconnectAttempt += 1;
		wsReconnectTimer = window.setTimeout(() => {
			wsReconnectTimer = undefined;
			if (disposed) return;
			const currentInterval = untrack(() => interval());
			const currentAsset = untrack(() => activeAsset());
			// Only reconnect for the dataset currently on screen; a pending or
			// failed switch will reconnect itself when history succeeds.
			if (
				lastLoadedSymbol !== currentAsset.symbol ||
				lastLoadedInterval !== currentInterval
			) {
				return;
			}
			connectWebSocket(currentInterval, currentAsset, true);
		}, delay);
	};

	const connectWebSocket = (
		activeInterval: Interval,
		assetConfig: AssetConfig,
		isReconnect = false,
	) => {
		if (disposed) return;
		const coin = assetConfig.hlSymbol || assetConfig.symbol;
		const hlIntervalMapping = HL_INTERVAL_MAP[activeInterval] || "1h";
		const isAggregated = activeInterval === "1w" || activeInterval === "1M";
		const newInterval = isAggregated ? "1d" : hlIntervalMapping;

		if (
			ws &&
			ws.readyState === WebSocket.OPEN &&
			wsCurrentAssetSymbol === coin
		) {
			if (wsCurrentInterval !== newInterval) {
				ws.send(
					JSON.stringify({
						method: "unsubscribe",
						subscription: {
							type: "candle",
							coin,
							interval: wsCurrentInterval,
						},
					}),
				);
				ws.send(
					JSON.stringify({
						method: "subscribe",
						subscription: { type: "candle", coin, interval: newInterval },
					}),
				);
				wsCurrentInterval = newInterval;
			}
			wsCurrentChartInterval = activeInterval;
			return;
		}

		if (!isReconnect) wsReconnectAttempt = 0;
		clearWsReconnect();
		if (wsPingInterval !== undefined) {
			window.clearInterval(wsPingInterval);
			wsPingInterval = undefined;
		}
		closeSocketQuietly(ws);
		const socket = new WebSocket("wss://api.hyperliquid.xyz/ws");
		ws = socket;
		wsCurrentAssetSymbol = coin;
		wsCurrentInterval = newInterval;
		wsCurrentChartInterval = activeInterval;

		const stopPing = () => {
			if (wsPingInterval !== undefined) {
				window.clearInterval(wsPingInterval);
				wsPingInterval = undefined;
			}
		};

		socket.onopen = () => {
			if (ws !== socket) return;
			wsReconnectAttempt = 0;
			setWsConnected(true);
			socket.send(
				JSON.stringify({
					method: "subscribe",
					subscription: { type: "candle", coin, interval: newInterval },
				}),
			);
			socket.send(
				JSON.stringify({
					method: "subscribe",
					subscription: { type: "trades", coin },
				}),
			);
			stopPing();
			wsPingInterval = window.setInterval(() => {
				if (socket.readyState === WebSocket.OPEN)
					socket.send(JSON.stringify({ method: "ping" }));
			}, 30_000);
			if (isReconnect) {
				// Backfill closes/gaps missed while the socket was down.
				void syncHistoryTail();
			}
		};

		socket.onclose = () => {
			if (ws !== socket) return;
			setWsConnected(false);
			stopPing();
			scheduleWsReconnect();
		};
		socket.onerror = () => {
			if (ws !== socket) return;
			setWsConnected(false);
		};

		socket.onmessage = (event) => {
			if (ws !== socket) return;
			try {
				const msg = JSON.parse(event.data);

				if (
					!msg ||
					msg.channel === "subscriptionResponse" ||
					msg.channel === "pong"
				)
					return;

				if (
					msg.channel === "trades" &&
					Array.isArray(msg.data) &&
					msg.data.length > 0
				) {
					// Ignore trades from a symbol that is no longer rendered.
					if (
						wsCurrentAssetSymbol !== coin ||
						assetConfig.symbol !== untrack(() => activeAsset().symbol)
					) {
						return;
					}
					const now = Date.now();
					if (now - lastPriceUpdate > 200) {
						const lastTrade = msg.data[msg.data.length - 1];
						if (lastTrade?.coin === coin && lastTrade?.px) {
							setCurrentPrice(parseFloat(lastTrade.px));
							lastPriceUpdate = now;
						}
					}
					return;
				}

				if (msg.channel === "candle" && msg.data && candlestickSeries) {
					const currentInterval = untrack(() => interval());
					// Drop live candles while the chart is switching markets/intervals,
					// or when a socket still references a stale subscription.
					if (
						wsCurrentChartInterval !== currentInterval ||
						lastLoadedInterval !== currentInterval ||
						lastLoadedSymbol !== assetConfig.symbol ||
						untrack(() => activeAsset().symbol) !== assetConfig.symbol ||
						wsCurrentAssetSymbol !== coin
					) {
						return;
					}
					const chartInterval = currentInterval;
					const candles = Array.isArray(msg.data) ? msg.data : [msg.data];
					if (candles[0]?.isSnapshot) return;

					let lastKnownTs =
						lastRenderedTs > 0
							? lastRenderedTs
							: btcData.length > 0
								? (btcData[btcData.length - 1].time as number)
								: 0;
					let appended = false;
					let tailSyncNeeded = false;

					for (const candle of candles) {
						if (candle.s !== coin) continue;

						const open = parseFloat(candle.o);
						const high = parseFloat(candle.h);
						const low = parseFloat(candle.l);
						const close = parseFloat(candle.c);
						const volume = parseFloat(candle.v);
						if (![open, high, low, close, volume].every(Number.isFinite)) {
							continue;
						}

						let ts = Math.floor(candle.t / 1000) as UTCTimestamp;

						if (chartInterval === "1w") {
							const date = new Date(candle.t);
							const day = date.getUTCDay();
							const diff = day === 0 ? 6 : day - 1;
							const monday = new Date(candle.t - diff * 86400000);
							monday.setUTCHours(0, 0, 0, 0);
							ts = (monday.getTime() / 1000) as UTCTimestamp;
						} else if (chartInterval === "1M") {
							const date = new Date(candle.t);
							const first = new Date(
								Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
							);
							ts = (first.getTime() / 1000) as UTCTimestamp;
						}

						// Series.update can only move forward or update the last bar;
						// older/out-of-order WS messages are dropped safely.
						if (ts < lastKnownTs) continue;
						if (ts > lastKnownTs && lastKnownTs > 0) {
							if (hasCandleGap(lastKnownTs, ts, chartInterval)) {
								tailSyncNeeded = true;
							}
							// The previous bar came from a history snapshot rather than
							// live WS ticks: refresh its final close via a tail sync.
							if (lastKnownTs !== lastLiveBarTs) {
								tailSyncNeeded = true;
							}
						}

						let newData: BTCData = {
							time: ts,
							open,
							high,
							low,
							close,
							volume,
						};

						const subTs = Math.floor(candle.t / 1000);
						const prevSubVol = lastSubVols.get(subTs) || 0;
						const currentSubVol = newData.volume || 0;
						const subDelta = currentSubVol - prevSubVol;

						const isAggregated =
							chartInterval === "1w" || chartInterval === "1M";
						const existingLast = btcData[btcData.length - 1];
						if (
							isAggregated &&
							existingLast &&
							ts === (existingLast.time as number)
						) {
							newData = {
								time: ts,
								open: existingLast.open,
								high: Math.max(existingLast.high, newData.high),
								low: Math.min(existingLast.low, newData.low),
								close: newData.close,
								volume:
									(existingLast.volume || 0) +
									(prevSubVol === 0 ? 0 : subDelta),
							};
						}

						try {
							candlestickSeries.update(newData);
							if (volumeSeries && newData.volume !== undefined) {
								volumeSeries.update({
									time: newData.time,
									value: newData.volume,
									color:
										newData.close >= newData.open
											? "rgba(0, 243, 171, 0.5)"
											: "rgba(241, 45, 89, 0.5)",
								});
							}
						} catch (err) {
							// Boundary timestamp collision with the series' latest bar:
							// skip this tick instead of breaking the stream.
							if (
								err instanceof Error &&
								/Cannot update oldest data/i.test(err.message)
							) {
								continue;
							}
							throw err;
						}
						lastSubVols.set(subTs, currentSubVol);
						wsUpdateSeq += 1;
						lastLiveBarTs = newData.time as number;

						// Mutate the plain array in place: no 3000-item copy per tick.
						const last = btcData[btcData.length - 1];
						if (last && last.time === newData.time) {
							btcData[btcData.length - 1] = newData;
						} else {
							btcData.push(newData);
						}
						lastKnownTs = newData.time as number;
						lastRenderedTs = lastKnownTs;
						appended = true;
					}

					// One batched legend/SR color pass per frame instead of per message.
					if (appended) scheduleLiveUpdate();
					// Gap fill / stale-close repair must use setData (never update on
					// an older bar); run it outside the WS message loop.
					if (tailSyncNeeded) void syncHistoryTail();
				}
			} catch (err) {
				console.error("WebSocket message error:", err);
			}
		};
	};

	const updateIndicatorRealtime = (allData: BTCData[]) => {
		const lastCandle = allData[allData.length - 1];
		if (!lastCandle) return;

		syncSRChannels(allData);
		updateLegendToLatest(allData);
	};

	const updateLegendToLatest = (data: BTCData[]) => {
		if (data.length === 0) return;
		// Never stomp the candle the user is inspecting with a live tick.
		if (legendHoveredTime !== null) return;
		const lastCandle = data[data.length - 1];

		const dateStr = new Date(Number(lastCandle.time) * 1000).toLocaleString(
			"en-US",
			{ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
		);

		const formatValue = (val: number | undefined) => {
			if (val === undefined || val === null || Number.isNaN(val)) return "—";
			return formatCryptoPrice(val, "USD");
		};

		const volumeVal = lastCandle.volume;
		const formattedVolume =
			volumeVal !== undefined
				? volumeVal.toLocaleString(undefined, {
						minimumFractionDigits: 0,
						maximumFractionDigits: volumeVal < 1 ? 4 : 2,
					})
				: "—";

		const change = lastCandle.close - lastCandle.open;
		const changePct = (change / lastCandle.open) * 100;

		setLegendData({
			time: dateStr,
			open: formatValue(lastCandle.open),
			high: formatValue(lastCandle.high),
			low: formatValue(lastCandle.low),
			close: formatValue(lastCandle.close),
			changeVal: `${change >= 0 ? "+" : ""}${formatValue(change)}`,
			changePct: `${change >= 0 ? "+" : ""}${changePct.toFixed(2)}%`,
			volume: formattedVolume,
			currencySymbol: "$",
			changeColor:
				lastCandle.close >= lastCandle.open
					? "text-emerald-500"
					: "text-rose-500",
			openRaw: lastCandle.open,
			closeRaw: lastCandle.close,
			x: 0,
			y: 0,
			snapY: 0,
		} as TooltipData);
	};

	const syncAllIndicators = () => {
		const currentData = btcData;
		const currentInd = untrack(() => indicators());

		if (!chart || !candlestickSeries) return;

		volumeSeries?.applyOptions({ visible: !!currentInd.volume });

		chart.priceScale("right").applyOptions({
			scaleMargins: { top: 0.1, bottom: 0.1 },
		});

		syncSRChannels(currentData);
	};

	// --- History loading with short live TTL + bucket validation ---
	type HistorySnapshot = {
		iv: Interval;
		asset: AssetConfig;
		result: HistoryLoadResult;
	};
	const [historyState, setHistoryState] = createSignal<HistorySnapshot | null>(
		null,
	);
	const [historyLoading, setHistoryLoading] = createSignal(true);
	let historyAbort: AbortController | undefined;
	let historyLoadGeneration = 0;
	createEffect(
		() => ({
			ready: settingsReady(),
			iv: interval(),
			asset: activeAsset(),
			retry: historyRetry(),
		}),
		({ ready, iv, asset }) => {
			if (!ready) return;
			const generation = ++historyLoadGeneration;
			historyAbort?.abort();
			historyAbort = undefined;
			setHistoryLoading(true);

			const hlSym = asset.hlSymbol || asset.symbol;
			const cacheKey = `${iv}:${asset.symbol}`;
			const cached = readHistoryCache(cacheKey);
			if (cached && Date.now() - cached.timestamp < HISTORY_CACHE_TTL_MS) {
				const cachedLast = cached.data[cached.data.length - 1];
				if (
					cachedLast &&
					isCacheWithinCurrentBucket(iv, cachedLast.time as number)
				) {
					setHistoryState({
						iv,
						asset,
						result: { status: "ready", data: cached.data },
					});
					setHistoryLoading(false);
					return;
				}
			}
			if (cached) historyCache.delete(cacheKey);

			const controller = new AbortController();
			historyAbort = controller;
			void fetchHistoryWithRetry(iv, hlSym, undefined, controller.signal)
				.then((result) => {
					if (
						controller.signal.aborted ||
						generation !== historyLoadGeneration
					) {
						return;
					}
					const data = result.data;
					if (data.length === 0) {
						setHistoryState({
							iv,
							asset,
							result: {
								status: "error",
								message: `No market data was returned for ${asset.symbol}. Please retry.`,
							},
						});
						setHistoryLoading(false);
						return;
					}
					// A stale fallback must not be promoted into a fresh client cache.
					if (!result.stale) writeHistoryCache(cacheKey, data);
					setHistoryState({
						iv,
						asset,
						result: { status: "ready", data },
					});
					setHistoryLoading(false);
				})
				.catch((err) => {
					if (
						controller.signal.aborted ||
						generation !== historyLoadGeneration ||
						isAbortError(err)
					) {
						return;
					}
					setHistoryState({
						iv,
						asset,
						result: {
							status: "error",
							message: describeHistoryError(err, asset.symbol),
						},
					});
					setHistoryLoading(false);
				});

			return () => {
				if (historyAbort === controller) {
					historyAbort = undefined;
				}
				controller.abort();
			};
		},
	);

	// Invalidate stale pagination/pre-render work immediately when the target
	// market or interval changes, even while the new history is still in flight.
	createEffect(
		() => ({ symbol: activeAsset().symbol, iv: interval() }),
		({ symbol, iv }) => {
			if (symbol === lastLoadedSymbol && iv === lastLoadedInterval) return;
			dataGeneration += 1;
			cancelTailSync();
			loadMoreAbort?.abort();
			loadMoreAbort = undefined;
			loadingMoreRef = false;
			setIsLoadingMore(false);
			if (loadMoreTimer) {
				clearTimeout(loadMoreTimer);
				loadMoreTimer = null;
			}
			cancelLiveUpdate();
			liveDirty = false;
			errorScope = "history";
			setError(null);
			if (indicatorRafId !== null) {
				cancelAnimationFrame(indicatorRafId);
				indicatorRafId = null;
			}
		},
	);

	const retryCurrentError = () => {
		const scope = errorScope;
		errorScope = "history";
		setError(null);
		if (scope === "pagination") {
			void fetchMoreHistoricalData();
			return;
		}
		const asset = activeAsset();
		const iv = interval();
		// A manual retry should bypass any stale client snapshot.
		historyCache.delete(`${iv}:${asset.symbol}`);
		setHistoryRetry((attempt) => attempt + 1);
	};

	createEffect(
		() => chartReady(),
		(ready) => {
			if (ready && candlestickSeries) {
				candlestickSeries.applyOptions({
					priceFormat: {
						type: "custom",
						formatter: (price: number) => formatCryptoPrice(price, "USD"),
					},
				});
			}
		},
	);

	// Bridge component mounted outside the async read so the Canvas container never unmounts
	const HistoryBridge = () => {
		createEffect(
			() => {
				const ready = chartReady();
				const snapshot = historyState();
				return { ready, snapshot };
			},
			{
				effect: ({ ready, snapshot }) => {
					if (!ready || !candlestickSeries || !snapshot) return;
					const { iv, asset, result: history } = snapshot;

					if (history.status === "error") {
						errorScope = "history";
						setError(history.message);
						disconnectWebSocket();
						return;
					}

					setError(null);
					const cloned = cloneCandles(history.data);
					if (cloned.length === 0) {
						errorScope = "history";
						setError(
							`No market data was returned for ${asset.symbol}. Please retry.`,
						);
						disconnectWebSocket();
						return;
					}

					const cp = untrack(() => currentPrice());
					const targetSymbol = asset.symbol;
					const targetInterval = iv;

					const isReset =
						cp === 0 ||
						lastLoadedSymbol !== targetSymbol ||
						lastLoadedInterval !== targetInterval;

					if (isReset) {
						// Invalidate in-flight pagination/socket work from the old market.
						dataGeneration += 1;
						cancelTailSync();
						loadMoreAbort?.abort();
						loadMoreAbort = undefined;
						loadingMoreRef = false;
						setIsLoadingMore(false);
						cancelLiveUpdate();
						liveDirty = false;
						legendHoveredTime = null;
						setCurrentPrice(cloned[cloned.length - 1].close);
						// New market/interval may differ by orders of magnitude in price:
						// restore auto-scale before swapping the series data so old
						// manual ranges can never hide the new candles.
						chart?.priceScale("right").applyOptions({
							autoScale: true,
							scaleMargins: { top: 0.1, bottom: 0.1 },
						});
					}

					clearSRChannelForHistory();

					candlestickSeries.setData(cloned);
					if (volumeSeries) {
						const volumeData = cloned.map((d) => ({
							time: d.time,
							value: d.volume || 0,
							color:
								d.close >= d.open
									? "rgba(0, 243, 171, 0.5)"
									: "rgba(241, 45, 89, 0.5)",
						}));
						volumeSeries.setData(volumeData);
					}
					btcData = cloned;
					lastRenderedTs = cloned[cloned.length - 1].time as number;
					lastLiveBarTs = 0;
					lastLoadedSymbol = targetSymbol;
					lastLoadedInterval = targetInterval;

					if (isReset) {
						const len = cloned.length;
						const from = Math.max(0, len - 100);
						const to = len - 1 + 12;
						const timeScale = chart?.timeScale();
						timeScale?.applyOptions({ barSpacing: 6, rightOffset: 12 });
						timeScale?.setVisibleLogicalRange({ from, to });
						chart?.priceScale("right").applyOptions({ autoScale: true });
					}

					if (indicatorRafId !== null) {
						cancelAnimationFrame(indicatorRafId);
						indicatorRafId = null;
					}
					indicatorRafId = requestAnimationFrame(() => {
						indicatorRafId = null;
						syncAllIndicators();
						updateLegendToLatest(cloned);
					});

					connectWebSocket(iv, asset);
					lastSubVols.clear();

					// Cancel any pending indicator/legend frame when this effect re-runs
					// or unmounts so stale data can never overwrite the new market.
					return () => {
						if (indicatorRafId !== null) {
							cancelAnimationFrame(indicatorRafId);
							indicatorRafId = null;
						}
					};
				},
				error: (err) => {
					console.error("Error loading history:", err);
					errorScope = "history";
					setError(
						err instanceof Error
							? `Failed to render chart data: ${err.message}`
							: "Failed to render chart data",
					);
				},
			},
		);

		return (
			<Show when={historyLoading() && historyState() !== null}>
				<div class="absolute top-3 right-3 z-30 flex items-center gap-2 rounded-md bg-[#0b0e14]/85 border border-white/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-indigo-400 backdrop-blur-sm">
					<span class="w-2.5 h-2.5 border border-white/10 border-t-indigo-400 rounded-full animate-spin" />
					<span>Updating</span>
				</div>
			</Show>
		);
	};

	onSettled(() => {
		if (!chartContainer) return;

		const handler = (e: ErrorEvent) => {
			if (e instanceof ErrorEvent && e.message === "Object is disposed") {
				e.preventDefault();
				e.stopPropagation();
			}
		};
		window.addEventListener("error", handler);

		chart = createChart(chartContainer, {
			layout: {
				background: { color: "#0b0a1a" },
				textColor: "#a0a0b8",
			},
			grid: {
				vertLines: { color: "#1c1b33" },
				horzLines: { color: "#1c1b33" },
			},
			width: chartContainer.clientWidth,
			height: chartContainer.clientHeight,
			crosshair: {
				mode: 0,
				vertLine: {
					width: 1,
					color: "#882ff2",
					style: 3,
					labelBackgroundColor: "#882ff2",
				},
				horzLine: { color: "#882ff2", labelBackgroundColor: "#882ff2" },
			},
			timeScale: {
				timeVisible: true,
				secondsVisible: false,
				borderColor: "#25244a",
				rightOffset: 12,
				barSpacing: 6,
				minBarSpacing: 4,
			},
			rightPriceScale: {
				borderColor: "#25244a",
				scaleMargins: { top: 0.1, bottom: 0.2 },
			},
			handleScale: { axisPressedMouseMove: true },
			handleScroll: { vertTouchDrag: false },
		});

		candlestickSeries = chart.addSeries(CandlestickSeries, {
			upColor: "#00f3ab",
			downColor: "#f12d59",
			borderVisible: true,
			wickUpColor: "#00f3ab",
			wickDownColor: "#f12d59",
			priceFormat: {
				type: "custom",
				formatter: (price: number) => formatCryptoPrice(price, "USD"),
				minMove: 0.00000001,
			},
		});

		volumeSeries = chart.addSeries(HistogramSeries, {
			color: "#26a69a",
			priceFormat: {
				type: "volume",
			},
			priceScaleId: "volume",
			priceLineVisible: false,
			lastValueVisible: true,
		});

		chart.priceScale("volume").applyOptions({
			scaleMargins: {
				top: 0.8,
				bottom: 0,
			},
			visible: false,
		});

		srChannelPrimitive = new SRChannelPrimitive();

		const _createLineSeries = (color: string) =>
			(chart as IChartApi).addSeries(LineSeries, {
				color,
				lineWidth: 1,
				crosshairMarkerVisible: false,
				visible: false,
				priceLineVisible: false,
				lastValueVisible: true,
			});

		let lastTooltipTime: number | null = null;
		let cachedTooltipData: Omit<TooltipData, "x" | "y" | "snapY"> | null = null;
		let crosshairRafId: number | null = null;

		const scheduleLegendUpdate = () => {
			if (crosshairRafId !== null) return;
			crosshairRafId = requestAnimationFrame(() => {
				crosshairRafId = null;
				if (btcData.length > 0) updateLegendToLatest(btcData);
			});
		};

		chart.subscribeCrosshairMove((param: MouseEventParams) => {
			if (!chartContainer || !candlestickSeries) return;
			if (
				param.point === undefined ||
				!param.time ||
				param.point.x < 0 ||
				param.point.x > chartContainer.clientWidth ||
				param.point.y < 0 ||
				param.point.y > chartContainer.clientHeight
			) {
				legendHoveredTime = null;
				scheduleLegendUpdate();
				lastTooltipTime = null;
				cachedTooltipData = null;
				return;
			}

			legendHoveredTime = param.time as number;

			if (lastTooltipTime === (param.time as number) && cachedTooltipData) {
				// Same candle under the pointer: values are identical, and x/y/snapY
				// are not rendered anywhere, so skip the reactive write entirely.
				return;
			}

			const candle = param.seriesData.get(candlestickSeries) as
				| BTCData
				| undefined;
			if (!candle) {
				return;
			}
			const dateStr = new Date(Number(param.time) * 1000).toLocaleString(
				"en-US",
				{ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
			);

			const formatTooltipPrice = (val: number | undefined) => {
				if (val === undefined || val === null || Number.isNaN(val)) return "—";
				return formatCryptoPrice(val, "USD");
			};

			const volumeVal = volumeSeries
				? (param.seriesData.get(volumeSeries) as HistogramData)
				: undefined;
			const formattedVolume = volumeVal
				? (Math.round(volumeVal.value * 100) / 100).toLocaleString()
				: "—";

			const snapY = candlestickSeries.priceToCoordinate(candle.close);

			lastTooltipTime = param.time as number;
			cachedTooltipData = {
				time: dateStr,
				open: formatTooltipPrice(candle.open),
				high: formatTooltipPrice(candle.high),
				low: formatTooltipPrice(candle.low),
				close: formatTooltipPrice(candle.close),
				openRaw: candle.open,
				closeRaw: candle.close,
				changeVal: `${candle.close - candle.open >= 0 ? "+" : ""}${formatTooltipPrice(candle.close - candle.open)}`,
				changePct: `${((candle.close - candle.open) / candle.open) * 100 >= 0 ? "+" : ""}${(((candle.close - candle.open) / candle.open) * 100).toFixed(2)}%`,
				volume: formattedVolume,
				currencySymbol: "$",
				changeColor:
					candle.close >= candle.open ? "text-emerald-600" : "text-rose-500",
			};

			setLegendData({
				...cachedTooltipData,
				x: param.point.x,
				y: param.point.y,
				snapY: snapY ?? param.point.y,
			} as TooltipData);
		});

		// --- Subscribe to visible range for infinite scroll ---
		chart.timeScale().subscribeVisibleLogicalRangeChange((logicalRange) => {
			if (!logicalRange || loadingMoreRef || btcData.length === 0) {
				return;
			}
			if (logicalRange.from <= 200) {
				if (loadMoreTimer) clearTimeout(loadMoreTimer);
				loadMoreTimer = setTimeout(() => {
					void fetchMoreHistoricalData();
				}, 100);
			}
		});

		const applyChartSize = () => {
			if (!chart || !chartContainer) return;
			const width = chartContainer.clientWidth;
			const height = chartContainer.clientHeight;
			if (width > 0 && height > 0) {
				chart.applyOptions({ width, height });
			}
		};

		let resizeRafId: number | null = null;
		const scheduleChartResize = () => {
			if (resizeRafId !== null) return;
			resizeRafId = requestAnimationFrame(() => {
				resizeRafId = null;
				applyChartSize();
			});
		};

		const handleResize = () => {
			const compact = window.innerWidth < 640;
			// Only write when the breakpoint actually flips.
			if (compact !== isCompact()) setIsCompact(compact);
			scheduleChartResize();
		};

		const handleVisibilityChange = () => {
			if (document.hidden) return;
			if (liveDirty) {
				cancelLiveUpdate();
				flushLiveUpdate();
			}
		};

		handleResize();
		let resizeObserver: ResizeObserver | undefined;
		if (typeof ResizeObserver !== "undefined" && chartContainer) {
			// ResizeObserver fires per frame at most; coalesce into one chart resize.
			resizeObserver = new ResizeObserver(() => scheduleChartResize());
			resizeObserver.observe(chartContainer);
		}
		window.addEventListener("resize", handleResize);
		document.addEventListener("visibilitychange", handleVisibilityChange);

		setChartReady(true);

		return () => {
			disposed = true;
			clearWsReconnect();
			cancelLiveUpdate();
			historyAbort?.abort();
			historyAbort = undefined;
			cancelTailSync();
			loadMoreAbort?.abort();
			loadMoreAbort = undefined;
			if (ws) {
				const socket = ws;
				ws = undefined;
				closeSocketQuietly(socket);
			}
			window.removeEventListener("resize", handleResize);
			window.removeEventListener("error", handler);
			document.removeEventListener("visibilitychange", handleVisibilityChange);
			if (resizeObserver) resizeObserver.disconnect();
			if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
			if (loadMoreTimer) clearTimeout(loadMoreTimer);
			if (crosshairRafId !== null) cancelAnimationFrame(crosshairRafId);
			if (wsPingInterval !== undefined) window.clearInterval(wsPingInterval);
			cancelAssetDrag();
			if (favoriteToastTimer !== undefined)
				window.clearTimeout(favoriteToastTimer);
			srChannelPrimitive?.clear();
			srAttached = false;
			srChannels = [];
			srStructureKey = "";
			if (chart) {
				try {
					chart.remove();
				} catch (e) {
					if (!(e instanceof Error && e.message === "Object is disposed")) {
						throw e;
					}
				}
				chart = undefined;
				candlestickSeries = undefined;
				volumeSeries = undefined;
				srChannelPrimitive = undefined;
			}
		};
	});

	// Track isLoadingMore for use in external lightweight-charts callbacks
	createEffect(
		() => isLoadingMore(),
		(loading) => {
			loadingMoreRef = loading;
		},
	);

	// --- Layout & Indicator Effect (Optimized) ---
	createEffect(
		() => indicators(),
		() => {
			syncAllIndicators();
		},
	);

	const favoriteRowStyle = (symbol: string) =>
		draggingAsset() === symbol
			? `transform: translate3d(0, ${dragOffsetY()}px, 0); will-change: transform; position: relative; z-index: 30; transition: none;`
			: undefined;

	const renderFavoriteAssetRow = (asset: AssetConfig) => (
		<div
			data-favorite-row
			data-favorite-symbol={asset.symbol}
			class={[
				"w-full px-2.5 py-2 text-[11px] font-bold hover:bg-white/5 flex items-center justify-between gap-2 transition-colors border-l-2",
				activeAsset().symbol === asset.symbol
					? "border-indigo-500 bg-white/5 text-white"
					: "border-transparent text-slate-400",
				draggingAsset() === asset.symbol
					? "opacity-80 bg-[#1b2130] shadow-lg"
					: "",
				dragOverAsset() === asset.symbol && draggingAsset() !== asset.symbol
					? "bg-indigo-500/10 ring-1 ring-inset ring-indigo-500/50"
					: "",
			]}
			style={favoriteRowStyle(asset.symbol)}
		>
			<button
				type="button"
				class="touch-none cursor-grab active:cursor-grabbing p-1 -m-1 text-slate-500 hover:text-slate-300 shrink-0"
				style="touch-action: none;"
				aria-label={`Drag ${asset.symbol} to reorder`}
				title="Drag to reorder"
				onPointerDown={(event) => beginAssetDrag(event, asset.symbol)}
			>
				<svg class="w-3 h-3.5" fill="currentColor" viewBox="0 0 16 16">
					<title>Drag to reorder</title>
					<circle cx="5" cy="3.5" r="1.15" />
					<circle cx="11" cy="3.5" r="1.15" />
					<circle cx="5" cy="8" r="1.15" />
					<circle cx="11" cy="8" r="1.15" />
					<circle cx="5" cy="12.5" r="1.15" />
					<circle cx="11" cy="12.5" r="1.15" />
				</svg>
			</button>
			<button
				type="button"
				class="flex items-center gap-1.5 min-w-0 flex-1 text-left py-0.5"
				onClick={() => selectAsset(asset)}
			>
				<span
					class={
						activeAsset().symbol === asset.symbol
							? "text-white"
							: "text-slate-200"
					}
				>
					{asset.symbol}
				</span>
				<span class="text-slate-500">/USDC</span>
			</button>
			<div class="flex items-center gap-0.5 shrink-0">
				<button
					type="button"
					aria-label="Pin to top"
					title="Pin to top"
					class="p-1 hover:bg-white/10 rounded transition-colors cursor-pointer text-slate-400 hover:text-amber-300"
					onClick={(event) => {
						event.stopPropagation();
						pinFavorite(asset.symbol);
					}}
				>
					<svg
						class="w-3.5 h-3.5"
						fill="none"
						viewBox="0 0 24 24"
						stroke="currentColor"
					>
						<title>Pin to top</title>
						<path
							stroke-linecap="round"
							stroke-linejoin="round"
							stroke-width="2"
							d="M5 4h14M12 20V9m0 0l-4 4m4-4l4 4"
						/>
					</svg>
				</button>
				<button
					type="button"
					aria-label="Remove from favorites"
					title="Remove from favorites"
					class="p-1 hover:bg-white/10 rounded transition-colors cursor-pointer"
					onClick={(event) => {
						event.stopPropagation();
						toggleFavorite(asset.symbol);
					}}
				>
					<svg
						class="w-3.5 h-3.5 text-amber-400"
						data-star-state="filled"
						fill="currentColor"
						viewBox="0 0 20 20"
					>
						<title>Remove from favorites</title>
						<path d={STAR_PATH} />
					</svg>
				</button>
			</div>
		</div>
	);

	const renderSpotPairRow = (asset: AssetConfig) => {
		const isFavorite = () => getFavoriteAssets().includes(asset.symbol);
		return (
			<div
				data-spot-row
				data-spot-symbol={asset.symbol}
				class={[
					"w-full px-3 py-2.5 text-[11px] font-bold hover:bg-white/5 flex items-center justify-between gap-2 transition-colors border-l-2",
					activeAsset().symbol === asset.symbol
						? "border-indigo-500 bg-white/5 text-white"
						: "border-transparent text-slate-400",
				]}
			>
				<button
					type="button"
					class="flex items-center gap-2 min-w-0 flex-1 text-left"
					onClick={() => selectAsset(asset)}
				>
					<span
						class={
							activeAsset().symbol === asset.symbol
								? "text-white"
								: "text-slate-200"
						}
					>
						{asset.symbol}
					</span>
					<span class="text-slate-500">/USDC</span>
				</button>
				<div class="flex items-center gap-1">
					<span class="font-mono text-[9px] opacity-40 shrink-0 uppercase">
						{asset.name}
					</span>
					<button
						type="button"
						aria-label={
							isFavorite() ? "Remove from favorites" : "Add to favorites"
						}
						title={isFavorite() ? "Remove from favorites" : "Add to favorites"}
						class="p-1 hover:bg-white/10 rounded transition-colors cursor-pointer"
						onClick={(event) => {
							event.stopPropagation();
							toggleFavorite(asset.symbol);
						}}
					>
						<svg
							class={[
								"w-3.5 h-3.5",
								isFavorite()
									? "text-amber-400"
									: "text-slate-600 hover:text-slate-400",
							]}
							data-star-state={isFavorite() ? "filled" : "outline"}
							fill={isFavorite() ? "currentColor" : "none"}
							stroke={isFavorite() ? "none" : "currentColor"}
							stroke-width={isFavorite() ? undefined : "1.5"}
							viewBox="0 0 20 20"
						>
							<title>
								{isFavorite() ? "Remove from favorites" : "Add to favorites"}
							</title>
							<path d={STAR_PATH} />
						</svg>
					</button>
				</div>
			</div>
		);
	};

	return (
		<div class="directive-card overflow-hidden">
			{/* ===== COMPACT LAYOUT (Bitget-style) =====
			    Both headers are always rendered and picked by the `sm` breakpoint, so
			    the first paint already matches the viewport. Swapping them from a JS
			    `innerWidth` signal re-laid-out the whole card after hydration (the
			    biggest mobile layout shift). */}
			<div class="relative z-50 bg-[#05051a] sm:hidden">
				{/* Row 1: Symbol + Price + Connection */}
				<div class="flex items-center justify-between px-4 pt-3 pb-2">
					<div class="flex flex-col">
						{/* Symbol selector */}
						<div class="relative">
							<button
								type="button"
								onClick={() => {
									if (showAssetMenu()) closeAssetMenu();
									else setShowAssetMenu(true);
								}}
								class="flex items-center gap-1.5 text-sm font-black text-white"
							>
								<span class="text-white">{activeAsset().symbol}</span>
								<span class="text-slate-500 font-bold">/ USDC</span>
								<IconChevronDown />
							</button>
							<Show when={showAssetMenu() && isCompact()}>
								<div
									class="fixed inset-0 z-40"
									onClick={closeAssetMenu}
									onKeyDown={(e) => {
										if (e.key === "Escape") closeAssetMenu();
									}}
									tabindex={-1}
									role="button"
								/>
								<div class="absolute left-0 top-full mt-1 w-64 bg-[#151921] border border-white/10 shadow-2xl z-50 overflow-hidden flex flex-col">
									<div class="p-2 border-b border-white/5 bg-white/2">
										<input
											type="text"
											placeholder="Search pair..."
											class="w-full bg-black/40 border border-white/10 rounded px-2 py-1.5 text-[10px] font-bold text-white placeholder:text-slate-600 focus:outline-none focus:border-indigo-500/50 transition-colors"
											value={assetSearchQuery()}
											onInput={(e) =>
												setAssetSearchQuery(e.currentTarget.value)
											}
											onClick={(e) => e.stopPropagation()}
											autofocus
										/>
									</div>
									<div class="max-h-80 overflow-y-auto overscroll-contain no-scrollbar py-1">
										<Show
											when={
												!assetSearchQuery() && favoriteAssetRows().length > 0
											}
										>
											<div class="px-3 py-1.5 text-[9px] font-bold text-amber-400 uppercase tracking-widest border-b border-white/5 mb-1 flex items-center gap-1">
												<svg
													class="w-3 h-3"
													fill="currentColor"
													viewBox="0 0 20 20"
												>
													<title>Favorites</title>
													<path d={STAR_PATH} />
												</svg>
												Favorites
											</div>
											<For each={favoriteAssetRows()}>
												{(asset) => renderFavoriteAssetRow(asset)}
											</For>
										</Show>
										<div class="px-3 py-1.5 text-[9px] font-bold text-slate-500 uppercase tracking-widest border-b border-white/5 mb-1">
											Spot Pairs
										</div>
										<For each={visibleAssets()}>
											{(asset) => renderSpotPairRow(asset)}
										</For>
									</div>
								</div>
							</Show>
						</div>
						{/* Large price: tabular figures keep every digit the same width, so a
						    tick can never reflow the row. */}
						<div class="text-[22px] font-mono font-black text-emerald-400 leading-tight mt-0.5 tabular-nums">
							{formatCryptoPrice(currentPrice(), "USD")}
						</div>
					</div>
					{/* Connection indicator */}
					<div class="flex items-center">
						{wsConnected() ? <IconPulse /> : <IconWifiOff />}
					</div>
				</div>

				{/* Row 2: Favorite intervals + dropdown with all intervals */}
				<div class="flex items-center gap-1.5 px-4 pb-2 overflow-x-auto no-scrollbar">
					<For each={sortedFavoriteIntervals()}>
						{(fav) => {
							const opt = intervals.find((i) => i.value === fav);
							return opt ? (
								<button
									type="button"
									data-favorite-interval={opt.value}
									class={[
										"px-3 py-1.5 text-[12px] font-bold rounded-md shrink-0 transition-colors",
										interval() === opt.value
											? "bg-indigo-600 text-white"
											: "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200",
									]}
									onClick={() => setInterval(opt.value)}
								>
									{opt.label}
								</button>
							) : null;
						}}
					</For>
					{/* Dropdown with all intervals. `ml-auto` pins it to the end of the
						    row so favourite buttons arriving after hydration grow into
						    free space instead of pushing it sideways (a layout shift). */}
					<div class="relative shrink-0 ml-auto" ref={compactIntervalRef}>
						<button
							type="button"
							class="flex items-center gap-1 px-3 py-1.5 text-[12px] font-bold rounded-md bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200 transition-colors"
							onClick={() => setShowIntervalDropdown(!showIntervalDropdown())}
						>
							<svg
								class="w-4 h-4"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
							>
								<title>More options</title>
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									stroke-width="2"
									d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
								/>
							</svg>
							<svg
								class="w-3 h-3"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
							>
								<title>Expand dropdown</title>
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									stroke-width="2"
									d="M19 9l-7 7-7-7"
								/>
							</svg>
						</button>
						<Show when={showIntervalDropdown() && isCompact()}>
							<div class="absolute top-full left-0 mt-1 z-50 bg-slate-800 border border-slate-700 rounded-md shadow-lg py-1 min-w-35">
								<For each={intervals}>
									{(opt) => (
										<div
											data-interval-option={opt.value}
											class="w-full flex items-center gap-2 px-3 py-2 text-[12px] text-slate-300 hover:bg-slate-700 transition-colors cursor-pointer"
											onClick={() => {
												setInterval(opt.value);
												setShowIntervalDropdown(false);
											}}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ") {
													setInterval(opt.value);
													setShowIntervalDropdown(false);
												}
											}}
											role="option"
											tabindex={0}
										>
											<button
												type="button"
												class="p-0.5"
												onClick={(e) => {
													e.stopPropagation();
													toggleFavoriteInterval(opt.value);
												}}
												onKeyDown={(e) => {
													if (e.key === "Enter" || e.key === " ") {
														e.preventDefault();
														e.stopPropagation();
														toggleFavoriteInterval(opt.value);
													}
												}}
												aria-label={
													favoriteIntervals().includes(opt.value)
														? "Remove from favorites"
														: "Add to favorites"
												}
											>
												<svg
													class={[
														"w-3 h-3",
														favoriteIntervals().includes(opt.value)
															? "text-yellow-400"
															: "text-slate-600",
													]}
													fill="currentColor"
													viewBox="0 0 20 20"
												>
													<title>
														{favoriteIntervals().includes(opt.value)
															? "Remove from favorites"
															: "Add to favorites"}
													</title>
													<path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
												</svg>
											</button>
											<span>{opt.label}</span>
										</div>
									)}
								</For>
							</div>
						</Show>
					</div>
				</div>

				{/* Row 3: SELECT INDICATORS button */}
				<div class="px-4 pb-2">
					<div class="relative">
						<button
							type="button"
							onClick={() => setShowIndicatorMenu(!showIndicatorMenu())}
							class="flex items-center gap-2 px-3 py-2 bg-white/5 rounded-md text-[11px] font-black text-slate-300 uppercase tracking-wider hover:bg-white/8 transition-colors w-full justify-center"
						>
							<svg
								class="w-3.5 h-3.5"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
							>
								<title>Indicators</title>
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									stroke-width="2"
									d="M7 12l3-3 3 3 4-4M8 21l4-4 4 4M3 4h18M4 4h16"
								/>
							</svg>
							Select Indicators
							<IconChevronDown />
						</button>
						<Show when={showIndicatorMenu() && isCompact()}>
							<div
								class="fixed inset-0 z-40"
								onClick={() => setShowIndicatorMenu(false)}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ")
										setShowIndicatorMenu(false);
								}}
								tabindex={-1}
								role="button"
							/>
							<div class="absolute left-0 right-0 top-full mt-1 bg-[#1a1e27] border border-white/10 shadow-2xl z-50 py-1 max-h-[50vh] overflow-y-auto no-scrollbar rounded-md">
								<For each={indicatorConfig}>
									{(ind) => (
										<button
											type="button"
											onClick={() =>
												setIndicators((prev) => ({
													...prev,
													[ind.key]: !prev[ind.key],
												}))
											}
											class={[
												"w-full text-left px-4 py-2.5 text-[11px] font-black uppercase tracking-widest transition-colors flex items-center gap-3 hover:bg-white/5",
												indicators()[ind.key]
													? ind.textColor
													: "text-slate-500",
											]}
										>
											<div
												class={[
													"w-2.5 h-2.5 rounded-sm shrink-0",
													ind.color,
													indicators()[ind.key] ? "opacity-100" : "opacity-20",
												]}
											/>
											<span class="grow">{ind.label}</span>
											<Show when={indicators()[ind.key]}>
												<svg
													class="w-3.5 h-3.5 text-indigo-400"
													fill="none"
													viewBox="0 0 24 24"
													stroke="currentColor"
												>
													<title>Active</title>
													<path
														stroke-linecap="round"
														stroke-linejoin="round"
														stroke-width="3"
														d="M5 13l4 4L19 7"
													/>
												</svg>
											</Show>
										</button>
									)}
								</For>
							</div>
						</Show>
					</div>
				</div>
			</div>

			{/* ===== WIDE LAYOUT ===== */}
			<div class="relative z-50 hidden flex-wrap items-center justify-between p-1 bg-[#151921] border-b border-white/5 sm:flex">
				<div class="flex items-center gap-px">
					{/* Symbol Info */}
					<div class="relative flex items-center gap-2 px-3 py-1.5 border-r border-white/5 mr-2">
						<button
							type="button"
							onClick={() => {
								if (showAssetMenu()) closeAssetMenu();
								else setShowAssetMenu(true);
							}}
							class="flex items-center gap-1.5 text-xs font-black text-white hover:text-indigo-400"
						>
							{activeAsset().symbol}/USDC <IconChevronDown />
						</button>
						<Show when={showAssetMenu() && !isCompact()}>
							<div
								class="fixed inset-0 z-40"
								onClick={closeAssetMenu}
								onKeyDown={(e) => {
									if (e.key === "Escape") closeAssetMenu();
								}}
								tabindex={-1}
								role="button"
							/>
							<div class="absolute left-0 top-full mt-1 w-64 bg-[#151921] border border-white/10 shadow-2xl z-50 overflow-hidden flex flex-col">
								<div class="p-2 border-b border-white/5 bg-white/2">
									<input
										type="text"
										placeholder="Search pair..."
										class="w-full bg-black/40 border border-white/10 rounded px-2 py-1.5 text-[10px] font-bold text-white placeholder:text-slate-600 focus:outline-none focus:border-indigo-500/50 transition-colors"
										value={assetSearchQuery()}
										onInput={(e) => setAssetSearchQuery(e.currentTarget.value)}
										onClick={(e) => e.stopPropagation()}
										autofocus
									/>
								</div>
								<div class="max-h-80 overflow-y-auto overscroll-contain no-scrollbar py-1">
									<Show
										when={!assetSearchQuery() && favoriteAssetRows().length > 0}
									>
										<div class="px-3 py-1.5 text-[9px] font-bold text-amber-400 uppercase tracking-widest border-b border-white/5 mb-1 flex items-center gap-1">
											<svg
												class="w-3 h-3"
												fill="currentColor"
												viewBox="0 0 20 20"
											>
												<title>Favorites</title>
												<path d={STAR_PATH} />
											</svg>
											Favorites
										</div>
										<For each={favoriteAssetRows()}>
											{(asset) => renderFavoriteAssetRow(asset)}
										</For>
									</Show>
									<div class="px-3 py-1.5 text-[9px] font-bold text-slate-500 uppercase tracking-widest border-b border-white/5 mb-1 flex items-center gap-1">
										<svg
											class="w-3 h-3"
											fill="none"
											viewBox="0 0 20 20"
											stroke="currentColor"
										>
											<title>Spot pairs</title>
											<path
												stroke-linecap="round"
												stroke-linejoin="round"
												stroke-width="2"
												d="M3.055 11H5a2 2 0 012 2v1a2 2 0 002 2 2 2 0 012 2v2.945M8 3.935V5.5A2.5 2.5 0 0010.5 8h.5a2 2 0 012 2 2 2 0 104 0 2 2 0 012-2h1.064M15 20.488V18a2 2 0 012-2h3.064M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
											/>
										</svg>
										Spot Pairs
									</div>
									<For each={visibleAssets()}>
										{(asset) => renderSpotPairRow(asset)}
									</For>
								</div>
							</div>
						</Show>
						<div class="text-[14px] font-mono font-bold text-emerald-500 ml-2 min-w-[6.5rem] tabular-nums">
							{formatCryptoPrice(currentPrice(), "USD")}
						</div>
					</div>

					{/* Time Intervals - favorites shown directly + dropdown */}
					<div class="flex items-center gap-1 mr-4">
						<For each={sortedFavoriteIntervals()}>
							{(fav) => {
								const opt = intervals.find((i) => i.value === fav);
								return opt ? (
									<button
										type="button"
										data-favorite-interval={opt.value}
										class={[
											"px-2 py-1 text-[11px] font-bold rounded-md transition-colors",
											interval() === opt.value
												? "bg-indigo-600 text-white"
												: "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200",
										]}
										onClick={() => setInterval(opt.value)}
									>
										{opt.label}
									</button>
								) : null;
							}}
						</For>
						{/* Dropdown with all intervals */}
						<div class="relative" ref={wideIntervalRef}>
							<button
								type="button"
								class="p-1 text-slate-500 hover:text-white"
								onClick={() => setShowIntervalDropdown(!showIntervalDropdown())}
							>
								<svg
									class="w-4 h-4"
									fill="none"
									viewBox="0 0 24 24"
									stroke="currentColor"
								>
									<title>More options</title>
									<path
										stroke-linecap="round"
										stroke-linejoin="round"
										stroke-width="2"
										d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
									/>
								</svg>
							</button>
							<Show when={showIntervalDropdown() && !isCompact()}>
								<div class="absolute top-full left-0 mt-1 z-50 bg-slate-800 border border-slate-700 rounded-md shadow-lg py-1 min-w-35">
									<For each={intervals}>
										{(opt) => (
											<div
												data-interval-option={opt.value}
												class="w-full flex items-center gap-2 px-3 py-2 text-[11px] text-slate-300 hover:bg-slate-700 transition-colors cursor-pointer"
												onClick={() => {
													setInterval(opt.value);
													setShowIntervalDropdown(false);
												}}
												onKeyDown={(e) => {
													if (e.key === "Enter" || e.key === " ") {
														setInterval(opt.value);
														setShowIntervalDropdown(false);
													}
												}}
												role="option"
												tabindex={0}
											>
												<button
													type="button"
													class="p-0.5"
													onClick={(e) => {
														e.stopPropagation();
														toggleFavoriteInterval(opt.value);
													}}
													onKeyDown={(e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.preventDefault();
															e.stopPropagation();
															toggleFavoriteInterval(opt.value);
														}
													}}
													aria-label={
														favoriteIntervals().includes(opt.value)
															? "Remove from favorites"
															: "Add to favorites"
													}
												>
													<svg
														class={[
															"w-3 h-3",
															favoriteIntervals().includes(opt.value)
																? "text-yellow-400"
																: "text-slate-600",
														]}
														fill="currentColor"
														viewBox="0 0 20 20"
													>
														<title>
															{favoriteIntervals().includes(opt.value)
																? "Remove from favorites"
																: "Add to favorites"}
														</title>
														<path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
													</svg>
												</button>
												<span>{opt.label}</span>
											</div>
										)}
									</For>
								</div>
							</Show>
						</div>
					</div>

					<div class="relative">
						<button
							type="button"
							onClick={() => setShowIndicatorMenu(!showIndicatorMenu())}
							class="p-1.5 text-slate-400 hover:text-white"
						>
							<svg
								class="w-4 h-4"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
							>
								<title>Indicators</title>
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									stroke-width="2"
									d="M7 12l3-3 3 3 4-4M8 21l4-4 4 4M3 4h18M4 4h16"
								/>
							</svg>
						</button>
						<Show when={showIndicatorMenu() && !isCompact()}>
							<div
								class="fixed inset-0 z-40"
								onClick={() => setShowIndicatorMenu(false)}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ")
										setShowIndicatorMenu(false);
								}}
								tabindex={-1}
								role="button"
							/>
							<div class="absolute left-0 top-full mt-1 w-56 bg-[#1a1e27] border border-white/10 shadow-2xl z-50 py-1 max-h-[70vh] overflow-y-auto no-scrollbar">
								<For each={indicatorConfig}>
									{(ind) => (
										<button
											type="button"
											onClick={() =>
												setIndicators((prev) => ({
													...prev,
													[ind.key]: !prev[ind.key],
												}))
											}
											class={[
												"w-full text-left px-3 py-2 text-[10px] font-black uppercase tracking-widest transition-colors flex items-center gap-3 hover:bg-white/5",
												indicators()[ind.key]
													? ind.textColor
													: "text-slate-500",
											]}
										>
											<div
												class={[
													"w-2 h-2 shrink-0",
													ind.color,
													indicators()[ind.key] ? "opacity-100" : "opacity-20",
												]}
											/>
											<span class="grow">{ind.label}</span>
											<Show when={indicators()[ind.key]}>
												<div class="w-1 h-1 bg-indigo-500 rounded-full" />
											</Show>
										</button>
									)}
								</For>
							</div>
						</Show>
					</div>
				</div>

				<div class="flex items-center gap-2">
					<div class="flex items-center gap-2 px-2 border-l border-white/5">
						<div class="flex items-center">
							{wsConnected() ? <IconPulse /> : <IconWifiOff />}
						</div>
					</div>
				</div>
			</div>

			<div class="chart-viewport relative w-full group cursor-crosshair touch-action-none bg-[#0b0e14]">
				{/* Chart Canvas container stays mounted across interval/asset switches */}
				<div ref={chartContainer} class="w-full h-full opacity-90" />

				{/* Async history boundary: handles initial load overlay & in-flight indicator */}
				<Errored
					fallback={(err, reset) => (
						<div class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#0b0e14]/90">
							<div class="badge-directive text-rose-500 border-rose-500/50 px-4 py-3 bg-rose-500/5">
								Critical Failure: {String(err())}
							</div>
							<button
								type="button"
								onClick={() => {
									reset();
									retryCurrentError();
								}}
								class="px-3 py-1.5 text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white rounded-md"
							>
								Retry
							</button>
						</div>
					)}
				>
					<Show when={historyLoading() && historyState() === null}>
						<div class="absolute inset-0 z-20 flex items-center justify-center bg-[#0b0e14]/80 backdrop-blur-sm">
							<div class="flex flex-col items-center gap-4">
								<div class="w-10 h-10 border-2 border-white/5 border-t-indigo-500 animate-spin" />
								<span class="text-[9px] font-bold text-indigo-500 uppercase tracking-[0.4em] animate-pulse">
									Reconstructing Market State
								</span>
							</div>
						</div>
					</Show>
					<HistoryBridge />
				</Errored>

				<Show when={error()}>
					{(message) => (
						<div
							role="alert"
							data-testid="chart-history-error"
							class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#0b0e14]/90"
						>
							<div class="badge-directive text-rose-500 border-rose-500/50 px-4 py-3 bg-rose-500/5">
								Critical Failure: {message()}
							</div>
							<button
								type="button"
								onClick={retryCurrentError}
								class="px-3 py-1.5 text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white rounded-md"
							>
								Retry
							</button>
						</div>
					)}
				</Show>

				{/* Bitget-style Legend Overlay */}
				<div class="absolute top-1 left-2 z-30 pointer-events-none flex flex-col gap-0.5 select-none overflow-hidden max-w-[calc(100%-20px)]">
					<Show when={legendData()}>
						{(t) => (
							<>
								<div class="text-[10px] font-bold leading-relaxed tabular-nums sm:hidden">
									<div class="text-slate-300">
										{activeAsset().symbol}/USDC perpetual last price ·
										Hyperliquid · {interval().toUpperCase()}
									</div>
									{(() => {
										const data = legendData();
										const hasHoverData =
											data?.closeRaw !== undefined && data?.closeRaw !== 0;
										const closePrice = hasHoverData
											? (data?.closeRaw ?? 0)
											: (data?.closeRaw ?? data?.openRaw ?? 0);
										const openVal = data?.openRaw ?? 0;
										const liveChange = closePrice - openVal;
										const liveChangePct =
											openVal > 0 ? (liveChange / openVal) * 100 : 0;
										const liveColor =
											liveChange >= 0 ? "text-emerald-500" : "text-rose-500";
										const closePriceStr = formatCryptoPrice(closePrice, "USD");
										const liveChangeStr = `${liveChange >= 0 ? "+" : ""}${formatCryptoPrice(liveChange, "USD")}`;
										const liveChangePctStr = `${liveChangePct >= 0 ? "+" : ""}${liveChangePct.toFixed(2)}%`;
										return (
											<div class="flex items-center gap-1">
												<span class={liveColor}>{closePriceStr}</span>
												<span class={liveColor}>{liveChangeStr}</span>
												<span class={liveColor}>({liveChangePctStr})</span>
											</div>
										);
									})()}
								</div>
								<div class="bg-black/20 p-1.5 py-1 rounded w-fit hidden flex-wrap items-center gap-x-2 text-[11px] leading-tight font-bold whitespace-nowrap tabular-nums sm:flex">
									<span class="text-slate-200">
										{activeAsset().symbol}/USDC · {interval().toUpperCase()} ·
										Hyperliquid
									</span>
									{(() => {
										const data = legendData();
										const hasHoverData =
											data?.closeRaw !== undefined && data?.closeRaw !== 0;
										const closePrice = hasHoverData
											? (data?.closeRaw ?? 0)
											: (data?.closeRaw ?? data?.openRaw ?? 0);
										const openVal = data?.openRaw ?? 0;
										const liveChange = closePrice - openVal;
										const liveChangePct =
											openVal > 0 ? (liveChange / openVal) * 100 : 0;
										const liveColor =
											liveChange >= 0 ? "text-emerald-500" : "text-rose-500";
										const closePriceStr = formatCryptoPrice(closePrice, "USD");
										const liveChangeStr = `${liveChange >= 0 ? "+" : ""}${formatCryptoPrice(liveChange, "USD")}`;
										const liveChangePctStr = `${liveChangePct >= 0 ? "+" : ""}${liveChangePct.toFixed(2)}%`;
										return (
											<div class="flex items-center gap-1.5 ml-1 scale-90 origin-left">
												<span class="text-slate-500 font-medium">O</span>
												<span class={t().changeColor}>{t().open}</span>
												<span class="text-slate-500 font-medium ml-1">H</span>
												<span class={t().changeColor}>{t().high}</span>
												<span class="text-slate-500 font-medium ml-1">L</span>
												<span class={t().changeColor}>{t().low}</span>
												<span class="text-slate-500 font-medium ml-1">C</span>
												<span class={liveColor}>{closePriceStr}</span>
												<span class={[liveColor, "ml-1"]}>{liveChangeStr}</span>
												<span class={liveColor}>({liveChangePctStr})</span>
											</div>
										);
									})()}
								</div>

								<Show when={indicators().srChannel}>
									<div class="bg-black/20 p-1.5 rounded w-fit flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] leading-none font-bold tabular-nums">
										<span class="text-sky-400">SR Channel</span>
										<span class="flex items-center gap-1 text-slate-300">
											<span class="h-2 w-2 rounded-sm border border-rose-400/70 bg-rose-500/30" />
											Resistance
										</span>
										<span class="flex items-center gap-1 text-slate-300">
											<span class="h-2 w-2 rounded-sm border border-green-400/70 bg-green-500/30" />
											Support
										</span>
										<span class="flex items-center gap-1 text-slate-300">
											<span class="h-2 w-2 rounded-sm border border-slate-400/70 bg-slate-400/30" />
											Inside
										</span>
									</div>
								</Show>
							</>
						)}
					</Show>
				</div>
			</div>

			<Show when={favoriteToast()}>
				{(message) => (
					<div
						role="alert"
						data-testid="favorite-save-error"
						class="fixed bottom-4 left-1/2 -translate-x-1/2 z-[100] max-w-[90vw] rounded-md border border-rose-500/40 bg-[#1a1016]/95 px-3 py-2 text-[11px] font-bold text-rose-200 shadow-2xl"
					>
						{message()}
					</div>
				)}
			</Show>
		</div>
	);
}
