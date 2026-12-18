import type { APIHandler } from "filesystem-routing/api";
import { apiCache, CACHE_DURATIONS } from "../../lib/cache";
import { HL_INTERVAL_MAP } from "../../lib/constants";
import type { Interval } from "../../lib/types";

const HL_API = "https://api.hyperliquid.xyz/info";
const UPSTREAM_TIMEOUT_MS = 8_000;
const UPSTREAM_RETRY_DELAY_MS = 300;
const UPSTREAM_MAX_ATTEMPTS = 2;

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
		parseFloat(c.o),
		parseFloat(c.h),
		parseFloat(c.l),
		parseFloat(c.c),
		parseFloat(c.v),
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
		const mondayTs = dayTs - diff * 86400000;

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
		for (const item of data as HLCandle[]) {
			const row = mapHLCandle(item);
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
	const interval = url.searchParams.get("interval") || "1h";
	const currency = url.searchParams.get("currency") || "USD";
	const symbol = url.searchParams.get("symbol") || "BTC";
	const toParam = url.searchParams.get("to");

	const hlIntervalMapping = HL_INTERVAL_MAP[interval as Interval] || "1h";
	const useAggregation = interval === "1w" || interval === "1M";
	const hlInterval = useAggregation ? "1d" : hlIntervalMapping;

	const cacheKey = `history_hl_${symbol}_${currency}_${interval}_${toParam || "latest"}`;
	const cachedData = apiCache.get(cacheKey);

	if (Array.isArray(cachedData) && cachedData.length > 0) {
		return Response.json(cachedData);
	}

	try {
		if (toParam) {
			// Pagination mode: fetch one page (~200 candles) ending at toParam
			const endTimeMs = parseInt(toParam, 10);
			const intervalMs = intervalToMs(hlInterval);
			const startTimeMs = Math.max(0, endTimeMs - intervalMs * 1000);

			const pageData = await fetchHLCandlesWithRetry(
				symbol,
				hlInterval,
				startTimeMs,
				endTimeMs,
				false,
			);
			// Exclude the candle at exactly endTime (it's the boundary from the previous fetch)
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
				apiCache.set(cacheKey, filtered, CACHE_DURATIONS.HISTORICAL_DATA);
			}
			return Response.json(filtered);
		}

		// Initial load: fetch ~3000 candles ending now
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

		// If fewer than 2000, try to supplement with older data
		let finalData = mappedData;
		if (finalData.length > 0 && finalData.length < 2000) {
			const earliestMs = finalData[0][0] * 1000;
			const needed = 3000 - finalData.length;
			const pagesNeeded = Math.ceil(needed / 1000);

			let olderData: number[][] = [];
			let cursor = earliestMs;

			for (let page = 0; page < pagesNeeded; page++) {
				const pageStartMs = Math.max(0, cursor - intervalMs * 1000);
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
				olderData = [...pageData, ...olderData];
				cursor = pageData[0][0] * 1000;
				if (pageData.length < 100) break; // stop if not returning enough data
			}

			if (olderData.length > 0) {
				const combined = [...olderData, ...finalData];
				// Deduplicate by timestamp
				const seen = new Set<number>();
				const deduped = combined.filter((d) => {
					if (seen.has(d[0])) return false;
					seen.add(d[0]);
					return true;
				});
				deduped.sort((a, b) => a[0] - b[0]);
				finalData = deduped;
			}
		}

		if (interval === "1w") {
			finalData = aggregateToWeekly(finalData);
		} else if (interval === "1M") {
			finalData = aggregateToMonthly(finalData);
		}

		if (finalData.length === 0) {
			throw new UpstreamHistoryError(`No market data available for ${symbol}`, {
				retryable: true,
			});
		}

		apiCache.set(cacheKey, finalData, CACHE_DURATIONS.HISTORICAL_DATA);
		return Response.json(finalData);
	} catch (error) {
		console.error("Hyperliquid History API Error:", error);
		const stale = apiCache.getStale(cacheKey);
		if (Array.isArray(stale) && stale.length > 0) {
			return Response.json(stale);
		}
		const message =
			error instanceof UpstreamHistoryError
				? error.message
				: "Failed to fetch market history";
		const status =
			error instanceof UpstreamHistoryError && error.upstreamStatus === 429
				? 429
				: 502;
		return Response.json({ error: message }, { status });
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
