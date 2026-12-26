import { createSignal, For, Show } from "solid-js";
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
}

const TOOLS: readonly {
  id: DrawingTool;
  label: string;
  hint: string;
}[] = [
  { id: "select", label: "Cursor / Select", hint: "Esc" },
  { id: "trend", label: "Trend Line", hint: "2 pts" },
  { id: "ray", label: "Ray", hint: "2 pts" },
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
      <path d="M5 3l14 9-6 1.5L10.5 20z" />
    </Show>
    <Show when={props.tool === "trend"}>
      <circle cx="5" cy="19" r="2" />
      <circle cx="19" cy="5" r="2" />
      <path d="M6.6 17.4L17.4 6.6" />
    </Show>
    <Show when={props.tool === "ray"}>
      <circle cx="5" cy="17" r="2" />
      <circle cx="12.5" cy="11" r="1.5" />
      <path d="M6.6 15.7L20 5" />
    </Show>
    <Show when={props.tool === "hline"}>
      <circle cx="12" cy="12" r="2" />
      <path d="M3 12h7m4 0h7" />
    </Show>
    <Show when={props.tool === "rect"}>
      <rect x="4" y="6" width="16" height="12" rx="1.5" />
    </Show>
    <Show when={props.tool === "fib"}>
      <path d="M3 5h18M3 10h18M3 15h18M3 19h18" />
    </Show>
    <Show when={props.tool === "ruler"}>
      <path d="M4 16L16 4l4 4L8 20z" />
      <path d="M8.5 11.5l2 2M11.5 8.5l2 2M5.5 14.5l1.5 1.5" />
    </Show>
  </svg>
);

