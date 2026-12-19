/**
 * Client-side settings access with a single shared request.
 *
 * The trade/home shells and the nav bar all need `/api/settings` during boot.
 * Without a shared cache each caller opened its own request (~2x per page
 * load, each one a remote DB round trip), and the chart could not know the
 * saved interval until that second request landed, so it fetched history once
 * with the default interval and again with the real one.
 *
 * Everything module-level here is **client-only**: `getSettings` short-circuits
 * to a plain fetch when there is no `window`, so the SSR process never shares a
 * cache (or an in-flight promise) between requests or users.
 */
export interface SettingsSnapshot {
	interval?: string;
	favoriteIntervals?: string[];
	favoriteAssets?: string[] | null;
	indicators?: Record<string, boolean> | null;
	indicatorHeights?: Record<string, number> | null;
	accountBalance?: string;
	leverage?: string;
	activeAsset?: string;
}

const SNAPSHOT_KEY = "btc_settings_snapshot_v1";
const SETTINGS_TTL_MS = 30_000;
const SETTINGS_TIMEOUT_MS = 15_000;

const canUseBrowserCache = () =>
	typeof window !== "undefined" && typeof document !== "undefined";

const readStorage = (): SettingsSnapshot | null => {
	try {
		const raw = window.localStorage.getItem(SNAPSHOT_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as SettingsSnapshot;
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
};

/**
 * Last known settings, readable synchronously before the first render. The
 * home chart is `clientOnly`, so seeding from here cannot desync hydration -
 * and it lets the very first `/api/history` request use the saved interval.
 */
export function readSettingsSnapshot(): SettingsSnapshot | null {
	if (!canUseBrowserCache()) return null;
	const stored = readStorage();
	// A snapshot older than the TTL still describes what the user last saw; it
	// is only used to seed the first paint, the live fetch still reconciles.
	return stored;
}

/** Merge a patch into the persisted snapshot (used after load and after save). */
export function writeSettingsSnapshot(patch: Partial<SettingsSnapshot>): void {
	if (!canUseBrowserCache()) return;
	try {
		const merged = { ...(readStorage() ?? {}), ...patch };
		window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(merged));
	} catch {
		// storage full or disabled - the network cache still works
	}
}

let cached: { value: SettingsSnapshot; at: number } | null = null;
let inFlight: Promise<SettingsSnapshot> | null = null;

const requestSettings = async (): Promise<SettingsSnapshot> => {
	// Bound the wait: the chart holds its first history request until settings
	// settle, so a hung endpoint must not leave the page waiting forever - a
	// timeout rejects and the callers fall back to their defaults.
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SETTINGS_TIMEOUT_MS);
	try {
		const res = await fetch("/api/settings", { signal: controller.signal });
		if (!res.ok)
			throw new Error(`settings request failed (HTTP ${res.status})`);
		return (await res.json()) as SettingsSnapshot;
	} finally {
		clearTimeout(timer);
	}
};

/**
 * Deduplicated `/api/settings` GET.
 *
 * - concurrent callers share one request
 * - a result younger than {@link SETTINGS_TTL_MS} is served from memory
 * - `force` bypasses both (used after an explicit save on another surface)
 * - on the server every call is a fresh request: no cross-request state
 */
export async function getSettings(
	options: { force?: boolean } = {},
): Promise<SettingsSnapshot> {
	if (!canUseBrowserCache()) return requestSettings();

	if (!options.force) {
		if (cached && Date.now() - cached.at < SETTINGS_TTL_MS) return cached.value;
		if (inFlight) return inFlight;
	}

	const request = requestSettings()
		.then((value) => {
			cached = { value, at: Date.now() };
			writeSettingsSnapshot(value);
			return value;
		})
		.finally(() => {
			if (inFlight === request) inFlight = null;
		});

	inFlight = request;
	return request;
}

/** Remember settings we just saved so follow-up reads stay fresh. */
export function primeSettings(patch: Partial<SettingsSnapshot>): void {
	if (!canUseBrowserCache()) return;
	const value = { ...(cached?.value ?? readStorage() ?? {}), ...patch };
	cached = { value, at: Date.now() };
	writeSettingsSnapshot(patch);
}

export function invalidateSettings(): void {
	if (!canUseBrowserCache()) return;
	cached = null;
	inFlight = null;
}
