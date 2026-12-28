// Bounded in-memory LRU cache with TTL, stale retention, and in-flight coalescing.
interface CacheEntry {
	data: unknown;
	timestamp: number;
	ttl: number;
	maxStaleMs: number;
}

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_STALE_MS = 30 * 60 * 1000;

class SimpleCache {
	private cache = new Map<string, CacheEntry>();
	private inFlight = new Map<string, Promise<unknown>>();
	private readonly maxEntries: number;

	constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
		this.maxEntries = Math.max(1, maxEntries);
	}

	set<T>(
		key: string,
		data: T,
		ttlMs = 60_000,
		maxStaleMs = Math.max(ttlMs, DEFAULT_MAX_STALE_MS),
	): void {
		const now = Date.now();
		// Re-insert so the most recently written key sits at the end (LRU).
		if (this.cache.has(key)) {
			this.cache.delete(key);
		}
		this.cache.set(key, {
			data,
			timestamp: now,
			ttl: Math.max(0, ttlMs),
			maxStaleMs: Math.max(0, ttlMs, maxStaleMs),
		});
		this.prune(now);
	}

	get<T>(key: string): T | null {
		const entry = this.cache.get(key);
		if (!entry) return null;

		const ageMs = Date.now() - entry.timestamp;
		if (ageMs > entry.ttl) {
			if (ageMs > entry.maxStaleMs) {
				this.cache.delete(key);
			}
			return null;
		}

		// Touch key to mark it as recently used.
		this.cache.delete(key);
		this.cache.set(key, entry);
		return entry.data as T;
	}

	getStaleWithAge<T>(
		key: string,
		maxAgeMs?: number,
	): { data: T; ageMs: number } | null {
		const entry = this.cache.get(key);
		if (!entry) return null;

		const ageMs = Date.now() - entry.timestamp;
		const limit = maxAgeMs ?? entry.maxStaleMs;
		if (ageMs > limit) {
			if (ageMs > entry.maxStaleMs) {
				this.cache.delete(key);
			}
			return null;
		}

		return { data: entry.data as T, ageMs };
	}

	getStale<T>(key: string, maxAgeMs?: number): T | null {
		return this.getStaleWithAge<T>(key, maxAgeMs)?.data ?? null;
	}

	/**
	 * Coalesce concurrent async work for the same key into a single in-flight promise.
	 * Rejected promises are never cached and always clean up in `finally`.
	 */
	coalesce<T>(key: string, factory: () => Promise<T>): Promise<T> {
		const existing = this.inFlight.get(key) as Promise<T> | undefined;
		if (existing) return existing;

		let promise: Promise<T>;
		try {
			promise = Promise.resolve(factory());
		} catch (error) {
			return Promise.reject(error);
		}

		const tracked = promise.finally(() => {
			if (this.inFlight.get(key) === tracked) {
				this.inFlight.delete(key);
			}
		});
		this.inFlight.set(key, tracked);
		return tracked;
	}

	delete(key: string): boolean {
		return this.cache.delete(key);
	}

	clear(): void {
		this.cache.clear();
		this.inFlight.clear();
	}

	size(): number {
		return this.cache.size;
	}

	private prune(now: number): void {
		if (this.cache.size <= this.maxEntries) return;

		// Pass 1: drop entries past their stale retention window.
		for (const [key, entry] of this.cache) {
			if (now - entry.timestamp > entry.maxStaleMs) {
				this.cache.delete(key);
			}
		}

		// Pass 2: if still over capacity, evict least-recently-used entries.
		if (this.cache.size > this.maxEntries) {
			const overflow = this.cache.size - this.maxEntries;
			let removed = 0;
			for (const key of this.cache.keys()) {
				this.cache.delete(key);
				removed++;
				if (removed >= overflow) break;
			}
		}
	}
}

const GLOBAL_CACHE_KEY = "__btc_terminal_api_cache__";
const globalStore = globalThis as typeof globalThis & {
	[GLOBAL_CACHE_KEY]?: SimpleCache;
};

const existingCache = globalStore[GLOBAL_CACHE_KEY];
const cacheInstance = existingCache ?? new SimpleCache();
if (!existingCache) {
	globalStore[GLOBAL_CACHE_KEY] = cacheInstance;
}

// Share one cache instance across Nitro/Vite server chunks.
export const apiCache: SimpleCache = cacheInstance;

// Cache durations for different endpoints (all values in milliseconds).
export const CACHE_DURATIONS = {
	// Market data changes frequently, cache for 30 seconds
	MARKET_DATA: 30 * 1000,
	// Price data, cache for 10 seconds
	PRICE_DATA: 10 * 1000,
	// Derivatives snapshot, cache for 60 seconds
	DERIVATIVES: 60 * 1000,
	// On-chain slow stats (MVRV trend), cache for 6 hours
	ONCHAIN_SLOW: 6 * 60 * 60 * 1000,
	// On-chain live price feed (CoinGecko rate limit protection), cache for 60 seconds
	ONCHAIN_LIVE: 60 * 1000,
	// Historical pagination pages (closed candles), cache for 5 minutes
	HISTORICAL_DATA: 5 * 60 * 1000,
	// Latest window includes the in-progress candle: keep the server cache
	// short so a pre-close snapshot never sticks for minutes.
	HISTORICAL_LIVE_DATA: 12 * 1000,
} as const;
