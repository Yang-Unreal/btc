import type { APIHandler } from "filesystem-routing/api";
import { apiCache, CACHE_DURATIONS } from "../../lib/cache";
import { HL_INTERVAL_MAP } from "../../lib/constants";
import type { Interval } from "../../lib/types";

const HL_API = "https://api.hyperliquid.xyz/info";
const UPSTREAM_TIMEOUT_MS = 8_000;
const UPSTREAM_RETRY_DELAY_MS = 300;
const UPSTREAM_MAX_ATTEMPTS = 2;
// A stale fallback is only useful while it is still close to the live edge.
const LIVE_HISTORY_STALE_MAX_AGE_MS = 2 * 60 * 1000;
// Closed pagination pages are immutable, but still bound how long an upstream
// outage may keep serving them.
const PAGINATION_HISTORY_STALE_MAX_AGE_MS = 30 * 60 * 1000;
const PAGINATION_BARS = 1000;
const TAIL_MAX_COUNT = 500;
const SYMBOL_PATTERN = /^[A-Za-z0-9:_-]{1,24}$/;
const DIGITS_PATTERN = /^\d+$/;

const FRESH_HEADERS = {
	"Cache-Control": "no-store",
	"X-History-Stale": "0",
};
const STALE_HEADERS = {
	"Cache-Control": "no-store",
	"X-History-Stale": "1",
};

const jsonResponse = (
	data: unknown,
	status = 200,
	headers: Record<string, string> = FRESH_HEADERS,
) => Response.json(data, { status, headers });

class UpstreamHistoryError extends Error {
	readonly retryable: boolean;
	readonly upstreamStatus?: number;

	constructor(
		message: string,
		options: { retryable: boolean; upstreamStatus?: number },
	) {
		super(message);
		this.name = "UpstreamHistoryError";
		this.retryable = options.retryable;
		this.upstreamStatus = options.upstreamStatus;
	}
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

// Hyperliquid candle object
interface HLCandle {
	t: number; // open time (ms)
	T: number; // close time (ms)
	s: string; // symbol
	i: string; // interval
	o: string; // open
	c: string; // close
	h: string; // high
	l: string; // low
	v: string; // volume (base)
	n: number; // number of trades
}

function mapHLCandle(c: HLCandle): number[] {
	return [
		Math.floor(c.t / 1000), // convert ms → seconds (UTC timestamp)
		Number.parseFloat(c.o),
		Number.parseFloat(c.h),
		Number.parseFloat(c.l),
		Number.parseFloat(c.c),
		Number.parseFloat(c.v),
	];
}

function aggregateToWeekly(dailyCandles: number[][]): number[][] {
	if (dailyCandles.length === 0) return [];
	const weekly: number[][] = [];
	let currentWeek: number[] | null = null;
	let currentWeekMondayTs = 0;

	for (const day of dailyCandles) {
		const dayTs = day[0] * 1000;
		const date = new Date(dayTs);
		const dayOfWeek = date.getUTCDay(); // 0=Sun, 1=Mon
		const diff = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
		const mondayTs = dayTs - diff * 86_400_000;

		if (!currentWeek || mondayTs !== currentWeekMondayTs) {
			if (currentWeek) weekly.push(currentWeek);
			currentWeekMondayTs = mondayTs;
			currentWeek = [...day];
			currentWeek[0] = mondayTs / 1000;
		} else {
			currentWeek[2] = Math.max(currentWeek[2], day[2]); // High
			currentWeek[3] = Math.min(currentWeek[3], day[3]); // Low
			currentWeek[4] = day[4]; // Close
			currentWeek[5] += day[5]; // Volume
		}
	}
	if (currentWeek) weekly.push(currentWeek);
	return weekly;
}

function aggregateToMonthly(dailyCandles: number[][]): number[][] {
	if (dailyCandles.length === 0) return [];
	const monthly: number[][] = [];
	let currentMonth: number[] | null = null;
	let currentMonthStr = "";

	for (const day of dailyCandles) {
		const date = new Date(day[0] * 1000);
		const monthStr = `${date.getUTCFullYear()}-${date.getUTCMonth()}`;

		if (!currentMonth || monthStr !== currentMonthStr) {
			if (currentMonth) monthly.push(currentMonth);
			currentMonthStr = monthStr;
			currentMonth = [...day];
			const firstOfMonth = new Date(
				Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
			);
			currentMonth[0] = firstOfMonth.getTime() / 1000;
		} else {
			currentMonth[2] = Math.max(currentMonth[2], day[2]);
			currentMonth[3] = Math.min(currentMonth[3], day[3]);
			currentMonth[4] = day[4];
			currentMonth[5] += day[5];
		}
	}
	if (currentMonth) monthly.push(currentMonth);
	return monthly;
}

/**
 * Fetch candles from Hyperliquid.
 * startTime and endTime are in milliseconds.
 * Returns data sorted ascending by time (seconds).
 */
async function fetchHLCandles(
	coin: string,
	hlInterval: string,
	startTimeMs: number,
	endTimeMs: number,
): Promise<number[][]> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
	try {
		const response = await fetch(HL_API, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				type: "candleSnapshot",
				req: {
					coin,
					interval: hlInterval,
					startTime: startTimeMs,
					endTime: endTimeMs,
				},
			}),
			signal: controller.signal,
		});

		if (!response.ok) {
			throw new UpstreamHistoryError(
				response.status === 429
					? "Market data provider rate limited the request"
					: `Market data provider request failed (HTTP ${response.status})`,
				{
					retryable: response.status === 429 || response.status >= 500,
					upstreamStatus: response.status,
				},
			);
		}

		let data: unknown;
		try {
			data = await response.json();
		} catch {
			throw new UpstreamHistoryError(
				"Market data provider returned invalid JSON",
				{ retryable: true },
			);
		}
		if (!Array.isArray(data)) {
			throw new UpstreamHistoryError(
				"Market data provider returned an unexpected payload",
				{ retryable: true },
			);
		}

		const seen = new Set<number>();
		const mapped: number[][] = [];
		for (const item of data) {
			if (!item || typeof item !== "object") continue;
			const row = mapHLCandle(item as HLCandle);
			if (!row.every((value) => Number.isFinite(value))) continue;
			if (seen.has(row[0])) continue;
			seen.add(row[0]);
			mapped.push(row);
		}
		mapped.sort((a, b) => a[0] - b[0]);
		return mapped;
	} catch (error) {
		if (controller.signal.aborted) {
			throw new UpstreamHistoryError("Market data provider request timed out", {
				retryable: true,
			});
		}
		if (error instanceof UpstreamHistoryError) throw error;
		throw new UpstreamHistoryError(
			error instanceof Error
				? `Market data provider request failed: ${error.message}`
				: "Market data provider request failed",
			{ retryable: true },
		);
	} finally {
		clearTimeout(timeout);
	}
}

