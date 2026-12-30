import {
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
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { createDrawingController } from "../lib/chart/drawing-controller";
import {
  type BTCData,
  cloneCandles,
  deleteHistoryCache,
  describeHistoryError,
  fetchHistoricalData,
  fetchHistoryWithRetry,
  formatCandleCountdown,
  HISTORY_CACHE_TTL_MS,
  type HistoryLoadResult,
  hasCandleGap,
  isAbortError,
  isCacheWithinCurrentBucket,
  isCandleClosed,
  mergeTailCandles,
  readHistoryCache,
  refreshHistoryCacheTail,
  TAIL_SYNC_BARS,
  writeHistoryCache,
} from "../lib/chart/history-client";
import { HL_INTERVAL_MAP, SUPPORTED_ASSETS } from "../lib/constants";
import { sortIntervalsAsc } from "../lib/favorites-order";
import { formatCompact, formatCryptoPrice } from "../lib/format";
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
import type { AssetConfig, Interval } from "../lib/types";
import {
  ChartHeader,
  isInterval,
  SUPPORTED_ASSET_MAP,
  sanitizeIntervals,
} from "./ChartHeader";
import { DrawingStyleBar, DrawingToolbar } from "./DrawingToolbar";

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

interface AxisMetrics {
  priceScaleWidth: number;
  mainPaneHeight: number;
  rsiPaneTop: number;
  rsiPaneHeight: number;
  rsiVisible: boolean;
}

interface LiveBadgeState {
  top: number;
  visible: boolean;
  bullish: boolean;
  priceText: string;
}

const INDICATOR_KEYS = ["volume", "srChannel", "rsi"] as const;
const VOLUME_UP_COLOR = "rgba(0, 214, 143, 0.36)";
const VOLUME_DOWN_COLOR = "rgba(241, 61, 94, 0.36)";
const GRID_COLOR = "rgba(148, 163, 184, 0.045)";
const BULL_COLOR = "#00d68f";
const BEAR_COLOR = "#f13d5e";

// Shared style for both main and RSI pane reset buttons so they match exactly.
const RESET_BTN_CLASS =
  "inline-flex w-6 h-6 items-center justify-center rounded-[6px] border border-[#2b3042] bg-[#171a24] text-[#94a3b8] hover:bg-[#1e1f3a] hover:border-[#6366f1] hover:text-[#c7d2fe] transition-opacity duration-150 cursor-pointer active:scale-95 focus-visible:opacity-100 focus-visible:pointer-events-auto";

const DEFAULT_VISIBLE_BARS = 100;
const DEFAULT_BAR_SPACING = 6;
const DEFAULT_RIGHT_OFFSET = 12;

const DEFAULT_VISIBLE_BARS_MOBILE = 52;
const DEFAULT_BAR_SPACING_MOBILE = 5;
const DEFAULT_RIGHT_OFFSET_MOBILE = 5;
const MOBILE_RSI_MAX_HEIGHT = 104;

const MIN_BAR_SPACING = 0.5;

const WS_PING_INTERVAL_MS = 25_000;
const WS_STALE_TIMEOUT_MS = 70_000;
const WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const WS_CANDLE_STALL_MS = 20_000;
const CANDLE_RESYNC_COOLDOWN_MS = 20_000;
const BACKGROUND_RESYNC_MIN_MS = 3_000;
const FOREGROUND_RECOVERY_THROTTLE_MS = 1_500;
const TITLE_THROTTLE_MS = 500;
const MAX_SUB_VOL_ENTRIES = 120;

const formatAxisPrice = (price: number, compact: boolean): string => {
  if (!compact) return formatCryptoPrice(price, "USD");
  if (!Number.isFinite(price)) return "—";
  const abs = Math.abs(price);
  if (abs >= 10_000) {
    return Math.round(price).toLocaleString("en-US");
  }
  if (abs >= 1_000) {
    return price.toLocaleString("en-US", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 1,
    });
  }
  return formatCryptoPrice(price, "USD")
    .replace(/^\$/, "")
    .replace(/^-\$/, "-");
};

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

