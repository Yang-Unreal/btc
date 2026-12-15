import type { JSX } from "@solidjs/web";
import {
	type CandlestickData,
	CandlestickSeries,
	createChart,
	createSeriesMarkers,
	type HistogramData,
	HistogramSeries,
	type IChartApi,
	type ISeriesApi,
	LineSeries,
	type MouseEventParams,
	type SeriesMarker,
	type UTCTimestamp,
} from "lightweight-charts";
import {
	createEffect,
	createMemo,
	createSignal,
	Errored,
	For,
	isPending,
	Loading,
	onSettled,
	Show,
	untrack,
} from "solid-js";
import { HL_INTERVAL_MAP, SUPPORTED_ASSETS } from "../lib/constants";
import { formatCryptoPrice } from "../lib/format";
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
	tdLabel?: string;
	tdColor?: string;
	tdDescription?: string;
	snapY: number;
	currencySymbol: string;
	changeVal?: string;
	changePct?: string;
	/** Raw numeric open price — used to compute live change vs currentPrice() */
	openRaw?: number;
	/** Raw numeric close price — used to display the K-line's close price */
	closeRaw?: number;
}

interface TDState {
	label: string;
	type: "buy" | "sell";
	stage: "setup" | "countdown";
	description: string;
}

interface ISeriesMarkersPrimitive {
	setMarkers(markers: SeriesMarker<UTCTimestamp>[]): void;
}

/** Every interval this chart can load, shared by the dropdown and validation. */
const intervals: { label: string; value: Interval }[] = [
	{ label: "1m", value: "1m" },
	{ label: "5m", value: "5m" },
	{ label: "15m", value: "15m" },
	{ label: "30m", value: "30m" },
	{ label: "1H", value: "1h" },
	{ label: "4H", value: "4h" },
	{ label: "12H", value: "12h" },
	{ label: "1D", value: "1d" },
	{ label: "1W", value: "1w" },
	{ label: "1M", value: "1M" },
];

const isInterval = (value: unknown): value is Interval =>
	intervals.some((option) => option.value === value);

const sanitizeIntervals = (value: unknown): Interval[] =>
	Array.isArray(value) ? value.filter(isInterval) : [];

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

const HISTORY_CACHE_TTL_MS = 5 * 60 * 1000;
const HISTORY_CACHE_MAX_ENTRIES = 12;
const historyCache = new Map<string, { data: BTCData[]; timestamp: number }>();

const readHistoryCache = (key: string) => {
	const entry = historyCache.get(key);
	if (!entry) return undefined;
	// Refresh recency so the LRU keeps recently viewed markets.
	historyCache.delete(key);
	historyCache.set(key, entry);
	return entry;
};