/**
 * Upstream candle fetch with a single short-backoff retry for transient
 * failures (429, 5xx, timeouts, network errors, malformed payloads). For
 * initial loads an empty array is also retried and then rejected so it never
 * gets cached as a valid 5-minute `200 []` response.
 */
async function fetchHLCandlesWithRetry(
	coin: string,
	hlInterval: string,
	startTimeMs: number,
	endTimeMs: number,
	requireData: boolean,
): Promise<number[][]> {
	let lastError: unknown;
	for (let attempt = 0; attempt < UPSTREAM_MAX_ATTEMPTS; attempt++) {
		try {
			const rows = await fetchHLCandles(
				coin,
				hlInterval,
				startTimeMs,
				endTimeMs,
			);
			if (requireData && rows.length === 0) {
				lastError = new UpstreamHistoryError(
					"No market data returned by provider",
					{ retryable: true },
				);
			} else {
				return rows;
			}
		} catch (error) {
			lastError = error;
			if (error instanceof UpstreamHistoryError && !error.retryable) {
				break;
			}
		}
		if (attempt < UPSTREAM_MAX_ATTEMPTS - 1) {
			await sleep(UPSTREAM_RETRY_DELAY_MS);
		}
	}
	throw lastError instanceof Error
		? lastError
		: new UpstreamHistoryError("Market data request failed", {
				retryable: true,
			});
}

