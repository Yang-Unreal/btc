import type {
  IChartApi,
  IPaneApi,
  ISeriesApi,
  SeriesType,
  Time,
} from "lightweight-charts";
import { createEffect, createMemo, createSignal, untrack } from "solid-js";
import {
  coordToTime,
  DEFAULT_DRAWING_STYLE,
  hitTestDrawings,
  logicalToTime,
  resolveMagnetSnap,
  timeToCoord,
  timeToLogical,
} from "../drawings/geometry";
import { DrawingsPrimitive } from "../indicators/drawings-primitive";
import type {
  ChartDrawing,
  DrawingPoint,
  DrawingTool,
  DrawingType,
  Interval,
  MagnetMode,
  RulerMeasurement,
} from "../types";
import {
  type BTCData,
  getIntervalSeconds,
  isAbortError,
} from "./history-client";

const UNDO_STACK_MAX = 30;
const drawingsCache = new Map<string, ChartDrawing[]>();

const cloneDrawings = (list: readonly ChartDrawing[]): ChartDrawing[] =>
  list.map((d) => ({
    ...d,
    points: d.points.map((p) => ({ ...p })),
    style: { ...d.style },
  }));

const NEXT_MAGNET_MODE: Record<MagnetMode, MagnetMode> = {
  off: "weak",
  weak: "strong",
  strong: "off",
};

export interface DrawingControllerOptions {
  getSymbol: () => string;
  getInterval: () => Interval;
  getChartReady: () => boolean;
  getCandles: () => readonly BTCData[];
  onToast: (message: string) => void;
}

