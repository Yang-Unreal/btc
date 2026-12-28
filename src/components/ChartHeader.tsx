import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import { SUPPORTED_ASSETS } from "../lib/constants";
import {
  moveFavoriteAsset,
  pinFavoriteAsset,
  sortIntervalsAsc,
} from "../lib/favorites-order";
import { formatCryptoPrice } from "../lib/format";
import type { AssetConfig, Interval } from "../lib/types";

export const INTERVAL_OPTIONS: { label: string; value: Interval }[] = [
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

export const isInterval = (value: unknown): value is Interval =>
  INTERVAL_OPTIONS.some((option) => option.value === value);

export const sanitizeIntervals = (value: unknown): Interval[] =>
  sortIntervalsAsc(
    Array.isArray(value) ? value.filter(isInterval) : ([] as Interval[]),
  );

export const INDICATOR_CONFIG = [
  {
    key: "volume",
    label: "Volume",
    color: "bg-[#00d68f]/75",
    textColor: "text-[#00d68f]",
  },
  {
    key: "srChannel",
    label: "SR Channel",
    color: "bg-[#38bdf8]/80",
    textColor: "text-[#38bdf8]",
  },
  {
    key: "rsi",
    label: "RSI (14)",
    color: "bg-[#818cf8]/85",
    textColor: "text-[#c7d2fe]",
  },
];

export const SUPPORTED_ASSET_MAP = new Map<string, AssetConfig>(
  SUPPORTED_ASSETS.map((asset) => [asset.symbol, asset]),
);

const STAR_PATH =
  "M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z";

const IconLiveDot = () => (
  <span
    class="inline-block h-2 w-2 rounded-full bg-[#00d68f] shrink-0"
    title="Live WebSocket connected"
    aria-label="Live WebSocket connected"
  />
);

const IconOffline = () => (
  <svg
    class="w-3.5 h-3.5 text-[#64748b] shrink-0"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <title>Offline</title>
    <path d="M6 18L18 6M6 6l12 12" />
  </svg>
);

const IconChevronDown = () => (
  <svg
    class="w-3.5 h-3.5 text-[#94a3b8] shrink-0"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <title>Expand</title>
    <path d="M6 9l6 6 6-6" />
  </svg>
);

export interface ChartHeaderProps {
  activeAsset: AssetConfig;
  onSelectAsset: (asset: AssetConfig) => void;
  currentPrice: number;
  interval: Interval;
  onSelectInterval: (iv: Interval) => void;
  favoriteIntervals: Interval[];
  onToggleFavoriteInterval: (iv: Interval) => void;
  indicators: Record<string, boolean>;
  onToggleIndicator: (key: string) => void;
  wsConnected: boolean;
  isUpdating: boolean;
  countdownText: string;
  isCompact: boolean;
  favoriteAssets: string[];
  onPersistFavoriteAssets: (
    candidate: readonly string[],
    previous: readonly string[],
  ) => void;
}

export function ChartHeader(props: ChartHeaderProps) {
  const [showAssetMenu, setShowAssetMenu] = createSignal(false);
  const [assetSearchQuery, setAssetSearchQuery] = createSignal("");
  const [showIndicatorMenu, setShowIndicatorMenu] = createSignal(false);
  const [showIntervalDropdown, setShowIntervalDropdown] = createSignal(false);
  const [draggingAsset, setDraggingAsset] = createSignal<string | null>(null);
  const [dragOverAsset, setDragOverAsset] = createSignal<string | null>(null);
  const [dragOffsetY, setDragOffsetY] = createSignal(0);

  let compactIntervalRef: HTMLDivElement | undefined;
  let wideIntervalRef: HTMLDivElement | undefined;
  let suppressAssetClickUntil = 0;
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
      return () => document.removeEventListener("mousedown", handler);
    },
  );

  const getFavoriteAssets = () =>
    Array.isArray(props.favoriteAssets) ? props.favoriteAssets : [];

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

  const activeOverlayLabels = createMemo(() => {
    const labels: string[] = [];
    if (props.indicators.srChannel) labels.push("SR");
    if (props.indicators.rsi) labels.push("RSI");
    return labels;
  });

  const toggleFavorite = (symbol: string) => {
    const current = getFavoriteAssets();
    const next = current.includes(symbol)
      ? current.filter((s) => s !== symbol)
      : [...current, symbol];
    props.onPersistFavoriteAssets(next, current);
  };

  const pinFavorite = (symbol: string) => {
    const current = getFavoriteAssets();
    if (current[0] === symbol) return;
    props.onPersistFavoriteAssets(pinFavoriteAsset(current, symbol), current);
  };

  const reorderFavorite = (fromIndex: number, toIndex: number) => {
    const current = getFavoriteAssets();
    props.onPersistFavoriteAssets(
      moveFavoriteAsset(current, fromIndex, toIndex),
      current,
    );
  };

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
    const { moved, symbol, target } = drag;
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
    if (assetDrag) clearAssetDragState();
    const captureEl = event.currentTarget as HTMLElement | null;
    try {
      captureEl?.setPointerCapture(event.pointerId);
    } catch {
      // best-effort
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
    props.onSelectAsset(asset);
    setShowAssetMenu(false);
    setAssetSearchQuery("");
    if (assetDrag) clearAssetDragState();
  };

  const closeAssetMenu = () => {
    if (assetDrag) clearAssetDragState();
    setShowAssetMenu(false);
    setAssetSearchQuery("");
  };

  onSettled(() => () => {
    if (assetDrag) clearAssetDragState();
  });

  const favoriteRowStyle = (symbol: string) =>
    draggingAsset() === symbol
      ? `transform: translate3d(0, ${dragOffsetY()}px, 0); will-change: transform; position: relative; z-index: 30; transition: none;`
      : undefined;

  const renderFavoriteAssetRow = (asset: AssetConfig) => (
    <div
      data-favorite-row
      data-favorite-symbol={asset.symbol}
      class={[
        "w-full px-2.5 py-2 text-[12px] font-medium hover:bg-[var(--color-surface-hover)] flex items-center justify-between gap-2 transition-colors duration-100 border-l-2",
        props.activeAsset.symbol === asset.symbol
          ? "border-[#6366f1] bg-[#1e1f3a]/70 text-[#f1f5f9]"
          : "border-transparent text-[#94a3b8]",
        draggingAsset() === asset.symbol
          ? "opacity-95 bg-[var(--color-surface-hover)] shadow-lg rounded-[6px]"
          : "",
        dragOverAsset() === asset.symbol && draggingAsset() !== asset.symbol
          ? "bg-[#1e1f3a] ring-1 ring-inset ring-[#6366f1]/50"
          : "",
      ]}
      style={favoriteRowStyle(asset.symbol)}
    >
      <button
        type="button"
        class="touch-none cursor-grab active:cursor-grabbing p-1 -m-1 text-[#64748b] hover:text-[#f1f5f9] shrink-0 rounded-[4px]"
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
        class="flex items-center gap-1 min-w-0 flex-1 text-left py-0.5 rounded-[4px]"
        onClick={() => selectAsset(asset)}
      >
        <span
          class={
            props.activeAsset.symbol === asset.symbol
              ? "text-[#f8fafc] font-semibold"
              : "text-[#f1f5f9]"
          }
        >
          {asset.symbol}
        </span>
        <span class="text-[#64748b] text-[11px]">/USDC</span>
      </button>
      <div class="flex items-center gap-0.5 shrink-0">
        <button
          type="button"
          aria-label="Pin to top"
          title="Pin to top"
          class="p-1 hover:bg-[#1e1f3a] rounded-[4px] transition-colors cursor-pointer text-[#64748b] hover:text-[#f59e0b]"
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
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <title>Pin to top</title>
            <path d="M5 4h14M12 20V9m0 0l-4 4m4-4l4 4" />
          </svg>
        </button>
        <button
          type="button"
          aria-label="Remove from favorites"
          title="Remove from favorites"
          class="p-1 hover:bg-[#1e1f3a] rounded-[4px] transition-colors cursor-pointer"
          onClick={(event) => {
            event.stopPropagation();
            toggleFavorite(asset.symbol);
          }}
        >
          <svg
            class="w-3.5 h-3.5 text-[#f59e0b]"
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
          "w-full px-3 py-2 text-[12px] font-medium hover:bg-[var(--color-surface-hover)] flex items-center justify-between gap-2 transition-colors duration-100 border-l-2",
          props.activeAsset.symbol === asset.symbol
            ? "border-[#6366f1] bg-[#1e1f3a]/70 text-[#f1f5f9]"
            : "border-transparent text-[#94a3b8]",
        ]}
      >
        <button
          type="button"
          class="flex items-center gap-1 min-w-0 flex-1 text-left rounded-[4px]"
          onClick={() => selectAsset(asset)}
        >
          <span
            class={
              props.activeAsset.symbol === asset.symbol
                ? "text-[#f8fafc] font-semibold"
                : "text-[#f1f5f9]"
            }
          >
            {asset.symbol}
          </span>
          <span class="text-[#64748b] text-[11px]">/USDC</span>
        </button>
        <div class="flex items-center gap-1.5">
          <span class="font-mono text-[10px] text-[#64748b] shrink-0 uppercase">
            {asset.name}
          </span>
          <button
            type="button"
            aria-label={
              isFavorite() ? "Remove from favorites" : "Add to favorites"
            }
            title={isFavorite() ? "Remove from favorites" : "Add to favorites"}
            class="p-1 hover:bg-[#1e1f3a] rounded-[4px] transition-colors cursor-pointer"
            onClick={(event) => {
              event.stopPropagation();
              toggleFavorite(asset.symbol);
            }}
          >
            <svg
              class={[
                "w-3.5 h-3.5",
                isFavorite()
                  ? "text-[#f59e0b]"
                  : "text-[#64748b] hover:text-[#f1f5f9]",
              ]}
              data-star-state={isFavorite() ? "filled" : "outline"}
              fill={isFavorite() ? "currentColor" : "none"}
              stroke={isFavorite() ? "none" : "currentColor"}
              stroke-width={isFavorite() ? undefined : "1.6"}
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

  const renderAssetDropdownPanel = () => (
    <>
      <div
        class="fixed inset-0 z-40"
        onClick={closeAssetMenu}
        onKeyDown={(e) => {
          if (e.key === "Escape") closeAssetMenu();
        }}
        tabindex={-1}
        role="button"
      />
      <div class="panel-enter absolute left-0 top-full mt-1.5 w-64 bg-[#171a24] border border-[#2b3042] rounded-[8px] shadow-2xl z-50 overflow-hidden flex flex-col">
        <div class="p-2 border-b border-[#1c1f2b]">
          <input
            type="text"
            placeholder="Search pair..."
            class="terminal-control w-full px-2.5 py-1.5 text-[12px] font-medium placeholder:text-[#64748b]"
            value={assetSearchQuery()}
            onInput={(e) => setAssetSearchQuery(e.currentTarget.value)}
            onClick={(e) => e.stopPropagation()}
            autofocus
          />
        </div>
        <div class="max-h-80 overflow-y-auto overscroll-contain no-scrollbar py-1">
          <Show when={!assetSearchQuery() && favoriteAssetRows().length > 0}>
            <div class="px-3 py-1.5 text-[10px] font-semibold text-[#f59e0b] uppercase tracking-widest border-b border-[#1c1f2b] mb-1 flex items-center gap-1">
              <svg class="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
                <title>Favorites</title>
                <path d={STAR_PATH} />
              </svg>
              Favorites
            </div>
            <For each={favoriteAssetRows()}>
              {(asset) => renderFavoriteAssetRow(asset)}
            </For>
          </Show>
          <div class="px-3 py-1.5 text-[10px] font-semibold text-[#64748b] uppercase tracking-widest border-b border-[#1c1f2b] mb-1">
            Spot Pairs
          </div>
          <For each={visibleAssets()}>
            {(asset) => renderSpotPairRow(asset)}
          </For>
        </div>
      </div>
    </>
  );

  const renderIntervalMenu = (alignRight: boolean) => (
    <div
      class={[
        "panel-enter absolute top-full mt-1.5 z-50 bg-[#171a24] border border-[#2b3042] rounded-[8px] shadow-2xl py-1 min-w-36",
        alignRight ? "right-0" : "left-0",
      ]}
    >
      <For each={INTERVAL_OPTIONS}>
        {(opt) => (
          <div
            data-interval-option={opt.value}
            class="w-full flex items-center gap-2 px-3 py-1.5 text-[12px] text-[#f1f5f9] hover:bg-[#1e1f3a]/60 transition-colors duration-100 cursor-pointer"
            onClick={() => {
              props.onSelectInterval(opt.value);
              setShowIntervalDropdown(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                props.onSelectInterval(opt.value);
                setShowIntervalDropdown(false);
              }
            }}
            role="option"
            tabindex={0}
          >
            <button
              type="button"
              class="p-0.5 rounded-[4px]"
              onClick={(e) => {
                e.stopPropagation();
                props.onToggleFavoriteInterval(opt.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  props.onToggleFavoriteInterval(opt.value);
                }
              }}
              aria-label={
                props.favoriteIntervals.includes(opt.value)
                  ? "Remove from favorites"
                  : "Add to favorites"
              }
            >
              <svg
                class={[
                  "w-3 h-3",
                  props.favoriteIntervals.includes(opt.value)
                    ? "text-[#f59e0b]"
                    : "text-[#64748b]",
                ]}
                fill="currentColor"
                viewBox="0 0 20 20"
              >
                <title>
                  {props.favoriteIntervals.includes(opt.value)
                    ? "Remove from favorites"
                    : "Add to favorites"}
                </title>
                <path d={STAR_PATH} />
              </svg>
            </button>
            <span class="font-mono">{opt.label}</span>
          </div>
        )}
      </For>
    </div>
  );

  return (
    <>
      {/* ===== COMPACT LAYOUT (Mobile 3-row stack) ===== */}
      <div class="relative z-50 bg-[#0e1017] border-b border-[#1c1f2b] rounded-t-[12px] p-2.5 flex flex-col gap-2 sm:hidden">
        {/* Row 1: Pair + Price | Countdown + Live dot */}
        <div class="flex items-center justify-between gap-2">
          <div class="flex flex-col gap-0.5">
            <div class="relative">
              <button
                type="button"
                onClick={() =>
                  showAssetMenu() ? closeAssetMenu() : setShowAssetMenu(true)
                }
                class="inline-flex items-center gap-1 text-[#f1f5f9] w-fit rounded-[6px]"
              >
                <span class="text-[14px] font-semibold leading-5 tracking-[-0.1px] text-[#f1f5f9]">
                  {props.activeAsset.symbol}
                </span>
                <span class="text-[12px] font-medium text-[#94a3b8]">
                  / USDC
                </span>
                <IconChevronDown />
              </button>
              <Show when={showAssetMenu() && props.isCompact}>
                {renderAssetDropdownPanel()}
              </Show>
            </div>
            <div class="text-[20px] font-mono font-semibold text-[#00d68f] leading-6 tracking-[-0.3px] tabular-nums">
              {formatCryptoPrice(props.currentPrice, "USD")}
            </div>
          </div>
          <div class="flex items-center gap-2">
            <Show when={props.isUpdating}>
              <span
                role="status"
                aria-label="Updating chart data"
                class="inline-flex h-5 w-5 items-center justify-center"
              >
                <span class="w-3 h-3 rounded-full border-2 border-[#2b3042] border-t-[#6366f1] animate-spin" />
              </span>
            </Show>
            <Show when={props.countdownText}>
              <span
                data-testid="candle-countdown"
                title="Time until current candle closes"
                class="inline-flex items-center gap-1.5 h-7 rounded-[6px] border border-[#1c1f2b] bg-[#171a24] px-2 font-mono text-[12px] font-medium text-[#94a3b8] tabular-nums"
              >
                <svg
                  class="w-3.5 h-3.5 text-[#94a3b8] shrink-0"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="1.75"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 7v5l3 2" />
                </svg>
                {props.countdownText}
              </span>
            </Show>
            {props.wsConnected ? <IconLiveDot /> : <IconOffline />}
          </div>
        </div>

        {/* Row 2: Timeframes + More */}
        <div class="flex items-center justify-between gap-1">
          <div class="flex items-center gap-1 overflow-x-auto no-scrollbar">
            <For each={props.favoriteIntervals}>
              {(fav) => {
                const opt = INTERVAL_OPTIONS.find((i) => i.value === fav);
                return opt ? (
                  <button
                    type="button"
                    data-favorite-interval={opt.value}
                    aria-pressed={props.interval === opt.value}
                    class={[
                      "h-7 rounded-[6px] shrink-0 font-mono text-[12px] font-medium tabular-nums transition-colors duration-100",
                      props.interval === opt.value
                        ? "px-2.5 bg-[#4f46e5] border border-[#6366f1] text-white"
                        : "px-2 bg-transparent border border-transparent text-[#94a3b8] hover:text-[#f1f5f9] hover:bg-[#171a24]",
                    ]}
                    onClick={() => props.onSelectInterval(opt.value)}
                  >
                    {opt.label}
                  </button>
                ) : null;
              }}
            </For>
          </div>
          <div class="relative shrink-0" ref={compactIntervalRef}>
            <button
              type="button"
              aria-label="More intervals"
              class="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] bg-[#171a24] border border-[#1c1f2b] hover:border-[#2b3042] text-[#94a3b8] hover:text-[#f1f5f9] transition-colors duration-100"
              onClick={() => setShowIntervalDropdown(!showIntervalDropdown())}
            >
              <svg
                class="w-3.5 h-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <title>Favorite intervals</title>
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
              </svg>
              <svg
                class="w-3 h-3"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <title>Expand dropdown</title>
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            <Show when={showIntervalDropdown() && props.isCompact}>
              {renderIntervalMenu(true)}
            </Show>
          </div>
        </div>

        {/* Row 3: Full-width Indicators trigger */}
        <div class="relative">
          <button
            type="button"
            onClick={() => setShowIndicatorMenu(!showIndicatorMenu())}
            class={[
              "w-full h-8 px-3 rounded-[6px] border flex items-center justify-center gap-2 text-[12px] font-medium tracking-wide transition-colors duration-100",
              activeOverlayLabels().length > 0
                ? "bg-[#171a24] border-[#2b3042] text-[#f1f5f9]"
                : "bg-[#171a24] border-[#1c1f2b] text-[#94a3b8] hover:text-[#f1f5f9]",
            ]}
          >
            <svg
              class="w-3.5 h-3.5 text-[#c7d2fe]"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.75"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <title>Indicators</title>
              <path d="M3 3v18h18" />
              <path d="M7 15l4-4 4 3 5-6" />
            </svg>
            <span class="uppercase">
              {activeOverlayLabels().length > 0
                ? `Indicators · ${activeOverlayLabels().join(" · ")}`
                : "Indicators"}
            </span>
            <IconChevronDown />
          </button>
          <Show when={showIndicatorMenu() && props.isCompact}>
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
            <div class="panel-enter absolute left-0 right-0 top-full mt-1.5 bg-[#171a24] border border-[#2b3042] rounded-[8px] shadow-2xl z-50 py-1 max-h-[50vh] overflow-y-auto no-scrollbar">
              <For each={INDICATOR_CONFIG}>
                {(ind) => (
                  <button
                    type="button"
                    onClick={() => props.onToggleIndicator(ind.key)}
                    class={[
                      "w-full text-left px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider transition-colors duration-100 flex items-center gap-3 hover:bg-[#1e1f3a]/60",
                      props.indicators[ind.key]
                        ? ind.textColor
                        : "text-[#94a3b8]",
                    ]}
                  >
                    <div
                      class={[
                        "w-2.5 h-2.5 rounded-[3px] shrink-0",
                        ind.color,
                        props.indicators[ind.key]
                          ? "opacity-100"
                          : "opacity-25",
                      ]}
                    />
                    <span class="grow">{ind.label}</span>
                    <Show when={props.indicators[ind.key]}>
                      <svg
                        class="w-3.5 h-3.5 text-[#6366f1]"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        stroke-width="2.2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      >
                        <title>Active</title>
                        <path d="M5 13l4 4L19 7" />
                      </svg>
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>

      {/* ===== WIDE LAYOUT (Desktop 48px single-row toolbar) ===== */}
      <div class="relative z-50 hidden h-12 items-center justify-between gap-3 px-3 bg-[#0e1017] border-b border-[#1c1f2b] rounded-t-[12px] sm:flex">
        <div class="flex items-center gap-3">
          {/* Pair + Price */}
          <div class="relative flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                showAssetMenu() ? closeAssetMenu() : setShowAssetMenu(true)
              }
              class="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[6px] bg-transparent hover:bg-[#171a24] border border-transparent hover:border-[#1c1f2b] text-[#f1f5f9] transition-colors duration-100 cursor-pointer"
            >
              <span class="text-[14px] font-semibold tracking-[-0.1px] text-[#f1f5f9]">
                {props.activeAsset.symbol}
              </span>
              <span class="text-[12px] font-medium text-[#94a3b8]">/ USDC</span>
              <IconChevronDown />
            </button>
            <Show when={showAssetMenu() && !props.isCompact}>
              {renderAssetDropdownPanel()}
            </Show>
            <span class="font-mono text-[14px] font-semibold text-[#00d68f] tracking-[-0.2px] min-w-[6.25rem] tabular-nums">
              {formatCryptoPrice(props.currentPrice, "USD")}
            </span>
          </div>

          <div class="w-px h-5 bg-[#1c1f2b] shrink-0" aria-hidden="true" />

          {/* Timeframe Pills + Star */}
          <div class="flex items-center gap-1">
            <For each={props.favoriteIntervals}>
              {(fav) => {
                const opt = INTERVAL_OPTIONS.find((i) => i.value === fav);
                return opt ? (
                  <button
                    type="button"
                    data-favorite-interval={opt.value}
                    aria-pressed={props.interval === opt.value}
                    class={[
                      "inline-flex items-center justify-center h-7 px-2.5 rounded-[6px] font-mono text-[12px] font-medium tabular-nums transition-colors duration-100 cursor-pointer",
                      props.interval === opt.value
                        ? "bg-[#4f46e5] border border-[#6366f1] text-white"
                        : "bg-transparent border border-transparent text-[#94a3b8] hover:text-[#f1f5f9] hover:bg-[#171a24]",
                    ]}
                    onClick={() => props.onSelectInterval(opt.value)}
                  >
                    {opt.label}
                  </button>
                ) : null;
              }}
            </For>
            <div class="relative" ref={wideIntervalRef}>
              <button
                type="button"
                class="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[#94a3b8] hover:text-[#f1f5f9] hover:bg-[#171a24] transition-colors duration-100 cursor-pointer"
                onClick={() => setShowIntervalDropdown(!showIntervalDropdown())}
                aria-label="Manage favorite intervals"
              >
                <svg
                  class="w-3.5 h-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="1.7"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <title>More intervals</title>
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
                <svg
                  class="w-3 h-3"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <title>Expand</title>
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </button>
              <Show when={showIntervalDropdown() && !props.isCompact}>
                {renderIntervalMenu(false)}
              </Show>
            </div>
          </div>

          <div class="w-px h-5 bg-[#1c1f2b] shrink-0" aria-hidden="true" />

          {/* Indicators Menu Button */}
          <div class="relative">
            <button
              type="button"
              onClick={() => setShowIndicatorMenu(!showIndicatorMenu())}
              aria-label="Indicators"
              title="Indicators"
              class={[
                "inline-flex items-center gap-2 h-8 px-3 rounded-[6px] border text-[12px] font-medium transition-colors duration-100 cursor-pointer",
                activeOverlayLabels().length > 0
                  ? "bg-[#171a24] border-[#1c1f2b] hover:border-[#2b3042] text-[#f1f5f9]"
                  : "bg-transparent border-transparent hover:bg-[#171a24] hover:border-[#1c1f2b] text-[#94a3b8] hover:text-[#f1f5f9]",
              ]}
            >
              <svg
                class="w-3.5 h-3.5 text-[#c7d2fe]"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="1.75"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <title>Indicators</title>
                <path d="M3 3v18h18" />
                <path d="M7 15l4-4 4 3 5-6" />
              </svg>
              <Show
                when={activeOverlayLabels().length > 0}
                fallback={<span>Indicators</span>}
              >
                <span class="font-mono text-[12px] tracking-wide">
                  {activeOverlayLabels().join(" · ")}
                </span>
              </Show>
              <svg
                class="w-3 h-3 text-[#94a3b8]"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <title>Expand</title>
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            <Show when={showIndicatorMenu() && !props.isCompact}>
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
              <div class="panel-enter absolute left-0 top-full mt-1.5 w-52 bg-[#171a24] border border-[#2b3042] rounded-[8px] shadow-2xl z-50 py-1 max-h-[70vh] overflow-y-auto no-scrollbar">
                <For each={INDICATOR_CONFIG}>
                  {(ind) => (
                    <button
                      type="button"
                      onClick={() => props.onToggleIndicator(ind.key)}
                      class={[
                        "w-full text-left px-3 py-2 text-[11px] font-medium uppercase tracking-wider transition-colors duration-100 flex items-center gap-2.5 hover:bg-[#1e1f3a]/60 cursor-pointer",
                        props.indicators[ind.key]
                          ? ind.textColor
                          : "text-[#94a3b8]",
                      ]}
                    >
                      <div
                        class={[
                          "w-2 h-2 rounded-[2px] shrink-0",
                          ind.color,
                          props.indicators[ind.key]
                            ? "opacity-100"
                            : "opacity-25",
                        ]}
                      />
                      <span class="grow">{ind.label}</span>
                      <Show when={props.indicators[ind.key]}>
                        <div class="w-1.5 h-1.5 bg-[#6366f1] rounded-full" />
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>

        {/* Right Cluster: Updating + Countdown + Live Dot */}
        <div class="flex items-center gap-2.5">
          <Show when={props.isUpdating}>
            <span
              role="status"
              aria-live="polite"
              class="panel-enter inline-flex items-center gap-1.5 h-7 rounded-[6px] border border-[#6366f1]/40 bg-[#1e1f3a] px-2.5 font-mono text-[11px] font-medium uppercase tracking-wider text-[#c7d2fe]"
            >
              <span class="w-2.5 h-2.5 rounded-full border border-[#2b3042] border-t-[#6366f1] animate-spin" />
              <span>Updating</span>
            </span>
          </Show>
          <Show when={props.countdownText}>
            <span
              data-testid="candle-countdown"
              title="Time until current candle closes"
              class="inline-flex items-center gap-1.5 h-7 rounded-[6px] border border-[#1c1f2b] bg-[#171a24] px-2.5 font-mono text-[12px] font-medium text-[#94a3b8] tabular-nums"
            >
              <svg
                class="w-3.5 h-3.5 text-[#94a3b8] shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="1.75"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
              {props.countdownText}
            </span>
          </Show>
          {props.wsConnected ? <IconLiveDot /> : <IconOffline />}
        </div>
      </div>
    </>
  );
}
