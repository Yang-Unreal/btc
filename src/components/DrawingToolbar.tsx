import { createEffect, createSignal, For, Show } from "solid-js";
import { DRAWING_COLORS } from "../lib/drawings/geometry";
import type {
  ChartDrawing,
  DrawingLineStyle,
  DrawingTool,
  MagnetMode,
} from "../lib/types";

interface DrawingToolbarProps {
  activeTool: DrawingTool;
  onSelectTool: (tool: DrawingTool) => void;
  magnetMode: MagnetMode;
  onCycleMagnet: () => void;
  drawingsVisible: boolean;
  onToggleVisible: () => void;
  canUndo: boolean;
  onUndo: () => void;
  drawingCount: number;
  onClearAll: () => void;
  variant?: "rail" | "strip";
}

const TOOLS: readonly {
  id: DrawingTool;
  label: string;
  hint: string;
}[] = [
  { id: "select", label: "Cursor / Select", hint: "Esc" },
  { id: "trend", label: "Trend Line", hint: "2 pts" },
  { id: "ray", label: "Ray", hint: "2 pts" },
  { id: "channel", label: "Parallel Channel", hint: "3 pts" },
  { id: "hline", label: "Horizontal Line", hint: "1 pt" },
  { id: "rect", label: "Rectangle Zone", hint: "2 pts" },
  { id: "fib", label: "Fib Retracement", hint: "2 pts" },
  { id: "ruler", label: "Measure (Ruler)", hint: "2 pts" },
];

const MAGNET_TITLES: Record<MagnetMode, string> = {
  off: "Magnet: Off (click for Weak · hold Ctrl/Cmd to bypass)",
  weak: "Magnet: Weak — snaps within 16px of OHLC (click for Strong)",
  strong: "Magnet: Strong — always snaps to OHLC (click to turn Off)",
};

const formatEditablePrice = (price: number): string => {
  if (!Number.isFinite(price) || price <= 0) return "";
  if (price < 0.0001) {
    return price.toFixed(10).replace(/\.?0+$/, "");
  }
  return Number(price.toPrecision(12)).toString();
};

const parseEditablePrice = (raw: string): number | null => {
  const cleaned = raw.replace(/[$,\s]/g, "");
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
};

const ToolIcon = (props: { tool: DrawingTool }) => (
  <svg
    class="w-4 h-4 shrink-0"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <Show when={props.tool === "select"}>
      <path d="M4 4l7.07 17 2.51-7.39L21 11.07z" />
    </Show>
    <Show when={props.tool === "trend"}>
      <circle cx="5" cy="19" r="2" />
      <circle cx="19" cy="5" r="2" />
      <path d="M6.5 17.5L17.5 6.5" />
    </Show>
    <Show when={props.tool === "ray"}>
      <circle cx="5" cy="19" r="2" />
      <path d="M6.5 17.5L20 4" />
      <path d="M15 4h5v5" />
    </Show>
    <Show when={props.tool === "channel"}>
      <path d="M4 15L16 5" />
      <path d="M8 19L20 9" />
      <path d="M6 17L18 7" stroke-dasharray="2.5 2.5" stroke-opacity="0.7" />
    </Show>
    <Show when={props.tool === "hline"}>
      <path d="M3 12h18" />
      <circle cx="12" cy="12" r="2" />
    </Show>
    <Show when={props.tool === "rect"}>
      <rect x="4" y="6" width="16" height="12" rx="1.5" />
    </Show>
    <Show when={props.tool === "fib"}>
      <path d="M4 6h16M4 10h16M4 14h16M4 18h16" />
    </Show>
    <Show when={props.tool === "ruler"}>
      <path d="M16 3l5 5L8 21l-5-5z" />
      <path d="M13 6l2 2M10 9l2 2M7 12l2 2" />
    </Show>
  </svg>
);

const LineStyleIcon = (props: { style: DrawingLineStyle }) => (
  <svg
    class="w-3.5 h-3.5 shrink-0"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap={props.style === "dotted" ? "round" : "butt"}
    stroke-dasharray={
      props.style === "dashed"
        ? "3 2"
        : props.style === "dotted"
          ? "1.2 2.4"
          : undefined
    }
    aria-hidden="true"
  >
    <path d="M2 8h12" />
  </svg>
);

