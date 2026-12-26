import {
  type CandlestickData,
  CandlestickSeries,
  createChart,
  type HistogramData,
  HistogramSeries,
  type IChartApi,
  type IPaneApi,
  type ISeriesApi,
  LineSeries,
  LineStyle,
  type MouseEventParams,
  type Time,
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
  coordToTime,
  DEFAULT_DRAWING_STYLE,
  hitTestDrawings,
  logicalToTime,
  snapPriceToCandle,
  timeToCoord,
  timeToLogical,
} from "../lib/drawings/geometry";
import {
  moveFavoriteAsset,
  pinFavoriteAsset,
  sortIntervalsAsc,
} from "../lib/favorites-order";
import { formatCompact, formatCryptoPrice } from "../lib/format";
import { DrawingsPrimitive } from "../lib/indicators/drawings-primitive";
import { ExtremesPrimitive } from "../lib/indicators/extremes-primitive";
import {
  advanceRsiState,
  computeRsiSeries,
  DEFAULT_RSI_PERIOD,
  previewRsiNext,
  type RsiState,
} from "../lib/indicators/rsi";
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
import type {
  AssetConfig,
  ChartDrawing,
  DrawingPoint,
  DrawingTool,
  DrawingType,
  Interval,
  RulerMeasurement,
} from "../lib/types";
import { DrawingStyleBar, DrawingToolbar } from "./DrawingToolbar";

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
  openRaw?: number;
  closeRaw?: number;
}

const INDICATOR_KEYS = ["volume", "srChannel", "rsi"] as const;

const normalizeIndicators = (raw: unknown): Record<string, boolean> => {
  const source =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const next: Record<string, boolean> = {
    volume: true,
    srChannel: false,
    rsi: false,
  };
  for (const key of INDICATOR_KEYS) {
    if (typeof source[key] === "boolean") next[key] = source[key];
  }
  return next;
};

const clampRsiHeight = (value: unknown): number => {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return 140;
  return Math.max(90, Math.min(280, Math.round(num)));
};

const formatLegendVolume = (val: number | undefined): string => {
  if (val === undefined || val === null || !Number.isFinite(val)) return "—";
  if (Math.abs(val) >= 1000) return formatCompact(val);
  return val.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: Math.abs(val) < 1 ? 4 : 2,
  });
};

const formatSignedPrice = (delta: number): string =>
  `${delta >= 0 ? "+" : "-"}${formatCryptoPrice(Math.abs(delta), "USD")}`;

const getLegendSummary = (data: TooltipData | null) => {
  const hasClose = data?.closeRaw !== undefined && data?.closeRaw !== 0;
  const closePrice = hasClose
    ? (data?.closeRaw ?? 0)
    : (data?.closeRaw ?? data?.openRaw ?? 0);
  const openVal = data?.openRaw ?? 0;
  const change = closePrice - openVal;
  const changePct = openVal > 0 ? (change / openVal) * 100 : 0;
  return {
    closePriceStr: formatCryptoPrice(closePrice, "USD"),
    changeStr: formatSignedPrice(change),
    changePctStr: `${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`,
    color: change >= 0 ? "text-[#00d68f]" : "text-[#f13d5e]",
  };
};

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

const SUPPORTED_ASSET_MAP = new Map<string, AssetConfig>(
  SUPPORTED_ASSETS.map((asset) => [asset.symbol, asset]),
);

const sanitizeFavoriteAssets = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const symbols: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      seen.has(item) ||
      !SUPPORTED_ASSET_MAP.has(item)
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

const VOLUME_UP_COLOR = "rgba(0, 214, 143, 0.42)";
const VOLUME_DOWN_COLOR = "rgba(241, 61, 94, 0.42)";

const DEFAULT_VISIBLE_BARS = 100;
const DEFAULT_BAR_SPACING = 6;
const DEFAULT_RIGHT_OFFSET = 12;
const MIN_BAR_SPACING = 0.5;

const UNDO_STACK_MAX = 30;
const drawingsCache = new Map<string, ChartDrawing[]>();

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

const HISTORY_CACHE_TTL_MS = 12 * 1000;
const HISTORY_CACHE_MAX_ENTRIES = 12;
const TAIL_SYNC_BARS = 200;
const HISTORY_RETRY_DELAY_MS = 350;
const HISTORY_MAX_ATTEMPTS = 2;
const HISTORY_REQUEST_TIMEOUT_MS = 20_000;
const historyCache = new Map<string, { data: BTCData[]; timestamp: number }>();

type HistoryLoadResult =
  { status: "ready"; data: BTCData[] } | { status: "error"; message: string };

type HistoryFetchResult = {
  data: BTCData[];
  stale: boolean;
};

const cloneCandles = (data: readonly BTCData[]): BTCData[] =>
  data.map((candle) => ({ ...candle }));

const cloneDrawings = (list: readonly ChartDrawing[]): ChartDrawing[] =>
  list.map((d) => ({
    ...d,
    points: d.points.map((p) => ({ ...p })),
    style: { ...d.style },
  }));

const sameCandle = (a: BTCData, b: BTCData) =>
  a.open === b.open &&
  a.high === b.high &&
  a.low === b.low &&
  a.close === b.close &&
  (a.volume ?? 0) === (b.volume ?? 0);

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
  <span class="relative flex h-2 w-2 mr-1.5" title="Live connected">
    <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60" />
    <span class="relative inline-flex rounded-full h-2 w-2 bg-emerald-400" />
  </span>
);

const IconWifiOff = () => (
  <svg
    class="w-3.5 h-3.5 text-slate-400 mr-1.5"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    stroke-width="2"
  >
    <title>Offline</title>
    <path
      stroke-linecap="round"
      stroke-linejoin="round"
      d="M6 18L18 6M6 6l12 12"
    />
  </svg>
);

const IconChevronDown = () => (
  <svg
    class="w-3.5 h-3.5 ml-0.5 text-slate-400"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    stroke-width="2"
  >
    <title>Expand</title>
    <path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" />
  </svg>
);