const writeHistoryCache = (key: string, data: BTCData[]) => {
	historyCache.delete(key);
	historyCache.set(key, { data, timestamp: Date.now() });
	while (historyCache.size > HISTORY_CACHE_MAX_ENTRIES) {
		const oldest = historyCache.keys().next().value;
		if (oldest === undefined) break;
		historyCache.delete(oldest);
	}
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
	let markersPrimitive: ISeriesMarkersPrimitive | undefined;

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
	let lastPriceUpdate = 0;

	// Live candle stream is kept in a plain array: every existing reader used
	// untrack(btcData()), so the signal only caused a full 3000-item copy per tick.
	let btcData: BTCData[] = [];
	// Wall-clock data generation, bumped on every symbol/interval reset so stale
	// pagination responses and socket callbacks can be dropped.
	let dataGeneration = 0;
	let loadMoreAbort: AbortController | undefined;
	let legendHoveredTime: number | null = null;

	// Coalesce all chart work triggered by socket messages into one frame.
	let liveFlushHandle: number | null = null;
	let liveFlushMode: "raf" | "timeout" | null = null;
	let liveDirty = false;

	const [isLoadingMore, setIsLoadingMore] = createSignal(false);
	const [wsConnected, setWsConnected] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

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
	const [isMobile, setIsMobile] = createSignal(false);

	// Dropdown States
	const [showAssetMenu, setShowAssetMenu] = createSignal(false);
	const [assetSearchQuery, setAssetSearchQuery] = createSignal("");
	const [showIndicatorMenu, setShowIndicatorMenu] = createSignal(false);

	const initialFavorites: string[] = (() => {
		try {
			if (typeof localStorage !== "undefined") {
				const saved = localStorage.getItem("btc_favorite_assets");
				if (saved) {
					const parsed = JSON.parse(saved);
					if (Array.isArray(parsed)) return parsed;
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

	const toggleFavorite = (symbol: string) => {
		setFavoriteAssets((prev) => {
			const list = Array.isArray(prev) ? prev : [];
			const next = list.includes(symbol)
				? list.filter((s) => s !== symbol)
				: [...list, symbol];
			try {
				if (typeof localStorage !== "undefined") {
					localStorage.setItem("btc_favorite_assets", JSON.stringify(next));
				}
			} catch {
				// ignore
			}
			return next;
		});
	};

	let favoriteSaveTimer: number | undefined;
	const saveFavoritesToDb = (symbols: string[]) => {
		try {
			if (typeof localStorage !== "undefined") {
				localStorage.setItem("btc_favorite_assets", JSON.stringify(symbols));
			}
		} catch {
			// ignore
		}
		if (favoriteSaveTimer) window.clearTimeout(favoriteSaveTimer);
		favoriteSaveTimer = window.setTimeout(() => {
			fetch("/api/favorites", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ symbols }),
			}).catch((err) => console.error("Failed to save favorites", err));
		}, 300);
	};

	const [currentPrice, setCurrentPrice] = createSignal<number>(0);
	const [chartReady, setChartReady] = createSignal(false);

	const [indicators, setIndicators] = createSignal<Record<string, boolean>>(
		bootSettings?.indicators && typeof bootSettings.indicators === "object"
			? { tdSeq: false, volume: true, ...bootSettings.indicators }
			: { tdSeq: false, volume: true },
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
	const [showIntervalDropdown, setShowIntervalDropdown] = createSignal(false);
	let intervalDropdownRef: HTMLDivElement | undefined;

	createEffect(
		() => showIntervalDropdown(),
		(open) => {
			if (!open) return;
			const handler = (e: MouseEvent) => {
				if (
					intervalDropdownRef &&
					!intervalDropdownRef.contains(e.target as Node)
				) {
					setShowIntervalDropdown(false);
				}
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
				const [settingsData, favoritesRes] = await Promise.all([
					getSettings(),
					fetch("/api/favorites").catch(() => null),
				]);

				if (settingsData.indicators) {
					setIndicators({
						tdSeq: false,
						volume: true,
						...settingsData.indicators,
					});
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

				if (favoritesRes?.ok) {
					const favData = await favoritesRes.json();
					if (
						Array.isArray(favData.favorites) &&
						favData.favorites.length > 0
					) {
						setFavoriteAssets(favData.favorites);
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
			currentFavorites: favoriteIntervals(),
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

	// Persistence: Save favorite assets when changed (skipping the load echo)
	let persistedFavoriteAssets: string | null = null;
	createEffect(
		() => ({ loaded: settingsLoaded(), symbols: getFavoriteAssets() }),
		({ loaded, symbols }) => {
			if (!loaded || symbols.length === 0) return;
			const signature = JSON.stringify(symbols);
			if (persistedFavoriteAssets === null) {
				persistedFavoriteAssets = signature;
				return;
			}
			if (signature === persistedFavoriteAssets) return;
			persistedFavoriteAssets = signature;
			saveFavoritesToDb(symbols);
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

	const [tdMap, setTdMap] = createSignal<Map<number, TDState>>(new Map());
	const [legendData, setLegendData] = createSignal<TooltipData | null>(null);
	let hasTdState = false;
	let lastMarkersSignature = "";

	const indicatorConfig = [
		{
			key: "volume",
			label: "Volume",
			color: "bg-teal-500/50",
			textColor: "text-teal-400",
			borderColor: "border-teal-500/20",
		},
		{
			key: "tdSeq",
			label: "TD Sequential",
			color: "bg-emerald-600",
			textColor: "text-emerald-600",
			borderColor: "border-emerald-600",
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
		"1w": 604800,
		"1M": 0,
		"3d": 0,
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

	const getStableChartData = (data: BTCData[]) => {
		if (data.length < 2) return data;

		const lastTime = data[data.length - 1].time as number;
		if (
			isCandleClosed(
				lastTime,
				untrack(() => interval()),
			)
		)
			return data;
		return data.slice(0, -1);
	};

	const calculateTDMarkers = (data: BTCData[]) => {
		if (data.length < 5) {
			return [];
		}
		const markers: SeriesMarker<UTCTimestamp>[] = [];
		const tempMap = new Map<number, TDState>();
		let buySetup = 0;
		let sellSetup = 0;
		let activeBuyCountdown = false;
		let activeSellCountdown = false;
		let buyCountdown = 0;
		let sellCountdown = 0;

		for (let i = 4; i < data.length; i++) {
			const currentClose = data[i].close;
			const closeLag4 = data[i - 4].close;
			const time = data[i].time as number;

			if (currentClose < closeLag4) {
				buySetup++;
				sellSetup = 0;
			} else if (currentClose > closeLag4) {
				sellSetup++;
				buySetup = 0;
			} else {
				buySetup = 0;
				sellSetup = 0;
			}

			if (buySetup === 9) {
				markers.push({
					time: data[i].time,
					position: "belowBar",
					color: "#10B981",
					shape: "arrowUp",
					text: "9",
					size: 2,
				});
				tempMap.set(time, {
					label: "Bullish Setup (9)",
					type: "buy",
					stage: "setup",
					description: "Potential reversal to the upside",
				});
				activeBuyCountdown = true;
				buyCountdown = 0;
				activeSellCountdown = false;
				sellCountdown = 0;
				buySetup = 0;
			}
			if (sellSetup === 9) {
				markers.push({
					time: data[i].time,
					position: "aboveBar",
					color: "#EF4444",
					shape: "arrowDown",
					text: "9",
					size: 2,
				});
				tempMap.set(time, {
					label: "Bearish Setup (9)",
					type: "sell",
					stage: "setup",
					description: "Potential reversal to the downside",
				});
				activeSellCountdown = true;
				sellCountdown = 0;
				activeBuyCountdown = false;
				buyCountdown = 0;
				sellSetup = 0;
			}

			if (activeBuyCountdown && i >= 2) {
				const lowLag2 = data[i - 2].low;
				if (currentClose <= lowLag2) {
					buyCountdown++;
					if (buyCountdown === 13) {
						markers.push({
							time: data[i].time,
							position: "belowBar",
							color: "#F59E0B",
							shape: "circle",
							text: "13",
							size: 2,
						});
						tempMap.set(time, {
							label: "Buy Exhaustion (13)",
							type: "buy",
							stage: "countdown",
							description: "Trend likely exhausted, look for entry",
						});
						activeBuyCountdown = false;
						buyCountdown = 0;
					}
				}
			}
			if (activeSellCountdown && i >= 2) {
				const highLag2 = data[i - 2].high;
				if (currentClose >= highLag2) {
					sellCountdown++;
					if (sellCountdown === 13) {
						markers.push({
							time: data[i].time,
							position: "aboveBar",
							color: "#F59E0B",
							shape: "circle",
							text: "13",
							size: 2,
						});
						tempMap.set(time, {
							label: "Sell Exhaustion (13)",
							type: "sell",
							stage: "countdown",
							description: "Trend likely exhausted, look for short",
						});
						activeSellCountdown = false;
						sellCountdown = 0;
					}
				}
			}
		}
		setTdMap(tempMap);
		return markers;
	};

	const refreshAllMarkers = (data: BTCData[]) => {
		if (!markersPrimitive) return;
		const tdEnabled = !!untrack(() => indicators()).tdSeq;
		const stableData = getStableChartData(data);
		const last = stableData[stableData.length - 1];
		const signature = tdEnabled
			? `td:${stableData.length}:${last ? `${last.time}:${last.close}` : "0"}`
			: "off";
		if (signature === lastMarkersSignature) return;
		lastMarkersSignature = signature;

		if (!tdEnabled) {
			// Only touch the reactive map when it actually holds state.
			if (hasTdState) {
				hasTdState = false;
				setTdMap(new Map());
			}
			markersPrimitive.setMarkers([]);
			return;
		}

		const tdMarkers = calculateTDMarkers(stableData);
		hasTdState = true;
		markersPrimitive.setMarkers(tdMarkers);
	};

	// --- Modified Fetch History ---
	const fetchHistoricalData = async (
		activeInterval: Interval,
		currency: string,
		assetSymbol: string,
		toTimestamp?: number,
		signal?: AbortSignal,
	): Promise<BTCData[]> => {
		let url = `/api/history?interval=${activeInterval}&currency=${currency}&symbol=${assetSymbol}`;
		if (toTimestamp) {
			url += `&to=${toTimestamp}`;
		}
		const response = await fetch(url, signal ? { signal } : undefined);
		if (!response.ok) throw new Error(`Failed to fetch: ${response.status}`);
		const data = await response.json();
		if (data.error) throw new Error(data.error);

		const seen = new Set<number>();
		const mappedData: BTCData[] = [];

		for (const item of data) {
			const ts = Math.floor(item[0]);
			if (!seen.has(ts)) {
				seen.add(ts);
				mappedData.push({
					time: ts as UTCTimestamp,
					open: item[1],
					high: item[2],
					low: item[3],
					close: item[4],
					volume: item[5],
				});
			}
		}

		return mappedData.sort(
			(a: BTCData, b: BTCData) => (a.time as number) - (b.time as number),
		);
	};

	// --- Fetch More Historical Data (Infinite Scroll) ---
	let loadMoreTimer: ReturnType<typeof setTimeout> | null = null;
	const fetchMoreHistoricalData = async () => {
		if (loadingMoreRef) return;
		const currentData = btcData;
		if (currentData.length === 0) return;

		const generation = dataGeneration;
		const earliestCandle = currentData[0];
		const earliestTimeMs = (earliestCandle.time as number) * 1000;

		loadMoreAbort?.abort();
		const controller = new AbortController();
		loadMoreAbort = controller;

		loadingMoreRef = true;
		setIsLoadingMore(true);
		try {
			const currentAsset = untrack(() => activeAsset());
			const olderData = await fetchHistoricalData(
				untrack(() => interval()),
				"USD",
				currentAsset.hlSymbol || currentAsset.symbol,
				earliestTimeMs,
				controller.signal,
			);

			// Symbol/interval changed while paging: discard the stale response.
			if (generation !== dataGeneration) return;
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
			syncAllIndicators();
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") return;
			console.error("Error fetching more history:", err);
			setError("Failed to load chart data");
		} finally {
			if (loadMoreAbort === controller) loadMoreAbort = undefined;
			loadingMoreRef = false;
			setIsLoadingMore(false);
		}
	};

	// --- Coalesced live updates (one frame = at most one legend/TD pass) ---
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

	// --- Hyperliquid WebSocket Connection ---
	const clearWsReconnect = () => {
		if (wsReconnectTimer === undefined) return;
		window.clearTimeout(wsReconnectTimer);
		wsReconnectTimer = undefined;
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
			connectWebSocket(
				untrack(() => interval()),
				untrack(() => activeAsset()),
			);
		}, delay);
	};

	const connectWebSocket = (
		activeInterval: Interval,
		assetConfig: AssetConfig,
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
			return;
		}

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
					const candles = Array.isArray(msg.data) ? msg.data : [msg.data];
					if (candles[0]?.isSnapshot) return;

					let lastKnownTs =
						btcData.length > 0
							? (btcData[btcData.length - 1].time as number)
							: 0;
					let appended = false;

					for (const candle of candles) {
						if (candle.s !== coin) continue;

						let ts = Math.floor(candle.t / 1000) as UTCTimestamp;

						if (activeInterval === "1w") {
							const date = new Date(candle.t);
							const day = date.getUTCDay();
							const diff = day === 0 ? 6 : day - 1;
							const monday = new Date(candle.t - diff * 86400000);
							monday.setUTCHours(0, 0, 0, 0);
							ts = (monday.getTime() / 1000) as UTCTimestamp;
						} else if (activeInterval === "1M") {
							const date = new Date(candle.t);
							const first = new Date(
								Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
							);
							ts = (first.getTime() / 1000) as UTCTimestamp;
						}

						if (ts < lastKnownTs) continue;

						let newData: BTCData = {
							time: ts,
							open: parseFloat(candle.o),
							high: parseFloat(candle.h),
							low: parseFloat(candle.l),
							close: parseFloat(candle.c),
							volume: parseFloat(candle.v),
						};

						const subTs = Math.floor(candle.t / 1000);
						const prevSubVol = lastSubVols.get(subTs) || 0;
						const currentSubVol = newData.volume || 0;
						const subDelta = currentSubVol - prevSubVol;
						lastSubVols.set(subTs, currentSubVol);

						const isAggregated =
							activeInterval === "1w" || activeInterval === "1M";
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

						// Mutate the plain array in place: no 3000-item copy per tick.
						const last = btcData[btcData.length - 1];
						if (last && last.time === newData.time) {
							btcData[btcData.length - 1] = newData;
						} else {
							btcData.push(newData);
						}
						lastKnownTs = newData.time as number;
						appended = true;
					}

					// One batched legend/TD pass per frame instead of per message.
					if (appended) scheduleLiveUpdate();
				}
			} catch (err) {
				console.error("WebSocket message error:", err);
			}
		};
	};

	const updateIndicatorRealtime = (allData: BTCData[]) => {
		const lastCandle = allData[allData.length - 1];
		if (!lastCandle) return;

		refreshAllMarkers(allData);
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
			tdLabel: untrack(() => tdMap()).get(lastCandle.time as number)?.label,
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

		refreshAllMarkers(currentData);
	};

	// --- History Memo with 5-minute TTL Cache (replaces @tanstack/solid-query) ---
	let historyAbort: AbortController | undefined;
	const historyMemo = createMemo(() => {
		const iv = interval();
		const asset = activeAsset();
		if (!settingsReady()) {
			// First visit, no snapshot: wait for the saved interval instead of
			// loading history with the default and resetting right after. The
			// promise never settles because the memo is replaced the moment
			// `settingsReady` flips, which is guaranteed in a `finally`.
			return new Promise<BTCData[]>(() => {});
		}
		const hlSym = asset.hlSymbol || asset.symbol;
		const cacheKey = `${iv}:${asset.symbol}`;
		// A new market was selected: cancel the previous in-flight request so rapid
		// switching cannot pile up upstream fetches.
		historyAbort?.abort();
		historyAbort = undefined;
		const cached = readHistoryCache(cacheKey);
		if (cached && Date.now() - cached.timestamp < HISTORY_CACHE_TTL_MS) {
			return cached.data;
		}
		const controller = new AbortController();
		historyAbort = controller;
		return fetchHistoricalData(iv, "USD", hlSym, undefined, controller.signal)
			.catch((err) => {
				if (err instanceof DOMException && err.name === "AbortError") {
					return [] as BTCData[];
				}
				throw err;
			})
			.then((data) => {
				if (data.length > 0) writeHistoryCache(cacheKey, data);
				return data;
			});
	});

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

	// Bridge component mounted under <Loading> so the Canvas container never unmounts
	const HistoryBridge = () => {
		createEffect(
			() => {
				const ready = chartReady();
				const iv = interval();
				const asset = activeAsset();
				const history = historyMemo();
				return { ready, iv, asset, history };
			},
			{
				effect: ({ ready, iv, asset, history }) => {
					if (!ready || !candlestickSeries) return;

					setError(null);
					const cloned = history;

					if (cloned.length > 0) {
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
							loadMoreAbort?.abort();
							loadMoreAbort = undefined;
							cancelLiveUpdate();
							liveDirty = false;
							legendHoveredTime = null;
							lastMarkersSignature = "";
							hasTdState = false;
							setCurrentPrice(cloned[cloned.length - 1].close);
							lastLoadedSymbol = targetSymbol;
							lastLoadedInterval = targetInterval;
						}

						try {
							markersPrimitive?.setMarkers([]);
							if (hasTdState) setTdMap(new Map());
							hasTdState = false;
						} catch {
							/* ignore */
						}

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

						if (isReset) {
							const len = cloned.length;
							const from = Math.max(0, len - 100);
							const to = len - 1 + 12;
							chart?.timeScale().setVisibleLogicalRange({ from, to });
						}
						requestAnimationFrame(() => {
							syncAllIndicators();
							updateLegendToLatest(cloned);
						});

						connectWebSocket(iv, asset);
						lastSubVols.clear();
					}
				},
				error: (err) => {
					console.error("Error loading history:", err);
					setError("A serious error occurred while loading data");
				},
			},
		);

		return (
			<Show when={isPending(() => historyMemo())}>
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

		markersPrimitive = createSeriesMarkers(
			candlestickSeries,
			[],
		) as unknown as ISeriesMarkersPrimitive;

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

			const tdStatus = untrack(() => tdMap()).get(Number(param.time));
			let tdColor = "";
			if (tdStatus) {
				if (tdStatus.type === "buy")
					tdColor = "bg-emerald-50 text-emerald-700 border-emerald-100";
				else tdColor = "bg-rose-50 text-rose-700 border-rose-100";
				if (tdStatus.stage === "countdown")
					tdColor = "bg-amber-50 text-amber-700 border-amber-100";
			}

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
				tdLabel: tdStatus?.label,
				tdColor,
				tdDescription: tdStatus?.description,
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
			const mobile = window.innerWidth < 640;
			// Only write when the breakpoint actually flips.
			if (mobile !== isMobile()) setIsMobile(mobile);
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
			if (favoriteSaveTimer) window.clearTimeout(favoriteSaveTimer);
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
				markersPrimitive = undefined;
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

	return (
		<div class="directive-card overflow-hidden">
			{/* ===== MOBILE LAYOUT (Bitget-style) ===== */}
			<Show when={isMobile()}>
				<div class="relative z-50 bg-[#05051a]">
					{/* Row 1: Symbol + Price + Connection */}
					<div class="flex items-center justify-between px-4 pt-3 pb-2">
						<div class="flex flex-col">
							{/* Symbol selector */}
							<div class="relative">
								<button
									type="button"
									onClick={() => setShowAssetMenu(!showAssetMenu())}
									class="flex items-center gap-1.5 text-sm font-black text-white"
								>
									<span class="text-white">{activeAsset().symbol}</span>
									<span class="text-slate-500 font-bold">/ USDC</span>
									<IconChevronDown />
								</button>
								<Show when={showAssetMenu()}>
									<div
										class="fixed inset-0 z-40"
										onClick={() => {
											setShowAssetMenu(false);
											setAssetSearchQuery("");
										}}
										onKeyDown={(e) => {
											if (e.key === "Escape") {
												setShowAssetMenu(false);
												setAssetSearchQuery("");
											}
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
										<div class="max-h-80 overflow-y-auto no-scrollbar py-1">
											<div class="px-3 py-1.5 text-[9px] font-bold text-slate-500 uppercase tracking-widest border-b border-white/5 mb-1">
												Spot Pairs
											</div>
											<For
												each={SUPPORTED_ASSETS.filter(
													(a) =>
														a.name
															.toLowerCase()
															.includes(assetSearchQuery().toLowerCase()) ||
														a.symbol
															.toLowerCase()
															.includes(assetSearchQuery().toLowerCase()),
												)}
											>
												{(asset) => (
													<button
														type="button"
														class={[
															"w-full text-left px-3 py-2.5 text-[11px] font-bold hover:bg-white/5 flex items-center justify-between transition-colors border-l-2",
															activeAsset().symbol === asset.symbol
																? "border-indigo-500 bg-white/5 text-white"
																: "border-transparent text-slate-400",
														]}
														onClick={() => {
															setActiveAsset(asset);
															setShowAssetMenu(false);
															setAssetSearchQuery("");
														}}
													>
														<div class="flex items-center gap-2">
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
														</div>
														<div
															onClick={(e) => {
																e.stopPropagation();
																toggleFavorite(asset.symbol);
															}}
															class="p-1 hover:bg-white/10 rounded transition-colors cursor-pointer"
															role="button"
															tabindex={0}
														>
															<svg
																class="w-3.5 h-3.5 text-amber-400"
																fill="currentColor"
																viewBox="0 0 20 20"
															>
																<title>Remove from favorites</title>
																<path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
															</svg>
														</div>
													</button>
												)}
											</For>
										</div>
									</div>
								</Show>
							</div>
							{/* Large price */}
							<div class="text-[22px] font-mono font-black text-emerald-400 leading-tight mt-0.5">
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
						<For each={favoriteIntervals()}>
							{(fav) => {
								const opt = intervals.find((i) => i.value === fav);
								return opt ? (
									<button
										type="button"
										class={[
											"px-3 py-1.5 text-[12px] font-bold rounded-md shrink-0 transition-all",
											interval() === opt.value
												? "bg-indigo-600 text-white"
												: "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200",
										]}
										onClick={() => setInterval(opt.value)}
									>
										{opt.label.toUpperCase()}
									</button>
								) : null;
							}}
						</For>
						{/* Dropdown with all intervals */}
						<div class="relative shrink-0" ref={intervalDropdownRef}>
							<button
								type="button"
								class="flex items-center gap-1 px-3 py-1.5 text-[12px] font-bold rounded-md bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200 transition-all"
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
							<Show when={showIntervalDropdown()}>
								<div class="absolute top-full left-0 mt-1 z-50 bg-slate-800 border border-slate-700 rounded-md shadow-lg py-1 min-w-35">
									<For each={intervals}>
										{(opt) => (
											<div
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
														const current = favoriteIntervals();
														if (current.includes(opt.value)) {
															setFavoriteIntervals(
																current.filter((i) => i !== opt.value),
															);
														} else {
															setFavoriteIntervals([...current, opt.value]);
														}
													}}
													onKeyDown={(e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.stopPropagation();
															const current = favoriteIntervals();
															if (current.includes(opt.value)) {
																setFavoriteIntervals(
																	current.filter((i) => i !== opt.value),
																);
															} else {
																setFavoriteIntervals([...current, opt.value]);
															}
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
												<span>{opt.label.toUpperCase()}</span>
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
							<Show when={showIndicatorMenu()}>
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
													"w-full text-left px-4 py-2.5 text-[11px] font-black uppercase tracking-widest transition-all flex items-center gap-3 hover:bg-white/5",
													indicators()[ind.key]
														? ind.textColor
														: "text-slate-500",
												]}
											>
												<div
													class={[
														"w-2.5 h-2.5 rounded-sm shrink-0",
														ind.color,
														indicators()[ind.key]
															? "opacity-100"
															: "opacity-20",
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
			</Show>

			{/* ===== DESKTOP LAYOUT ===== */}
			<Show when={!isMobile()}>
				<div class="relative z-50 flex flex-wrap items-center justify-between p-1 bg-[#151921] border-b border-white/5">
					<div class="flex items-center gap-px">
						{/* Symbol Info */}
						<div class="relative flex items-center gap-2 px-3 py-1.5 border-r border-white/5 mr-2">
							<button
								type="button"
								onClick={() => setShowAssetMenu(!showAssetMenu())}
								class="flex items-center gap-1.5 text-xs font-black text-white hover:text-indigo-400"
							>
								{activeAsset().symbol}/USDC <IconChevronDown />
							</button>
							<Show when={showAssetMenu()}>
								<div
									class="fixed inset-0 z-40"
									onClick={() => {
										setShowAssetMenu(false);
										setAssetSearchQuery("");
									}}
									onKeyDown={(e) => {
										if (e.key === "Escape") {
											setShowAssetMenu(false);
											setAssetSearchQuery("");
										}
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
									<div class="max-h-80 overflow-y-auto no-scrollbar py-1">
										<Show
											when={
												!assetSearchQuery() && getFavoriteAssets().length > 0
											}
										>
											<div class="px-3 py-1.5 text-[9px] font-bold text-amber-400 uppercase tracking-widest border-b border-white/5 mb-1 flex items-center gap-1">
												<svg
													class="w-3 h-3"
													fill="currentColor"
													viewBox="0 0 20 20"
												>
													<title>Favorites</title>
													<path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
												</svg>
												Favorites
											</div>
											<For
												each={SUPPORTED_ASSETS.filter(
													(a) =>
														getFavoriteAssets().includes(a.symbol) &&
														(a.name
															.toLowerCase()
															.includes(assetSearchQuery().toLowerCase()) ||
															a.symbol
																.toLowerCase()
																.includes(assetSearchQuery().toLowerCase())),
												)}
											>
												{(asset) => (
													<button
														type="button"
														class={[
															"w-full text-left px-3 py-2.5 text-[11px] font-bold hover:bg-white/5 flex items-center justify-between transition-colors border-l-2",
															activeAsset().symbol === asset.symbol
																? "border-indigo-500 bg-white/5 text-white"
																: "border-transparent text-slate-400",
														]}
														onClick={() => {
															setActiveAsset(asset);
															setShowAssetMenu(false);
															setAssetSearchQuery("");
														}}
													>
														<div class="flex items-center gap-2">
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
														</div>
														<div
															onClick={(e) => {
																e.stopPropagation();
																toggleFavorite(asset.symbol);
															}}
															class="p-1 hover:bg-white/10 rounded transition-colors cursor-pointer"
															role="button"
															tabindex={0}
														>
															<svg
																class="w-3.5 h-3.5 text-amber-400"
																fill="currentColor"
																viewBox="0 0 20 20"
															>
																<title>Remove from favorites</title>
																<path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
															</svg>
														</div>
													</button>
												)}
											</For>
										</Show>
										<div class="px-3 py-1.5 text-[9px] font-bold text-slate-500 uppercase tracking-widest border-b border-white/5 mb-1 flex items-center gap-1">
											<svg
												class="w-3 h-3"
												fill="none"
												viewBox="0 0 20 20"
												stroke="currentColor"
											>
												<title>All assets</title>
												<path
													stroke-linecap="round"
													stroke-linejoin="round"
													stroke-width="2"
													d="M3.055 11H5a2 2 0 012 2v1a2 2 0 002 2 2 2 0 012 2v2.945M8 3.935V5.5A2.5 2.5 0 0010.5 8h.5a2 2 0 012 2 2 2 0 104 0 2 2 0 012-2h1.064M15 20.488V18a2 2 0 012-2h3.064M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
												/>
											</svg>
											All Assets
										</div>
										<For
											each={SUPPORTED_ASSETS.filter(
												(a) =>
													a.name
														.toLowerCase()
														.includes(assetSearchQuery().toLowerCase()) ||
													a.symbol
														.toLowerCase()
														.includes(assetSearchQuery().toLowerCase()),
											)}
										>
											{(asset) => (
												<button
													type="button"
													class={[
														"w-full text-left px-3 py-2.5 text-[11px] font-bold hover:bg-white/5 flex items-center justify-between transition-colors border-l-2",
														activeAsset().symbol === asset.symbol
															? "border-indigo-500 bg-white/5 text-white"
															: "border-transparent text-slate-400",
													]}
													onClick={() => {
														setActiveAsset(asset);
														setShowAssetMenu(false);
														setAssetSearchQuery("");
													}}
												>
													<div class="flex items-center gap-2">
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
													</div>
													<div class="flex items-center gap-1">
														<span class="font-mono text-[9px] opacity-40 shrink-0 uppercase">
															{asset.name}
														</span>
														<div
															onClick={(e) => {
																e.stopPropagation();
																toggleFavorite(asset.symbol);
															}}
															class="p-1 hover:bg-white/10 rounded transition-colors cursor-pointer"
															role="button"
															tabindex={0}
														>
															<svg
																class={[
																	"w-3.5 h-3.5",
																	getFavoriteAssets().includes(asset.symbol)
																		? "text-amber-400"
																		: "text-slate-600 hover:text-slate-400",
																]}
																fill="currentColor"
																viewBox="0 0 20 20"
															>
																<title>
																	{getFavoriteAssets().includes(asset.symbol)
																		? "Remove from favorites"
																		: "Add to favorites"}
																</title>
																<path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
															</svg>
														</div>
													</div>
												</button>
											)}
										</For>
									</div>
								</div>
							</Show>
							<div class="text-[14px] font-mono font-bold text-emerald-500 ml-2">
								{formatCryptoPrice(currentPrice(), "USD")}
							</div>
						</div>

						{/* Time Intervals - favorites shown directly + dropdown */}
						<div class="flex items-center gap-1 mr-4">
							<For each={favoriteIntervals()}>
								{(fav) => {
									const opt = intervals.find((i) => i.value === fav);
									return opt ? (
										<button
											type="button"
											class={[
												"px-2 py-1 text-[11px] font-bold rounded-md transition-all",
												interval() === opt.value
													? "bg-indigo-600 text-white"
													: "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200",
											]}
											onClick={() => setInterval(opt.value)}
										>
											{opt.label.toUpperCase()}
										</button>
									) : null;
								}}
							</For>
							{/* Dropdown with all intervals */}
							<div class="relative" ref={intervalDropdownRef}>
								<button
									type="button"
									class="p-1 text-slate-500 hover:text-white"
									onClick={() =>
										setShowIntervalDropdown(!showIntervalDropdown())
									}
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
								<Show when={showIntervalDropdown()}>
									<div class="absolute top-full left-0 mt-1 z-50 bg-slate-800 border border-slate-700 rounded-md shadow-lg py-1 min-w-35">
										<For each={intervals}>
											{(opt) => (
												<div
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
															const current = favoriteIntervals();
															if (current.includes(opt.value)) {
																setFavoriteIntervals(
																	current.filter((i) => i !== opt.value),
																);
															} else {
																setFavoriteIntervals([...current, opt.value]);
															}
														}}
														onKeyDown={(e) => {
															if (e.key === "Enter" || e.key === " ") {
																e.stopPropagation();
																const current = favoriteIntervals();
																if (current.includes(opt.value)) {
																	setFavoriteIntervals(
																		current.filter((i) => i !== opt.value),
																	);
																} else {
																	setFavoriteIntervals([...current, opt.value]);
																}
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
													<span>{opt.label.toUpperCase()}</span>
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
							<Show when={showIndicatorMenu()}>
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
													"w-full text-left px-3 py-2 text-[10px] font-black uppercase tracking-widest transition-all flex items-center gap-3 hover:bg-white/5",
													indicators()[ind.key]
														? ind.textColor
														: "text-slate-500",
												]}
											>
												<div
													class={[
														"w-2 h-2 shrink-0",
														ind.color,
														indicators()[ind.key]
															? "opacity-100"
															: "opacity-20",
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
			</Show>

			<div class="relative w-full h-[calc(100vh-10rem)] group cursor-crosshair touch-action-none bg-[#0b0e14]">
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
								onClick={reset}
								class="px-3 py-1.5 text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white rounded-md"
							>
								Retry
							</button>
						</div>
					)}
				>
					<Loading
						fallback={
							<div class="absolute inset-0 z-20 flex items-center justify-center bg-[#0b0e14]/80 backdrop-blur-sm">
								<div class="flex flex-col items-center gap-4">
									<div class="w-10 h-10 border-2 border-white/5 border-t-indigo-500 animate-spin" />
									<span class="text-[9px] font-bold text-indigo-500 uppercase tracking-[0.4em] animate-pulse">
										Reconstructing Market State
									</span>
								</div>
							</div>
						}
					>
						<HistoryBridge />
					</Loading>
				</Errored>

				<Show when={error()}>
					<div class="absolute inset-0 z-20 flex items-center justify-center bg-[#0b0e14]/90">
						<div class="badge-directive text-rose-500 border-rose-500/50 px-4 py-3 bg-rose-500/5">
							Critical Failure: {error()}
						</div>
					</div>
				</Show>

				{/* Bitget-style Legend Overlay */}
				<div class="absolute top-1 left-2 z-30 pointer-events-none flex flex-col gap-0.5 select-none transition-all duration-200 overflow-hidden max-w-[calc(100%-20px)]">
					<Show when={legendData()}>
						{(t) => (
							<>
								<Show when={isMobile()}>
									<div class="text-[10px] font-bold leading-relaxed">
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
											const closePriceStr = formatCryptoPrice(
												closePrice,
												"USD",
											);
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
								</Show>
								<Show when={!isMobile()}>
									<div class="bg-black/20 p-1.5 py-1 rounded w-fit flex flex-wrap items-center gap-x-2 text-[11px] leading-tight font-bold whitespace-nowrap">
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
											const closePriceStr = formatCryptoPrice(
												closePrice,
												"USD",
											);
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
													<span class={[liveColor, "ml-1"]}>
														{liveChangeStr}
													</span>
													<span class={liveColor}>({liveChangePctStr})</span>
												</div>
											);
										})()}
									</div>
								</Show>

								<Show when={Object.values(indicators()).some((v) => v)}>
									<div
										class={[
											"bg-black/20 p-1.5 rounded w-fit",
											isMobile()
												? "flex flex-col gap-0.5"
												: "flex flex-wrap gap-x-3 gap-y-px",
										]}
									>
										<Show when={indicators().tdSeq && t().tdLabel}>
											<div class="flex items-center gap-1.5 text-[10px] leading-none font-bold opacity-90">
												<span class="text-emerald-500">TD Sequential</span>
												<span class="text-emerald-500">{t().tdLabel}</span>
											</div>
										</Show>
									</div>
								</Show>
							</>
						)}
					</Show>
				</div>
			</div>
		</div>
	);
}