export function createDrawingController(options: DrawingControllerOptions) {
  const [activeTool, setActiveTool] = createSignal<DrawingTool>("select");
  const [magnetMode, setMagnetMode] = createSignal<MagnetMode>("weak");
  const [drawingsVisible, setDrawingsVisible] = createSignal(true);
  const [drawings, setDrawings] = createSignal<ChartDrawing[]>([]);
  const [selectedDrawingId, setSelectedDrawingId] = createSignal<string | null>(
    null,
  );
  const [undoCount, setUndoCount] = createSignal(0);

  const primitive = new DrawingsPrimitive();
  primitive.setVisible(true);

  let chart: IChartApi | undefined;
  let candlestickSeries: ISeriesApi<"Candlestick"> | undefined;
  let rsiPane: IPaneApi<Time> | undefined;
  let rsiSeries: ISeriesApi<"Line"> | undefined;
  let container: HTMLDivElement | undefined;

  let fetchAbort: AbortController | undefined;
  let fetchSeq = 0;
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

  const selectedDrawing = createMemo(() => {
    const id = selectedDrawingId();
    if (!id) return null;
    return drawings().find((d) => d.id === id) ?? null;
  });

  const pushUndoSnapshot = (snapshot: readonly ChartDrawing[]) => {
    undoStack.push(cloneDrawings(snapshot));
    if (undoStack.length > UNDO_STACK_MAX) undoStack.shift();
    setUndoCount(undoStack.length);
  };

  const applyLocal = (symbol: string, next: ChartDrawing[]) => {
    const cloned = cloneDrawings(next);
    drawingsCache.set(symbol, cloned);
    setDrawings(cloned);
    primitive.setDrawings(cloned);
  };

  const syncContext = () => {
    primitive.setContext(
      options.getCandles(),
      getIntervalSeconds(untrack(() => options.getInterval())),
    );
    primitive.refresh();
  };

  const getPlotBounds = () => {
    if (!chart || !container) return { width: 0, height: 0 };
    const priceScaleWidth = Math.max(
      chart.priceScale("right").width(),
      rsiPane?.visible() ? (rsiSeries?.priceScale().width() ?? 0) : 0,
    );
    const width = Math.max(0, container.clientWidth - priceScaleWidth);
    const mainPane = chart.panes()[0];
    const height = mainPane
      ? mainPane.getHeight()
      : Math.max(0, container.clientHeight - chart.timeScale().height());
    return { width, height };
  };

  const projectPoint = (point: DrawingPoint) => {
    if (!chart || !candlestickSeries) return null;
    const x = timeToCoord(
      point.time,
      options.getCandles(),
      chart.timeScale(),
      getIntervalSeconds(untrack(() => options.getInterval())),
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

  const pointerToAnchor = (
    x: number,
    y: number,
    bypassMagnet: boolean,
  ): { point: DrawingPoint; snapped: boolean } | null => {
    const candles = options.getCandles();
    if (!chart || !candlestickSeries || candles.length === 0) return null;
    const ivSec = getIntervalSeconds(untrack(() => options.getInterval()));
    const time = coordToTime(x, candles, chart.timeScale(), ivSec);
    const rawPrice = candlestickSeries.coordinateToPrice(y);
    if (time === null || rawPrice === null || !Number.isFinite(rawPrice)) {
      return null;
    }
    const mode: MagnetMode = bypassMagnet ? "off" : untrack(() => magnetMode());
    const snap = resolveMagnetSnap({
      rawPrice: Number(rawPrice),
      pointerY: y,
      time,
      candles,
      series: candlestickSeries as unknown as ISeriesApi<SeriesType, Time>,
      mode,
    });
    return {
      point: { time, price: snap.price },
      snapped: snap.snapped,
    };
  };

  const persistCreate = async (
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
      if (untrack(() => options.getSymbol()) === drawing.symbol) {
        applyLocal(drawing.symbol, rollback);
        setSelectedDrawingId(null);
      }
      options.onToast("Could not save drawing. Please retry.");
    }
  };

  const persistUpdate = async (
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
      if (untrack(() => options.getSymbol()) === drawing.symbol) {
        applyLocal(drawing.symbol, rollback);
      }
      options.onToast("Could not update drawing. Reverted.");
    }
  };

  const persistDelete = async (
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
      if (untrack(() => options.getSymbol()) === symbol) {
        applyLocal(symbol, rollback);
      }
      options.onToast("Could not delete drawing. Restored.");
    }
  };

  const persistReplace = async (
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
      if (untrack(() => options.getSymbol()) === symbol) {
        applyLocal(symbol, rollback);
      }
      options.onToast("Could not sync drawings with server.");
    }
  };

  const createAndSave = (type: DrawingType, points: DrawingPoint[]) => {
    const symbol = untrack(() => options.getSymbol());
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
    applyLocal(symbol, [...prev, created]);
    setSelectedDrawingId(created.id);
    primitive.setSnapPreview(null);
    setActiveTool("select");
    void persistCreate(created, prev);
  };

  const deleteSelected = () => {
    const id = untrack(() => selectedDrawingId());
    if (!id) return;
    const prev = untrack(() => drawings());
    const target = prev.find((d) => d.id === id);
    if (!target) return;
    if (target.locked) {
      options.onToast("Drawing is locked. Unlock before deleting.");
      return;
    }
    const symbol = untrack(() => options.getSymbol());
    pushUndoSnapshot(prev);
    applyLocal(
      symbol,
      prev.filter((d) => d.id !== id),
    );
    setSelectedDrawingId(null);
    void persistDelete(symbol, id, prev);
  };

  const updateSelectedStyle = (patch: Partial<ChartDrawing["style"]>) => {
    const id = untrack(() => selectedDrawingId());
    if (!id) return;
    const prev = untrack(() => drawings());
    const idx = prev.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const symbol = untrack(() => options.getSymbol());
    const updated: ChartDrawing = {
      ...prev[idx],
      style: { ...prev[idx].style, ...patch },
    };
    pushUndoSnapshot(prev);
    const next = [...prev];
    next[idx] = updated;
    applyLocal(symbol, next);
    void persistUpdate(updated, { style: updated.style }, prev);
  };

  const toggleSelectedLock = () => {
    const id = untrack(() => selectedDrawingId());
    if (!id) return;
    const prev = untrack(() => drawings());
    const idx = prev.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const symbol = untrack(() => options.getSymbol());
    const updated: ChartDrawing = {
      ...prev[idx],
      locked: !prev[idx].locked,
    };
    pushUndoSnapshot(prev);
    const next = [...prev];
    next[idx] = updated;
    applyLocal(symbol, next);
    void persistUpdate(updated, { locked: updated.locked }, prev);
  };

  const clearAllForSymbol = () => {
    const prev = untrack(() => drawings());
    if (prev.length === 0) return;
    const symbol = untrack(() => options.getSymbol());
    pushUndoSnapshot(prev);
    applyLocal(symbol, []);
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
        if (untrack(() => options.getSymbol()) === symbol) {
          applyLocal(symbol, prev);
        }
        options.onToast("Could not clear drawings. Restored.");
      }
    })();
  };

  const undo = () => {
    const prevSnapshot = undoStack.pop();
    setUndoCount(undoStack.length);
    if (!prevSnapshot) return;
    const symbol = untrack(() => options.getSymbol());
    const current = untrack(() => drawings());
    applyLocal(symbol, prevSnapshot);
    const sel = untrack(() => selectedDrawingId());
    if (sel && !prevSnapshot.some((d) => d.id === sel)) {
      setSelectedDrawingId(null);
    }
    void persistReplace(symbol, prevSnapshot, current);
  };

  const selectTool = (tool: DrawingTool) => {
    draftDrawing = null;
    primitive.setDraft(null);
    primitive.setSnapPreview(null);
    if (tool !== "ruler") {
      rulerState = null;
      primitive.setRuler(null);
    }
    if (tool !== "select") {
      setSelectedDrawingId(null);
    }
    setActiveTool(tool);
  };

  const cycleMagnetMode = () => {
    setMagnetMode((current) => NEXT_MAGNET_MODE[current]);
    primitive.setSnapPreview(null);
  };

  const toggleVisible = () => {
    setDrawingsVisible((v) => !v);
  };

  const clearSelection = () => {
    setSelectedDrawingId(null);
  };

  // Load drawings when active symbol changes (shared across all intervals)
  createEffect(
    () => ({ symbol: options.getSymbol(), ready: options.getChartReady() }),
    ({ symbol, ready }) => {
      if (!ready) return;
      fetchAbort?.abort();
      const controller = new AbortController();
      fetchAbort = controller;
      const seq = ++fetchSeq;

      undoStack = [];
      setUndoCount(0);
      draftDrawing = null;
      rulerState = null;
      hoveredDrawingId = null;
      setSelectedDrawingId(null);
      primitive.setDraft(null);
      primitive.setRuler(null);
      primitive.setSnapPreview(null);

      const cached = drawingsCache.get(symbol);
      if (cached) {
        setDrawings(cloneDrawings(cached));
        primitive.setDrawings(cloneDrawings(cached));
      } else {
        setDrawings([]);
        primitive.setDrawings([]);
      }

      void fetch(`/api/drawings?symbol=${encodeURIComponent(symbol)}`, {
        signal: controller.signal,
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const payload = (await res.json()) as { drawings?: ChartDrawing[] };
          if (controller.signal.aborted || seq !== fetchSeq) return;
          const list = Array.isArray(payload.drawings) ? payload.drawings : [];
          applyLocal(symbol, list);
        })
        .catch((err) => {
          if (controller.signal.aborted || isAbortError(err)) return;
          console.error("Failed to fetch drawings:", err);
        });

      return () => {
        if (fetchAbort === controller) fetchAbort = undefined;
        controller.abort();
      };
    },
  );

  // Sync primitive selection, visibility, and cursor
  createEffect(
    () => ({
      selected: selectedDrawingId(),
      visible: drawingsVisible(),
      tool: activeTool(),
    }),
    ({ selected, visible, tool }) => {
      primitive.setSelection(selected, hoveredDrawingId);
      primitive.setVisible(visible);
      if (container) {
        container.style.cursor = tool === "select" ? "" : "crosshair";
      }
    },
  );

  const attach = (params: {
    container: HTMLDivElement;
    chart: IChartApi;
    candlestickSeries: ISeriesApi<"Candlestick">;
    rsiPane?: IPaneApi<Time>;
    rsiSeries?: ISeriesApi<"Line">;
  }) => {
    container = params.container;
    chart = params.chart;
    candlestickSeries = params.candlestickSeries;
    rsiPane = params.rsiPane;
    rsiSeries = params.rsiSeries;

    primitive.setVisible(untrack(() => drawingsVisible()));
    candlestickSeries.attachPrimitive(primitive);

    const handlePointerDown = (event: PointerEvent) => {
      if (!chart || !container || !candlestickSeries) return;
      if (!event.isPrimary) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;

      const rect = container.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const bounds = getPlotBounds();
      if (x < 0 || x > bounds.width || y < 0 || y > bounds.height) return;

      const tool = untrack(() => activeTool());
      const bypassMagnet = event.ctrlKey || event.metaKey;

      if (tool === "ruler") {
        const res = pointerToAnchor(x, y, bypassMagnet);
        if (!res) return;
        event.preventDefault();
        event.stopPropagation();
        if (!rulerState || rulerState.locked) {
          rulerState = { start: res.point, end: res.point, locked: false };
        } else {
          rulerState = { ...rulerState, end: res.point, locked: true };
          primitive.setSnapPreview(null);
        }
        primitive.setRuler(rulerState);
        return;
      }

      if (tool === "hline") {
        const res = pointerToAnchor(x, y, bypassMagnet);
        if (!res) return;
        event.preventDefault();
        event.stopPropagation();
        createAndSave("hline", [res.point]);
        return;
      }

      if (
        tool === "trend" ||
        tool === "ray" ||
        tool === "rect" ||
        tool === "fib"
      ) {
        const res = pointerToAnchor(x, y, bypassMagnet);
        if (!res) return;
        event.preventDefault();
        event.stopPropagation();
        if (!draftDrawing) {
          draftDrawing = {
            id: "draft",
            symbol: untrack(() => options.getSymbol()),
            type: tool,
            points: [res.point, res.point],
            style: { ...DEFAULT_DRAWING_STYLE },
            locked: false,
          };
          primitive.setDraft(draftDrawing);
        } else {
          const first = draftDrawing.points[0];
          draftDrawing = null;
          primitive.setDraft(null);
          createAndSave(tool, [first, res.point]);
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
          projectPoint,
          bounds.width,
        );
        if (hit) {
          event.preventDefault();
          event.stopPropagation();
          rulerState = null;
          primitive.setRuler(null);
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
                container.setPointerCapture(event.pointerId);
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
        primitive.setRuler(null);
      }
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (!chart || !container || !candlestickSeries) return;
      const rect = container.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const bypassMagnet = event.ctrlKey || event.metaKey;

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
        const candles = options.getCandles();
        const ivSec = getIntervalSeconds(untrack(() => options.getInterval()));
        let nextPoints: DrawingPoint[];

        if (dragState.kind === "handle" && dragState.handleIndex >= 0) {
          const res = pointerToAnchor(x, y, bypassMagnet);
          if (!res) return;
          primitive.setSnapPreview(res.snapped ? res.point : null);
          nextPoints = dragState.origPoints.map((p, i) =>
            i === dragState?.handleIndex ? res.point : { ...p },
          );
        } else {
          primitive.setSnapPreview(null);
          const currLogicalRaw = chart.timeScale().coordinateToLogical(x);
          const currPriceRaw = candlestickSeries.coordinateToPrice(y);
          if (currPriceRaw === null || !Number.isFinite(currPriceRaw)) return;
          const deltaPrice = Number(currPriceRaw) - dragState.startPrice;
          const deltaLogical =
            currLogicalRaw !== null && dragState.startLogical !== null
              ? Number(currLogicalRaw) - dragState.startLogical
              : 0;
          nextPoints = dragState.origPoints.map((p) => {
            const baseLogical = timeToLogical(p.time, candles, ivSec);
            const shiftedTime =
              baseLogical !== null
                ? (logicalToTime(baseLogical + deltaLogical, candles, ivSec) ??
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
        primitive.setDrawings(nextList);
        return;
      }

      const tool = untrack(() => activeTool());
      const bounds = getPlotBounds();
      const insidePlot =
        x >= 0 && x <= bounds.width && y >= 0 && y <= bounds.height;

      if (draftDrawing) {
        const res = pointerToAnchor(x, y, bypassMagnet);
        if (!res) return;
        primitive.setSnapPreview(res.snapped ? res.point : null);
        draftDrawing = {
          ...draftDrawing,
          points: [draftDrawing.points[0], res.point],
        };
        primitive.setDraft(draftDrawing);
        return;
      }

      if (rulerState && !rulerState.locked) {
        const res = pointerToAnchor(x, y, bypassMagnet);
        if (!res) return;
        primitive.setSnapPreview(res.snapped ? res.point : null);
        rulerState = { ...rulerState, end: res.point };
        primitive.setRuler(rulerState);
        return;
      }

      // Show faint magnet snap indicator while aiming with a drawing tool
      if (tool !== "select" && insidePlot) {
        const res = pointerToAnchor(x, y, bypassMagnet);
        primitive.setSnapPreview(res?.snapped ? res.point : null);
        return;
      }
      primitive.setSnapPreview(null);

      // Hover highlight in select mode
      if (tool === "select" && untrack(() => drawingsVisible())) {
        if (insidePlot) {
          const hit = hitTestDrawings(
            x,
            y,
            untrack(() => drawings()),
            untrack(() => selectedDrawingId()),
            projectPoint,
            bounds.width,
          );
          const nextHover = hit?.drawing.id ?? null;
          if (nextHover !== hoveredDrawingId) {
            hoveredDrawingId = nextHover;
            primitive.setSelection(
              untrack(() => selectedDrawingId()),
              hoveredDrawingId,
            );
          }
          if (hit) {
            container.style.cursor = hit.drawing.locked
              ? "pointer"
              : hit.kind === "handle"
                ? "grab"
                : "move";
          } else {
            container.style.cursor = "";
          }
        } else if (hoveredDrawingId !== null) {
          hoveredDrawingId = null;
          primitive.setSelection(
            untrack(() => selectedDrawingId()),
            null,
          );
          container.style.cursor = "";
        }
      }
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const finished = dragState;
      dragState = undefined;
      primitive.setSnapPreview(null);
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
        container?.releasePointerCapture(finished.pointerId);
      } catch {
        // already released
      }
      if (finished.moved) {
        const currentList = untrack(() => drawings());
        const updated = currentList.find((d) => d.id === finished.drawingId);
        if (updated) {
          const symbol = untrack(() => options.getSymbol());
          pushUndoSnapshot(finished.preSnapshot);
          drawingsCache.set(symbol, cloneDrawings(currentList));
          void persistUpdate(
            updated,
            { points: updated.points },
            finished.preSnapshot,
          );
        }
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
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
        primitive.setSnapPreview(null);
        if (draftDrawing) {
          draftDrawing = null;
          primitive.setDraft(null);
        }
        if (rulerState) {
          rulerState = null;
          primitive.setRuler(null);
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
          deleteSelected();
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
          undo();
        }
      }
    };

    container.addEventListener("pointerdown", handlePointerDown, {
      capture: true,
    });
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      fetchAbort?.abort();
      fetchAbort = undefined;
      primitive.setSnapPreview(null);
      container?.removeEventListener("pointerdown", handlePointerDown, {
        capture: true,
      });
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
      window.removeEventListener("keydown", handleKeyDown);
      chart = undefined;
      candlestickSeries = undefined;
      rsiPane = undefined;
      rsiSeries = undefined;
      container = undefined;
    };
  };

  return {
    activeTool,
    magnetMode,
    drawingsVisible,
    drawings,
    selectedDrawing,
    undoCount,
    selectTool,
    cycleMagnetMode,
    toggleVisible,
    clearSelection,
    updateSelectedStyle,
    toggleSelectedLock,
    deleteSelected,
    clearAllForSymbol,
    undo,
    syncContext,
    attach,
  };
}
