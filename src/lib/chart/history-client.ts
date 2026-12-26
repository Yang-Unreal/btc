import type { CandlestickData, UTCTimestamp } from "lightweight-charts";
import type { Interval } from "../types";

export type BTCData = CandlestickData<UTCTimestamp> & {
  volume?: number;
};

export type HistoryLoadResult =
  { status: "ready"; data: BTCData[] } | { status: "error"; message: string };

export type HistoryFetchResult = {
  data: BTCData[];
  stale: boolean;
};

export const HISTORY_CACHE_TTL_MS = 12 * 1000;
export const HISTORY_CACHE_MAX_ENTRIES = 12;
export const TAIL_SYNC_BARS = 200;
export const HISTORY_RETRY_DELAY_MS = 350;
export const HISTORY_MAX_ATTEMPTS = 2;
export const HISTORY_REQUEST_TIMEOUT_MS = 20_000;

export const INTERVAL_SECONDS: Record<Interval, number> = {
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

export const getIntervalSeconds = (iv: Interval): number =>
  INTERVAL_SECONDS[iv] > 0 ? INTERVAL_SECONDS[iv] : 30 * 86_400;

export const cloneCandles = (data: readonly BTCData[]): BTCData[] =>
  data.map((candle) => ({ ...candle }));

export const sameCandle = (a: BTCData, b: BTCData) =>
  a.open === b.open &&
  a.high === b.high &&
  a.low === b.low &&
  a.close === b.close &&
  (a.volume ?? 0) === (b.volume ?? 0);

export const mergeTailCandles = (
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
    if (!existing || !sameCandle(existing, candle)) {
      merged.set(t, candle);
      changed = true;
    }
  }
  if (!changed) return null;
  return [...merged.values()].sort(
    (a, b) => (a.time as number) - (b.time as number),
  );
};

export const createAbortError = () => new DOMException("Aborted", "AbortError");

export const isAbortError = (err: unknown) =>
  err instanceof DOMException && err.name === "AbortError";

export const abortableDelay = (ms: number, signal: AbortSignal) =>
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

export const describeHistoryError = (err: unknown, symbol: string): string => {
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

const historyCache = new Map<string, { data: BTCData[]; timestamp: number }>();

export const readHistoryCache = (key: string) => {
  const entry = historyCache.get(key);
  if (!entry || !Array.isArray(entry.data) || entry.data.length === 0) {
    return undefined;
  }
  historyCache.delete(key);
  historyCache.set(key, entry);
  return entry;
};

export const deleteHistoryCache = (key: string) => {
  historyCache.delete(key);
};

const trimHistoryCache = () => {
  while (historyCache.size > HISTORY_CACHE_MAX_ENTRIES) {
    const oldest = historyCache.keys().next().value;
    if (oldest === undefined) break;
    historyCache.delete(oldest);
  }
};

export const writeHistoryCache = (key: string, data: BTCData[]) => {
  if (!Array.isArray(data) || data.length === 0) return;
  const snapshot = cloneCandles(data);
  historyCache.delete(key);
  historyCache.set(key, { data: snapshot, timestamp: Date.now() });
  trimHistoryCache();
};

export const refreshHistoryCacheTail = (key: string, incoming: BTCData[]) => {
  const entry = historyCache.get(key);
  if (!entry || !Array.isArray(entry.data) || entry.data.length === 0) return;
  const merged = mergeTailCandles(entry.data, incoming, false);
  if (!merged) return;
  historyCache.delete(key);
  historyCache.set(key, {
    data: cloneCandles(merged),
    timestamp: Date.now(),
  });
  trimHistoryCache();
};

export const isCandleClosed = (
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
    const nextWeek = new Date(start.getTime() + INTERVAL_SECONDS["1w"] * 1000);
    return now >= nextWeek.getTime();
  }
  const intervalSeconds = INTERVAL_SECONDS[intervalValue];
  if (!intervalSeconds) return true;
  return now >= (candleTime + intervalSeconds) * 1000;
};

export const isCacheWithinCurrentBucket = (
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

export const hasCandleGap = (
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

export const getNextCandleCloseMs = (
  intervalValue: Interval,
  now: number,
  lastTs: number,
) => {
  if (intervalValue === "1M") {
    const date = new Date(now);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  }
  if (intervalValue === "1w") {
    const date = new Date(now);
    const day = date.getUTCDay();
    const diff = day === 0 ? 6 : day - 1;
    return Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate() - diff + 7,
    );
  }
  const intervalSeconds = INTERVAL_SECONDS[intervalValue];
  if (!intervalSeconds) return now;
  const stepMs = intervalSeconds * 1000;
  if (lastTs > 0) {
    const nextFromCandle = (lastTs + intervalSeconds) * 1000;
    if (nextFromCandle > now) return nextFromCandle;
  }
  return (Math.floor(now / stepMs) + 1) * stepMs;
};

export const formatCandleCountdown = (
  intervalValue: Interval,
  lastTs: number,
  now = Date.now(),
) => {
  const targetMs = getNextCandleCloseMs(intervalValue, now, lastTs);
  const totalSec = Math.max(0, Math.floor((targetMs - now) / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (days > 0) return `${days}d ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  if (hours > 0) return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  return `${pad(minutes)}:${pad(seconds)}`;
};

export const fetchHistoricalData = async (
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
  if (toTimestamp) url += `&to=${toTimestamp}`;
  if (tail) url += `&tail=${tail}`;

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
        // Non-JSON error body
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

export const fetchHistoryWithRetry = async (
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