export function DrawingToolbar(props: DrawingToolbarProps) {
  const [confirmClear, setConfirmClear] = createSignal(false);
  const [mobileOpen, setMobileOpen] = createSignal(false);

  const renderButtons = (compact = false) => (
    <>
      <For each={TOOLS}>
        {(tool) => (
          <button
            type="button"
            data-testid={`drawing-tool-${tool.id}`}
            title={`${tool.label} (${tool.hint})`}
            aria-label={tool.label}
            aria-pressed={props.activeTool === tool.id}
            onClick={() => {
              props.onSelectTool(tool.id);
              if (compact) setMobileOpen(false);
            }}
            class={[
              "inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors cursor-pointer",
              props.activeTool === tool.id
                ? "bg-indigo-500/20 border-indigo-500/45 text-indigo-200"
                : "border-transparent text-slate-400 hover:text-white hover:bg-white/[0.06]",
            ]}
          >
            <ToolIcon tool={tool.id} />
          </button>
        )}
      </For>

      <div
        class={
          compact
            ? "h-5 w-px bg-[var(--color-border)] mx-0.5 shrink-0"
            : "w-5 h-px bg-[var(--color-border)] my-1 shrink-0"
        }
      />

      {/* 3-mode Magnet: off -> weak -> strong */}
      <button
        type="button"
        data-testid="drawing-toggle-magnet"
        data-magnet-mode={props.magnetMode}
        title={MAGNET_TITLES[props.magnetMode]}
        aria-label={MAGNET_TITLES[props.magnetMode]}
        aria-pressed={props.magnetMode !== "off"}
        onClick={() => props.onCycleMagnet()}
        class={[
          "relative inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors cursor-pointer",
          props.magnetMode === "strong"
            ? "bg-amber-500/28 border-amber-400/70 text-amber-200"
            : props.magnetMode === "weak"
              ? "bg-amber-500/12 border-amber-500/40 text-amber-300"
              : "border-transparent text-slate-400 hover:text-white hover:bg-white/[0.06]",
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
          <path d="M6 4v7a6 6 0 0012 0V4" />
          <path d="M6 8h4M14 8h4M6 4h4M14 4h4" />
        </svg>
        <Show when={props.magnetMode !== "off"}>
          <span
            class={[
              "absolute -bottom-0.5 -right-0.5 rounded px-0.5 text-[7px] font-mono font-bold leading-none",
              props.magnetMode === "strong"
                ? "bg-amber-400 text-[#0e1017]"
                : "bg-amber-500/75 text-[#0e1017]",
            ]}
          >
            {props.magnetMode === "strong" ? "S" : "W"}
          </span>
        </Show>
      </button>

      {/* Hide / Show all */}
      <button
        type="button"
        data-testid="drawing-toggle-visibility"
        title={
          props.drawingsVisible ? "Hide all drawings" : "Show all drawings"
        }
        aria-label="Toggle drawings visibility"
        aria-pressed={!props.drawingsVisible}
        onClick={() => props.onToggleVisible()}
        class={[
          "inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors cursor-pointer",
          !props.drawingsVisible
            ? "bg-slate-500/20 border-slate-400/40 text-slate-100"
            : "border-transparent text-slate-400 hover:text-white hover:bg-white/[0.06]",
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
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </Show>
      </button>

      {/* Undo */}
      <button
        type="button"
        data-testid="drawing-undo"
        title="Undo (Ctrl+Z)"
        aria-label="Undo last drawing change"
        disabled={!props.canUndo}
        onClick={() => props.onUndo()}
        class={[
          "inline-flex h-7 w-7 items-center justify-center rounded-md border border-transparent transition-colors",
          props.canUndo
            ? "text-slate-400 hover:text-white hover:bg-white/[0.06] cursor-pointer"
            : "text-slate-600 opacity-50 cursor-not-allowed",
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
          <path d="M20 20v-7a4 4 0 00-4-4H4" />
        </svg>
      </button>

      {/* Clear all for current symbol */}
      <div class="relative">
        <button
          type="button"
          data-testid="drawing-clear-all"
          title="Clear drawings for this symbol"
          aria-label="Clear drawings for this symbol"
          disabled={props.drawingCount === 0}
          onClick={() => setConfirmClear((open) => !open)}
          class={[
            "inline-flex h-7 w-7 items-center justify-center rounded-md border border-transparent transition-colors",
            props.drawingCount === 0
              ? "text-slate-600 opacity-50 cursor-not-allowed"
              : confirmClear()
                ? "bg-rose-500/20 border-rose-500/45 text-rose-300 cursor-pointer"
                : "text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer",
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
            <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
          </svg>
        </button>

        <Show when={confirmClear()}>
          <div
            class={[
              "panel-enter absolute z-50 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface-elevated)] p-2 shadow-2xl flex items-center gap-1.5 whitespace-nowrap",
              compact ? "bottom-full right-0 mb-2" : "left-full top-0 ml-2",
            ]}
          >
            <span class="text-[10px] font-mono text-slate-300 px-1">
              Clear {props.drawingCount}?
            </span>
            <button
              type="button"
              onClick={() => setConfirmClear(false)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setConfirmClear(false);
              }}
              class="px-2 py-1 text-[10px] font-semibold rounded bg-white/[0.06] text-slate-200 hover:bg-white/[0.12] cursor-pointer"
              autofocus
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmClear(false);
                props.onClearAll();
                if (compact) setMobileOpen(false);
              }}
              class="px-2 py-1 text-[10px] font-semibold rounded bg-rose-500/85 text-white hover:bg-rose-500 cursor-pointer"
            >
              Clear
            </button>
          </div>
        </Show>
      </div>
    </>
  );

  return (
    <>
      {/* Desktop vertical left rail */}
      <aside
        aria-label="Chart drawing tools"
        class="hidden sm:flex flex-col items-center gap-1 w-10 shrink-0 py-2 bg-[var(--color-surface)] border-r border-[var(--color-border)] z-40"
      >
        {renderButtons(false)}
      </aside>

      {/* Mobile floating collapsible toggle */}
      <div class="sm:hidden fixed bottom-3 left-3 z-40 flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => {
            setConfirmClear(false);
            setMobileOpen((open) => !open);
          }}
          aria-label="Toggle drawing tools"
          class={[
            "inline-flex h-8 w-8 items-center justify-center rounded-lg border shadow-xl backdrop-blur-md transition-colors",
            mobileOpen() || props.activeTool !== "select"
              ? "bg-indigo-500/25 border-indigo-400/55 text-indigo-100"
              : "bg-[var(--color-surface-elevated)]/92 border-[var(--color-border-strong)] text-slate-300",
          ]}
        >
          <ToolIcon tool={props.activeTool} />
        </button>
        <Show when={mobileOpen()}>
          <div class="panel-enter flex items-center gap-1 px-1.5 py-1 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface-elevated)]/95 shadow-2xl backdrop-blur-md overflow-x-auto max-w-[calc(100vw-4.5rem)] no-scrollbar">
            {renderButtons(true)}
          </div>
        </Show>
      </div>
    </>
  );
}

interface DrawingStyleBarProps {
  drawing: ChartDrawing;
  onUpdateStyle: (patch: Partial<ChartDrawing["style"]>) => void;
  onToggleLock: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function DrawingStyleBar(props: DrawingStyleBarProps) {
  const widths = [1, 2, 3];
  const styles: { id: DrawingLineStyle; glyph: string; label: string }[] = [
    { id: "solid", glyph: "—", label: "Solid" },
    { id: "dashed", glyph: "╌", label: "Dashed" },
    { id: "dotted", glyph: "⋯", label: "Dotted" },
  ];

  const hasFill = () =>
    props.drawing.type === "rect" || props.drawing.type === "fib";
  const isFib = () => props.drawing.type === "fib";
  const fillOn = () => props.drawing.style.showFill !== false;
  const rainbowOn = () => props.drawing.style.fibRainbow === true;

  return (
    <div
      data-testid="drawing-style-bar"
      class="panel-enter absolute top-2 right-20 z-30 flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface-elevated)]/95 px-2 py-1 shadow-2xl backdrop-blur-md max-w-[calc(100%-6rem)]"
    >
      {/* Colors (for Fib, picking a color switches to uniform color so change is instant) */}
      <div class="flex items-center gap-1">
        <For each={DRAWING_COLORS}>
          {(hex) => (
            <button
              type="button"
              aria-label={`Color ${hex}`}
              onClick={() =>
                props.onUpdateStyle(
                  isFib() ? { color: hex, fibRainbow: false } : { color: hex },
                )
              }
              style={`background-color: ${hex};`}
              class={[
                "h-3.5 w-3.5 rounded-full transition-transform cursor-pointer",
                !(isFib() && rainbowOn()) &&
                props.drawing.style.color.toLowerCase() === hex.toLowerCase()
                  ? "ring-2 ring-white/90 scale-110"
                  : "opacity-75 hover:opacity-100",
              ]}
            />
          )}
        </For>
      </div>

      <span class="h-4 w-px bg-[var(--color-border)] mx-0.5" />

      {/* Line widths */}
      <div class="flex items-center gap-0.5">
        <For each={widths}>
          {(w) => (
            <button
              type="button"
              title={`${w}px`}
              onClick={() => props.onUpdateStyle({ lineWidth: w })}
              class={[
                "px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold transition-colors cursor-pointer",
                props.drawing.style.lineWidth === w
                  ? "bg-indigo-500/25 text-indigo-200"
                  : "text-slate-400 hover:text-white hover:bg-white/[0.06]",
              ]}
            >
              {w}px
            </button>
          )}
        </For>
      </div>

      <span class="h-4 w-px bg-[var(--color-border)] mx-0.5" />

      {/* Line styles */}
      <div class="flex items-center gap-0.5">
        <For each={styles}>
          {(st) => (
            <button
              type="button"
              title={st.label}
              aria-label={st.label}
              onClick={() => props.onUpdateStyle({ lineStyle: st.id })}
              class={[
                "px-1.5 py-0.5 rounded text-[11px] font-mono transition-colors cursor-pointer",
                props.drawing.style.lineStyle === st.id
                  ? "bg-indigo-500/25 text-indigo-200"
                  : "text-slate-400 hover:text-white hover:bg-white/[0.06]",
              ]}
            >
              {st.glyph}
            </button>
          )}
        </For>
      </div>

      <Show when={hasFill()}>
        <span class="h-4 w-px bg-[var(--color-border)] mx-0.5" />
        <button
          type="button"
          title="Toggle background fill"
          aria-pressed={fillOn()}
          onClick={() => props.onUpdateStyle({ showFill: !fillOn() })}
          class={[
            "px-1.5 py-0.5 rounded text-[10px] font-mono uppercase transition-colors cursor-pointer",
            fillOn()
              ? "bg-indigo-500/25 text-indigo-200"
              : "text-slate-400 hover:text-white hover:bg-white/[0.06]",
          ]}
        >
          BG
        </button>
      </Show>

      <Show when={isFib()}>
        <button
          type="button"
          title="Toggle classic multi-color Fib levels"
          aria-pressed={rainbowOn()}
          onClick={() => props.onUpdateStyle({ fibRainbow: !rainbowOn() })}
          class={[
            "px-1.5 py-0.5 rounded text-[10px] font-mono uppercase transition-colors cursor-pointer",
            rainbowOn()
              ? "bg-sky-500/25 text-sky-200"
              : "text-slate-400 hover:text-white hover:bg-white/[0.06]",
          ]}
        >
          Multi
        </button>
      </Show>

      <span class="h-4 w-px bg-[var(--color-border)] mx-0.5" />

      {/* Lock */}
      <button
        type="button"
        title={props.drawing.locked ? "Unlock drawing" : "Lock drawing"}
        aria-label={props.drawing.locked ? "Unlock drawing" : "Lock drawing"}
        onClick={() => props.onToggleLock()}
        class={[
          "inline-flex h-6 w-6 items-center justify-center rounded transition-colors cursor-pointer",
          props.drawing.locked
            ? "bg-amber-500/20 text-amber-300"
            : "text-slate-400 hover:text-white hover:bg-white/[0.06]",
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
              stroke-width="1.8"
              aria-hidden="true"
            >
              <rect x="5" y="11" width="14" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 017.8-1.2" />
            </svg>
          }
        >
          <svg
            class="w-3.5 h-3.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="1.8"
            aria-hidden="true"
          >
            <rect x="5" y="11" width="14" height="10" rx="2" />
            <path d="M8 11V7a4 4 0 018 0v4" />
          </svg>
        </Show>
      </button>

      {/* Delete */}
      <button
        type="button"
        title="Delete drawing (Del)"
        aria-label="Delete drawing"
        onClick={() => props.onDelete()}
        class="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer"
      >
        <svg
          class="w-3.5 h-3.5"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="1.8"
          aria-hidden="true"
        >
          <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
        </svg>
      </button>

      {/* Close */}
      <button
        type="button"
        title="Close"
        aria-label="Deselect drawing"
        onClick={() => props.onClose()}
        class="inline-flex h-6 w-6 items-center justify-center rounded text-slate-500 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
      >
        <svg
          class="w-3 h-3"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}
