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
    color: "bg-emerald-400/70",
    textColor: "text-emerald-300",
  },
  {
    key: "srChannel",
    label: "SR Channel",
    color: "bg-sky-400/80",
    textColor: "text-sky-300",
  },
  {
    key: "rsi",
    label: "RSI (14)",
    color: "bg-violet-400/85",
    textColor: "text-violet-300",
  },
];

export const SUPPORTED_ASSET_MAP = new Map<string, AssetConfig>(
  SUPPORTED_ASSETS.map((asset) => [asset.symbol, asset]),
);

const STAR_PATH =
  "M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z";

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
        "w-full px-2.5 py-2 text-[11px] font-semibold hover:bg-white/[0.04] flex items-center justify-between gap-2 transition-colors border-l-2",
        props.activeAsset.symbol === asset.symbol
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
            props.activeAsset.symbol === asset.symbol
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
          props.activeAsset.symbol === asset.symbol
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
              props.activeAsset.symbol === asset.symbol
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
          <Show when={!assetSearchQuery() && favoriteAssetRows().length > 0}>
            <div class="px-3 py-1.5 text-[9px] font-semibold text-amber-400 uppercase tracking-widest border-b border-[var(--color-border)] mb-1 flex items-center gap-1">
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
          <div class="px-3 py-1.5 text-[9px] font-semibold text-[var(--color-text-dim)] uppercase tracking-widest border-b border-[var(--color-border)] mb-1">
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
        "panel-enter absolute top-full mt-1.5 z-50 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl py-1 min-w-35",
        alignRight ? "right-0" : "left-0",
      ]}
    >
      <For each={INTERVAL_OPTIONS}>
        {(opt) => (
          <div
            data-interval-option={opt.value}
            class="w-full flex items-center gap-2 px-3 py-1.5 text-[11px] text-slate-300 hover:bg-white/[0.05] transition-colors cursor-pointer"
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
              class="p-0.5 rounded"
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
                    ? "text-amber-400"
                    : "text-slate-600",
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
      {/* ===== COMPACT LAYOUT ===== */}
      <div class="relative z-50 bg-[var(--color-surface)] border-b border-[var(--color-border)] sm:hidden">
        <div class="flex items-center justify-between px-4 pt-3 pb-2">
          <div class="flex flex-col">
            <div class="relative">
              <button
                type="button"
                onClick={() =>
                  showAssetMenu() ? closeAssetMenu() : setShowAssetMenu(true)
                }
                class="flex items-center gap-1.5 text-sm font-bold text-white rounded-md"
              >
                <span class="text-white">{props.activeAsset.symbol}</span>
                <span class="text-[var(--color-text-dim)] font-medium">
                  / USDC
                </span>
                <IconChevronDown />
              </button>
              <Show when={showAssetMenu() && props.isCompact}>
                {renderAssetDropdownPanel()}
              </Show>
            </div>
            <div class="text-[22px] font-mono font-bold text-[#00d68f] leading-tight mt-0.5 tabular-nums">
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
                <span class="w-3 h-3 rounded-full border-2 border-white/15 border-t-indigo-400 animate-spin" />
              </span>
            </Show>
            <Show when={props.countdownText}>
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
                {props.countdownText}
              </span>
            </Show>
            {props.wsConnected ? <IconPulse /> : <IconWifiOff />}
          </div>
        </div>

        <div class="flex items-center gap-1.5 px-4 pb-2 overflow-x-auto no-scrollbar">
          <For each={props.favoriteIntervals}>
            {(fav) => {
              const opt = INTERVAL_OPTIONS.find((i) => i.value === fav);
              return opt ? (
                <button
                  type="button"
                  data-favorite-interval={opt.value}
                  class={[
                    "px-2.5 py-1.5 text-[12px] font-semibold rounded-md shrink-0 transition-colors",
                    props.interval === opt.value
                      ? "bg-[var(--color-accent)] text-white"
                      : "bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-slate-200",
                  ]}
                  onClick={() => props.onSelectInterval(opt.value)}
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
            <Show when={showIntervalDropdown() && props.isCompact}>
              {renderIntervalMenu(true)}
            </Show>
          </div>
        </div>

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
              <div class="panel-enter absolute left-0 right-0 top-full mt-1.5 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl z-50 py-1 max-h-[50vh] overflow-y-auto no-scrollbar">
                <For each={INDICATOR_CONFIG}>
                  {(ind) => (
                    <button
                      type="button"
                      onClick={() => props.onToggleIndicator(ind.key)}
                      class={[
                        "w-full text-left px-4 py-2.5 text-[11px] font-semibold uppercase tracking-widest transition-colors flex items-center gap-3 hover:bg-white/[0.05]",
                        props.indicators[ind.key]
                          ? ind.textColor
                          : "text-slate-400",
                      ]}
                    >
                      <div
                        class={[
                          "w-2.5 h-2.5 rounded-sm shrink-0",
                          ind.color,
                          props.indicators[ind.key]
                            ? "opacity-100"
                            : "opacity-25",
                        ]}
                      />
                      <span class="grow">{ind.label}</span>
                      <Show when={props.indicators[ind.key]}>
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
          <div class="relative flex items-center gap-2 pr-3 pl-2 py-1 border-r border-[var(--color-border)] mr-2">
            <button
              type="button"
              onClick={() =>
                showAssetMenu() ? closeAssetMenu() : setShowAssetMenu(true)
              }
              class="flex items-center gap-1 text-xs font-bold text-white hover:text-indigo-300 transition-colors rounded-md px-1 py-0.5"
            >
              {props.activeAsset.symbol}/USDC <IconChevronDown />
            </button>
            <Show when={showAssetMenu() && !props.isCompact}>
              {renderAssetDropdownPanel()}
            </Show>
            <div class="text-[13px] font-mono font-semibold text-[#00d68f] ml-1.5 min-w-[6.5rem] tabular-nums">
              {formatCryptoPrice(props.currentPrice, "USD")}
            </div>
          </div>

          <div class="flex items-center gap-1 mr-3">
            <For each={props.favoriteIntervals}>
              {(fav) => {
                const opt = INTERVAL_OPTIONS.find((i) => i.value === fav);
                return opt ? (
                  <button
                    type="button"
                    data-favorite-interval={opt.value}
                    class={[
                      "px-2 py-1 text-[11px] font-mono font-semibold rounded-md transition-colors",
                      props.interval === opt.value
                        ? "bg-[var(--color-accent)] text-white"
                        : "bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-slate-100",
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
              <Show when={showIntervalDropdown() && !props.isCompact}>
                {renderIntervalMenu(false)}
              </Show>
            </div>
          </div>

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
              <div class="panel-enter absolute left-0 top-full mt-1.5 w-52 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] rounded-lg shadow-2xl z-50 py-1 max-h-[70vh] overflow-y-auto no-scrollbar">
                <For each={INDICATOR_CONFIG}>
                  {(ind) => (
                    <button
                      type="button"
                      onClick={() => props.onToggleIndicator(ind.key)}
                      class={[
                        "w-full text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest transition-colors flex items-center gap-2.5 hover:bg-white/[0.05]",
                        props.indicators[ind.key]
                          ? ind.textColor
                          : "text-slate-400",
                      ]}
                    >
                      <div
                        class={[
                          "w-2 h-2 rounded-xs shrink-0",
                          ind.color,
                          props.indicators[ind.key]
                            ? "opacity-100"
                            : "opacity-25",
                        ]}
                      />
                      <span class="grow">{ind.label}</span>
                      <Show when={props.indicators[ind.key]}>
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
          <Show when={props.isUpdating}>
            <span
              role="status"
              aria-live="polite"
              class="panel-enter inline-flex items-center gap-1.5 rounded-md border border-indigo-500/25 bg-indigo-500/[0.08] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-indigo-200"
            >
              <span class="w-2.5 h-2.5 rounded-full border border-white/15 border-t-indigo-400 animate-spin" />
              <span>Updating</span>
            </span>
          </Show>
          <Show when={props.countdownText}>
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
              {props.countdownText}
            </span>
          </Show>
          <div class="flex items-center gap-2 px-2 border-l border-[var(--color-border)]">
            <div class="flex items-center">
              {props.wsConnected ? <IconPulse /> : <IconWifiOff />}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