export function DrawingToolbar(props: DrawingToolbarProps) {
  const [confirmClear, setConfirmClear] = createSignal(false);
  const isStrip = () => props.variant === "strip";

  const renderButtons = () => (
    <>
      <For each={TOOLS}>
        {(tool) => (
          <button
            type="button"
            data-testid={`drawing-tool-${tool.id}`}
            title={`${tool.label} (${tool.hint})`}
            aria-label={tool.label}
            aria-pressed={props.activeTool === tool.id ? "true" : "false"}
            onClick={() => props.onSelectTool(tool.id)}
            class={[
              "inline-flex w-8 h-8 shrink-0 items-center justify-center rounded-[8px] border transition-colors duration-100 cursor-pointer",
              props.activeTool === tool.id
                ? "bg-[#1e1f3a] border-[#6366f1] text-[#c7d2fe]"
                : "bg-transparent border-transparent text-[#94a3b8] hover:text-[#f1f5f9] hover:bg-[#171a24]",
            ]}
          >
            <ToolIcon tool={tool.id} />
          </button>
        )}
      </For>

      <div
        class={
          isStrip()
            ? "h-5 w-px bg-[#1c1f2b] mx-0.5 shrink-0"
            : "w-5 h-px bg-[#1c1f2b] my-1.5 shrink-0"
        }
      />

      <button
        type="button"
        data-testid="drawing-toggle-magnet"
        data-magnet-mode={props.magnetMode}
        title={MAGNET_TITLES[props.magnetMode]}
        aria-label={MAGNET_TITLES[props.magnetMode]}
        aria-pressed={props.magnetMode !== "off" ? "true" : "false"}
        onClick={() => props.onCycleMagnet()}
        class={[
          "relative inline-flex w-8 h-8 shrink-0 items-center justify-center rounded-[8px] border transition-colors duration-100 cursor-pointer",
          props.magnetMode === "strong"
            ? "bg-[#171a24] border-[#f59e0b]/70 text-[#f59e0b]"
            : props.magnetMode === "weak"
              ? "bg-[#171a24] border-[#f59e0b]/40 text-[#f59e0b]"
              : "bg-transparent border-transparent text-[#94a3b8] hover:text-[#f1f5f9] hover:bg-[#171a24]",
        ]}
      >
        <svg
          class="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M6 15v-5a6 6 0 0 1 12 0v5" />
          <path d="M6 15h3v3H6zM15 15h3v3h-3z" />
        </svg>
        <Show when={props.magnetMode !== "off"}>
          <span class="absolute -bottom-0.5 -right-0.5 px-1 rounded-[3px] bg-[#f59e0b] text-[#1c1302] font-mono text-[9px] font-semibold leading-tight">
            {props.magnetMode === "strong" ? "S" : "W"}
          </span>
        </Show>
      </button>

      <button
        type="button"
        data-testid="drawing-toggle-visibility"
        title={
          props.drawingsVisible ? "Hide all drawings" : "Show all drawings"
        }
        aria-label="Toggle drawings visibility"
        aria-pressed={!props.drawingsVisible ? "true" : "false"}
        onClick={() => props.onToggleVisible()}
        class={[
          "inline-flex w-8 h-8 shrink-0 items-center justify-center rounded-[8px] border transition-colors duration-100 cursor-pointer",
          !props.drawingsVisible
            ? "bg-[#1e1f3a] border-[#6366f1] text-[#c7d2fe]"
            : "bg-transparent border-transparent text-[#94a3b8] hover:text-[#f1f5f9] hover:bg-[#171a24]",
        ]}
      >
        <Show
          when={props.drawingsVisible}
          fallback={
            <svg
              class="w-4 h-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M17.94 17.94A10.94 10.94 0 0112 20c-7 0-11-8-11-8a21.7 21.7 0 015.06-5.94M9.9 4.24A10.94 10.94 0 0112 4c7 0 11 8 11 8a21.7 21.7 0 01-2.16 3.19" />
              <path d="M1 1l22 22" />
            </svg>
          }
        >
          <svg
            class="w-4 h-4"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </Show>
      </button>

      <button
        type="button"
        data-testid="drawing-undo"
        title="Undo (Ctrl+Z)"
        aria-label="Undo last drawing change"
        disabled={!props.canUndo}
        onClick={() => props.onUndo()}
        class={[
          "inline-flex w-8 h-8 shrink-0 items-center justify-center rounded-[8px] border border-transparent transition-colors duration-100",
          props.canUndo
            ? "text-[#94a3b8] hover:text-[#f1f5f9] hover:bg-[#171a24] cursor-pointer"
            : "text-[#64748b] opacity-45 cursor-not-allowed",
        ]}
      >
        <svg
          class="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M9 14L4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
        </svg>
      </button>

      <div class="relative shrink-0">
        <button
          type="button"
          data-testid="drawing-clear-all"
          title="Clear drawings for this symbol"
          aria-label="Clear drawings for this symbol"
          disabled={props.drawingCount === 0}
          onClick={() => setConfirmClear((open) => !open)}
          class={[
            "inline-flex w-8 h-8 items-center justify-center rounded-[8px] border transition-colors duration-100",
            props.drawingCount === 0
              ? "border-transparent text-[#64748b] opacity-45 cursor-not-allowed"
              : confirmClear()
                ? "bg-[#171a24] border-[#f13d5e]/60 text-[#f13d5e] cursor-pointer"
                : "border-transparent text-[#94a3b8] hover:text-[#f13d5e] hover:bg-[#171a24] cursor-pointer",
          ]}
        >
          <svg
            class="w-4 h-4"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M3 6h18" />
            <path d="M8 6V4h8v2" />
            <path d="M6 6l1 14h10l1-14" />
          </svg>
        </button>

        <Show when={!isStrip() && confirmClear()}>
          <div class="panel-enter absolute left-full top-0 ml-2 z-50 rounded-[8px] border border-[#2b3042] bg-[#171a24] p-2 shadow-2xl flex items-center gap-1.5 whitespace-nowrap">
            <span class="text-[11px] font-mono text-[#f1f5f9] px-1">
              Clear {props.drawingCount}?
            </span>
            <button
              type="button"
              onClick={() => setConfirmClear(false)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setConfirmClear(false);
              }}
              class="px-2 py-1 text-[11px] font-medium rounded-[6px] bg-[#12151f] border border-[#2b3042] text-[#f1f5f9] hover:bg-[#1d212e] cursor-pointer"
              autofocus
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmClear(false);
                props.onClearAll();
              }}
              class="px-2 py-1 text-[11px] font-semibold rounded-[6px] bg-[#f13d5e] text-white hover:opacity-90 cursor-pointer"
            >
              Clear
            </button>
          </div>
        </Show>
      </div>
    </>
  );

  return (
    <Show
      when={isStrip()}
      fallback={
        <aside
          aria-label="Chart drawing tools"
          class="hidden sm:flex flex-col items-center gap-1 w-10 shrink-0 py-2 bg-[#0e1017] border-r border-[#1c1f2b] rounded-bl-[12px] z-40"
        >
          {renderButtons()}
        </aside>
      }
    >
      <div class="sm:hidden border-t border-[#1c1f2b] bg-[#0e1017] rounded-b-[12px]">
        <div
          role="toolbar"
          aria-label="Chart drawing tools"
          class="flex items-center gap-1 px-2 py-1.5 overflow-x-auto no-scrollbar"
        >
          {renderButtons()}
        </div>
        <Show when={confirmClear()}>
          <div class="panel-enter flex items-center justify-between gap-2 px-3 py-1.5 border-t border-[#1c1f2b] bg-[#171a24] rounded-b-[12px]">
            <span class="text-[11px] font-mono text-[#f1f5f9]">
              Clear all {props.drawingCount} drawing
              {props.drawingCount === 1 ? "" : "s"}?
            </span>
            <div class="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setConfirmClear(false);
                }}
                class="px-2.5 py-1 text-[11px] font-medium rounded-[6px] bg-[#12151f] border border-[#2b3042] text-[#f1f5f9] cursor-pointer"
                autofocus
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmClear(false);
                  props.onClearAll();
                }}
                class="px-2.5 py-1 text-[11px] font-semibold rounded-[6px] bg-[#f13d5e] text-white cursor-pointer"
              >
                Clear
              </button>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}

