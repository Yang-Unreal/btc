// Simple in-memory cache with TTL for API responses
interface CacheEntry {
	data: unknown;
	timestamp: number;
	ttl: number;
}

class SimpleCache {
	private cache = new Map<string, CacheEntry>();

	set<T>(key: string, data: T, ttlMs: number = 60000): void {
		this.cache.set(key, {
			data,
			timestamp: Date.now(),
			ttl: ttlMs,
		});
	}

	get<T>(key: string): T | null {
		const entry = this.cache.get(key);
		if (!entry) return null;

		if (Date.now() - entry.timestamp > entry.ttl) {
			// Do not delete immediately to allow stale retrieval
			// this.cache.delete(key);
			return null;
		}

		return entry.data as T;
	}

	getStaleWithAge<T>(
		key: string,
		maxAgeMs?: number,
	): { data: T; ageMs: number } | null {
		const entry = this.cache.get(key);
		if (!entry) return null;
		const ageMs = Date.now() - entry.timestamp;
		if (maxAgeMs !== undefined && ageMs > maxAgeMs) return null;
		return { data: entry.data as T, ageMs };
	}

	getStale<T>(key: string, maxAgeMs?: number): T | null {
		return this.getStaleWithAge<T>(key, maxAgeMs)?.data ?? null;
	}

	clear(): void {
		this.cache.clear();
	}

	size(): number {
		return this.cache.size;
	}
}

// Global cache instance
export const apiCache = new SimpleCache();

// Cache durations for different endpoints
export const CACHE_DURATIONS = {
	// Market data changes frequently, cache for 30 seconds
	MARKET_DATA: 30 * 1000,
	// Price data, cache for 10 seconds
	PRICE_DATA: 10 * 1000,
	// Historical pagination pages (closed candles), cache for 5 minutes
	HISTORICAL_DATA: 5 * 60 * 1000,
	// Latest window includes the in-progress candle: keep the server cache
	// short so a pre-close snapshot never sticks for minutes.
	HISTORICAL_LIVE_DATA: 12 * 1000,
} as const;