export const GET: APIHandler = async ({ request }) => {
	const url = new URL(request.url);
	const rawInterval = url.searchParams.get("interval") ?? "1h";
	const interval: Interval = Object.hasOwn(HL_INTERVAL_MAP, rawInterval)
		? (rawInterval as Interval)
		: "1h";

	const symbol = (url.searchParams.get("symbol") ?? "BTC").trim();
	if (!SYMBOL_PATTERN.test(symbol)) {
		return jsonResponse({ error: "Invalid 'symbol' parameter" }, 400, {
			"Cache-Control": "no-store",
		});
	}

	const rawTo = url.searchParams.get("to")?.trim() ?? "";
	let endTimeMs: number | null = null;
	if (rawTo.length > 0) {
		if (!DIGITS_PATTERN.test(rawTo)) {
			return jsonResponse({ error: "Invalid 'to' parameter" }, 400, {
				"Cache-Control": "no-store",
			});
		}
		const parsedTo = Number(rawTo);
		if (!Number.isSafeInteger(parsedTo) || parsedTo <= 0) {
			return jsonResponse({ error: "Invalid 'to' parameter" }, 400, {
				"Cache-Control": "no-store",
			});
		}
		endTimeMs = parsedTo;
	}

	const rawTail = url.searchParams.get("tail")?.trim() ?? "";
	const requestedTail = DIGITS_PATTERN.test(rawTail)
		? Math.min(TAIL_MAX_COUNT, Math.max(1, Number.parseInt(rawTail, 10)))
		: 0;

	const hlIntervalMapping = HL_INTERVAL_MAP[interval];
	const useAggregation = interval === "1w" || interval === "1M";
	const hlInterval = useAggregation ? "1d" : hlIntervalMapping;

	const isPaginationRequest = endTimeMs !== null;
	const tailCount = isPaginationRequest ? 0 : requestedTail;
	const windowKey = isPaginationRequest
		? String(endTimeMs)
		: tailCount > 0
			? `tail_${tailCount}`
			: "latest";

	// Currency is intentionally omitted because Hyperliquid candles are USD-denominated.
	const cacheKey = `history_hl_${symbol}_${interval}_${windowKey}`;
	const cacheTtlMs = isPaginationRequest
		? CACHE_DURATIONS.HISTORICAL_DATA
		: CACHE_DURATIONS.HISTORICAL_LIVE_DATA;
	const staleMaxAgeMs = isPaginationRequest
		? PAGINATION_HISTORY_STALE_MAX_AGE_MS
		: LIVE_HISTORY_STALE_MAX_AGE_MS;

	const cachedData = apiCache.get<number[][]>(cacheKey);
	if (Array.isArray(cachedData) && cachedData.length > 0) {
		return jsonResponse(cachedData);
	}

	try {
		const freshData = await apiCache.coalesce<number[][]>(
			cacheKey,
			async () => {
				if (endTimeMs !== null) {
					// Pagination mode: fetch one page (~1000 candles) ending at endTimeMs.
					const intervalMs = intervalToMs(hlInterval);
					const startTimeMs = Math.max(
						0,
						endTimeMs - intervalMs * PAGINATION_BARS,
					);

					const pageData = await fetchHLCandlesWithRetry(
						symbol,
						hlInterval,
						startTimeMs,
						endTimeMs,
						false,
					);
					// Exclude the candle at exactly endTime (boundary from the previous fetch).
					let filtered = pageData.filter(
						(d) => d[0] < Math.floor(endTimeMs / 1000),
					);

					if (interval === "1w") {
						filtered = aggregateToWeekly(filtered);
					} else if (interval === "1M") {
						filtered = aggregateToMonthly(filtered);
					}

					// An empty page is a valid end-of-history answer, but must never
					// poison the cache (and failed fetches above throw before here).
					if (filtered.length > 0) {
						apiCache.set(cacheKey, filtered, cacheTtlMs, staleMaxAgeMs);
					}
					return filtered;
				}

				if (tailCount > 0) {
					// Lightweight tail refresh for WS reconnect/gap recovery: only fetch
					// the recent window instead of the full ~3000-candle history.
					const now = Date.now();
					const intervalMs = intervalToMs(hlInterval);
					const baseMultiplier =
						interval === "1w" ? 7 : interval === "1M" ? 31 : 1;
					const baseCount = Math.min(
						3000,
						tailCount * baseMultiplier + baseMultiplier + 1,
					);
					const startTimeMs = Math.max(0, now - intervalMs * baseCount);
					let tailData = await fetchHLCandlesWithRetry(
						symbol,
						hlInterval,
						startTimeMs,
						now,
						true,
					);
					if (interval === "1w") {
						tailData = aggregateToWeekly(tailData);
					} else if (interval === "1M") {
						tailData = aggregateToMonthly(tailData);
					}
					if (tailData.length > tailCount) {
						tailData = tailData.slice(-tailCount);
					}
					if (tailData.length === 0) {
						throw new UpstreamHistoryError(
							`No market data available for ${symbol}`,
							{ retryable: true },
						);
					}
					apiCache.set(cacheKey, tailData, cacheTtlMs, staleMaxAgeMs);
					return tailData;
				}

				// Initial load: fetch ~3000 candles ending now.
				const now = Date.now();
				const intervalMs = intervalToMs(hlInterval);
				const startTimeMs = Math.max(0, now - intervalMs * 3000);

				const mappedData = await fetchHLCandlesWithRetry(
					symbol,
					hlInterval,
					startTimeMs,
					now,
					true,
				);

				// If fewer than 2000, try to supplement with older data.
				let finalData = mappedData;
				if (finalData.length > 0 && finalData.length < 2000) {
					const earliestMs = finalData[0][0] * 1000;
					const needed = 3000 - finalData.length;
					const pagesNeeded = Math.ceil(needed / PAGINATION_BARS);

					const olderPages: number[][][] = [];
					let cursor = earliestMs;

					for (let page = 0; page < pagesNeeded; page++) {
						const pageStartMs = Math.max(
							0,
							cursor - intervalMs * PAGINATION_BARS,
						);
						let pageData: number[][];
						try {
							pageData = await fetchHLCandlesWithRetry(
								symbol,
								hlInterval,
								pageStartMs,
								cursor,
								false,
							);
						} catch {
							// Older-page supplementation is best effort: keep the fresh
							// page instead of failing the whole chart load.
							break;
						}
						if (pageData.length === 0) break;
						olderPages.push(pageData);
						cursor = pageData[0][0] * 1000;
						if (pageData.length < 100) break;
					}

					if (olderPages.length > 0) {
						// Insert older pages first, then overwrite with fresher finalData so
						// overlapping boundary timestamps always keep the newest candle values.
						const byTime = new Map<number, number[]>();
						for (let i = olderPages.length - 1; i >= 0; i--) {
							for (const row of olderPages[i]) {
								byTime.set(row[0], row);
							}
						}
						for (const row of finalData) {
							byTime.set(row[0], row);
						}
						finalData = Array.from(byTime.values()).sort((a, b) => a[0] - b[0]);
					}
				}

				if (interval === "1w") {
					finalData = aggregateToWeekly(finalData);
				} else if (interval === "1M") {
					finalData = aggregateToMonthly(finalData);
				}

				if (finalData.length === 0) {
					throw new UpstreamHistoryError(
						`No market data available for ${symbol}`,
						{ retryable: true },
					);
				}

				apiCache.set(cacheKey, finalData, cacheTtlMs, staleMaxAgeMs);
				return finalData;
			},
		);

		return jsonResponse(freshData);
	} catch (error) {
		console.error("Hyperliquid History API Error:", error);
		const stale = apiCache.getStaleWithAge<number[][]>(cacheKey, staleMaxAgeMs);
		if (stale && Array.isArray(stale.data) && stale.data.length > 0) {
			return jsonResponse(stale.data, 200, {
				...STALE_HEADERS,
				"X-History-Age-Ms": String(Math.round(stale.ageMs)),
			});
		}
		const message =
			error instanceof UpstreamHistoryError
				? error.message
				: "Failed to fetch market history";
		const status =
			error instanceof UpstreamHistoryError && error.upstreamStatus === 429
				? 429
				: 502;
		return jsonResponse({ error: message }, status, {
			"Cache-Control": "no-store",
		});
	}
};

/** Convert a Hyperliquid interval string to approximate milliseconds for pagination. */
function intervalToMs(hlInterval: string): number {
	const map: Record<string, number> = {
		"1m": 60_000,
		"3m": 180_000,
		"5m": 300_000,
		"15m": 900_000,
		"30m": 1_800_000,
		"1h": 3_600_000,
		"2h": 7_200_000,
		"4h": 14_400_000,
		"8h": 28_800_000,
		"12h": 43_200_000,
		"1d": 86_400_000,
		"3d": 259_200_000,
		"1w": 604_800_000,
		"1M": 2_592_000_000,
	};
	return map[hlInterval] ?? 3_600_000;
}