interface DrawingStyleBarProps {
  drawing: ChartDrawing;
  onUpdateStyle: (patch: Partial<ChartDrawing["style"]>) => void;
  onUpdatePrice?: (price: number) => void;
  onToggleLock: () => void;
  onDelete: () => void;
  onClose: () => void;
  variant?: "floating" | "docked";
}

export function DrawingStyleBar(props: DrawingStyleBarProps) {
  const widths = [1, 2, 3];
  const styles: { id: DrawingLineStyle; label: string }[] = [
    { id: "solid", label: "Solid line" },
    { id: "dashed", label: "Dashed line" },
    { id: "dotted", label: "Dotted line" },
  ];

  const isDocked = () => props.variant === "docked";
  const isHline = () => props.drawing.type === "hline";
  const isChannel = () => props.drawing.type === "channel";
  const isRect = () => props.drawing.type === "rect";
  const hasFill = () => isRect() || isChannel() || props.drawing.type === "fib";
  const isFib = () => props.drawing.type === "fib";
  const fillOn = () => props.drawing.style.showFill !== false;
  const borderOn = () => props.drawing.style.showBorder !== false;
  const midlineOn = () => props.drawing.style.showMidline !== false;
  const rainbowOn = () => props.drawing.style.fibRainbow === true;

  const [priceDraft, setPriceDraft] = createSignal("");
  const [priceFocused, setPriceFocused] = createSignal(false);
  const [priceInvalid, setPriceInvalid] = createSignal(false);
  let priceInputRef: HTMLInputElement | undefined;
  let lastDrawingId = "";

  createEffect(
    () => ({
      id: props.drawing.id,
      type: props.drawing.type,
      price: props.drawing.points[0]?.price,
      focused: priceFocused(),
    }),
    ({ id, type, price, focused }) => {
      if (type !== "hline" || price === undefined) return;
      if (id !== lastDrawingId) {
        lastDrawingId = id;
        setPriceDraft(formatEditablePrice(price));
        setPriceInvalid(false);
        return;
      }
      if (!focused) {
        setPriceDraft(formatEditablePrice(price));
        setPriceInvalid(false);
      }
    },
  );

  const commitPrice = (blurAfter = false): boolean => {
    if (!isHline() || props.drawing.locked) return false;
    const parsed = parseEditablePrice(priceDraft());
    if (parsed === null) {
      setPriceInvalid(true);
      return false;
    }
    setPriceInvalid(false);
    setPriceDraft(formatEditablePrice(parsed));
    props.onUpdatePrice?.(parsed);
    if (blurAfter) priceInputRef?.blur();
    return true;
  };

  return (
    <div
      data-testid="drawing-style-bar"
      role="toolbar"
      aria-label="Selected drawing style"
      class={[
        "panel-enter items-center gap-2 overflow-x-auto no-scrollbar",
        isDocked()
          ? "flex sm:hidden w-full border-t border-[#1c1f2b] bg-[#171a24] rounded-b-[12px] px-2.5 py-2"
          : "hidden sm:flex absolute top-11 right-24 z-30 rounded-[8px] border border-[#2b3042] bg-[#171a24] px-2.5 py-1.5 shadow-xl max-w-[calc(100%-7rem)]",
      ]}
    >
      {/* 6 Color Swatches */}
      <div class="flex items-center gap-1.5 shrink-0">
        <For each={DRAWING_COLORS}>
          {(hex) => {
            const isActive = () =>
              !(isFib() && rainbowOn()) &&
              props.drawing.style.color.toLowerCase() === hex.toLowerCase();
            return (
              <button
                type="button"
                aria-label={`Color ${hex}`}
                aria-pressed={isActive() ? "true" : "false"}
                onClick={() =>
                  props.onUpdateStyle(
                    isFib()
                      ? { color: hex, fibRainbow: false }
                      : { color: hex },
                  )
                }
                style={`background-color: ${hex};`}
                class={[
                  "w-4 h-4 rounded-full transition-opacity duration-100 cursor-pointer shrink-0",
                  isActive()
                    ? "ring-2 ring-[#f1f5f9] ring-offset-1 ring-offset-[#171a24]"
                    : "opacity-80 hover:opacity-100",
                ]}
              />
            );
          }}
        </For>
      </div>

      <div class="w-px h-4 bg-[#1c1f2b] shrink-0" aria-hidden="true" />

      {/* Stroke Widths */}
      <div class="flex items-center gap-0.5 shrink-0">
        <For each={widths}>
          {(w) => (
            <button
              type="button"
              title={`${w}px`}
              aria-pressed={
                props.drawing.style.lineWidth === w ? "true" : "false"
              }
              onClick={() => props.onUpdateStyle({ lineWidth: w })}
              class={[
                "h-6 px-1.5 rounded-[6px] font-mono text-[11px] font-medium transition-colors duration-100 cursor-pointer shrink-0",
                props.drawing.style.lineWidth === w
                  ? "bg-[#1e1f3a] text-[#c7d2fe]"
                  : "text-[#94a3b8] hover:text-[#f1f5f9]",
              ]}
            >
              {w}px
            </button>
          )}
        </For>
      </div>

      <div class="w-px h-4 bg-[#1c1f2b] shrink-0" aria-hidden="true" />

      {/* Line Styles */}
      <div class="flex items-center gap-0.5 shrink-0">
        <For each={styles}>
          {(st) => (
            <button
              type="button"
              title={st.label}
              aria-label={st.label}
              aria-pressed={
                props.drawing.style.lineStyle === st.id ? "true" : "false"
              }
              onClick={() => props.onUpdateStyle({ lineStyle: st.id })}
              class={[
                "inline-flex w-6 h-6 items-center justify-center rounded-[6px] transition-colors duration-100 cursor-pointer shrink-0",
                props.drawing.style.lineStyle === st.id
                  ? "bg-[#1e1f3a] text-[#c7d2fe]"
                  : "text-[#94a3b8] hover:text-[#f1f5f9]",
              ]}
            >
              <LineStyleIcon style={st.id} />
            </button>
          )}
        </For>
      </div>

      <Show when={isHline() && props.onUpdatePrice}>
        <div class="w-px h-4 bg-[#1c1f2b] shrink-0" aria-hidden="true" />
        <div
          class={[
            "flex items-center h-6 rounded-[6px] border bg-[#12151f] px-1.5 gap-1 shrink-0 transition-colors",
            priceInvalid()
              ? "border-[#f13d5e]"
              : props.drawing.locked
                ? "border-[#1c1f2b] opacity-55"
                : "border-[#2b3042] focus-within:border-[#6366f1]",
          ]}
        >
          <span class="text-[11px] font-mono text-[#64748b] select-none">
            $
          </span>
          <input
            ref={priceInputRef}
            type="text"
            inputMode="decimal"
            data-testid="hline-price-input"
            aria-label="Horizontal line exact price"
            title={
              props.drawing.locked
                ? "Unlock drawing to edit price"
                : "Enter exact price and press Enter"
            }
            disabled={props.drawing.locked}
            value={priceDraft()}
            onFocus={(e) => {
              setPriceFocused(true);
              e.currentTarget.select();
            }}
            onInput={(e) => {
              setPriceDraft(e.currentTarget.value);
              if (priceInvalid()) setPriceInvalid(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitPrice(true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                const current = props.drawing.points[0]?.price;
                setPriceDraft(
                  current !== undefined ? formatEditablePrice(current) : "",
                );
                setPriceInvalid(false);
                priceInputRef?.blur();
              }
            }}
            onBlur={() => {
              setPriceFocused(false);
              const parsed = parseEditablePrice(priceDraft());
              if (parsed !== null) {
                setPriceInvalid(false);
                setPriceDraft(formatEditablePrice(parsed));
                props.onUpdatePrice?.(parsed);
              } else {
                const current = props.drawing.points[0]?.price;
                setPriceDraft(
                  current !== undefined ? formatEditablePrice(current) : "",
                );
                setPriceInvalid(false);
              }
            }}
            class="w-[4.75rem] bg-transparent text-[11px] font-mono tabular-nums text-[#f1f5f9] outline-none disabled:cursor-not-allowed"
          />
          <button
            type="button"
            data-testid="hline-price-apply"
            title="Apply exact price"
            aria-label="Apply exact price"
            disabled={props.drawing.locked}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => commitPrice(true)}
            class="inline-flex w-4 h-4 items-center justify-center rounded-[4px] text-[#94a3b8] hover:text-[#00d68f] hover:bg-[#171a24] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shrink-0"
          >
            <svg
              class="w-3 h-3"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M5 13l4 4L19 7" />
            </svg>
          </button>
        </div>
      </Show>

      <Show when={hasFill()}>
        <div class="w-px h-4 bg-[#1c1f2b] shrink-0" aria-hidden="true" />
        <button
          type="button"
          title="Toggle background fill"
          aria-pressed={fillOn() ? "true" : "false"}
          onClick={() => props.onUpdateStyle({ showFill: !fillOn() })}
          class={[
            "h-6 px-1.5 rounded-[6px] font-mono text-[11px] font-medium uppercase transition-colors duration-100 cursor-pointer shrink-0",
            fillOn()
              ? "bg-[#1e1f3a] text-[#c7d2fe]"
              : "text-[#94a3b8] hover:text-[#f1f5f9]",
          ]}
        >
          BG
        </button>
      </Show>

      <Show when={isChannel()}>
        <button
          type="button"
          data-testid="drawing-toggle-midline"
          title={midlineOn() ? "Hide channel midline" : "Show channel midline"}
          aria-pressed={midlineOn() ? "true" : "false"}
          onClick={() => props.onUpdateStyle({ showMidline: !midlineOn() })}
          class={[
            "h-6 px-1.5 rounded-[6px] font-mono text-[11px] font-medium uppercase transition-colors duration-100 cursor-pointer shrink-0",
            midlineOn()
              ? "bg-[#1e1f3a] text-[#c7d2fe]"
              : "text-[#94a3b8] hover:text-[#f1f5f9]",
          ]}
        >
          MID
        </button>
      </Show>

      <Show when={isRect()}>
        <button
          type="button"
          data-testid="drawing-toggle-border"
          title={borderOn() ? "Hide rectangle border" : "Show rectangle border"}
          aria-pressed={borderOn() ? "true" : "false"}
          onClick={() => props.onUpdateStyle({ showBorder: !borderOn() })}
          class={[
            "h-6 px-1.5 rounded-[6px] font-mono text-[11px] font-medium uppercase transition-colors duration-100 cursor-pointer shrink-0",
            borderOn()
              ? "bg-[#1e1f3a] text-[#c7d2fe]"
              : "text-[#94a3b8] hover:text-[#f1f5f9]",
          ]}
        >
          BD
        </button>
      </Show>

      <Show when={isFib()}>
        <button
          type="button"
          title="Toggle classic multi-color Fib levels"
          aria-pressed={rainbowOn() ? "true" : "false"}
          onClick={() => props.onUpdateStyle({ fibRainbow: !rainbowOn() })}
          class={[
            "h-6 px-2 rounded-[6px] font-mono text-[11px] font-medium uppercase border transition-colors duration-100 cursor-pointer shrink-0",
            rainbowOn()
              ? "bg-[#1e1f3a] text-[#c7d2fe] border-[#6366f1]"
              : "border-transparent text-[#94a3b8] hover:text-[#f1f5f9]",
          ]}
        >
          MULTI
        </button>
      </Show>

      <div class="w-px h-4 bg-[#1c1f2b] shrink-0" aria-hidden="true" />

      {/* Lock */}
      <button
        type="button"
        title={props.drawing.locked ? "Unlock drawing" : "Lock drawing"}
        aria-label={props.drawing.locked ? "Unlock drawing" : "Lock drawing"}
        onClick={() => props.onToggleLock()}
        class={[
          "inline-flex w-6 h-6 shrink-0 items-center justify-center rounded-[6px] transition-colors duration-100 cursor-pointer",
          props.drawing.locked
            ? "text-[#f59e0b] bg-[#12151f]"
            : "text-[#94a3b8] hover:text-[#f59e0b] hover:bg-[#12151f]",
        ]}
      >
        <Show
          when={props.drawing.locked}
          fallback={
            <svg
              class="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.75"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="5" y="11" width="14" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 7.8-1.2" />
            </svg>
          }
        >
          <svg
            class="w-3.5 h-3.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="1.75"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <rect x="5" y="11" width="14" height="10" rx="2" />
            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
          </svg>
        </Show>
      </button>

      {/* Delete */}
      <button
        type="button"
        title="Delete drawing (Del)"
        aria-label="Delete drawing"
        onClick={() => props.onDelete()}
        class="inline-flex w-6 h-6 shrink-0 items-center justify-center rounded-[6px] text-[#94a3b8] hover:text-[#f13d5e] hover:bg-[#12151f] transition-colors duration-100 cursor-pointer"
      >
        <svg
          class="w-3.5 h-3.5"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="1.75"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" />
        </svg>
      </button>

      {/* Close */}
      <button
        type="button"
        title="Close"
        aria-label="Deselect drawing"
        onClick={() => props.onClose()}
        class={[
          "inline-flex w-6 h-6 shrink-0 items-center justify-center rounded-[6px] text-[#94a3b8] hover:text-[#f1f5f9] hover:bg-[#12151f] transition-colors duration-100 cursor-pointer",
          isDocked() ? "ml-auto" : "",
        ]}
      >
        <svg
          class="w-3.5 h-3.5"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}