export default function BTCChart() {
  let chartContainer: HTMLDivElement | undefined;
  let chart: IChartApi | undefined;
  let candlestickSeries: ISeriesApi<"Candlestick"> | undefined;
  let volumeSeries: ISeriesApi<"Histogram"> | undefined;
  let rsiPane: IPaneApi<Time> | undefined;
  let rsiSeries: ISeriesApi<"Line"> | undefined;
  let rsiClosedState: RsiState | null = null;
  let rsiLatestValue: number | null = null;
  let rsiLastTs = 0;
  let rsiStructureKey = "";
  let rsiHeightSaveTimer: number | undefined;
  let lastSavedRsiHeight: number | null = null;
  let chartPointerDown = false;
  let resetOffsetRafId: number | null = null;

  let srChannelPrimitive: SRChannelPrimitive | undefined;
  let extremesPrimitive: ExtremesPrimitive | undefined;
  let drawingsPrimitive: DrawingsPrimitive | undefined;
  let srChannels: SRChannel[] = [];
  let srStructureKey = "";
  let srAttached = false;

  let ws: WebSocket | undefined;
  let wsPingInterval: number | undefined;
  let wsReconnectTimer: number | undefined;
  let wsReconnectAttempt = 0;
  let disposed = false;
  let loadingMoreRef = false;
  let suppressLoadMore = false;
  let lastLoadedSymbol = "";
  let lastLoadedInterval = "";
  let wsCurrentAssetSymbol = "";
  let wsCurrentInterval = "";
  let wsCurrentChartInterval: Interval = "4h";
  let lastPriceUpdate = 0;
  let lastRenderedTs = 0;
  let lastLiveBarTs = 0;
  let wsUpdateSeq = 0;

  let btcData: BTCData[] = [];
  let dataGeneration = 0;
  let loadMoreAbort: AbortController | undefined;
  let tailSyncAbort: AbortController | undefined;
  let tailSyncInFlight = false;
  let tailSyncPending = false;
  let legendHoveredTime: number | null = null;
  let indicatorRafId: number | null = null;
  let errorScope: "history" | "pagination" = "history";

  let liveFlushHandle: number | null = null;
  let liveFlushMode: "raf" | "timeout" | null = null;
  let liveDirty = false;

  // Drawing interaction state
  const [activeTool, setActiveTool] = createSignal<DrawingTool>("select");
  const [magnetEnabled, setMagnetEnabled] = createSignal(true);
  const [drawingsVisible, setDrawingsVisible] = createSignal(true);
  const [drawings, setDrawings] = createSignal<ChartDrawing[]>([]);
  const [selectedDrawingId, setSelectedDrawingId] = createSignal<string | null>(
    null,
  );
  const [undoCount, setUndoCount] = createSignal(0);
  const [drawingToast, setDrawingToast] = createSignal<string | null>(null);
  let drawingToastTimer: number | undefined;
  let drawingsFetchAbort: AbortController | undefined;
  let drawingsFetchSeq = 0;
  let draftDrawing: ChartDrawing | null = null;
  let rulerState: RulerMeasurement | null = null;
  let hoveredDrawingId: string | null = null;
  let undoStack: ChartDrawing[][] = [];
  let dragState:
    | {
        drawingId: string;
        pointerId: number;
        kind: "handle" | "body";
        handleIndex: number;
        startX: number;
        startY: number;
        startLogical: number | null;
        startPrice: number;
        origPoints: DrawingPoint[];
        preSnapshot: ChartDrawing[];
        moved: boolean;
      }
    | undefined;

  const [isLoadingMore, setIsLoadingMore] = createSignal(false);
  const [wsConnected, setWsConnected] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [historyRetry, setHistoryRetry] = createSignal(0);
  const [rsiLegendValue, setRsiLegendValue] = createSignal<number | null>(null);
  const [isViewModified, setIsViewModified] = createSignal(false);
  const [resetBtnOffset, setResetBtnOffset] = createSignal({
    right: 86,
    bottom: 38,
  });

  const lastSubVols = new Map<number, number>();

  const showDrawingToast = (message: string) => {
    setDrawingToast(message);
    if (drawingToastTimer !== undefined) window.clearTimeout(drawingToastTimer);
    drawingToastTimer = window.setTimeout(() => {
      drawingToastTimer = undefined;
      setDrawingToast(null);
    }, 4_000);
  };

  const syncResetButtonOffsets = () => {
    if (!chart) return;
    const mainPriceScaleWidth = chart.priceScale("right").width();
    const rsiPriceScaleWidth = rsiPane?.visible()
      ? (rsiSeries?.priceScale().width() ?? 0)
      : 0;
    const rawPriceScaleWidth = Math.max(
      mainPriceScaleWidth,
      rsiPriceScaleWidth,
    );
    const rawTimeScaleHeight = chart.timeScale().height();
    const nextRight =
      rawPriceScaleWidth > 0 ? Math.round(rawPriceScaleWidth) + 10 : 86;
    const nextBottom =
      rawTimeScaleHeight > 0 ? Math.round(rawTimeScaleHeight) + 10 : 38;
    const prev = untrack(() => resetBtnOffset());
    if (nextRight !== prev.right || nextBottom !== prev.bottom) {
      setResetBtnOffset({ right: nextRight, bottom: nextBottom });
    }
  };

  const scheduleResetButtonOffsetSync = () => {
    if (disposed || resetOffsetRafId !== null) return;
    resetOffsetRafId = requestAnimationFrame(() => {
      resetOffsetRafId = null;
      syncResetButtonOffsets();
    });
  };

  const updateViewModified = (
    logicalRange: { from: number; to: number } | null,
  ) => {
    const len = btcData.length;
    if (!logicalRange || len === 0) {
      if (untrack(() => isViewModified())) setIsViewModified(false);
      return;
    }
    const defaultFrom = Math.max(0, len - DEFAULT_VISIBLE_BARS);
    const defaultTo = len - 1 + DEFAULT_RIGHT_OFFSET;
    const defaultSpan = defaultTo - defaultFrom;
    const currentSpan = logicalRange.to - logicalRange.from;
    const movedRightEdge = Math.abs(logicalRange.to - defaultTo) > 2.5;
    const changedZoom =
      defaultSpan > 0 &&
      Math.abs(currentSpan - defaultSpan) / defaultSpan > 0.08;
    const next = movedRightEdge || changedZoom;
    if (next !== untrack(() => isViewModified())) {
      setIsViewModified(next);
    }
  };

  const applyDefaultChartView = () => {
    if (!chart || !candlestickSeries || btcData.length === 0) return;
    const len = btcData.length;
    const from = Math.max(0, len - DEFAULT_VISIBLE_BARS);
    const to = len - 1 + DEFAULT_RIGHT_OFFSET;
    const timeScale = chart.timeScale();
    timeScale.applyOptions({
      barSpacing: DEFAULT_BAR_SPACING,
      rightOffset: DEFAULT_RIGHT_OFFSET,
    });
    timeScale.setVisibleLogicalRange({ from, to });
    candlestickSeries.priceScale().applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.08, bottom: 0.22 },
    });
    rsiSeries?.priceScale().applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.1, bottom: 0.1 },
    });
    extremesPrimitive?.refresh();
    setIsViewModified(false);
    scheduleResetButtonOffsetSync();
  };

  const resetChartView = () => {
    applyDefaultChartView();
  };

  const bootSettings = readSettingsSnapshot();
  const bootInterval = isInterval(bootSettings?.interval)
    ? bootSettings.interval
    : "4h";
  const bootFavorites = sanitizeIntervals(bootSettings?.favoriteIntervals);
  let rsiTargetHeight = clampRsiHeight(bootSettings?.indicatorHeights?.rsi);

  const [interval, setInterval] = createSignal<Interval>(bootInterval);

  const initialAsset: AssetConfig = (() => {
    try {
      const saved = localStorage.getItem("btc_active_asset");
      if (saved) {
        const parsed = JSON.parse(saved);
        const found =
          typeof parsed?.symbol === "string"
            ? SUPPORTED_ASSET_MAP.get(parsed.symbol)
            : undefined;
        if (found) return found;
      }
    } catch {
      // ignore
    }
    const snapshotAsset = bootSettings?.activeAsset
      ? SUPPORTED_ASSET_MAP.get(bootSettings.activeAsset)
      : undefined;
    return snapshotAsset ?? SUPPORTED_ASSETS[0];
  })();

  const [activeAsset, setActiveAsset] = createSignal<AssetConfig>(initialAsset);
  const [isCompact, setIsCompact] = createSignal(false);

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
      const asset = SUPPORTED_ASSET_MAP.get(symbol);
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

  const [settingsLoaded, setSettingsLoaded] = createSignal(false);
  const [settingsReady, setSettingsReady] = createSignal(bootSettings !== null);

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

  onSettled(() => {
    void (async () => {
      try {
        const settingsData = await getSettings();

        if (settingsData.indicators) {
          const normalized = normalizeIndicators(settingsData.indicators);
          setIndicators(normalized);
          primeSettings({ indicators: normalized });
        }
        if (settingsData.indicatorHeights?.rsi !== undefined) {
          const savedHeight = clampRsiHeight(settingsData.indicatorHeights.rsi);
          rsiTargetHeight = savedHeight;
          lastSavedRsiHeight = savedHeight;
          if (rsiPane?.visible()) {
            rsiPane.setHeight(savedHeight);
          }
        }
        if (settingsData.activeAsset) {
          const asset = SUPPORTED_ASSET_MAP.get(settingsData.activeAsset);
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
        setSettingsReady(true);
        setSettingsLoaded(true);
      }
    })();
  });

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
      color: "bg-emerald-400/70",
      textColor: "text-emerald-300",
      borderColor: "border-emerald-500/20",
    },
    {
      key: "srChannel",
      label: "SR Channel",
      color: "bg-sky-400/80",
      textColor: "text-sky-300",
      borderColor: "border-sky-500/20",
    },
    {
      key: "rsi",
      label: "RSI (14)",
      color: "bg-violet-400/85",
      textColor: "text-violet-300",
      borderColor: "border-violet-500/20",
    },
  ];

  const activeOverlayLabels = createMemo(() => {
    const ind = indicators();
    const labels: string[] = [];
    if (ind.srChannel) labels.push("SR");
    if (ind.rsi) labels.push("RSI");
    return labels;
  });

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

  const getIntervalSeconds = (iv: Interval): number =>
    INTERVAL_SECONDS[iv] > 0 ? INTERVAL_SECONDS[iv] : 30 * 86_400;

  // ---- Drawing helpers & persistence ----
  const pushUndoSnapshot = (snapshot: readonly ChartDrawing[]) => {
    undoStack.push(cloneDrawings(snapshot));
    if (undoStack.length > UNDO_STACK_MAX) undoStack.shift();
    setUndoCount(undoStack.length);
  };

  const applyDrawingsLocal = (symbol: string, next: ChartDrawing[]) => {
    const cloned = cloneDrawings(next);
    drawingsCache.set(symbol, cloned);
    setDrawings(cloned);
    drawingsPrimitive?.setDrawings(cloned);
  };

  const syncDrawingsContext = () => {
    if (!drawingsPrimitive) return;
    drawingsPrimitive.setContext(
      btcData,
      getIntervalSeconds(untrack(() => interval())),
    );
    drawingsPrimitive.refresh();
  };

  const projectDrawingPoint = (point: DrawingPoint) => {
    if (!chart || !candlestickSeries) return null;
    const x = timeToCoord(
      point.time,
      btcData,
      chart.timeScale(),
      getIntervalSeconds(untrack(() => interval())),
    );
    const y = candlestickSeries.priceToCoordinate(point.price);
    if (
      x === null ||
      y === null ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return null;
    }
    return { x, y: Number(y) };
  };

  const selectedDrawing = createMemo(() => {
    const id = selectedDrawingId();
    if (!id) return null;
    return drawings().find((d) => d.id === id) ?? null;
  });

  const persistCreateDrawing = async (
    drawing: ChartDrawing,
    rollback: ChartDrawing[],
  ) => {
    try {
      const res = await fetch("/api/drawings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(drawing),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      console.error("Failed to save drawing:", err);
      if (untrack(() => activeAsset().symbol) === drawing.symbol) {
        applyDrawingsLocal(drawing.symbol, rollback);
        setSelectedDrawingId(null);
      }
      showDrawingToast("Could not save drawing. Please retry.");
    }
  };

  const persistUpdateDrawing = async (
    drawing: ChartDrawing,
    patch: Partial<Pick<ChartDrawing, "points" | "style" | "locked">>,
    rollback: ChartDrawing[],
  ) => {
    try {
      const res = await fetch("/api/drawings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: drawing.id, ...patch }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      console.error("Failed to update drawing:", err);
      if (untrack(() => activeAsset().symbol) === drawing.symbol) {
        applyDrawingsLocal(drawing.symbol, rollback);
      }
      showDrawingToast("Could not update drawing. Reverted.");
    }
  };

  const persistDeleteDrawing = async (
    symbol: string,
    id: string,
    rollback: ChartDrawing[],
  ) => {
    try {
      const res = await fetch(`/api/drawings?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      console.error("Failed to delete drawing:", err);
      if (untrack(() => activeAsset().symbol) === symbol) {
        applyDrawingsLocal(symbol, rollback);
      }
      showDrawingToast("Could not delete drawing. Restored.");
    }
  };

  const persistReplaceDrawings = async (
    symbol: string,
    next: ChartDrawing[],
    rollback: ChartDrawing[],
  ) => {
    try {
      const res = await fetch("/api/drawings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ replaceSymbol: symbol, drawings: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      console.error("Failed to restore drawings:", err);
      if (untrack(() => activeAsset().symbol) === symbol) {
        applyDrawingsLocal(symbol, rollback);
      }
      showDrawingToast("Could not sync drawings with server.");
    }
  };

  const createAndSaveDrawing = (type: DrawingType, points: DrawingPoint[]) => {
    const symbol = untrack(() => activeAsset().symbol);
    const prev = untrack(() => drawings());
    pushUndoSnapshot(prev);
    const created: ChartDrawing = {
      id: crypto.randomUUID(),
      symbol,
      type,
      points: points.map((p) => ({ ...p })),
      style: { ...DEFAULT_DRAWING_STYLE },
      locked: false,
    };
    applyDrawingsLocal(symbol, [...prev, created]);
    setSelectedDrawingId(created.id);
    setActiveTool("select");
    void persistCreateDrawing(created, prev);
  };

  const deleteSelectedDrawing = () => {
    const id = untrack(() => selectedDrawingId());
    if (!id) return;
    const prev = untrack(() => drawings());
    const target = prev.find((d) => d.id === id);
    if (!target) return;
    if (target.locked) {
      showDrawingToast("Drawing is locked. Unlock before deleting.");
      return;
    }
    const symbol = untrack(() => activeAsset().symbol);
    pushUndoSnapshot(prev);
    applyDrawingsLocal(
      symbol,
      prev.filter((d) => d.id !== id),
    );
    setSelectedDrawingId(null);
    void persistDeleteDrawing(symbol, id, prev);
  };

  const updateSelectedStyle = (patch: Partial<ChartDrawing["style"]>) => {
    const id = untrack(() => selectedDrawingId());
    if (!id) return;
    const prev = untrack(() => drawings());
    const idx = prev.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const symbol = untrack(() => activeAsset().symbol);
    const updated: ChartDrawing = {
      ...prev[idx],
      style: { ...prev[idx].style, ...patch },
    };
    pushUndoSnapshot(prev);
    const next = [...prev];
    next[idx] = updated;
    applyDrawingsLocal(symbol, next);
    void persistUpdateDrawing(updated, { style: updated.style }, prev);
  };

  const toggleSelectedLock = () => {
    const id = untrack(() => selectedDrawingId());
    if (!id) return;
    const prev = untrack(() => drawings());
    const idx = prev.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const symbol = untrack(() => activeAsset().symbol);
    const updated: ChartDrawing = {
      ...prev[idx],
      locked: !prev[idx].locked,
    };
    pushUndoSnapshot(prev);
    const next = [...prev];
    next[idx] = updated;
    applyDrawingsLocal(symbol, next);
    void persistUpdateDrawing(updated, { locked: updated.locked }, prev);
  };

  const clearAllDrawingsForSymbol = () => {
    const prev = untrack(() => drawings());
    if (prev.length === 0) return;
    const symbol = untrack(() => activeAsset().symbol);
    pushUndoSnapshot(prev);
    applyDrawingsLocal(symbol, []);
    setSelectedDrawingId(null);
    void (async () => {
      try {
        const res = await fetch(
          `/api/drawings?symbol=${encodeURIComponent(symbol)}&all=1`,
          { method: "DELETE" },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        console.error("Failed to clear drawings:", err);
        if (untrack(() => activeAsset().symbol) === symbol) {
          applyDrawingsLocal(symbol, prev);
        }
        showDrawingToast("Could not clear drawings. Restored.");
      }
    })();
  };

  const undoLastDrawingAction = () => {
    const prevSnapshot = undoStack.pop();
    setUndoCount(undoStack.length);
    if (!prevSnapshot) return;
    const symbol = untrack(() => activeAsset().symbol);
    const current = untrack(() => drawings());
    applyDrawingsLocal(symbol, prevSnapshot);
    const sel = untrack(() => selectedDrawingId());
    if (sel && !prevSnapshot.some((d) => d.id === sel)) {
      setSelectedDrawingId(null);
    }
    void persistReplaceDrawings(symbol, prevSnapshot, current);
  };

  const handleSelectTool = (tool: DrawingTool) => {
    draftDrawing = null;
    drawingsPrimitive?.setDraft(null);
    if (tool !== "ruler") {
      rulerState = null;
      drawingsPrimitive?.setRuler(null);
    }
    if (tool !== "select") {
      setSelectedDrawingId(null);
    }
    setActiveTool(tool);
  };

  createEffect(
    () => ({ symbol: activeAsset().symbol, ready: chartReady() }),
    ({ symbol, ready }) => {
      if (!ready) return;
      drawingsFetchAbort?.abort();
      const controller = new AbortController();
      drawingsFetchAbort = controller;
      const seq = ++drawingsFetchSeq;

      undoStack = [];
      setUndoCount(0);
      draftDrawing = null;
      rulerState = null;
      hoveredDrawingId = null;
      setSelectedDrawingId(null);
      drawingsPrimitive?.setDraft(null);
      drawingsPrimitive?.setRuler(null);

      const cached = drawingsCache.get(symbol);
      if (cached) {
        setDrawings(cloneDrawings(cached));
        drawingsPrimitive?.setDrawings(cloneDrawings(cached));
      } else {
        setDrawings([]);
        drawingsPrimitive?.setDrawings([]);
      }

      void fetch(`/api/drawings?symbol=${encodeURIComponent(symbol)}`, {
        signal: controller.signal,
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const payload = (await res.json()) as { drawings?: ChartDrawing[] };
          if (controller.signal.aborted || seq !== drawingsFetchSeq) return;
          const list = Array.isArray(payload.drawings) ? payload.drawings : [];
          applyDrawingsLocal(symbol, list);
        })
        .catch((err) => {
          if (controller.signal.aborted || isAbortError(err)) return;
          console.error("Failed to fetch drawings:", err);
        });

      return () => {
        if (drawingsFetchAbort === controller) drawingsFetchAbort = undefined;
        controller.abort();
      };
    },
  );

  createEffect(
    () => ({
      selected: selectedDrawingId(),
      visible: drawingsVisible(),
      tool: activeTool(),
    }),
    ({ selected, visible, tool }) => {
      drawingsPrimitive?.setSelection(selected, hoveredDrawingId);
      drawingsPrimitive?.setVisible(visible);
      if (chartContainer) {
        chartContainer.style.cursor = tool === "select" ? "" : "crosshair";
      }
    },
  );

  const [countdownText, setCountdownText] = createSignal("");

  const getNextCandleCloseMs = (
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

  const formatCandleCountdown = (intervalValue: Interval, now = Date.now()) => {
    const targetMs = getNextCandleCloseMs(intervalValue, now, lastRenderedTs);
    const totalSec = Math.max(0, Math.floor((targetMs - now) / 1000));
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    if (days > 0)
      return `${days}d ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
    if (hours > 0) return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
    return `${pad(minutes)}:${pad(seconds)}`;
  };

  createEffect(
    () => interval(),
    (activeInterval) => {
      let timer: number | undefined;
      const update = () => {
        setCountdownText(formatCandleCountdown(activeInterval));
      };
      const stop = () => {
        if (timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
      };
      const start = () => {
        stop();
        update();
        timer = window.setInterval(update, 1_000);
      };
      const onVisibility = () => {
        if (document.hidden) stop();
        else start();
      };
      if (document.hidden) update();
      else start();
      document.addEventListener("visibilitychange", onVisibility);
      return () => {
        stop();
        document.removeEventListener("visibilitychange", onVisibility);
      };
    },
  );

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

  const clearRsiSeriesData = () => {
    rsiClosedState = null;
    rsiLatestValue = null;
    rsiLastTs = 0;
    rsiStructureKey = "";
    if (legendHoveredTime === null) setRsiLegendValue(null);
    rsiSeries?.setData([]);
  };

  const scheduleSaveRsiHeight = (height: number) => {
    if (!untrack(() => settingsLoaded())) return;
    const clamped = clampRsiHeight(height);
    if (lastSavedRsiHeight === clamped) return;
    rsiTargetHeight = clamped;
    if (rsiHeightSaveTimer !== undefined) {
      window.clearTimeout(rsiHeightSaveTimer);
    }
    rsiHeightSaveTimer = window.setTimeout(() => {
      rsiHeightSaveTimer = undefined;
      if (!untrack(() => indicators()).rsi) return;
      lastSavedRsiHeight = clamped;
      const currentHeights = {
        ...(readSettingsSnapshot()?.indicatorHeights ?? {}),
        rsi: clamped,
      };
      primeSettings({ indicatorHeights: currentHeights });
      fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ indicatorHeights: currentHeights }),
      }).catch((err) => console.error("Failed to save RSI height", err));
    }, 500);
  };

  const syncRsiIndicator = (data: BTCData[], forceRecompute = false) => {
    const enabled = !!untrack(() => indicators()).rsi;
    if (!rsiPane || !rsiSeries) return;

    if (!enabled) {
      if (rsiPane.visible()) rsiPane.setVisible(false);
      rsiClosedState = null;
      rsiLatestValue = null;
      rsiLastTs = 0;
      rsiStructureKey = "";
      setRsiLegendValue(null);
      return;
    }

    const wasHidden = !rsiPane.visible();
    if (wasHidden) {
      rsiPane.setVisible(true);
      rsiPane.setHeight(clampRsiHeight(rsiTargetHeight));
    }

    if (data.length === 0) {
      clearRsiSeriesData();
      return;
    }

    const stableCount = getStableCount(data);
    const structureKey = `${lastLoadedSymbol}:${lastLoadedInterval}:${getSRStructureKey(data, stableCount)}`;

    if (!forceRecompute && !wasHidden && structureKey === rsiStructureKey) {
      return;
    }

    const bars = data.map((d) => ({
      time: d.time as number,
      high: d.high,
      low: d.low,
      close: d.close,
    }));
    const result = computeRsiSeries(bars, DEFAULT_RSI_PERIOD, stableCount);
    const lineData = result.points.map((point) => ({
      time: point.time as UTCTimestamp,
      value: point.value,
    }));

    rsiSeries.setData(lineData);
    rsiClosedState = result.closedState;
    rsiLatestValue = result.latestValue;
    rsiLastTs =
      lineData.length > 0 ? (lineData[lineData.length - 1].time as number) : 0;
    rsiStructureKey = structureKey;

    if (legendHoveredTime === null) {
      setRsiLegendValue(rsiLatestValue);
    }
  };

  const updateRsiLive = (candle: BTCData, isNewBar: boolean) => {
    if (!untrack(() => indicators()).rsi || !rsiSeries || !rsiPane?.visible()) {
      return;
    }
    if (!rsiClosedState) {
      syncRsiIndicator(btcData, true);
      return;
    }
    const ts = candle.time as number;
    if (ts < rsiLastTs) return;

    let value: number;
    if (isNewBar && btcData.length >= 2) {
      const prevClosed = btcData[btcData.length - 2];
      const prevTime = prevClosed.time as number;
      if (prevTime > rsiClosedState.lastTime) {
        const advanced = advanceRsiState(
          rsiClosedState,
          prevClosed.close,
          prevTime,
        );
        rsiClosedState = advanced.state;
      }
      value = previewRsiNext(rsiClosedState, candle.close);
    } else {
      value = previewRsiNext(rsiClosedState, candle.close);
    }

    if (!Number.isFinite(value)) return;
    try {
      rsiSeries.update({ time: candle.time, value });
      rsiLastTs = ts;
      rsiLatestValue = value;
      if (legendHoveredTime === null) setRsiLegendValue(value);
    } catch (err) {
      if (!(
        err instanceof Error && /Cannot update oldest data/i.test(err.message)
      )) {
        throw err;
      }
    }
  };

  const resetLegendSignals = () => {
    legendHoveredTime = null;
    setLegendData(null);
    setRsiLegendValue(null);
  };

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

  let loadMoreTimer: ReturnType<typeof setTimeout> | null = null;
  const fetchMoreHistoricalData = async () => {
    if (loadingMoreRef || suppressLoadMore) return;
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
        extremesPrimitive?.refresh();
      }
      if (volumeSeries) {
        const volumeData = mergedData.map((d) => ({
          time: d.time,
          value: d.volume || 0,
          color: d.close >= d.open ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR,
        }));
        volumeSeries.setData(volumeData);
      }

      btcData = mergedData;
      lastRenderedTs = mergedData[mergedData.length - 1].time as number;
      syncAllIndicators(true);
      syncDrawingsContext();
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

      const timeScale = chart?.timeScale();
      const visibleRange = timeScale?.getVisibleLogicalRange();
      candlestickSeries.setData(merged);
      extremesPrimitive?.refresh();
      if (volumeSeries) {
        volumeSeries.setData(
          merged.map((d) => ({
            time: d.time,
            value: d.volume || 0,
            color: d.close >= d.open ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR,
          })),
        );
      }
      btcData = merged;
      lastRenderedTs = merged[merged.length - 1].time as number;
      syncAllIndicators(true);
      syncDrawingsContext();
      if (
        timeScale &&
        visibleRange &&
        Number.isFinite(visibleRange.from) &&
        Number.isFinite(visibleRange.to)
      ) {
        timeScale.setVisibleLogicalRange(visibleRange);
      }
      refreshHistoryCacheTail(`${targetInterval}:${targetSymbol}`, result.data);
      updateLegendToLatest(merged);
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) return;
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

            if (ts < lastKnownTs) continue;
            const isNewBar = ts > lastKnownTs && lastKnownTs > 0;
            if (isNewBar) {
              if (hasCandleGap(lastKnownTs, ts, chartInterval)) {
                tailSyncNeeded = true;
              }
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
                      ? VOLUME_UP_COLOR
                      : VOLUME_DOWN_COLOR,
                });
              }
            } catch (err) {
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

            const last = btcData[btcData.length - 1];
            if (last && last.time === newData.time) {
              btcData[btcData.length - 1] = newData;
            } else {
              btcData.push(newData);
            }
            lastKnownTs = newData.time as number;
            lastRenderedTs = lastKnownTs;
            updateRsiLive(newData, isNewBar);
            appended = true;
          }

          if (appended) scheduleLiveUpdate();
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

    const change = lastCandle.close - lastCandle.open;
    const changePct =
      lastCandle.open > 0 ? (change / lastCandle.open) * 100 : 0;

    setLegendData({
      time: dateStr,
      open: formatValue(lastCandle.open),
      high: formatValue(lastCandle.high),
      low: formatValue(lastCandle.low),
      close: formatValue(lastCandle.close),
      changeVal: formatSignedPrice(change),
      changePct: `${change >= 0 ? "+" : ""}${changePct.toFixed(2)}%`,
      volume: formatLegendVolume(lastCandle.volume),
      currencySymbol: "$",
      changeColor:
        lastCandle.close >= lastCandle.open
          ? "text-emerald-400"
          : "text-rose-400",
      openRaw: lastCandle.open,
      closeRaw: lastCandle.close,
      x: 0,
      y: 0,
      snapY: 0,
    } as TooltipData);

    if (untrack(() => indicators()).rsi) {
      setRsiLegendValue(rsiLatestValue);
    } else {
      setRsiLegendValue(null);
    }
  };

  const syncAllIndicators = (forceRsiRecompute = false) => {
    const currentData = btcData;
    const currentInd = untrack(() => indicators());

    if (!chart || !candlestickSeries) return;

    volumeSeries?.applyOptions({ visible: !!currentInd.volume });

    candlestickSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.08, bottom: 0.22 },
    });

    syncSRChannels(currentData, forceRsiRecompute);
    syncRsiIndicator(currentData, forceRsiRecompute);
    scheduleResetButtonOffsetSync();
  };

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
      extremesPrimitive?.setSuspended(true);
      resetLegendSignals();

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
      resetLegendSignals();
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

  const isUpdating = () => historyLoading() && historyState() !== null;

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
            extremesPrimitive?.setSuspended(true);
            setError(history.message);
            resetLegendSignals();
            disconnectWebSocket();
            return;
          }

          setError(null);
          const cloned = cloneCandles(history.data);
          if (cloned.length === 0) {
            errorScope = "history";
            extremesPrimitive?.setSuspended(true);
            setError(
              `No market data was returned for ${asset.symbol}. Please retry.`,
            );
            resetLegendSignals();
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
            dataGeneration += 1;
            suppressLoadMore = true;
            cancelTailSync();
            loadMoreAbort?.abort();
            loadMoreAbort = undefined;
            loadingMoreRef = false;
            setIsLoadingMore(false);
            cancelLiveUpdate();
            liveDirty = false;
            resetLegendSignals();
            setCurrentPrice(cloned[cloned.length - 1].close);
            candlestickSeries.priceScale().applyOptions({
              autoScale: true,
              scaleMargins: { top: 0.08, bottom: 0.22 },
            });
          }

          clearSRChannelForHistory();

          extremesPrimitive?.setSuspended(true);
          candlestickSeries.setData(cloned);
          extremesPrimitive?.setSuspended(false);
          if (volumeSeries) {
            const volumeData = cloned.map((d) => ({
              time: d.time,
              value: d.volume || 0,
              color: d.close >= d.open ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR,
            }));
            volumeSeries.setData(volumeData);
          }
          btcData = cloned;
          lastRenderedTs = cloned[cloned.length - 1].time as number;
          lastLiveBarTs = 0;
          lastLoadedSymbol = targetSymbol;
          lastLoadedInterval = targetInterval;
          setCountdownText(formatCandleCountdown(targetInterval));

          syncAllIndicators(true);
          syncDrawingsContext();

          if (isReset) {
            applyDefaultChartView();
          } else {
            scheduleResetButtonOffsetSync();
          }

          updateLegendToLatest(cloned);

          if (indicatorRafId !== null) {
            cancelAnimationFrame(indicatorRafId);
            indicatorRafId = null;
          }
          indicatorRafId = requestAnimationFrame(() => {
            indicatorRafId = null;
            suppressLoadMore = false;
            if (isReset && chart && btcData.length > 0) {
              const len = btcData.length;
              chart.timeScale().setVisibleLogicalRange({
                from: Math.max(0, len - DEFAULT_VISIBLE_BARS),
                to: len - 1 + DEFAULT_RIGHT_OFFSET,
              });
              setIsViewModified(false);
            }
            syncResetButtonOffsets();
            drawingsPrimitive?.refresh();
          });

          connectWebSocket(iv, asset);
          lastSubVols.clear();

          return () => {
            suppressLoadMore = false;
            if (indicatorRafId !== null) {
              cancelAnimationFrame(indicatorRafId);
              indicatorRafId = null;
            }
          };
        },
        error: (err) => {
          suppressLoadMore = false;
          extremesPrimitive?.setSuspended(true);
          console.error("Error loading history:", err);
          errorScope = "history";
          resetLegendSignals();
          setError(
            err instanceof Error
              ? `Failed to render chart data: ${err.message}`
              : "Failed to render chart data",
          );
        },
      },
    );

    return null;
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
        background: { color: "#0e1017" },
        textColor: "#8f98ab",
        panes: {
          enableResize: true,
          separatorColor: "rgba(255, 255, 255, 0.08)",
          separatorHoverColor: "rgba(99, 102, 241, 0.55)",
        },
      },
      grid: {
        vertLines: { color: "rgba(255, 255, 255, 0.035)" },
        horzLines: { color: "rgba(255, 255, 255, 0.035)" },
      },
      width: chartContainer.clientWidth,
      height: chartContainer.clientHeight,
      crosshair: {
        mode: 0,
        vertLine: {
          width: 1,
          color: "rgba(99, 102, 241, 0.55)",
          style: 3,
          labelBackgroundColor: "#4f46e5",
        },
        horzLine: {
          color: "rgba(99, 102, 241, 0.55)",
          labelBackgroundColor: "#4f46e5",
        },
      },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        borderColor: "rgba(255, 255, 255, 0.08)",
        rightOffset: DEFAULT_RIGHT_OFFSET,
        barSpacing: DEFAULT_BAR_SPACING,
        minBarSpacing: MIN_BAR_SPACING,
      },
      rightPriceScale: {
        borderColor: "rgba(255, 255, 255, 0.08)",
        scaleMargins: { top: 0.08, bottom: 0.22 },
      },
      handleScale: { axisPressedMouseMove: true },
      handleScroll: { vertTouchDrag: false },
    });

    candlestickSeries = chart.addSeries(
      CandlestickSeries,
      {
        upColor: "#00d68f",
        downColor: "#f13d5e",
        borderVisible: true,
        wickUpColor: "#00d68f",
        wickDownColor: "#f13d5e",
        priceFormat: {
          type: "custom",
          formatter: (price: number) => formatCryptoPrice(price, "USD"),
          minMove: 0.00000001,
        },
      },
      0,
    );

    extremesPrimitive = new ExtremesPrimitive(() =>
      untrack(() => {
        const snapshot = historyState();
        const asset = activeAsset();
        return (
          !historyLoading() &&
          snapshot !== null &&
          snapshot.result.status === "ready" &&
          snapshot.iv === interval() &&
          snapshot.asset.symbol === asset.symbol &&
          (snapshot.asset.hlSymbol || snapshot.asset.symbol) ===
            (asset.hlSymbol || asset.symbol)
        );
      }),
    );
    candlestickSeries.attachPrimitive(extremesPrimitive);

    drawingsPrimitive = new DrawingsPrimitive();
    drawingsPrimitive.setVisible(untrack(() => drawingsVisible()));
    candlestickSeries.attachPrimitive(drawingsPrimitive);

    volumeSeries = chart.addSeries(
      HistogramSeries,
      {
        color: "#26a69a",
        priceFormat: {
          type: "volume",
        },
        priceScaleId: "volume",
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );

    volumeSeries.priceScale().applyOptions({
      scaleMargins: {
        top: 0.83,
        bottom: 0,
      },
      visible: false,
    });

    rsiSeries = chart.addSeries(
      LineSeries,
      {
        color: "#a78bfa",
        lineWidth: 2,
        priceScaleId: "right",
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 3,
        priceLineVisible: false,
        lastValueVisible: true,
        priceFormat: {
          type: "price",
          precision: 2,
          minMove: 0.01,
        },
        autoscaleInfoProvider: () => ({
          priceRange: { minValue: 0, maxValue: 100 },
        }),
      },
      1,
    );
    rsiSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.1, bottom: 0.1 },
      borderColor: "rgba(255, 255, 255, 0.08)",
    });
    rsiSeries.createPriceLine({
      price: 70,
      color: "rgba(241, 61, 94, 0.55)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: false,
      title: "70",
    });
    rsiSeries.createPriceLine({
      price: 50,
      color: "rgba(148, 163, 184, 0.35)",
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: false,
      title: "50",
    });
    rsiSeries.createPriceLine({
      price: 30,
      color: "rgba(0, 214, 143, 0.55)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: false,
      title: "30",
    });
    rsiPane = chart.panes()[1];
    if (rsiPane) {
      rsiPane.setPreserveEmptyPane(true);
      const startVisible = !!untrack(() => indicators()).rsi;
      rsiPane.setVisible(startVisible);
      if (startVisible) {
        rsiPane.setHeight(clampRsiHeight(rsiTargetHeight));
      }
    }

    srChannelPrimitive = new SRChannelPrimitive();

    const getPlotBounds = () => {
      if (!chart || !chartContainer) {
        return { width: 0, height: 0 };
      }
      const priceScaleWidth = Math.max(
        chart.priceScale("right").width(),
        rsiPane?.visible() ? (rsiSeries?.priceScale().width() ?? 0) : 0,
      );
      const width = Math.max(0, chartContainer.clientWidth - priceScaleWidth);
      const mainPane = chart.panes()[0];
      const height = mainPane
        ? mainPane.getHeight()
        : Math.max(0, chartContainer.clientHeight - chart.timeScale().height());
      return { width, height };
    };

    const pointerToAnchor = (
      x: number,
      y: number,
      applyMagnet: boolean,
    ): DrawingPoint | null => {
      if (!chart || !candlestickSeries || btcData.length === 0) return null;
      const ivSec = getIntervalSeconds(untrack(() => interval()));
      const time = coordToTime(x, btcData, chart.timeScale(), ivSec);
      const rawPrice = candlestickSeries.coordinateToPrice(y);
      if (time === null || rawPrice === null || !Number.isFinite(rawPrice)) {
        return null;
      }
      const price = snapPriceToCandle(
        Number(rawPrice),
        time,
        btcData,
        applyMagnet && untrack(() => magnetEnabled()),
      );
      return { time, price };
    };

    const handleDrawingPointerDown = (event: PointerEvent) => {
      if (!chart || !chartContainer || !candlestickSeries) return;
      if (!event.isPrimary) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;

      const rect = chartContainer.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const bounds = getPlotBounds();
      if (x < 0 || x > bounds.width || y < 0 || y > bounds.height) {
        return;
      }

      const tool = untrack(() => activeTool());

      if (tool === "ruler") {
        const anchor = pointerToAnchor(x, y, true);
        if (!anchor) return;
        event.preventDefault();
        event.stopPropagation();
        if (!rulerState || rulerState.locked) {
          rulerState = { start: anchor, end: anchor, locked: false };
        } else {
          rulerState = { ...rulerState, end: anchor, locked: true };
        }
        drawingsPrimitive?.setRuler(rulerState);
        return;
      }

      if (tool === "hline") {
        const anchor = pointerToAnchor(x, y, true);
        if (!anchor) return;
        event.preventDefault();
        event.stopPropagation();
        createAndSaveDrawing("hline", [anchor]);
        return;
      }

      if (
        tool === "trend" ||
        tool === "ray" ||
        tool === "rect" ||
        tool === "fib"
      ) {
        const anchor = pointerToAnchor(x, y, true);
        if (!anchor) return;
        event.preventDefault();
        event.stopPropagation();
        if (!draftDrawing) {
          draftDrawing = {
            id: "draft",
            symbol: untrack(() => activeAsset().symbol),
            type: tool,
            points: [anchor, anchor],
            style: { ...DEFAULT_DRAWING_STYLE },
            locked: false,
          };
          drawingsPrimitive?.setDraft(draftDrawing);
        } else {
          const first = draftDrawing.points[0];
          draftDrawing = null;
          drawingsPrimitive?.setDraft(null);
          createAndSaveDrawing(tool, [first, anchor]);
        }
        return;
      }

      if (untrack(() => drawingsVisible())) {
        const currentDrawings = untrack(() => drawings());
        const hit = hitTestDrawings(
          x,
          y,
          currentDrawings,
          untrack(() => selectedDrawingId()),
          projectDrawingPoint,
          bounds.width,
        );
        if (hit) {
          event.preventDefault();
          event.stopPropagation();
          rulerState = null;
          drawingsPrimitive?.setRuler(null);
          setSelectedDrawingId(hit.drawing.id);

          if (!hit.drawing.locked) {
            const startLogicalRaw = chart.timeScale().coordinateToLogical(x);
            const startPriceRaw = candlestickSeries.coordinateToPrice(y);
            if (startPriceRaw !== null && Number.isFinite(startPriceRaw)) {
              dragState = {
                drawingId: hit.drawing.id,
                pointerId: event.pointerId,
                kind: hit.kind,
                handleIndex: hit.handleIndex,
                startX: x,
                startY: y,
                startLogical:
                  startLogicalRaw !== null ? Number(startLogicalRaw) : null,
                startPrice: Number(startPriceRaw),
                origPoints: hit.drawing.points.map((p) => ({ ...p })),
                preSnapshot: cloneDrawings(currentDrawings),
                moved: false,
              };
              chart.applyOptions({
                handleScroll: {
                  pressedMouseMove: false,
                  horzTouchDrag: false,
                  vertTouchDrag: false,
                },
              });
              try {
                chartContainer.setPointerCapture(event.pointerId);
              } catch {
                // best-effort
              }
            }
          }
          return;
        }
      }

      setSelectedDrawingId(null);
      if (rulerState) {
        rulerState = null;
        drawingsPrimitive?.setRuler(null);
      }
    };

    const handleDrawingPointerMove = (event: PointerEvent) => {
      if (!chart || !chartContainer || !candlestickSeries) return;
      const rect = chartContainer.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;

      if (dragState && event.pointerId === dragState.pointerId) {
        if (
          !dragState.moved &&
          Math.hypot(x - dragState.startX, y - dragState.startY) > 2
        ) {
          dragState.moved = true;
        }
        if (!dragState.moved) return;

        const currentList = untrack(() => drawings());
        const idx = currentList.findIndex((d) => d.id === dragState?.drawingId);
        if (idx < 0) return;
        const ivSec = getIntervalSeconds(untrack(() => interval()));
        let nextPoints: DrawingPoint[];

        if (dragState.kind === "handle" && dragState.handleIndex >= 0) {
          const anchor = pointerToAnchor(x, y, true);
          if (!anchor) return;
          nextPoints = dragState.origPoints.map((p, i) =>
            i === dragState?.handleIndex ? anchor : { ...p },
          );
        } else {
          const currLogicalRaw = chart.timeScale().coordinateToLogical(x);
          const currPriceRaw = candlestickSeries.coordinateToPrice(y);
          if (currPriceRaw === null || !Number.isFinite(currPriceRaw)) return;
          const deltaPrice = Number(currPriceRaw) - dragState.startPrice;
          const deltaLogical =
            currLogicalRaw !== null && dragState.startLogical !== null
              ? Number(currLogicalRaw) - dragState.startLogical
              : 0;
          nextPoints = dragState.origPoints.map((p) => {
            const baseLogical = timeToLogical(p.time, btcData, ivSec);
            const shiftedTime =
              baseLogical !== null
                ? (logicalToTime(baseLogical + deltaLogical, btcData, ivSec) ??
                  p.time)
                : p.time;
            return {
              time: shiftedTime,
              price: p.price + deltaPrice,
            };
          });
        }

        const nextList = [...currentList];
        nextList[idx] = { ...currentList[idx], points: nextPoints };
        setDrawings(nextList);
        drawingsPrimitive?.setDrawings(nextList);
        return;
      }

      if (draftDrawing) {
        const anchor = pointerToAnchor(x, y, true);
        if (!anchor) return;
        draftDrawing = {
          ...draftDrawing,
          points: [draftDrawing.points[0], anchor],
        };
        drawingsPrimitive?.setDraft(draftDrawing);
        return;
      }

      if (rulerState && !rulerState.locked) {
        const anchor = pointerToAnchor(x, y, true);
        if (!anchor) return;
        rulerState = { ...rulerState, end: anchor };
        drawingsPrimitive?.setRuler(rulerState);
        return;
      }

      if (
        untrack(() => activeTool()) === "select" &&
        untrack(() => drawingsVisible())
      ) {
        const bounds = getPlotBounds();
        if (x >= 0 && x <= bounds.width && y >= 0 && y <= bounds.height) {
          const hit = hitTestDrawings(
            x,
            y,
            untrack(() => drawings()),
            untrack(() => selectedDrawingId()),
            projectDrawingPoint,
            bounds.width,
          );
          const nextHover = hit?.drawing.id ?? null;
          if (nextHover !== hoveredDrawingId) {
            hoveredDrawingId = nextHover;
            drawingsPrimitive?.setSelection(
              untrack(() => selectedDrawingId()),
              hoveredDrawingId,
            );
          }
          if (hit) {
            chartContainer.style.cursor = hit.drawing.locked
              ? "pointer"
              : hit.kind === "handle"
                ? "grab"
                : "move";
          } else {
            chartContainer.style.cursor = "";
          }
        } else if (hoveredDrawingId !== null) {
          hoveredDrawingId = null;
          drawingsPrimitive?.setSelection(
            untrack(() => selectedDrawingId()),
            null,
          );
          chartContainer.style.cursor = "";
        }
      }
    };

    const handleDrawingPointerUp = (event: PointerEvent) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const finished = dragState;
      dragState = undefined;
      if (chart) {
        chart.applyOptions({
          handleScroll: {
            pressedMouseMove: true,
            horzTouchDrag: true,
            vertTouchDrag: false,
          },
        });
      }
      try {
        chartContainer?.releasePointerCapture(finished.pointerId);
      } catch {
        // already released
      }
      if (finished.moved) {
        const currentList = untrack(() => drawings());
        const updated = currentList.find((d) => d.id === finished.drawingId);
        if (updated) {
          const symbol = untrack(() => activeAsset().symbol);
          pushUndoSnapshot(finished.preSnapshot);
          drawingsCache.set(symbol, cloneDrawings(currentList));
          void persistUpdateDrawing(
            updated,
            { points: updated.points },
            finished.preSnapshot,
          );
        }
      }
    };

    const handleDrawingKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (draftDrawing) {
          draftDrawing = null;
          drawingsPrimitive?.setDraft(null);
        }
        if (rulerState) {
          rulerState = null;
          drawingsPrimitive?.setRuler(null);
        }
        if (untrack(() => activeTool()) !== "select") {
          setActiveTool("select");
        } else if (untrack(() => selectedDrawingId())) {
          setSelectedDrawingId(null);
        }
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        if (untrack(() => selectedDrawingId())) {
          event.preventDefault();
          deleteSelectedDrawing();
        }
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        event.key.toLowerCase() === "z"
      ) {
        if (undoStack.length > 0) {
          event.preventDefault();
          undoLastDrawingAction();
        }
      }
    };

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

      if (untrack(() => indicators()).rsi && rsiSeries) {
        const rsiPoint = param.seriesData.get(rsiSeries) as
          { value?: number } | undefined;
        if (
          rsiPoint &&
          typeof rsiPoint.value === "number" &&
          Number.isFinite(rsiPoint.value)
        ) {
          setRsiLegendValue(rsiPoint.value);
        } else {
          setRsiLegendValue(rsiLatestValue);
        }
      }

      if (lastTooltipTime === (param.time as number) && cachedTooltipData) {
        return;
      }

      const candle = param.seriesData.get(candlestickSeries) as
        BTCData | undefined;
      if (!candle || !("close" in candle)) {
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
        ? (param.seriesData.get(volumeSeries) as HistogramData | undefined)
        : undefined;
      const formattedVolume = formatLegendVolume(volumeVal?.value);

      const snapY = candlestickSeries.priceToCoordinate(candle.close);
      const change = candle.close - candle.open;
      const changePct = candle.open > 0 ? (change / candle.open) * 100 : 0;

      lastTooltipTime = param.time as number;
      cachedTooltipData = {
        time: dateStr,
        open: formatTooltipPrice(candle.open),
        high: formatTooltipPrice(candle.high),
        low: formatTooltipPrice(candle.low),
        close: formatTooltipPrice(candle.close),
        openRaw: candle.open,
        closeRaw: candle.close,
        changeVal: formatSignedPrice(change),
        changePct: `${change >= 0 ? "+" : ""}${changePct.toFixed(2)}%`,
        volume: formattedVolume,
        currencySymbol: "$",
        changeColor: change >= 0 ? "text-emerald-400" : "text-rose-400",
      };

      setLegendData({
        ...cachedTooltipData,
        x: param.point.x,
        y: param.point.y,
        snapY: snapY ?? param.point.y,
      } as TooltipData);
    });

    chart.timeScale().subscribeVisibleLogicalRangeChange((logicalRange) => {
      updateViewModified(logicalRange);
      if (
        !logicalRange ||
        loadingMoreRef ||
        suppressLoadMore ||
        btcData.length === 0
      ) {
        return;
      }
      if (logicalRange.from <= 200) {
        if (loadMoreTimer) clearTimeout(loadMoreTimer);
        loadMoreTimer = setTimeout(() => {
          void fetchMoreHistoricalData();
        }, 100);
      }
    });

    const handlePanePointerDown = () => {
      chartPointerDown = true;
    };

    const handlePanePointerUp = () => {
      if (!chartPointerDown) return;
      chartPointerDown = false;
      scheduleResetButtonOffsetSync();
      if (!rsiPane || !rsiPane.visible()) return;
      const height = rsiPane.getHeight();
      if (height > 0 && Math.abs(height - rsiTargetHeight) >= 4) {
        scheduleSaveRsiHeight(height);
      }
    };

    const applyChartSize = () => {
      if (!chart || !chartContainer) return;
      const width = chartContainer.clientWidth;
      const height = chartContainer.clientHeight;
      if (width > 0 && height > 0) {
        chart.applyOptions({ width, height });
        scheduleResetButtonOffsetSync();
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
      resizeObserver = new ResizeObserver(() => scheduleChartResize());
      resizeObserver.observe(chartContainer);
    }
    chartContainer.addEventListener("pointerdown", handleDrawingPointerDown, {
      capture: true,
    });
    chartContainer.addEventListener("pointerdown", handlePanePointerDown);
    window.addEventListener("pointermove", handleDrawingPointerMove);
    window.addEventListener("pointerup", handleDrawingPointerUp);
    window.addEventListener("pointercancel", handleDrawingPointerUp);
    window.addEventListener("pointerup", handlePanePointerUp);
    window.addEventListener("pointercancel", handlePanePointerUp);
    window.addEventListener("keydown", handleDrawingKeyDown);
    window.addEventListener("resize", handleResize);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    setChartReady(true);
    scheduleResetButtonOffsetSync();

    return () => {
      disposed = true;
      clearWsReconnect();
      cancelLiveUpdate();
      historyAbort?.abort();
      historyAbort = undefined;
      drawingsFetchAbort?.abort();
      drawingsFetchAbort = undefined;
      cancelTailSync();
      loadMoreAbort?.abort();
      loadMoreAbort = undefined;
      if (ws) {
        const socket = ws;
        ws = undefined;
        closeSocketQuietly(socket);
      }
      chartContainer?.removeEventListener(
        "pointerdown",
        handleDrawingPointerDown,
        { capture: true },
      );
      chartContainer?.removeEventListener("pointerdown", handlePanePointerDown);
      window.removeEventListener("pointermove", handleDrawingPointerMove);
      window.removeEventListener("pointerup", handleDrawingPointerUp);
      window.removeEventListener("pointercancel", handleDrawingPointerUp);
      window.removeEventListener("pointerup", handlePanePointerUp);
      window.removeEventListener("pointercancel", handlePanePointerUp);
      window.removeEventListener("keydown", handleDrawingKeyDown);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("error", handler);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (resizeObserver) resizeObserver.disconnect();
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      if (resetOffsetRafId !== null) cancelAnimationFrame(resetOffsetRafId);
      if (loadMoreTimer) clearTimeout(loadMoreTimer);
      if (crosshairRafId !== null) cancelAnimationFrame(crosshairRafId);
      if (wsPingInterval !== undefined) window.clearInterval(wsPingInterval);
      if (rsiHeightSaveTimer !== undefined) {
        window.clearTimeout(rsiHeightSaveTimer);
      }
      if (drawingToastTimer !== undefined) {
        window.clearTimeout(drawingToastTimer);
      }
      cancelAssetDrag();
      if (favoriteToastTimer !== undefined)
        window.clearTimeout(favoriteToastTimer);
      srChannelPrimitive?.clear();
      extremesPrimitive?.setSuspended(true);
      srAttached = false;
      srChannels = [];
      srStructureKey = "";
      rsiClosedState = null;
      rsiLatestValue = null;
      rsiLastTs = 0;
      rsiStructureKey = "";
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
        rsiSeries = undefined;
        rsiPane = undefined;
        srChannelPrimitive = undefined;
        extremesPrimitive = undefined;
        drawingsPrimitive = undefined;
      }
    };
  });

  createEffect(
    () => isLoadingMore(),
    (loading) => {
      loadingMoreRef = loading;
    },
  );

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
        "w-full px-2.5 py-2 text-[11px] font-semibold hover:bg-white/[0.04] flex items-center justify-between gap-2 transition-colors border-l-2",
        activeAsset().symbol === asset.symbol
          ? "border-indigo-500 bg-white/[0.05] text-white"
          : "border-transparent text-slate-300",
        draggingAsset() === asset.symbol
          ? "opacity-90 bg-[var(--color-surface-hover)] shadow-lg rounded-md"
          : "",
        dragOverAsset() === asset.symbol && draggingAsset() !== asset.symbol
          ? "bg-indigo-500/10 ring-1 ring-inset ring-indigo-500/40"
          : "",
      ]}
      style={favoriteRowStyle(asset.symbol)}
    >
      <button
        type="button"
        class="touch-none cursor-grab active:cursor-grabbing p-1 -m-1 text-slate-500 hover:text-slate-300 shrink-0 rounded"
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
        class="flex items-center gap-1.5 min-w-0 flex-1 text-left py-0.5 rounded"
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
        <span class="text-[var(--color-text-dim)]">/USDC</span>
      </button>
      <div class="flex items-center gap-0.5 shrink-0">
        <button
          type="button"
          aria-label="Pin to top"
          title="Pin to top"
          class="p-1 hover:bg-white/[0.08] rounded transition-colors cursor-pointer text-slate-400 hover:text-amber-300"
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
          class="p-1 hover:bg-white/[0.08] rounded transition-colors cursor-pointer"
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
          "w-full px-3 py-2 text-[11px] font-semibold hover:bg-white/[0.04] flex items-center justify-between gap-2 transition-colors border-l-2",
          activeAsset().symbol === asset.symbol
            ? "border-indigo-500 bg-white/[0.05] text-white"
            : "border-transparent text-slate-300",
        ]}
      >
        <button
          type="button"
          class="flex items-center gap-1.5 min-w-0 flex-1 text-left rounded"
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
          <span class="text-[var(--color-text-dim)]">/USDC</span>
        </button>
        <div class="flex items-center gap-1.5">
          <span class="font-mono text-[9px] text-[var(--color-text-dim)] shrink-0 uppercase">
            {asset.name}
          </span>
          <button
            type="button"
            aria-label={
              isFavorite() ? "Remove from favorites" : "Add to favorites"
            }
            title={isFavorite() ? "Remove from favorites" : "Add to favorites"}
            class="p-1 hover:bg-white/[0.08] rounded transition-colors cursor-pointer"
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
                  : "text-slate-600 hover:text-slate-300",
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
      {/* ===== COMPACT LAYOUT ===== */}
      <div class="relative z-50 bg-[var(--color-surface)] border-b border-[var(--color-border)] sm:hidden">
        {/* Row 1: Symbol + Price + Status + Countdown + Connection */}
        <div class="flex items-center justify-between px-4 pt-3 pb-2">
          <div class="flex flex-col">
            <div class="relative">
              <button
                type="button"
                onClick={() => {
                  if (showAssetMenu()) closeAssetMenu();
                  else setShowAssetMenu(true);
                }}
                class="flex items-center gap-1.5 text-sm font-bold text-white rounded-md"
              >
                <span class="text-white">{activeAsset().symbol}</span>
                <span class="text-[var(--color-text-dim)] font-medium">
                  / USDC
                </span>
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
                <div class="panel-enter absolute left-0 top-full mt-1.5 w-64 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl z-50 overflow-hidden flex flex-col">
                  <div class="p-2 border-b border-[var(--color-border)]">
                    <input
                      type="text"
                      placeholder="Search pair..."
                      class="terminal-control w-full px-2.5 py-1.5 text-[11px] font-medium placeholder:text-slate-500"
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
                      <div class="px-3 py-1.5 text-[9px] font-semibold text-amber-400 uppercase tracking-widest border-b border-[var(--color-border)] mb-1 flex items-center gap-1">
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
                    <div class="px-3 py-1.5 text-[9px] font-semibold text-[var(--color-text-dim)] uppercase tracking-widest border-b border-[var(--color-border)] mb-1">
                      Spot Pairs
                    </div>
                    <For each={visibleAssets()}>
                      {(asset) => renderSpotPairRow(asset)}
                    </For>
                  </div>
                </div>
              </Show>
            </div>
            <div class="text-[22px] font-mono font-bold text-[#00d68f] leading-tight mt-0.5 tabular-nums">
              {formatCryptoPrice(currentPrice(), "USD")}
            </div>
          </div>
          <div class="flex items-center gap-2">
            <Show when={isUpdating()}>
              <span
                role="status"
                aria-label="Updating chart data"
                class="inline-flex h-5 w-5 items-center justify-center"
              >
                <span class="w-3 h-3 rounded-full border-2 border-white/15 border-t-indigo-400 animate-spin" />
              </span>
            </Show>
            <Show when={countdownText()}>
              <span
                data-testid="candle-countdown"
                title="Time until current candle closes"
                class="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] bg-white/[0.03] px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-300 tabular-nums"
              >
                <svg
                  class="w-3 h-3 text-slate-400 shrink-0"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="1.8"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M12 6v6l4 2m6-2a10 10 0 11-20 0 10 10 0 0120 0z"
                  />
                </svg>
                {countdownText()}
              </span>
            </Show>
            {wsConnected() ? <IconPulse /> : <IconWifiOff />}
          </div>
        </div>

        {/* Row 2: Favorite intervals + dropdown */}
        <div class="flex items-center gap-1.5 px-4 pb-2 overflow-x-auto no-scrollbar">
          <For each={sortedFavoriteIntervals()}>
            {(fav) => {
              const opt = intervals.find((i) => i.value === fav);
              return opt ? (
                <button
                  type="button"
                  data-favorite-interval={opt.value}
                  class={[
                    "px-2.5 py-1.5 text-[12px] font-semibold rounded-md shrink-0 transition-colors",
                    interval() === opt.value
                      ? "bg-[var(--color-accent)] text-white"
                      : "bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-slate-200",
                  ]}
                  onClick={() => setInterval(opt.value)}
                >
                  {opt.label}
                </button>
              ) : null;
            }}
          </For>
          <div class="relative shrink-0 ml-auto" ref={compactIntervalRef}>
            <button
              type="button"
              class="flex items-center gap-1 px-2.5 py-1.5 text-[12px] font-semibold rounded-md bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-slate-200 transition-colors"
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
                  stroke-width="1.8"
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
              <div class="panel-enter absolute top-full right-0 mt-1.5 z-50 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl py-1 min-w-35">
                <For each={intervals}>
                  {(opt) => (
                    <div
                      data-interval-option={opt.value}
                      class="w-full flex items-center gap-2 px-3 py-2 text-[12px] text-slate-300 hover:bg-white/[0.05] transition-colors cursor-pointer"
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
                        class="p-0.5 rounded"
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
                            "w-3.5 h-3.5",
                            favoriteIntervals().includes(opt.value)
                              ? "text-amber-400"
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
                      <span class="font-mono">{opt.label}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>

        {/* Row 3: Indicators */}
        <div class="px-4 pb-2.5">
          <div class="relative">
            <button
              type="button"
              onClick={() => setShowIndicatorMenu(!showIndicatorMenu())}
              class={[
                "flex items-center gap-2 px-3 py-2 rounded-md border text-[11px] font-semibold uppercase tracking-wider transition-[background-color,border-color,color] w-full justify-center",
                activeOverlayLabels().length > 0
                  ? "bg-indigo-500/[0.1] border-indigo-500/30 text-indigo-200"
                  : "bg-white/[0.04] border-[var(--color-border)] text-slate-300 hover:bg-white/[0.08]",
              ]}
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
              <span>
                {activeOverlayLabels().length > 0
                  ? `Indicators · ${activeOverlayLabels().join(" · ")}`
                  : "Select Indicators"}
              </span>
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
              <div class="panel-enter absolute left-0 right-0 top-full mt-1.5 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl z-50 py-1 max-h-[50vh] overflow-y-auto no-scrollbar">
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
                        "w-full text-left px-4 py-2.5 text-[11px] font-semibold uppercase tracking-widest transition-colors flex items-center gap-3 hover:bg-white/[0.05]",
                        indicators()[ind.key]
                          ? ind.textColor
                          : "text-slate-400",
                      ]}
                    >
                      <div
                        class={[
                          "w-2.5 h-2.5 rounded-sm shrink-0",
                          ind.color,
                          indicators()[ind.key] ? "opacity-100" : "opacity-25",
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
                            stroke-width="2.5"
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
      <div class="relative z-50 hidden flex-wrap items-center justify-between px-2 py-1 bg-[var(--color-surface)] border-b border-[var(--color-border)] sm:flex">
        <div class="flex items-center gap-1">
          {/* Symbol Info */}
          <div class="relative flex items-center gap-2 pr-3 pl-2 py-1 border-r border-[var(--color-border)] mr-2">
            <button
              type="button"
              onClick={() => {
                if (showAssetMenu()) closeAssetMenu();
                else setShowAssetMenu(true);
              }}
              class="flex items-center gap-1 text-xs font-bold text-white hover:text-indigo-300 transition-colors rounded-md px-1 py-0.5"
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
              <div class="panel-enter absolute left-0 top-full mt-1.5 w-64 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl z-50 overflow-hidden flex flex-col">
                <div class="p-2 border-b border-[var(--color-border)]">
                  <input
                    type="text"
                    placeholder="Search pair..."
                    class="terminal-control w-full px-2.5 py-1.5 text-[11px] font-medium placeholder:text-slate-500"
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
                    <div class="px-3 py-1.5 text-[9px] font-semibold text-amber-400 uppercase tracking-widest border-b border-[var(--color-border)] mb-1 flex items-center gap-1">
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
                  <div class="px-3 py-1.5 text-[9px] font-semibold text-[var(--color-text-dim)] uppercase tracking-widest border-b border-[var(--color-border)] mb-1 flex items-center gap-1">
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
            <div class="text-[13px] font-mono font-semibold text-[#00d68f] ml-1.5 min-w-[6.5rem] tabular-nums">
              {formatCryptoPrice(currentPrice(), "USD")}
            </div>
          </div>

          {/* Time Intervals */}
          <div class="flex items-center gap-1 mr-3">
            <For each={sortedFavoriteIntervals()}>
              {(fav) => {
                const opt = intervals.find((i) => i.value === fav);
                return opt ? (
                  <button
                    type="button"
                    data-favorite-interval={opt.value}
                    class={[
                      "px-2 py-1 text-[11px] font-mono font-semibold rounded-md transition-colors",
                      interval() === opt.value
                        ? "bg-[var(--color-accent)] text-white"
                        : "bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-slate-100",
                    ]}
                    onClick={() => setInterval(opt.value)}
                  >
                    {opt.label}
                  </button>
                ) : null;
              }}
            </For>
            <div class="relative" ref={wideIntervalRef}>
              <button
                type="button"
                class="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-white/[0.05] transition-colors"
                onClick={() => setShowIntervalDropdown(!showIntervalDropdown())}
                aria-label="Manage favorite intervals"
              >
                <svg
                  class="w-3.5 h-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <title>More options</title>
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="1.8"
                    d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
                  />
                </svg>
              </button>
              <Show when={showIntervalDropdown() && !isCompact()}>
                <div class="panel-enter absolute top-full left-0 mt-1.5 z-50 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl py-1 min-w-35">
                  <For each={intervals}>
                    {(opt) => (
                      <div
                        data-interval-option={opt.value}
                        class="w-full flex items-center gap-2 px-3 py-1.5 text-[11px] text-slate-300 hover:bg-white/[0.05] transition-colors cursor-pointer"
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
                          class="p-0.5 rounded"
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
                                ? "text-amber-400"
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
                        <span class="font-mono">{opt.label}</span>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </div>

          {/* Indicators Button */}
          <div class="relative">
            <button
              type="button"
              onClick={() => setShowIndicatorMenu(!showIndicatorMenu())}
              aria-label="Indicators"
              title="Indicators"
              class={[
                "flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-semibold transition-[background-color,border-color,color] duration-150",
                activeOverlayLabels().length > 0
                  ? "bg-indigo-500/[0.12] border-indigo-500/35 text-indigo-200"
                  : "border-transparent text-slate-400 hover:text-white hover:bg-white/[0.05]",
              ]}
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
              <Show when={activeOverlayLabels().length > 0}>
                <span class="text-[10px] font-mono tracking-wider">
                  {activeOverlayLabels().join(" · ")}
                </span>
              </Show>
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
              <div class="panel-enter absolute left-0 top-full mt-1.5 w-52 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl z-50 py-1 max-h-[70vh] overflow-y-auto no-scrollbar">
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
                        "w-full text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest transition-colors flex items-center gap-2.5 hover:bg-white/[0.05]",
                        indicators()[ind.key]
                          ? ind.textColor
                          : "text-slate-400",
                      ]}
                    >
                      <div
                        class={[
                          "w-2 h-2 rounded-xs shrink-0",
                          ind.color,
                          indicators()[ind.key] ? "opacity-100" : "opacity-25",
                        ]}
                      />
                      <span class="grow">{ind.label}</span>
                      <Show when={indicators()[ind.key]}>
                        <div class="w-1.5 h-1.5 bg-indigo-400 rounded-full" />
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <Show when={isUpdating()}>
            <span
              role="status"
              aria-live="polite"
              class="panel-enter inline-flex items-center gap-1.5 rounded-md border border-indigo-500/25 bg-indigo-500/[0.08] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-indigo-200"
            >
              <span class="w-2.5 h-2.5 rounded-full border border-white/15 border-t-indigo-400 animate-spin" />
              <span>Updating</span>
            </span>
          </Show>
          <Show when={countdownText()}>
            <span
              data-testid="candle-countdown"
              title="Time until current candle closes"
              class="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-white/[0.03] px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-300 tabular-nums"
            >
              <svg
                class="w-3 h-3 text-slate-400 shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="1.8"
                aria-hidden="true"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M12 6v6l4 2m6-2a10 10 0 11-20 0 10 10 0 0120 0z"
                />
              </svg>
              {countdownText()}
            </span>
          </Show>
          <div class="flex items-center gap-2 px-2 border-l border-[var(--color-border)]">
            <div class="flex items-center">
              {wsConnected() ? <IconPulse /> : <IconWifiOff />}
            </div>
          </div>
        </div>
      </div>

      {/* ===== MAIN BODY: Left Drawing Rail + Chart Viewport ===== */}
      <div class="flex items-stretch w-full">
        <DrawingToolbar
          activeTool={activeTool()}
          onSelectTool={handleSelectTool}
          magnetEnabled={magnetEnabled()}
          onToggleMagnet={() => setMagnetEnabled((on) => !on)}
          drawingsVisible={drawingsVisible()}
          onToggleVisible={() => setDrawingsVisible((v) => !v)}
          canUndo={undoCount() > 0}
          onUndo={undoLastDrawingAction}
          drawingCount={drawings().length}
          onClearAll={clearAllDrawingsForSymbol}
        />

        <div class="chart-viewport relative flex-1 min-w-0 group cursor-crosshair touch-action-none bg-[var(--color-surface)]">
          <div ref={chartContainer} class="w-full h-full" />

          {/* Selected Drawing Style Bar */}
          <Show when={selectedDrawing()}>
            {(drawing) => (
              <DrawingStyleBar
                drawing={drawing()}
                onUpdateStyle={updateSelectedStyle}
                onToggleLock={toggleSelectedLock}
                onDelete={deleteSelectedDrawing}
                onClose={() => setSelectedDrawingId(null)}
              />
            )}
          </Show>

          {/* Floating Reset View Button (bottom-right of plot area) */}
          <Show
            when={
              chartReady() &&
              !(historyLoading() && historyState() === null) &&
              historyState()?.result.status === "ready" &&
              !error()
            }
          >
            <button
              type="button"
              data-testid="chart-reset-view"
              onClick={resetChartView}
              aria-label="Reset chart zoom and position"
              title="Reset chart zoom & position"
              style={`right: ${resetBtnOffset().right}px; bottom: ${resetBtnOffset().bottom}px;`}
              class={[
                "absolute z-10 inline-flex h-7 w-7 items-center justify-center rounded-md border backdrop-blur-xs transition-[opacity,background-color,border-color,color,transform] duration-150 cursor-pointer active:scale-95",
                isViewModified()
                  ? "opacity-95 bg-indigo-500/20 border-indigo-500/45 text-indigo-200 hover:bg-indigo-500/30 hover:border-indigo-400/70 hover:text-white shadow-lg"
                  : "opacity-65 hover:opacity-100 bg-[var(--color-surface-elevated)]/85 border-[var(--color-border)] text-slate-400 hover:bg-[var(--color-surface-hover)] hover:border-[var(--color-border-strong)] hover:text-white shadow-md",
              ]}
            >
              <svg
                class="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M3 12a9 9 0 1 0 3-6.708L3 8"
                />
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M3 3v5h5"
                />
              </svg>
            </button>
          </Show>

          <Errored
            fallback={(err, reset) => (
              <div class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[var(--color-surface)]/92 backdrop-blur-xs">
                <div class="badge-directive text-rose-300 border-rose-500/40 px-4 py-2.5 bg-rose-500/[0.08]">
                  Critical Failure: {String(err())}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    reset();
                    retryCurrentError();
                  }}
                  class="px-3.5 py-1.5 text-xs font-semibold bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white rounded-lg transition-colors"
                >
                  Retry
                </button>
              </div>
            )}
          >
            <Show when={historyLoading() && historyState() === null}>
              <div class="absolute inset-0 z-20 flex items-center justify-center bg-[var(--color-surface)]/85 backdrop-blur-xs">
                <div class="flex items-center gap-2.5 text-[11px] font-mono text-slate-400 uppercase tracking-wider">
                  <span class="w-4 h-4 rounded-full border-2 border-white/10 border-t-indigo-400 animate-spin" />
                  <span>Loading market</span>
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
                class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[var(--color-surface)]/92 backdrop-blur-xs"
              >
                <div class="badge-directive text-rose-300 border-rose-500/40 px-4 py-2.5 bg-rose-500/[0.08]">
                  {message()}
                </div>
                <button
                  type="button"
                  onClick={retryCurrentError}
                  class="px-3.5 py-1.5 text-xs font-semibold bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white rounded-lg transition-colors"
                >
                  Retry
                </button>
              </div>
            )}
          </Show>

          {/* Legend Overlay */}
          <div class="absolute top-2 left-2.5 z-30 pointer-events-none flex flex-col gap-1 select-none overflow-hidden max-w-[calc(100%-24px)]">
            <Show when={legendData()}>
              {(t) => {
                const summary = () => getLegendSummary(t());
                return (
                  <>
                    <div class="text-[10px] font-semibold leading-relaxed tabular-nums sm:hidden">
                      <div class="text-slate-300">
                        {activeAsset().symbol}/USDC · Hyperliquid ·{" "}
                        {interval().toUpperCase()}
                      </div>
                      <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono">
                        <span class={summary().color}>
                          {summary().closePriceStr}
                        </span>
                        <span class={summary().color}>
                          {summary().changeStr}
                        </span>
                        <span class={summary().color}>
                          ({summary().changePctStr})
                        </span>
                        <Show when={indicators().volume}>
                          <span class="text-slate-500">Vol</span>
                          <span class={summary().color}>{t().volume}</span>
                        </Show>
                      </div>
                    </div>

                    <div class="bg-[var(--color-bg)]/65 border border-white/[0.06] px-2 py-1 rounded-md w-fit hidden flex-wrap items-center gap-x-2 text-[11px] leading-tight font-semibold whitespace-nowrap tabular-nums backdrop-blur-xs sm:flex">
                      <span class="text-slate-200">
                        {activeAsset().symbol}/USDC · {interval().toUpperCase()}{" "}
                        · Hyperliquid
                      </span>
                      <div class="flex items-center gap-1.5 ml-1 font-mono text-[10px]">
                        <span class="text-slate-500 font-medium">O</span>
                        <span class={t().changeColor}>{t().open}</span>
                        <span class="text-slate-500 font-medium ml-1">H</span>
                        <span class={t().changeColor}>{t().high}</span>
                        <span class="text-slate-500 font-medium ml-1">L</span>
                        <span class={t().changeColor}>{t().low}</span>
                        <span class="text-slate-500 font-medium ml-1">C</span>
                        <span class={summary().color}>
                          {summary().closePriceStr}
                        </span>
                        <span class={[summary().color, "ml-1"]}>
                          {summary().changeStr}
                        </span>
                        <span class={summary().color}>
                          ({summary().changePctStr})
                        </span>
                        <Show when={indicators().volume}>
                          <span class="text-slate-500 font-medium ml-1.5">
                            Vol
                          </span>
                          <span class={summary().color}>{t().volume}</span>
                        </Show>
                      </div>
                    </div>

                    <Show when={indicators().srChannel}>
                      <div class="bg-[var(--color-bg)]/65 border border-white/[0.06] px-2 py-1 rounded-md w-fit flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] leading-none font-semibold tabular-nums backdrop-blur-xs">
                        <span class="text-sky-300">SR Channel</span>
                        <span class="flex items-center gap-1.5 text-slate-300">
                          <span class="h-2.5 w-2.5 rounded-[3px] border border-[#f13d5e]/60 bg-[#f13d5e]/20" />
                          Resistance
                        </span>
                        <span class="flex items-center gap-1.5 text-slate-300">
                          <span class="h-2.5 w-2.5 rounded-[3px] border border-[#00d68f]/60 bg-[#00d68f]/20" />
                          Support
                        </span>
                        <span class="flex items-center gap-1.5 text-slate-300">
                          <span class="h-2.5 w-2.5 rounded-[3px] border border-slate-400/55 bg-slate-400/18" />
                          Inside
                        </span>
                      </div>
                    </Show>

                    <Show when={indicators().rsi && rsiLegendValue() !== null}>
                      <div class="bg-[var(--color-bg)]/65 border border-white/[0.06] px-2 py-1 rounded-md w-fit flex items-center gap-2 text-[10px] leading-none font-semibold tabular-nums backdrop-blur-xs">
                        <span class="text-violet-300">
                          RSI({DEFAULT_RSI_PERIOD})
                        </span>
                        <span
                          data-testid="rsi-legend-value"
                          class="font-mono text-slate-100"
                        >
                          {(rsiLegendValue() ?? 0).toFixed(2)}
                        </span>
                      </div>
                    </Show>
                  </>
                );
              }}
            </Show>
          </div>
        </div>
      </div>

      <Show when={favoriteToast()}>
        {(message) => (
          <div
            role="alert"
            data-testid="favorite-save-error"
            class="toast-enter fixed bottom-4 left-1/2 -translate-x-1/2 z-[100] max-w-[90vw] rounded-lg border border-rose-500/40 bg-[#1a1014]/95 px-3.5 py-2 text-[11px] font-mono text-rose-100 shadow-2xl backdrop-blur-md"
          >
            {message()}
          </div>
        )}
      </Show>

      <Show when={drawingToast()}>
        {(message) => (
          <div
            role="alert"
            data-testid="drawing-save-error"
            class="toast-enter fixed bottom-16 left-1/2 -translate-x-1/2 z-[100] max-w-[90vw] rounded-lg border border-amber-500/40 bg-[#1b1710]/95 px-3.5 py-2 text-[11px] font-mono text-amber-100 shadow-2xl backdrop-blur-md"
          >
            {message()}
          </div>
        )}
      </Show>
    </div>
  );
}