const safeWsSend = (socket: WebSocket, payload: unknown): boolean => {
  if (socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
};

const ResetIcon = () => (
  <svg
    class="w-3.5 h-3.5"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
    <path d="M3 3v5h5" />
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
  let axisSyncRafId: number | null = null;
  let lastLivePriceY: number | null = null;
  let lastPriceLineBullish: boolean | null = null;

  let originalDocTitle = "";
  let lastTabTitle = "";
  let lastTabSymbol = "";
  let lastTitleUpdateAt = 0;
  let titleTrailingTimer: number | undefined;

  let srChannelPrimitive: SRChannelPrimitive | undefined;
  let extremesPrimitive: ExtremesPrimitive | undefined;
  let srChannels: SRChannel[] = [];
  let srStructureKey = "";
  let srAttached = false;

  let ws: WebSocket | undefined;
  let wsPingInterval: number | undefined;
  let wsHandshakeTimer: number | undefined;
  let wsReconnectTimer: number | undefined;
  let wsLastActivityAt = 0;
  let wsLastTradeAt = 0;
  let wsLastCandleAt = 0;
  let lastCandleResyncAt = 0;
  let lastHiddenAt = 0;
  let lastRecoveryAt = 0;
  let restartCountdownFn: (() => void) | undefined;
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
  let tailSyncPendingForce = false;
  let legendHoveredTime: number | null = null;
  let indicatorRafId: number | null = null;
  let errorScope: "history" | "pagination" = "history";
  let liveFlushHandle: number | null = null;
  let liveFlushMode: "raf" | "timeout" | null = null;
  let liveDirty = false;
  const lastSubVols = new Map<number, number>();

  const recordSubVol = (ts: number, vol: number) => {
    if (lastSubVols.has(ts)) lastSubVols.delete(ts);
    lastSubVols.set(ts, vol);
    if (lastSubVols.size > MAX_SUB_VOL_ENTRIES) {
      const oldestKey = lastSubVols.keys().next().value;
      if (oldestKey !== undefined) lastSubVols.delete(oldestKey);
    }
  };

  const [isLoadingMore, setIsLoadingMore] = createSignal(false);
  const [wsConnected, setWsConnected] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [historyRetry, setHistoryRetry] = createSignal(0);
  const [rsiLegendValue, setRsiLegendValue] = createSignal<number | null>(null);
  const [crosshairOverlapsPrice, setCrosshairOverlapsPrice] =
    createSignal(false);
  const [hoveredPane, setHoveredPane] = createSignal<"main" | "rsi" | null>(
    null,
  );
  const [axisMetrics, setAxisMetrics] = createSignal<AxisMetrics>({
    priceScaleWidth: 72,
    mainPaneHeight: 0,
    rsiPaneTop: 0,
    rsiPaneHeight: 0,
    rsiVisible: false,
  });
  const [liveBadge, setLiveBadge] = createSignal<LiveBadgeState>({
    top: 0,
    visible: false,
    bullish: true,
    priceText: "",
  });
  const [currentPrice, setCurrentPrice] = createSignal(0);
  const [chartReady, setChartReady] = createSignal(false);
  const [isCompact, setIsCompact] = createSignal(false);
  const [legendData, setLegendData] = createSignal<TooltipData | null>(null);
  const [countdownText, setCountdownText] = createSignal("");
  const [favoriteToast, setFavoriteToast] = createSignal<string | null>(null);
  const [drawingToast, setDrawingToast] = createSignal<string | null>(null);

  let favoriteToastTimer: number | undefined;
  let drawingToastTimer: number | undefined;
  let favoriteSaveSeq = 0;

  const showFavoriteToast = (message: string) => {
    setFavoriteToast(message);
    if (favoriteToastTimer !== undefined)
      window.clearTimeout(favoriteToastTimer);
    favoriteToastTimer = window.setTimeout(() => {
      favoriteToastTimer = undefined;
      setFavoriteToast(null);
    }, 5_000);
  };

  const showDrawingToast = (message: string) => {
    setDrawingToast(message);
    if (drawingToastTimer !== undefined) window.clearTimeout(drawingToastTimer);
    drawingToastTimer = window.setTimeout(() => {
      drawingToastTimer = undefined;
      setDrawingToast(null);
    }, 4_000);
  };

  const getDefaultFrame = () => {
    const compact = untrack(() => isCompact());
    return {
      visibleBars: compact ? DEFAULT_VISIBLE_BARS_MOBILE : DEFAULT_VISIBLE_BARS,
      barSpacing: compact ? DEFAULT_BAR_SPACING_MOBILE : DEFAULT_BAR_SPACING,
      rightOffset: compact ? DEFAULT_RIGHT_OFFSET_MOBILE : DEFAULT_RIGHT_OFFSET,
    };
  };

  const getMainMargins = (compact: boolean) =>
    compact ? { top: 0.14, bottom: 0.16 } : { top: 0.08, bottom: 0.22 };

  const getEffectiveRsiHeight = (compact: boolean) => {
    const base = clampRsiHeight(rsiTargetHeight);
    return compact ? Math.min(base, MOBILE_RSI_MAX_HEIGHT) : base;
  };

  // Settings boot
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
  // Track the interval and symbol actually painted on the canvas so countdown,
  // legend, and tab title never flip early while a new fetch is still in flight.
  const [renderedInterval, setRenderedInterval] =
    createSignal<Interval>(bootInterval);
  const [renderedAssetSymbol, setRenderedAssetSymbol] = createSignal(
    initialAsset.symbol,
  );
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

  const persistFavoriteAssets = (
    candidate: readonly string[],
    previous: readonly string[],
  ) => {
    const next = sanitizeFavoriteAssets(candidate);
    const prev = sanitizeFavoriteAssets(previous);
    if (next.length === prev.length && next.every((s, i) => s === prev[i])) {
      return;
    }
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
        const current = favoriteAssets();
        if (
          current.length !== next.length ||
          !current.every((s, i) => s === next[i])
        ) {
          return;
        }
        setFavoriteAssets(prev);
        writeFavoriteAssetsLocal(prev);
        primeSettings({ favoriteAssets: prev });
        showFavoriteToast(
          "Could not save favorite markets. Restored the previous order.",
        );
      }
    })();
  };

  const drawingCtrl = createDrawingController({
    getSymbol: () => activeAsset().symbol,
    getInterval: () => interval(),
    getChartReady: () => chartReady(),
    getCandles: () => btcData,
    onToast: showDrawingToast,
  });

  const syncAxisMetricsAndLiveBadge = () => {
    if (!chart || !chartContainer) return;
    const compact = untrack(() => isCompact());
    const containerH = chartContainer.clientHeight;
    const timeScaleH = chart.timeScale().height();
    const mainWidth = chart.priceScale("right").width();
    const rsiVisibleRaw = Boolean(rsiPane?.visible());
    const rsiWidth = rsiVisibleRaw ? (rsiSeries?.priceScale().width() ?? 0) : 0;
    const priceScaleWidth = Math.max(
      compact ? 46 : 72,
      Math.round(Math.max(mainWidth, rsiWidth)),
    );

    const mainPane = chart.panes()[0];
    const mainPaneHeight = mainPane
      ? Math.round(mainPane.getHeight())
      : Math.max(0, Math.round(containerH - timeScaleH));
    const rsiPaneHeight = rsiVisibleRaw
      ? Math.round(rsiPane?.getHeight() ?? 0)
      : 0;
    const rsiVisible = rsiVisibleRaw && rsiPaneHeight > 0;
    const separatorH = rsiVisible
      ? Math.max(
          0,
          Math.round(containerH - timeScaleH - mainPaneHeight - rsiPaneHeight),
        )
      : 0;
    const rsiPaneTop = mainPaneHeight + separatorH;

    const prevMetrics = untrack(() => axisMetrics());
    if (
      prevMetrics.priceScaleWidth !== priceScaleWidth ||
      prevMetrics.mainPaneHeight !== mainPaneHeight ||
      prevMetrics.rsiPaneTop !== rsiPaneTop ||
      prevMetrics.rsiPaneHeight !== rsiPaneHeight ||
      prevMetrics.rsiVisible !== rsiVisible
    ) {
      setAxisMetrics({
        priceScaleWidth,
        mainPaneHeight,
        rsiPaneTop,
        rsiPaneHeight,
        rsiVisible,
      });
    }

    // Unified live price + countdown badge aligned so price row centers on priceY.
    const lastBar = btcData[btcData.length - 1];
    if (!candlestickSeries || !lastBar || mainPaneHeight <= 0) {
      lastLivePriceY = null;
      if (untrack(() => liveBadge().visible)) {
        setLiveBadge({ top: 0, visible: false, bullish: true, priceText: "" });
      }
      return;
    }
    const priceY = candlestickSeries.priceToCoordinate(lastBar.close);
    if (priceY === null || !Number.isFinite(priceY)) {
      lastLivePriceY = null;
      if (untrack(() => liveBadge().visible)) {
        setLiveBadge({ top: 0, visible: false, bullish: true, priceText: "" });
      }
      return;
    }
    const numericY = Number(priceY);
    lastLivePriceY = numericY;

    const hasCountdown = untrack(() => countdownText()).length > 0;
    const priceCenterOffset = compact ? 8 : 10;
    const badgeHeight = hasCountdown ? (compact ? 28 : 33) : compact ? 17 : 20;
    const top = Math.round(numericY - priceCenterOffset);
    const bullish = lastBar.close >= lastBar.open;
    const priceText = formatAxisPrice(lastBar.close, compact);
    const visible = top >= 2 && top + badgeHeight <= mainPaneHeight - 2;

    if (lastPriceLineBullish !== bullish) {
      lastPriceLineBullish = bullish;
      candlestickSeries.applyOptions({
        priceLineColor: bullish ? BULL_COLOR : BEAR_COLOR,
      });
    }

    const prevBadge = untrack(() => liveBadge());
    if (
      prevBadge.top !== top ||
      prevBadge.visible !== visible ||
      prevBadge.bullish !== bullish ||
      prevBadge.priceText !== priceText
    ) {
      setLiveBadge({ top, visible, bullish, priceText });
    }
  };

  const scheduleAxisSync = () => {
    if (disposed || axisSyncRafId !== null) return;
    axisSyncRafId = requestAnimationFrame(() => {
      axisSyncRafId = null;
      syncAxisMetricsAndLiveBadge();
    });
  };

  const resetMainPaneView = () => {
    if (!chart || !candlestickSeries || btcData.length === 0) return;
    const compact = untrack(() => isCompact());
    const { visibleBars, barSpacing, rightOffset } = getDefaultFrame();
    const len = btcData.length;
    const timeScale = chart.timeScale();
    timeScale.applyOptions({ barSpacing, rightOffset });
    timeScale.setVisibleLogicalRange({
      from: Math.max(0, len - visibleBars),
      to: len - 1 + rightOffset,
    });
    candlestickSeries.priceScale().applyOptions({
      autoScale: true,
      scaleMargins: getMainMargins(compact),
    });
    extremesPrimitive?.refresh();
    scheduleAxisSync();
  };

  const resetRsiPaneView = () => {
    if (!rsiSeries) return;
    rsiSeries.priceScale().applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.12, bottom: 0.12 },
    });
    scheduleAxisSync();
  };

  createEffect(
    () => ({ ready: chartReady(), compact: isCompact() }),
    ({ ready, compact }) => {
      if (!ready || !chart || !candlestickSeries) return;
      chart.applyOptions({
        layout: { fontSize: compact ? 10 : 12 },
        rightPriceScale: {
          minimumWidth: compact ? 46 : 72,
          scaleMargins: getMainMargins(compact),
        },
      });
      candlestickSeries.applyOptions({
        priceFormat: {
          type: "custom",
          formatter: (price: number) => formatAxisPrice(price, compact),
          minMove: 0.00000001,
        },
      });
      volumeSeries?.priceScale().applyOptions({
        scaleMargins: compact
          ? { top: 0.85, bottom: 0 }
          : { top: 0.83, bottom: 0 },
      });
      rsiSeries?.applyOptions({
        priceFormat: {
          type: "price",
          precision: compact ? 1 : 2,
          minMove: compact ? 0.1 : 0.01,
        },
      });
      if (rsiPane?.visible()) {
        rsiPane.setHeight(getEffectiveRsiHeight(compact));
      }
      scheduleAxisSync();
    },
  );

  // Mirror live price + rendered symbol into the browser tab title (price first
  // so narrow tabs keep it visible), throttled to avoid tab-strip thrashing.
  createEffect(
    () => ({ price: currentPrice(), symbol: renderedAssetSymbol() }),
    ({ price, symbol }) => {
      if (typeof document === "undefined" || disposed) return;
      if (!Number.isFinite(price) || price <= 0 || !symbol) return;

      const nextTitle = `${formatCryptoPrice(price, "USD")} | ${symbol}`;
      if (nextTitle === lastTabTitle && symbol === lastTabSymbol) return;

      const applyTitle = () => {
        if (disposed) return;
        if (!originalDocTitle) originalDocTitle = document.title;
        lastTabTitle = nextTitle;
        lastTabSymbol = symbol;
        lastTitleUpdateAt = Date.now();
        if (document.title !== nextTitle) {
          document.title = nextTitle;
        }
      };

      if (titleTrailingTimer !== undefined) {
        window.clearTimeout(titleTrailingTimer);
        titleTrailingTimer = undefined;
      }

      const elapsed = Date.now() - lastTitleUpdateAt;
      if (symbol !== lastTabSymbol || elapsed >= TITLE_THROTTLE_MS) {
        applyTitle();
      } else {
        titleTrailingTimer = window.setTimeout(() => {
          titleTrailingTimer = undefined;
          applyTitle();
        }, TITLE_THROTTLE_MS - elapsed);
      }
    },
  );

  // Settings DB sync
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
            rsiPane.setHeight(
              getEffectiveRsiHeight(untrack(() => isCompact())),
            );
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
          const next = sanitizeFavoriteAssets(settingsData.favoriteAssets);
          setFavoriteAssets(next);
          writeFavoriteAssetsLocal(next);
          primeSettings({ favoriteAssets: next });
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
      const sig = JSON.stringify([
        currentIndicators,
        currentInterval,
        currentAssetSymbol,
      ]);
      if (persistedSettings === null) {
        persistedSettings = sig;
        return;
      }
      if (sig === persistedSettings) return;
      persistedSettings = sig;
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
      const sig = JSON.stringify(currentFavorites);
      if (persistedFavorites === null) {
        persistedFavorites = sig;
        return;
      }
      if (sig === persistedFavorites) return;
      persistedFavorites = sig;
      primeSettings({ favoriteIntervals: currentFavorites });
      fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ favoriteIntervals: currentFavorites }),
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

  // Drive the countdown strictly from the interval actually painted on screen
  // so switching timeframes never updates the timer before the new candles load.
  createEffect(
    () => renderedInterval(),
    (activeInterval) => {
      let timer: number | undefined;
      const update = () => {
        if (lastRenderedTs <= 0) {
          setCountdownText("");
          return;
        }
        setCountdownText(formatCandleCountdown(activeInterval, lastRenderedTs));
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
      restartCountdownFn = start;
      const onVisibility = () => (document.hidden ? stop() : start());
      if (document.hidden) update();
      else start();
      document.addEventListener("visibilitychange", onVisibility);
      return () => {
        if (restartCountdownFn === start) restartCountdownFn = undefined;
        stop();
        document.removeEventListener("visibilitychange", onVisibility);
      };
    },
  );

  // Indicator sync helpers
  const getStableCount = (data: BTCData[]) => {
    if (data.length < 2) return data.length;
    const lastTime = data[data.length - 1].time as number;
    return isCandleClosed(
      lastTime,
      untrack(() => renderedInterval()),
    )
      ? data.length
      : data.length - 1;
  };

  const getSRStructureKey = (data: BTCData[], stableCount: number) => {
    if (stableCount <= 0) return "0";
    const last = data[stableCount - 1];
    return `${stableCount}:${last.time}:${last.open}:${last.high}:${last.low}:${last.close}`;
  };

  const syncSRChannels = (data: BTCData[], forceRecompute = false) => {
    if (!untrack(() => indicators()).srChannel) {
      if (srAttached && candlestickSeries && srChannelPrimitive) {
        srChannelPrimitive.clear();
        candlestickSeries.detachPrimitive(srChannelPrimitive);
        srAttached = false;
      }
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
    const close =
      data[data.length - 1]?.close ??
      (stableCount > 0 ? data[stableCount - 1].close : undefined);
    if (close === undefined) {
      srChannels = [];
      srStructureKey = "0";
      srChannelPrimitive.setChannels(srChannels);
      return;
    }
    const key = getSRStructureKey(data, stableCount);
    if (forceRecompute || key !== srStructureKey) {
      const stableData =
        stableCount === data.length ? data : data.slice(0, stableCount);
      srChannels = applySRChannelColors(
        computeSRChannelLevels(stableData, DEFAULT_SR_CHANNEL_OPTIONS),
        close,
      );
      srStructureKey = key;
      srChannelPrimitive.setChannels(srChannels);
      return;
    }
    const next = reclassifySRChannels(srChannels, close);
    if (next.changed) {
      srChannels = next.channels as SRChannel[];
      srChannelPrimitive.setChannels(srChannels);
    }
  };

  const scheduleSaveRsiHeight = (height: number) => {
    if (!untrack(() => settingsLoaded()) || untrack(() => isCompact())) return;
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
    if (!rsiPane || !rsiSeries) return;
    if (!untrack(() => indicators()).rsi) {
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
      rsiPane.setHeight(getEffectiveRsiHeight(untrack(() => isCompact())));
    }
    if (data.length === 0) {
      rsiClosedState = null;
      rsiLatestValue = null;
      rsiLastTs = 0;
      rsiStructureKey = "";
      if (legendHoveredTime === null) setRsiLegendValue(null);
      rsiSeries.setData([]);
      return;
    }
    const stableCount = getStableCount(data);
    const key = `${lastLoadedSymbol}:${lastLoadedInterval}:${getSRStructureKey(data, stableCount)}`;
    if (!forceRecompute && !wasHidden && key === rsiStructureKey) return;

    const result = computeRsiSeries(
      data.map((d) => ({
        time: d.time as number,
        high: d.high,
        low: d.low,
        close: d.close,
      })),
      DEFAULT_RSI_PERIOD,
      stableCount,
    );
    const lineData = result.points.map((point) => ({
      time: point.time as UTCTimestamp,
      value: point.value,
    }));
    rsiSeries.setData(lineData);
    rsiClosedState = result.closedState;
    rsiLatestValue = result.latestValue;
    rsiLastTs =
      lineData.length > 0 ? (lineData[lineData.length - 1].time as number) : 0;
    rsiStructureKey = key;
    if (legendHoveredTime === null) setRsiLegendValue(rsiLatestValue);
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
    if (isNewBar && btcData.length >= 2) {
      const prev = btcData[btcData.length - 2];
      const prevTime = prev.time as number;
      if (prevTime > rsiClosedState.lastTime) {
        rsiClosedState = advanceRsiState(
          rsiClosedState,
          prev.close,
          prevTime,
        ).state;
      }
    }
    const value = previewRsiNext(rsiClosedState, candle.close);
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

  const syncAllIndicators = (forceRsiRecompute = false) => {
    if (!chart || !candlestickSeries) return;
    volumeSeries?.applyOptions({
      visible: !!untrack(() => indicators()).volume,
    });
    candlestickSeries.priceScale().applyOptions({
      scaleMargins: getMainMargins(untrack(() => isCompact())),
    });
    syncSRChannels(btcData, forceRsiRecompute);
    syncRsiIndicator(btcData, forceRsiRecompute);
    scheduleAxisSync();
  };

  const resetLegendSignals = () => {
    legendHoveredTime = null;
    setLegendData(null);
    setRsiLegendValue(null);
  };

  const updateLegendToLatest = (data: BTCData[]) => {
    if (data.length === 0 || legendHoveredTime !== null) return;
    const last = data[data.length - 1];
    const fmt = (v: number | undefined) =>
      v === undefined || v === null || Number.isNaN(v)
        ? "—"
        : formatCryptoPrice(v, "USD");
    const change = last.close - last.open;
    const pct = last.open > 0 ? (change / last.open) * 100 : 0;
    setLegendData({
      time: new Date(Number(last.time) * 1000).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
      open: fmt(last.open),
      high: fmt(last.high),
      low: fmt(last.low),
      close: fmt(last.close),
      changeVal: formatSignedPrice(change),
      changePct: `${change >= 0 ? "+" : ""}${pct.toFixed(2)}%`,
      volume: formatLegendVolume(last.volume),
      currencySymbol: "$",
      changeColor:
        last.close >= last.open ? "text-[#00d68f]" : "text-[#f13d5e]",
      openRaw: last.open,
      closeRaw: last.close,
      x: 0,
      y: 0,
      snapY: 0,
    });
    setRsiLegendValue(untrack(() => indicators()).rsi ? rsiLatestValue : null);
  };

  // Pagination & live tail sync
  let loadMoreTimer: ReturnType<typeof setTimeout> | null = null;
  const fetchMoreHistoricalData = async () => {
    if (loadingMoreRef || suppressLoadMore || btcData.length === 0) return;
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
    const earliestMs = (btcData[0].time as number) * 1000;
    loadMoreAbort?.abort();
    const controller = new AbortController();
    loadMoreAbort = controller;
    loadingMoreRef = true;
    setIsLoadingMore(true);
    try {
      const older = (
        await fetchHistoryWithRetry(
          targetInterval,
          hlSymbol,
          earliestMs,
          controller.signal,
        )
      ).data;
      if (
        controller.signal.aborted ||
        generation !== dataGeneration ||
        untrack(() => activeAsset().symbol) !== lastLoadedSymbol ||
        untrack(() => interval()) !== lastLoadedInterval ||
        older.length === 0
      ) {
        return;
      }
      const existing = new Set(btcData.map((d) => d.time as number));
      const fresh = older.filter((d) => !existing.has(d.time as number));
      if (fresh.length === 0) return;
      const merged = [...fresh, ...btcData].sort(
        (a, b) => (a.time as number) - (b.time as number),
      );
      candlestickSeries?.setData(merged);
      extremesPrimitive?.refresh();
      volumeSeries?.setData(
        merged.map((d) => ({
          time: d.time,
          value: d.volume || 0,
          color: d.close >= d.open ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR,
        })),
      );
      btcData = merged;
      lastRenderedTs = merged[merged.length - 1].time as number;
      syncAllIndicators(true);
      drawingCtrl.syncContext();
    } catch (err) {
      if (controller.signal.aborted || generation !== dataGeneration) return;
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
    if (btcData.length === 0) return;
    syncSRChannels(btcData);
    updateLegendToLatest(btcData);
    syncAxisMetricsAndLiveBadge();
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
    tailSyncPendingForce = false;
    controller?.abort();
  };

  const syncHistoryTail = async (options?: { force?: boolean }) => {
    if (disposed) return;
    const force = options?.force === true;
    if (tailSyncInFlight) {
      tailSyncPending = true;
      if (force) tailSyncPendingForce = true;
      return;
    }
    const targetSymbol = lastLoadedSymbol;
    const targetInterval = lastLoadedInterval;
    const currentAsset = untrack(() => activeAsset());
    if (
      !targetSymbol ||
      !targetInterval ||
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
        targetInterval as Interval,
        "USD",
        hlSymbol,
        { signal: controller.signal, tail: TAIL_SYNC_BARS },
      );
      if (
        controller.signal.aborted ||
        disposed ||
        generation !== dataGeneration ||
        result.stale ||
        result.data.length === 0 ||
        !candlestickSeries ||
        btcData.length === 0
      ) {
        return;
      }
      // On forced recovery (tab resume / stalled candle channel), let the
      // authoritative REST snapshot replace a potentially stuck local bar.
      const preferLocalLast = !force && wsUpdateSeq !== wsSeqAtStart;
      const merged = mergeTailCandles(btcData, result.data, preferLocalLast);
      if (!merged) return;
      const timeScale = chart?.timeScale();
      const visibleRange = timeScale?.getVisibleLogicalRange();
      candlestickSeries.setData(merged);
      extremesPrimitive?.refresh();
      volumeSeries?.setData(
        merged.map((d) => ({
          time: d.time,
          value: d.volume || 0,
          color: d.close >= d.open ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR,
        })),
      );
      btcData = merged;
      lastRenderedTs = merged[merged.length - 1].time as number;
      setCountdownText(
        formatCandleCountdown(
          untrack(() => renderedInterval()),
          lastRenderedTs,
        ),
      );
      syncAllIndicators(true);
      drawingCtrl.syncContext();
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
      syncAxisMetricsAndLiveBadge();
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) return;
    } finally {
      if (tailSyncAbort === controller) {
        tailSyncAbort = undefined;
        tailSyncInFlight = false;
        if (tailSyncPending && !disposed) {
          const nextForce = tailSyncPendingForce;
          tailSyncPending = false;
          tailSyncPendingForce = false;
          void syncHistoryTail({ force: nextForce });
        }
      }
    }
  };

  // WebSocket
  const stopWsTimers = () => {
    if (wsPingInterval !== undefined) {
      window.clearInterval(wsPingInterval);
      wsPingInterval = undefined;
    }
    if (wsHandshakeTimer !== undefined) {
      window.clearTimeout(wsHandshakeTimer);
      wsHandshakeTimer = undefined;
    }
  };

  const clearWsReconnect = () => {
    if (wsReconnectTimer !== undefined) {
      window.clearTimeout(wsReconnectTimer);
      wsReconnectTimer = undefined;
    }
  };

  const disconnectWebSocket = () => {
    clearWsReconnect();
    stopWsTimers();
    const socket = ws;
    ws = undefined;
    wsCurrentAssetSymbol = "";
    wsCurrentInterval = "";
    wsCurrentChartInterval = "4h";
    wsLastActivityAt = 0;
    wsLastTradeAt = 0;
    wsLastCandleAt = 0;
    setWsConnected(false);
    cancelTailSync();
    closeSocketQuietly(socket);
  };

  const scheduleWsReconnect = () => {
    if (disposed || wsReconnectTimer !== undefined) return;
    const jitter = Math.floor(Math.random() * 400);
    const delay = Math.min(
      30_000,
      1_000 * 2 ** Math.min(wsReconnectAttempt, 5) + jitter,
    );
    wsReconnectAttempt += 1;
    wsReconnectTimer = window.setTimeout(() => {
      wsReconnectTimer = undefined;
      if (disposed) return;
      const iv = untrack(() => interval());
      const asset = untrack(() => activeAsset());
      if (lastLoadedSymbol === asset.symbol && lastLoadedInterval === iv) {
        connectWebSocket(iv, asset, true);
      }
    }, delay);
  };

  const recycleStaleSocket = (socket: WebSocket) => {
    if (ws !== socket) return;
    stopWsTimers();
    ws = undefined;
    setWsConnected(false);
    closeSocketQuietly(socket);
    scheduleWsReconnect();
  };

  const isCandleStreamStalled = (now = Date.now()) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (wsLastCandleAt === 0 || wsLastTradeAt === 0) return false;
    return (
      wsLastTradeAt > wsLastCandleAt &&
      now - wsLastCandleAt > WS_CANDLE_STALL_MS
    );
  };

  const handleStalledCandleStream = (socket: WebSocket) => {
    const now = Date.now();
    if (now - lastCandleResyncAt < CANDLE_RESYNC_COOLDOWN_MS) return;
    lastCandleResyncAt = now;
    console.warn(
      "[BTCChart] Candle stream stalled while trades are active; resyncing tail and recycling WS",
    );
    void syncHistoryTail({ force: true });
    recycleStaleSocket(socket);
  };

  const connectWebSocket = (
    activeInterval: Interval,
    assetConfig: AssetConfig,
    isReconnect = false,
  ) => {
    if (disposed) return;
    const coin = assetConfig.hlSymbol || assetConfig.symbol;
    const mapped = HL_INTERVAL_MAP[activeInterval] || "1h";
    const newInterval =
      activeInterval === "1w" || activeInterval === "1M" ? "1d" : mapped;

    if (
      ws &&
      ws.readyState === WebSocket.OPEN &&
      wsCurrentAssetSymbol === coin
    ) {
      if (wsCurrentInterval !== newInterval) {
        safeWsSend(ws, {
          method: "unsubscribe",
          subscription: {
            type: "candle",
            coin,
            interval: wsCurrentInterval,
          },
        });
        safeWsSend(ws, {
          method: "subscribe",
          subscription: { type: "candle", coin, interval: newInterval },
        });
        wsCurrentInterval = newInterval;
        wsLastCandleAt = Date.now();
        lastSubVols.clear();
      }
      wsCurrentChartInterval = activeInterval;
      return;
    }

    if (!isReconnect) wsReconnectAttempt = 0;
    clearWsReconnect();
    stopWsTimers();
    closeSocketQuietly(ws);

    const socket = new WebSocket("wss://api.hyperliquid.xyz/ws");
    ws = socket;
    wsCurrentAssetSymbol = coin;
    wsCurrentInterval = newInterval;
    wsCurrentChartInterval = activeInterval;
    const nowInit = Date.now();
    wsLastActivityAt = nowInit;
    wsLastTradeAt = 0;
    wsLastCandleAt = nowInit;

    wsHandshakeTimer = window.setTimeout(() => {
      if (ws !== socket) return;
      if (socket.readyState === WebSocket.CONNECTING) {
        recycleStaleSocket(socket);
      }
    }, WS_HANDSHAKE_TIMEOUT_MS);

    socket.onopen = () => {
      if (ws !== socket) return;
      stopWsTimers();
      wsReconnectAttempt = 0;
      const nowOpen = Date.now();
      wsLastActivityAt = nowOpen;
      wsLastCandleAt = nowOpen;
      setWsConnected(true);
      safeWsSend(socket, {
        method: "subscribe",
        subscription: { type: "candle", coin, interval: newInterval },
      });
      safeWsSend(socket, {
        method: "subscribe",
        subscription: { type: "trades", coin },
      });
      wsPingInterval = window.setInterval(() => {
        if (ws !== socket) return;
        const now = Date.now();
        if (now - wsLastActivityAt > WS_STALE_TIMEOUT_MS) {
          recycleStaleSocket(socket);
          return;
        }
        if (isCandleStreamStalled(now)) {
          handleStalledCandleStream(socket);
          return;
        }
        safeWsSend(socket, { method: "ping" });
      }, WS_PING_INTERVAL_MS);
      if (isReconnect) void syncHistoryTail({ force: true });
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      stopWsTimers();
      ws = undefined;
      setWsConnected(false);
      scheduleWsReconnect();
    };
    socket.onerror = () => {
      if (ws !== socket) return;
      setWsConnected(false);
      recycleStaleSocket(socket);
    };
    socket.onmessage = (event) => {
      if (ws !== socket) return;
      const nowMsg = Date.now();
      wsLastActivityAt = nowMsg;
      try {
        const msg = JSON.parse(event.data);
        if (
          !msg ||
          msg.channel === "subscriptionResponse" ||
          msg.channel === "pong"
        ) {
          return;
        }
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
          wsLastTradeAt = nowMsg;
          if (nowMsg - lastPriceUpdate > 200) {
            const lastTrade = msg.data[msg.data.length - 1];
            if (lastTrade?.coin === coin && lastTrade?.px) {
              setCurrentPrice(Number.parseFloat(lastTrade.px));
              lastPriceUpdate = nowMsg;
            }
          }
          // If trades keep streaming while candles freeze, recover automatically
          // even without a tab switch or manual reload.
          if (!document.hidden && isCandleStreamStalled(nowMsg)) {
            handleStalledCandleStream(socket);
          }
          return;
        }
        if (msg.channel === "candle" && msg.data && candlestickSeries) {
          const iv = untrack(() => interval());
          if (
            wsCurrentChartInterval !== iv ||
            lastLoadedInterval !== iv ||
            lastLoadedSymbol !== assetConfig.symbol ||
            untrack(() => activeAsset().symbol) !== assetConfig.symbol ||
            wsCurrentAssetSymbol !== coin
          ) {
            return;
          }
          const candles = Array.isArray(msg.data) ? msg.data : [msg.data];
          if (candles[0]?.isSnapshot) return;
          wsLastCandleAt = nowMsg;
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
            const open = Number.parseFloat(candle.o);
            const high = Number.parseFloat(candle.h);
            const low = Number.parseFloat(candle.l);
            const close = Number.parseFloat(candle.c);
            const volume = Number.parseFloat(candle.v);
            if (![open, high, low, close, volume].every(Number.isFinite)) {
              continue;
            }
            let ts = Math.floor(candle.t / 1000) as UTCTimestamp;
            if (iv === "1w") {
              const d = new Date(candle.t);
              const diff = d.getUTCDay() === 0 ? 6 : d.getUTCDay() - 1;
              const mon = new Date(candle.t - diff * 86_400_000);
              mon.setUTCHours(0, 0, 0, 0);
              ts = (mon.getTime() / 1000) as UTCTimestamp;
            } else if (iv === "1M") {
              const d = new Date(candle.t);
              ts = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) /
                1000) as UTCTimestamp;
            }
            if (ts < lastKnownTs) continue;
            const isNewBar = ts > lastKnownTs && lastKnownTs > 0;
            if (isNewBar) {
              if (
                hasCandleGap(lastKnownTs, ts, iv) ||
                lastKnownTs !== lastLiveBarTs
              ) {
                tailSyncNeeded = true;
              }
            }
            let bar: BTCData = { time: ts, open, high, low, close, volume };
            const subTs = Math.floor(candle.t / 1000);
            const curSubVol = bar.volume || 0;
            if (iv === "1w" || iv === "1M") {
              const prevSubVol = lastSubVols.get(subTs) || 0;
              const existingLast = btcData[btcData.length - 1];
              if (existingLast && ts === (existingLast.time as number)) {
                bar = {
                  time: ts,
                  open: existingLast.open,
                  high: Math.max(existingLast.high, bar.high),
                  low: Math.min(existingLast.low, bar.low),
                  close: bar.close,
                  volume:
                    (existingLast.volume || 0) +
                    (prevSubVol === 0 ? 0 : curSubVol - prevSubVol),
                };
              }
              recordSubVol(subTs, curSubVol);
            }
            try {
              candlestickSeries.update(bar);
              if (volumeSeries && bar.volume !== undefined) {
                volumeSeries.update({
                  time: bar.time,
                  value: bar.volume,
                  color:
                    bar.close >= bar.open ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR,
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
            wsUpdateSeq += 1;
            lastLiveBarTs = bar.time as number;
            const tail = btcData[btcData.length - 1];
            if (tail && tail.time === bar.time) {
              btcData[btcData.length - 1] = bar;
            } else {
              btcData.push(bar);
            }
            lastKnownTs = bar.time as number;
            lastRenderedTs = lastKnownTs;
            updateRsiLive(bar, isNewBar);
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

  // History state machine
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
        const last = cached.data[cached.data.length - 1];
        if (last && isCacheWithinCurrentBucket(iv, last.time as number)) {
          setHistoryState({
            iv,
            asset,
            result: { status: "ready", data: cached.data },
          });
          setHistoryLoading(false);
          return;
        }
      }
      if (cached) deleteHistoryCache(cacheKey);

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
          if (result.data.length === 0) {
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
          if (!result.stale) writeHistoryCache(cacheKey, result.data);
          setHistoryState({
            iv,
            asset,
            result: { status: "ready", data: result.data },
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
        if (historyAbort === controller) historyAbort = undefined;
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
      setCrosshairOverlapsPrice(false);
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
    deleteHistoryCache(`${interval()}:${activeAsset().symbol}`);
    setHistoryRetry((attempt) => attempt + 1);
  };

  const isUpdating = () => historyLoading() && historyState() !== null;

  const HistoryBridge = () => {
    createEffect(() => ({ ready: chartReady(), snapshot: historyState() }), {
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

        const isReset =
          untrack(() => currentPrice()) === 0 ||
          lastLoadedSymbol !== asset.symbol ||
          lastLoadedInterval !== iv;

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
          setCrosshairOverlapsPrice(false);
          setCurrentPrice(cloned[cloned.length - 1].close);
          candlestickSeries.priceScale().applyOptions({
            autoScale: true,
            scaleMargins: getMainMargins(untrack(() => isCompact())),
          });
        }

        srChannels = [];
        srStructureKey = "";
        srChannelPrimitive?.clear();

        extremesPrimitive?.setSuspended(true);
        candlestickSeries.setData(cloned);
        extremesPrimitive?.setSuspended(false);
        volumeSeries?.setData(
          cloned.map((d) => ({
            time: d.time,
            value: d.volume || 0,
            color: d.close >= d.open ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR,
          })),
        );
        btcData = cloned;
        lastRenderedTs = cloned[cloned.length - 1].time as number;
        lastLiveBarTs = 0;
        lastLoadedSymbol = asset.symbol;
        lastLoadedInterval = iv;
        lastPriceLineBullish = null;
        // Commit rendered metadata in the same frame as setData() so
        // countdown, legend, and tab title always match the visible candles.
        setRenderedAssetSymbol(asset.symbol);
        setRenderedInterval(iv);
        setCountdownText(formatCandleCountdown(iv, lastRenderedTs));

        syncAllIndicators(true);
        drawingCtrl.syncContext();
        if (isReset) resetMainPaneView();
        else scheduleAxisSync();
        updateLegendToLatest(cloned);

        if (indicatorRafId !== null) {
          cancelAnimationFrame(indicatorRafId);
          indicatorRafId = null;
        }
        indicatorRafId = requestAnimationFrame(() => {
          indicatorRafId = null;
          suppressLoadMore = false;
          if (isReset && chart && btcData.length > 0) {
            const { visibleBars, rightOffset } = getDefaultFrame();
            const len = btcData.length;
            chart.timeScale().setVisibleLogicalRange({
              from: Math.max(0, len - visibleBars),
              to: len - 1 + rightOffset,
            });
          }
          syncAxisMetricsAndLiveBadge();
          drawingCtrl.syncContext();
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
    });
    return null;
  };

  onSettled(() => {
    if (!chartContainer) return;
    originalDocTitle = document.title;

    const errorHandler = (e: ErrorEvent) => {
      if (e instanceof ErrorEvent && e.message === "Object is disposed") {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("error", errorHandler);

    const startCompact = window.innerWidth < 640;
    setIsCompact(startCompact);

    chart = createChart(chartContainer, {
      layout: {
        background: { color: "#08090d" },
        textColor: "#94a3b8",
        fontSize: startCompact ? 10 : 12,
        panes: {
          enableResize: true,
          separatorColor: "#1c1f2b",
          separatorHoverColor: "#6366f1",
        },
      },
      grid: {
        vertLines: { color: GRID_COLOR },
        horzLines: { color: GRID_COLOR },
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
        borderColor: "#1c1f2b",
        rightOffset: startCompact
          ? DEFAULT_RIGHT_OFFSET_MOBILE
          : DEFAULT_RIGHT_OFFSET,
        barSpacing: startCompact
          ? DEFAULT_BAR_SPACING_MOBILE
          : DEFAULT_BAR_SPACING,
        minBarSpacing: MIN_BAR_SPACING,
      },
      rightPriceScale: {
        borderColor: "#1c1f2b",
        minimumWidth: startCompact ? 46 : 72,
        scaleMargins: getMainMargins(startCompact),
      },
      handleScale: { axisPressedMouseMove: true },
      handleScroll: { vertTouchDrag: false },
    });

    // Add volume before candlesticks so candle bodies and wicks always paint
    // cleanly on top of volume bars.
    volumeSeries = chart.addSeries(
      HistogramSeries,
      {
        color: BULL_COLOR,
        priceFormat: { type: "volume" },
        priceScaleId: "volume",
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );
    volumeSeries.priceScale().applyOptions({
      scaleMargins: startCompact
        ? { top: 0.85, bottom: 0 }
        : { top: 0.83, bottom: 0 },
      visible: false,
    });

    candlestickSeries = chart.addSeries(
      CandlestickSeries,
      {
        upColor: BULL_COLOR,
        downColor: BEAR_COLOR,
        borderVisible: true,
        wickUpColor: BULL_COLOR,
        wickDownColor: BEAR_COLOR,
        // Built-in axis badge is hidden so our unified price + countdown badge
        // renders as one seamless label on the right axis.
        lastValueVisible: false,
        priceLineVisible: true,
        priceLineWidth: 1,
        priceLineStyle: LineStyle.Dotted,
        priceLineColor: BULL_COLOR,
        priceFormat: {
          type: "custom",
          formatter: (price: number) => formatAxisPrice(price, startCompact),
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

    rsiSeries = chart.addSeries(
      LineSeries,
      {
        color: "#a78bfa",
        lineWidth: 1,
        priceScaleId: "right",
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 2.5,
        priceLineVisible: false,
        lastValueVisible: true,
        priceFormat: {
          type: "price",
          precision: startCompact ? 1 : 2,
          minMove: startCompact ? 0.1 : 0.01,
        },
        autoscaleInfoProvider: () => ({
          priceRange: { minValue: 0, maxValue: 100 },
        }),
      },
      1,
    );
    rsiSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.12, bottom: 0.12 },
      borderColor: "#1c1f2b",
    });
    rsiSeries.createPriceLine({
      price: 70,
      color: "rgba(241, 61, 94, 0.48)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: false,
      title: "70",
    });
    rsiSeries.createPriceLine({
      price: 50,
      color: "rgba(148, 163, 184, 0.28)",
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: false,
      title: "50",
    });
    rsiSeries.createPriceLine({
      price: 30,
      color: "rgba(0, 214, 143, 0.48)",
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
      if (startVisible) rsiPane.setHeight(getEffectiveRsiHeight(startCompact));
    }

    srChannelPrimitive = new SRChannelPrimitive();

    const detachDrawings = drawingCtrl.attach({
      container: chartContainer,
      chart,
      candlestickSeries,
      rsiPane,
      rsiSeries,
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
        if (untrack(() => crosshairOverlapsPrice())) {
          setCrosshairOverlapsPrice(false);
        }
        scheduleLegendUpdate();
        lastTooltipTime = null;
        cachedTooltipData = null;
        return;
      }

      // Fade the unified live badge out while the crosshair price badge is on top of it.
      const compact = untrack(() => isCompact());
      const mainH = untrack(() => axisMetrics()).mainPaneHeight;
      const overlaps =
        lastLivePriceY !== null &&
        param.point.y >= 0 &&
        param.point.y < mainH &&
        param.point.y >= lastLivePriceY - (compact ? 14 : 16) &&
        param.point.y <= lastLivePriceY + (compact ? 28 : 34);
      if (overlaps !== untrack(() => crosshairOverlapsPrice())) {
        setCrosshairOverlapsPrice(overlaps);
      }

      legendHoveredTime = param.time as number;
      if (untrack(() => indicators()).rsi && rsiSeries) {
        const rsiPoint = param.seriesData.get(rsiSeries) as
          { value?: number } | undefined;
        setRsiLegendValue(
          rsiPoint &&
            typeof rsiPoint.value === "number" &&
            Number.isFinite(rsiPoint.value)
            ? rsiPoint.value
            : rsiLatestValue,
        );
      }
      if (lastTooltipTime === (param.time as number) && cachedTooltipData) {
        return;
      }
      const candle = param.seriesData.get(candlestickSeries) as
        BTCData | undefined;
      if (!candle || !("close" in candle)) return;
      const fmt = (v: number | undefined) =>
        v === undefined || v === null || Number.isNaN(v)
          ? "—"
          : formatCryptoPrice(v, "USD");
      const vol = volumeSeries
        ? (param.seriesData.get(volumeSeries) as HistogramData | undefined)
        : undefined;
      const change = candle.close - candle.open;
      const pct = candle.open > 0 ? (change / candle.open) * 100 : 0;
      lastTooltipTime = param.time as number;
      cachedTooltipData = {
        time: new Date(Number(param.time) * 1000).toLocaleString("en-US", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }),
        open: fmt(candle.open),
        high: fmt(candle.high),
        low: fmt(candle.low),
        close: fmt(candle.close),
        openRaw: candle.open,
        closeRaw: candle.close,
        changeVal: formatSignedPrice(change),
        changePct: `${change >= 0 ? "+" : ""}${pct.toFixed(2)}%`,
        volume: formatLegendVolume(vol?.value),
        currencySymbol: "$",
        changeColor: change >= 0 ? "text-[#00d68f]" : "text-[#f13d5e]",
      };
      const snapY = candlestickSeries.priceToCoordinate(candle.close);
      setLegendData({
        ...cachedTooltipData,
        x: param.point.x,
        y: param.point.y,
        snapY: snapY ?? param.point.y,
      });
    });

    chart.timeScale().subscribeVisibleLogicalRangeChange((logicalRange) => {
      scheduleAxisSync();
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
        loadMoreTimer = setTimeout(() => void fetchMoreHistoricalData(), 100);
      }
    });

    const updateHoveredPane = (event: PointerEvent) => {
      if (!chartContainer) return;
      const rect = chartContainer.getBoundingClientRect();
      const y = event.clientY - rect.top;
      const metrics = untrack(() => axisMetrics());
      let next: "main" | "rsi" | null = null;
      if (y >= 0 && y < metrics.mainPaneHeight) {
        next = "main";
      } else if (
        metrics.rsiVisible &&
        y >= metrics.rsiPaneTop &&
        y <= metrics.rsiPaneTop + metrics.rsiPaneHeight
      ) {
        next = "rsi";
      }
      if (next !== untrack(() => hoveredPane())) {
        setHoveredPane(next);
      }
    };

    const handleContainerPointerLeave = () => {
      setHoveredPane(null);
      if (untrack(() => crosshairOverlapsPrice())) {
        setCrosshairOverlapsPrice(false);
      }
    };

    const handleContainerWheel = () => {
      scheduleAxisSync();
    };

    const handlePanePointerDown = (event: PointerEvent) => {
      chartPointerDown = true;
      updateHoveredPane(event);
    };

    const handleWindowPointerMove = (event: PointerEvent) => {
      if (!chartPointerDown) return;
      scheduleAxisSync();
      updateHoveredPane(event);
    };

    const handlePanePointerUp = () => {
      if (!chartPointerDown) return;
      chartPointerDown = false;
      scheduleAxisSync();
      if (!rsiPane || !rsiPane.visible()) return;
      const h = rsiPane.getHeight();
      if (h > 0 && Math.abs(h - rsiTargetHeight) >= 4) {
        scheduleSaveRsiHeight(h);
      }
    };

    let resizeRafId: number | null = null;
    const scheduleChartResize = () => {
      if (resizeRafId !== null) return;
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
        if (!chart || !chartContainer) return;
        const width = chartContainer.clientWidth;
        const height = chartContainer.clientHeight;
        if (width > 0 && height > 0) {
          chart.applyOptions({ width, height });
          scheduleAxisSync();
        }
      });
    };
    const handleResize = () => {
      const compact = window.innerWidth < 640;
      if (compact !== isCompact()) setIsCompact(compact);
      scheduleChartResize();
    };

    const recoverFromBackground = () => {
      if (disposed || document.hidden) return;
      const now = Date.now();
      const hiddenDurationMs = lastHiddenAt > 0 ? now - lastHiddenAt : 0;
      lastHiddenAt = 0;

      // Always immediately flush throttled updates and restart the countdown
      // timer so timers/badges never stay frozen after tab or OS sleep.
      restartCountdownFn?.();
      if (liveDirty) {
        cancelLiveUpdate();
        flushLiveUpdate();
      } else {
        syncAxisMetricsAndLiveBadge();
      }

      if (now - lastRecoveryAt < FOREGROUND_RECOVERY_THROTTLE_MS) return;
      lastRecoveryAt = now;

      const iv = untrack(() => interval());
      const asset = untrack(() => activeAsset());
      const hasLoaded =
        lastLoadedSymbol === asset.symbol && lastLoadedInterval === iv;
      if (!hasLoaded) return;

      const socketOpen = Boolean(ws && ws.readyState === WebSocket.OPEN);
      const socketStale =
        wsLastActivityAt > 0 && now - wsLastActivityAt > WS_STALE_TIMEOUT_MS;
      const candleStalled = isCandleStreamStalled(now);
      const needsResync =
        hiddenDurationMs >= BACKGROUND_RESYNC_MIN_MS ||
        !socketOpen ||
        socketStale ||
        candleStalled;

      if (!socketOpen || socketStale || candleStalled) {
        if (ws) recycleStaleSocket(ws);
        else connectWebSocket(iv, asset, true);
      }
      if (needsResync) {
        void syncHistoryTail({ force: true });
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        lastHiddenAt = Date.now();
        return;
      }
      recoverFromBackground();
    };

    handleResize();
    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && chartContainer) {
      resizeObserver = new ResizeObserver(() => scheduleChartResize());
      resizeObserver.observe(chartContainer);
    }
    chartContainer.addEventListener("pointerdown", handlePanePointerDown);
    chartContainer.addEventListener("pointermove", updateHoveredPane);
    chartContainer.addEventListener(
      "pointerleave",
      handleContainerPointerLeave,
    );
    chartContainer.addEventListener("wheel", handleContainerWheel, {
      passive: true,
    });
    window.addEventListener("pointermove", handleWindowPointerMove);
    window.addEventListener("pointerup", handlePanePointerUp);
    window.addEventListener("pointercancel", handlePanePointerUp);
    window.addEventListener("resize", handleResize);
    window.addEventListener("focus", recoverFromBackground);
    window.addEventListener("pageshow", recoverFromBackground);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    setChartReady(true);
    scheduleAxisSync();

    return () => {
      disposed = true;
      clearWsReconnect();
      stopWsTimers();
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
      detachDrawings();
      chartContainer?.removeEventListener("pointerdown", handlePanePointerDown);
      chartContainer?.removeEventListener("pointermove", updateHoveredPane);
      chartContainer?.removeEventListener(
        "pointerleave",
        handleContainerPointerLeave,
      );
      chartContainer?.removeEventListener("wheel", handleContainerWheel);
      window.removeEventListener("pointermove", handleWindowPointerMove);
      window.removeEventListener("pointerup", handlePanePointerUp);
      window.removeEventListener("pointercancel", handlePanePointerUp);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("focus", recoverFromBackground);
      window.removeEventListener("pageshow", recoverFromBackground);
      window.removeEventListener("error", errorHandler);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      resizeObserver?.disconnect();
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      if (axisSyncRafId !== null) cancelAnimationFrame(axisSyncRafId);
      if (loadMoreTimer) clearTimeout(loadMoreTimer);
      if (crosshairRafId !== null) cancelAnimationFrame(crosshairRafId);
      if (titleTrailingTimer !== undefined)
        window.clearTimeout(titleTrailingTimer);
      if (rsiHeightSaveTimer !== undefined)
        window.clearTimeout(rsiHeightSaveTimer);
      if (favoriteToastTimer !== undefined)
        window.clearTimeout(favoriteToastTimer);
      if (drawingToastTimer !== undefined)
        window.clearTimeout(drawingToastTimer);
      if (originalDocTitle && document.title === lastTabTitle) {
        document.title = originalDocTitle;
      }
      srChannelPrimitive?.clear();
      extremesPrimitive?.setSuspended(true);
      srAttached = false;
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
    () => syncAllIndicators(),
  );

  const showMainReset = () => hoveredPane() === "main";
  const showRsiReset = () => hoveredPane() === "rsi";
  const chartInteractive = () =>
    chartReady() &&
    !(historyLoading() && historyState() === null) &&
    historyState()?.result.status === "ready" &&
    !error();

  return (
    <div class="directive-card">
      <ChartHeader
        activeAsset={activeAsset()}
        onSelectAsset={(asset) => setActiveAsset(asset)}
        currentPrice={currentPrice()}
        interval={interval()}
        onSelectInterval={(iv) => setInterval(iv)}
        favoriteIntervals={sortedFavoriteIntervals()}
        onToggleFavoriteInterval={(value) =>
          setFavoriteIntervals((current) => {
            const list = Array.isArray(current) ? current : [];
            return sortIntervalsAsc(
              list.includes(value)
                ? list.filter((item) => item !== value)
                : [...list, value],
            );
          })
        }
        indicators={indicators()}
        onToggleIndicator={(key) =>
          setIndicators((prev) => ({ ...prev, [key]: !prev[key] }))
        }
        wsConnected={wsConnected()}
        isUpdating={isUpdating()}
        isCompact={isCompact()}
        favoriteAssets={favoriteAssets()}
        onPersistFavoriteAssets={persistFavoriteAssets}
      />

      <div class="flex items-stretch w-full">
        <DrawingToolbar
          variant="rail"
          activeTool={drawingCtrl.activeTool()}
          onSelectTool={drawingCtrl.selectTool}
          magnetMode={drawingCtrl.magnetMode()}
          onCycleMagnet={drawingCtrl.cycleMagnetMode}
          drawingsVisible={drawingCtrl.drawingsVisible()}
          onToggleVisible={drawingCtrl.toggleVisible}
          canUndo={drawingCtrl.undoCount() > 0}
          onUndo={drawingCtrl.undo}
          drawingCount={drawingCtrl.drawings().length}
          onClearAll={drawingCtrl.clearAllForSymbol}
        />

        <div
          data-rsi={indicators().rsi ? "true" : "false"}
          class="chart-viewport relative flex-1 min-w-0 group cursor-crosshair touch-action-none bg-[#08090d] overflow-hidden sm:rounded-br-[12px]"
        >
          <div ref={chartContainer} class="w-full h-full" />

          <Show when={drawingCtrl.selectedDrawing()}>
            {(drawing) => (
              <DrawingStyleBar
                variant="floating"
                drawing={drawing()}
                onUpdateStyle={drawingCtrl.updateSelectedStyle}
                onUpdatePrice={drawingCtrl.updateSelectedPrice}
                onToggleLock={drawingCtrl.toggleSelectedLock}
                onDelete={drawingCtrl.deleteSelected}
                onClose={drawingCtrl.clearSelection}
              />
            )}
          </Show>

          {/* Single unified price + countdown badge aligned to the live price line */}
          <Show
            when={
              chartInteractive() &&
              liveBadge().visible &&
              liveBadge().priceText.length > 0
            }
          >
            <div
              data-testid="candle-countdown"
              title="Current price and time until candle closes"
              style={`right: 0; top: ${liveBadge().top}px; width: ${axisMetrics().priceScaleWidth}px;`}
              class={[
                "pointer-events-none absolute z-10 flex flex-col items-center justify-center gap-px rounded-[2px] py-[2px] font-mono tabular-nums select-none transition-opacity duration-100",
                crosshairOverlapsPrice() ? "opacity-0" : "opacity-100",
                liveBadge().bullish
                  ? "bg-[#00d68f] text-[#052319]"
                  : "bg-[#f13d5e] text-white",
              ]}
            >
              <span
                class={[
                  "font-semibold leading-none",
                  isCompact()
                    ? "text-[9.5px] h-[13px] flex items-center"
                    : "text-[11px] h-[16px] flex items-center",
                ]}
              >
                {liveBadge().priceText}
              </span>
              <Show when={countdownText().length > 0}>
                <span
                  class={[
                    "font-medium leading-none",
                    liveBadge().bullish ? "text-[#052319]/80" : "text-white/85",
                    isCompact()
                      ? "text-[8.5px] h-[10px] flex items-center"
                      : "text-[10px] h-[12px] flex items-center",
                  ]}
                >
                  {countdownText()}
                </span>
              </Show>
            </div>
          </Show>

          {/* Unified per-pane reset buttons at bottom of each price axis (hidden until hover) */}
          <Show when={chartInteractive() && axisMetrics().mainPaneHeight > 32}>
            <div
              onPointerEnter={() => setHoveredPane("main")}
              style={`right: 0; top: ${axisMetrics().mainPaneHeight - 28}px; width: ${axisMetrics().priceScaleWidth}px;`}
              class="pointer-events-none absolute z-20 flex h-7 items-center justify-center"
            >
              <button
                type="button"
                data-testid="chart-reset-view"
                onClick={resetMainPaneView}
                aria-label="Reset main chart zoom and price scale"
                title="Reset view"
                class={[
                  RESET_BTN_CLASS,
                  showMainReset()
                    ? "opacity-100 pointer-events-auto"
                    : "opacity-0 pointer-events-none",
                ]}
              >
                <ResetIcon />
              </button>
            </div>
          </Show>

          <Show
            when={
              chartInteractive() &&
              axisMetrics().rsiVisible &&
              axisMetrics().rsiPaneHeight > 32
            }
          >
            <div
              onPointerEnter={() => setHoveredPane("rsi")}
              style={`right: 0; top: ${axisMetrics().rsiPaneTop + axisMetrics().rsiPaneHeight - 28}px; width: ${axisMetrics().priceScaleWidth}px;`}
              class="pointer-events-none absolute z-20 flex h-7 items-center justify-center"
            >
              <button
                type="button"
                data-testid="rsi-reset-view"
                onClick={resetRsiPaneView}
                aria-label="Reset RSI price scale"
                title="Reset RSI scale"
                class={[
                  RESET_BTN_CLASS,
                  showRsiReset()
                    ? "opacity-100 pointer-events-auto"
                    : "opacity-0 pointer-events-none",
                ]}
              >
                <ResetIcon />
              </button>
            </div>
          </Show>

          <Errored
            fallback={(err, reset) => (
              <div class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#0e1017]/95">
                <div class="badge-directive text-[#f13d5e] border-[#f13d5e]/40 px-4 py-2.5">
                  Critical Failure: {String(err())}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    reset();
                    retryCurrentError();
                  }}
                  class="px-3.5 py-1.5 text-xs font-semibold bg-[#4f46e5] border border-[#6366f1] hover:bg-[#5558e6] text-white rounded-[6px] transition-colors cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}
          >
            <Show when={historyLoading() && historyState() === null}>
              <div class="absolute inset-0 z-20 flex items-center justify-center bg-[#0e1017]/90">
                <div class="flex items-center gap-2.5 text-[12px] font-mono text-[#94a3b8] uppercase tracking-wider">
                  <span class="w-4 h-4 rounded-full border-2 border-[#2b3042] border-t-[#6366f1] animate-spin" />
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
                class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#0e1017]/95"
              >
                <div class="badge-directive text-[#f13d5e] border-[#f13d5e]/40 px-4 py-2.5">
                  {message()}
                </div>
                <button
                  type="button"
                  onClick={retryCurrentError}
                  class="px-3.5 py-1.5 text-xs font-semibold bg-[#4f46e5] border border-[#6366f1] hover:bg-[#5558e6] text-white rounded-[6px] transition-colors cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}
          </Show>

          {/* Calm Translucent Legend Overlay */}
          <div class="absolute top-2 left-2 z-30 pointer-events-none flex flex-col gap-1 select-none overflow-hidden max-w-[calc(100%-60px)] sm:top-3 sm:left-3 sm:gap-1.5 sm:max-w-[calc(100%-24px)]">
            <Show when={legendData()}>
              {(t) => {
                const summary = () => getLegendSummary(t());
                return (
                  <>
                    <div class="bg-[#171a24]/90 border border-[#1c1f2b] rounded-[6px] px-2 py-0.5 w-fit flex items-center gap-2 text-[11px] font-mono tabular-nums sm:hidden">
                      <span class="text-[#f1f5f9] font-medium">
                        {renderedAssetSymbol()}/USDC ·{" "}
                        {renderedInterval().toUpperCase()}
                      </span>
                      <span class={summary().color}>
                        {formatAxisPrice(t().closeRaw ?? 0, true)} (
                        {summary().changePctStr})
                      </span>
                    </div>

                    <div class="bg-[#171a24]/90 border border-[#1c1f2b] rounded-[6px] px-2.5 py-1 w-fit hidden flex-wrap items-center gap-x-3 text-[12px] leading-4 whitespace-nowrap tabular-nums sm:flex">
                      <span class="text-[#f1f5f9] font-medium">
                        {renderedAssetSymbol()}/USDC ·{" "}
                        {renderedInterval().toUpperCase()} · Hyperliquid
                      </span>
                      <div class="flex items-center gap-2 font-mono text-[11px] tabular-nums">
                        <span class="text-[#94a3b8]">
                          O <span class={t().changeColor}>{t().open}</span>
                        </span>
                        <span class="text-[#94a3b8]">
                          H <span class={t().changeColor}>{t().high}</span>
                        </span>
                        <span class="text-[#94a3b8]">
                          L <span class={t().changeColor}>{t().low}</span>
                        </span>
                        <span class="text-[#94a3b8]">
                          C{" "}
                          <span class={summary().color}>
                            {summary().closePriceStr}
                          </span>
                        </span>
                        <span class={summary().color}>
                          {summary().changeStr} ({summary().changePctStr})
                        </span>
                        <Show when={indicators().volume}>
                          <span class="text-[#94a3b8]">
                            Vol <span class="text-[#f1f5f9]">{t().volume}</span>
                          </span>
                        </Show>
                      </div>
                    </div>

                    {/* Borderless SR swatches matching the borderless SR bands */}
                    <Show when={indicators().srChannel}>
                      <div class="bg-[#171a24]/90 border border-[#1c1f2b] rounded-[6px] px-2 py-0.5 w-fit flex items-center gap-2 font-mono text-[10px] leading-none tabular-nums sm:px-2.5 sm:gap-2.5 sm:text-[11px]">
                        <span class="text-[#f1f5f9] font-semibold">SR</span>
                        <span class="inline-flex items-center gap-1 text-[#94a3b8]">
                          <span class="w-2 h-2 rounded-[2px] bg-[#f13d5e]/55" />
                          Res
                        </span>
                        <span class="inline-flex items-center gap-1 text-[#94a3b8]">
                          <span class="w-2 h-2 rounded-[2px] bg-[#00d68f]/55" />
                          Sup
                        </span>
                        <span class="hidden sm:inline-flex items-center gap-1 text-[#94a3b8]">
                          <span class="w-2 h-2 rounded-[2px] bg-[#94a3b8]/45" />
                          In
                        </span>
                      </div>
                    </Show>

                    <Show when={indicators().rsi && rsiLegendValue() !== null}>
                      <div class="bg-[#171a24]/90 border border-[#1c1f2b] rounded-[6px] px-2 py-0.5 w-fit flex items-center gap-1.5 font-mono text-[10px] leading-none tabular-nums sm:px-2.5 sm:gap-2 sm:text-[11px]">
                        <span class="text-[#94a3b8]">
                          RSI({DEFAULT_RSI_PERIOD})
                        </span>
                        <span
                          data-testid="rsi-legend-value"
                          class="text-[#c7d2fe] font-medium"
                        >
                          {(rsiLegendValue() ?? 0).toFixed(1)}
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

      <DrawingToolbar
        variant="strip"
        activeTool={drawingCtrl.activeTool()}
        onSelectTool={drawingCtrl.selectTool}
        magnetMode={drawingCtrl.magnetMode()}
        onCycleMagnet={drawingCtrl.cycleMagnetMode}
        drawingsVisible={drawingCtrl.drawingsVisible()}
        onToggleVisible={drawingCtrl.toggleVisible}
        canUndo={drawingCtrl.undoCount() > 0}
        onUndo={drawingCtrl.undo}
        drawingCount={drawingCtrl.drawings().length}
        onClearAll={drawingCtrl.clearAllForSymbol}
      />

      <Show when={drawingCtrl.selectedDrawing()}>
        {(drawing) => (
          <DrawingStyleBar
            variant="docked"
            drawing={drawing()}
            onUpdateStyle={drawingCtrl.updateSelectedStyle}
            onUpdatePrice={drawingCtrl.updateSelectedPrice}
            onToggleLock={drawingCtrl.toggleSelectedLock}
            onDelete={drawingCtrl.deleteSelected}
            onClose={drawingCtrl.clearSelection}
          />
        )}
      </Show>

      <Show when={favoriteToast()}>
        {(message) => (
          <div
            role="alert"
            data-testid="favorite-save-error"
            class="toast-enter fixed bottom-4 left-1/2 -translate-x-1/2 z-[100] max-w-[90vw] rounded-[8px] border border-[#f13d5e]/50 bg-[#171a24] px-3.5 py-2 text-[12px] font-mono text-[#f1f5f9] shadow-2xl"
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
            class="toast-enter fixed bottom-16 left-1/2 -translate-x-1/2 z-[100] max-w-[90vw] rounded-[8px] border border-[#f59e0b]/50 bg-[#171a24] px-3.5 py-2 text-[12px] font-mono text-[#f1f5f9] shadow-2xl"
          >
            {message()}
          </div>
        )}
      </Show>
    </div>
  );
}
