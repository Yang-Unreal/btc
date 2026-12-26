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

const INDICATOR_KEYS = ["volume", "srChannel", "rsi"] as const;
const VOLUME_UP_COLOR = "rgba(0, 214, 143, 0.42)";
const VOLUME_DOWN_COLOR = "rgba(241, 61, 94, 0.42)";
const DEFAULT_VISIBLE_BARS = 100;
const DEFAULT_BAR_SPACING = 6;
const DEFAULT_RIGHT_OFFSET = 12;
const MIN_BAR_SPACING = 0.5;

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
  const lastSubVols = new Map<number, number>();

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

  // Modular drawing controller
  const drawingCtrl = createDrawingController({
    getSymbol: () => activeAsset().symbol,
    getInterval: () => interval(),
    getChartReady: () => chartReady(),
    getCandles: () => btcData,
    onToast: showDrawingToast,
  });

  // Viewport helpers
  const syncResetButtonOffsets = () => {
    if (!chart) return;
    const mainWidth = chart.priceScale("right").width();
    const rsiWidth = rsiPane?.visible()
      ? (rsiSeries?.priceScale().width() ?? 0)
      : 0;
    const rawPriceW = Math.max(mainWidth, rsiWidth);
    const rawTimeH = chart.timeScale().height();
    const nextRight = rawPriceW > 0 ? Math.round(rawPriceW) + 10 : 86;
    const nextBottom = rawTimeH > 0 ? Math.round(rawTimeH) + 10 : 38;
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
    const next =
      Math.abs(logicalRange.to - defaultTo) > 2.5 ||
      (defaultSpan > 0 &&
        Math.abs(currentSpan - defaultSpan) / defaultSpan > 0.08);
    if (next !== untrack(() => isViewModified())) {
      setIsViewModified(next);
    }
  };

  const applyDefaultChartView = () => {
    if (!chart || !candlestickSeries || btcData.length === 0) return;
    const len = btcData.length;
    const timeScale = chart.timeScale();
    timeScale.applyOptions({
      barSpacing: DEFAULT_BAR_SPACING,
      rightOffset: DEFAULT_RIGHT_OFFSET,
    });
    timeScale.setVisibleLogicalRange({
      from: Math.max(0, len - DEFAULT_VISIBLE_BARS),
      to: len - 1 + DEFAULT_RIGHT_OFFSET,
    });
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
          if (rsiPane?.visible()) rsiPane.setHeight(savedHeight);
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

  createEffect(
    () => interval(),
    (activeInterval) => {
      let timer: number | undefined;
      const update = () =>
        setCountdownText(formatCandleCountdown(activeInterval, lastRenderedTs));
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
      const onVisibility = () => (document.hidden ? stop() : start());
      if (document.hidden) update();
      else start();
      document.addEventListener("visibilitychange", onVisibility);
      return () => {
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
      rsiPane.setHeight(clampRsiHeight(rsiTargetHeight));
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
      scaleMargins: { top: 0.08, bottom: 0.22 },
    });
    syncSRChannels(btcData, forceRsiRecompute);
    syncRsiIndicator(btcData, forceRsiRecompute);
    scheduleResetButtonOffsetSync();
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
        last.close >= last.open ? "text-emerald-400" : "text-rose-400",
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

  // WebSocket
  const clearWsReconnect = () => {
    if (wsReconnectTimer !== undefined) {
      window.clearTimeout(wsReconnectTimer);
      wsReconnectTimer = undefined;
    }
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
      const iv = untrack(() => interval());
      const asset = untrack(() => activeAsset());
      if (lastLoadedSymbol === asset.symbol && lastLoadedInterval === iv) {
        connectWebSocket(iv, asset, true);
      }
    }, delay);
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
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ method: "ping" }));
        }
      }, 30_000);
      if (isReconnect) void syncHistoryTail();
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
            const prevSubVol = lastSubVols.get(subTs) || 0;
            const curSubVol = bar.volume || 0;
            const existingLast = btcData[btcData.length - 1];
            if (
              (iv === "1w" || iv === "1M") &&
              existingLast &&
              ts === (existingLast.time as number)
            ) {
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
            lastSubVols.set(subTs, curSubVol);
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
          setCurrentPrice(cloned[cloned.length - 1].close);
          candlestickSeries.priceScale().applyOptions({
            autoScale: true,
            scaleMargins: { top: 0.08, bottom: 0.22 },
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
        setCountdownText(formatCandleCountdown(iv, lastRenderedTs));

        syncAllIndicators(true);
        drawingCtrl.syncContext();
        if (isReset) applyDefaultChartView();
        else scheduleResetButtonOffsetSync();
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
    const errorHandler = (e: ErrorEvent) => {
      if (e instanceof ErrorEvent && e.message === "Object is disposed") {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("error", errorHandler);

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

    volumeSeries = chart.addSeries(
      HistogramSeries,
      {
        color: "#26a69a",
        priceFormat: { type: "volume" },
        priceScaleId: "volume",
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );
    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.83, bottom: 0 },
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
        priceFormat: { type: "price", precision: 2, minMove: 0.01 },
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
      if (startVisible) rsiPane.setHeight(clampRsiHeight(rsiTargetHeight));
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
        scheduleLegendUpdate();
        lastTooltipTime = null;
        cachedTooltipData = null;
        return;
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
        changeColor: change >= 0 ? "text-emerald-400" : "text-rose-400",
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
        loadMoreTimer = setTimeout(() => void fetchMoreHistoricalData(), 100);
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
          scheduleResetButtonOffsetSync();
        }
      });
    };
    const handleResize = () => {
      const compact = window.innerWidth < 640;
      if (compact !== isCompact()) setIsCompact(compact);
      scheduleChartResize();
    };
    const handleVisibilityChange = () => {
      if (!document.hidden && liveDirty) {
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
    chartContainer.addEventListener("pointerdown", handlePanePointerDown);
    window.addEventListener("pointerup", handlePanePointerUp);
    window.addEventListener("pointercancel", handlePanePointerUp);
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
      window.removeEventListener("pointerup", handlePanePointerUp);
      window.removeEventListener("pointercancel", handlePanePointerUp);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("error", errorHandler);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      resizeObserver?.disconnect();
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      if (resetOffsetRafId !== null) cancelAnimationFrame(resetOffsetRafId);
      if (loadMoreTimer) clearTimeout(loadMoreTimer);
      if (crosshairRafId !== null) cancelAnimationFrame(crosshairRafId);
      if (wsPingInterval !== undefined) window.clearInterval(wsPingInterval);
      if (rsiHeightSaveTimer !== undefined)
        window.clearTimeout(rsiHeightSaveTimer);
      if (favoriteToastTimer !== undefined)
        window.clearTimeout(favoriteToastTimer);
      if (drawingToastTimer !== undefined)
        window.clearTimeout(drawingToastTimer);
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

  return (
    <div class="directive-card overflow-hidden">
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
        countdownText={countdownText()}
        isCompact={isCompact()}
        favoriteAssets={favoriteAssets()}
        onPersistFavoriteAssets={persistFavoriteAssets}
      />

      <div class="flex items-stretch w-full">
        <DrawingToolbar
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

        <div class="chart-viewport relative flex-1 min-w-0 group cursor-crosshair touch-action-none bg-[var(--color-surface)]">
          <div ref={chartContainer} class="w-full h-full" />

          <Show when={drawingCtrl.selectedDrawing()}>
            {(drawing) => (
              <DrawingStyleBar
                drawing={drawing()}
                onUpdateStyle={drawingCtrl.updateSelectedStyle}
                onToggleLock={drawingCtrl.toggleSelectedLock}
                onDelete={drawingCtrl.deleteSelected}
                onClose={drawingCtrl.clearSelection}
              />
            )}
          </Show>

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
              onClick={applyDefaultChartView}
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
