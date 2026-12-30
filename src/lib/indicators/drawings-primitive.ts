import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  Time,
} from "lightweight-charts";
import {
  extendRayToBounds,
  FIB_LEVELS,
  formatRulerDuration,
  getChannelGeometry,
  getFibLevelPrice,
  type OhlcCandle,
  type ScreenPoint,
  timeToCoord,
  timeToLogical,
} from "../drawings/geometry";
import { formatCryptoPrice } from "../format";
import type {
  ChartDrawing,
  DrawingLineStyle,
  DrawingPoint,
  RulerMeasurement,
} from "../types";

type CanvasRenderingTarget2D = Parameters<IPrimitivePaneRenderer["draw"]>[0];
type AttachedParams = Parameters<
  NonNullable<ISeriesPrimitive<Time>["attached"]>
>[0];

const LABEL_FONT =
  '600 10px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
const RULER_FONT_MAIN =
  '700 11px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
const RULER_FONT_SUB =
  '500 10px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

const hexToRgba = (hex: string, alpha: number): string => {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return `rgba(99, 102, 241, ${alpha})`;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (![r, g, b].every(Number.isFinite)) return `rgba(99, 102, 241, ${alpha})`;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
};

const getDashPattern = (style: DrawingLineStyle): number[] => {
  if (style === "dashed") return [6, 4];
  if (style === "dotted") return [2, 3];
  return [];
};

const roundedRectPath = (
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) => {
  const r = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
};

const drawArrowHead = (
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  angle: number,
  size = 6,
) => {
  context.beginPath();
  context.moveTo(x, y);
  context.lineTo(
    x - size * Math.cos(angle - Math.PI / 6),
    y - size * Math.sin(angle - Math.PI / 6),
  );
  context.moveTo(x, y);
  context.lineTo(
    x - size * Math.cos(angle + Math.PI / 6),
    y - size * Math.sin(angle + Math.PI / 6),
  );
  context.stroke();
};

export class DrawingsPrimitive implements ISeriesPrimitive<Time> {
  private attachedParams: AttachedParams | null = null;
  private drawings: readonly ChartDrawing[] = [];
  private draft: ChartDrawing | null = null;
  private ruler: RulerMeasurement | null = null;
  private snapPreview: DrawingPoint | null = null;
  private selectedId: string | null = null;
  private hoveredId: string | null = null;
  private visible = true;
  private candles: readonly OhlcCandle[] = [];
  private intervalSeconds = 3600;
  private readonly views: readonly IPrimitivePaneView[];

  constructor() {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target) => this.draw(target),
    };
    this.views = [
      {
        zOrder: () => "top",
        renderer: () => renderer,
      },
    ];
  }

  attached(params: AttachedParams): void {
    this.attachedParams = params;
  }

  detached(): void {
    this.attachedParams = null;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  updateAllViews(): void {
    // Coordinates are computed live against the current viewport and price scale.
  }

  setContext(candles: readonly OhlcCandle[], intervalSeconds: number): void {
    this.candles = candles;
    this.intervalSeconds = intervalSeconds;
  }

  setDrawings(drawings: readonly ChartDrawing[]): void {
    this.drawings = drawings;
    this.attachedParams?.requestUpdate();
  }

  setDraft(draft: ChartDrawing | null): void {
    this.draft = draft;
    this.attachedParams?.requestUpdate();
  }

  setRuler(ruler: RulerMeasurement | null): void {
    this.ruler = ruler;
    this.attachedParams?.requestUpdate();
  }

  setSnapPreview(point: DrawingPoint | null): void {
    if (
      this.snapPreview?.time === point?.time &&
      this.snapPreview?.price === point?.price
    ) {
      return;
    }
    this.snapPreview = point;
    this.attachedParams?.requestUpdate();
  }

  setSelection(selectedId: string | null, hoveredId: string | null): void {
    if (this.selectedId === selectedId && this.hoveredId === hoveredId) return;
    this.selectedId = selectedId;
    this.hoveredId = hoveredId;
    this.attachedParams?.requestUpdate();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.attachedParams?.requestUpdate();
  }

  refresh(): void {
    this.attachedParams?.requestUpdate();
  }

  private project(point: DrawingPoint): ScreenPoint | null {
    const attached = this.attachedParams;
    if (!attached) return null;
    const x = timeToCoord(
      point.time,
      this.candles,
      attached.chart.timeScale(),
      this.intervalSeconds,
    );
    const y = attached.series.priceToCoordinate(point.price);
    if (
      x === null ||
      y === null ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return null;
    }
    return { x, y: Number(y) };
  }

  private draw(target: CanvasRenderingTarget2D): void {
    if (!this.attachedParams) return;
    const hasDrawings = this.visible && this.drawings.length > 0;
    const hasDraft = this.draft !== null;
    const hasRuler = this.ruler !== null;
    const hasSnap = this.snapPreview !== null;
    if (!hasDrawings && !hasDraft && !hasRuler && !hasSnap) return;

    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      const width = mediaSize.width;
      const height = mediaSize.height;
      if (width <= 0 || height <= 0) return;

      if (hasDrawings) {
        for (const drawing of this.drawings) {
          const isSelected = drawing.id === this.selectedId;
          const isHovered = drawing.id === this.hoveredId;
          this.drawSingle(
            context,
            drawing,
            width,
            height,
            isSelected,
            isHovered,
            false,
          );
        }
      }

      if (this.draft) {
        this.drawSingle(context, this.draft, width, height, true, false, true);
      }

      if (this.ruler) {
        this.drawRuler(context, this.ruler, width, height);
      }

      if (this.snapPreview) {
        const pt = this.project(this.snapPreview);
        if (pt) {
          context.save();
          context.beginPath();
          context.arc(pt.x, pt.y, 5.5, 0, Math.PI * 2);
          context.fillStyle = "rgba(245, 158, 11, 0.2)";
          context.fill();
          context.lineWidth = 1.5;
          context.strokeStyle = "#f59e0b";
          context.stroke();
          context.restore();
        }
      }
    });
  }

  private drawHandle(
    context: CanvasRenderingContext2D,
    pt: ScreenPoint,
    color: string,
    locked: boolean,
  ): void {
    context.save();
    context.beginPath();
    context.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
    context.fillStyle = locked ? "#1e293b" : "#0e1017";
    context.fill();
    context.lineWidth = 1.5;
    context.strokeStyle = locked ? "#94a3b8" : color;
    context.stroke();
    context.restore();
  }

  private drawSingle(
    context: CanvasRenderingContext2D,
    drawing: ChartDrawing,
    paneWidth: number,
    paneHeight: number,
    isSelected: boolean,
    isHovered: boolean,
    isDraft: boolean,
  ): void {
    const color = drawing.style.color || "#6366f1";
    const lineWidth = Math.max(
      1,
      drawing.style.lineWidth + (isSelected || isHovered ? 0.4 : 0),
    );
    const dash = getDashPattern(drawing.style.lineStyle);
    const showFill = drawing.style.showFill !== false;
    const showBorder = drawing.style.showBorder !== false;
    const showMidline = drawing.style.showMidline !== false;
    const baseFillOpacity = drawing.style.fillOpacity ?? 0.12;

    context.save();
    context.lineWidth = lineWidth;
    context.strokeStyle = color;
    context.setLineDash(dash);
    context.globalAlpha = isDraft ? 0.85 : 1;

    if (drawing.type === "channel") {
      if (drawing.points.length < 2) {
        context.restore();
        return;
      }
      // Step 2 draft: show baseline preview before setting parallel offset.
      if (drawing.points.length === 2) {
        const a = this.project(drawing.points[0]);
        const b = this.project(drawing.points[1]);
        if (!a || !b) {
          context.restore();
          return;
        }
        context.beginPath();
        context.moveTo(a.x, a.y);
        context.lineTo(b.x, b.y);
        context.stroke();
        if (isSelected || isHovered || isDraft) {
          context.setLineDash([]);
          this.drawHandle(context, a, color, drawing.locked);
          this.drawHandle(context, b, color, drawing.locked);
        }
        context.restore();
        return;
      }

      const geom = getChannelGeometry(drawing, (p) => this.project(p));
      if (!geom) {
        context.restore();
        return;
      }

      if (showFill) {
        context.beginPath();
        context.moveTo(geom.a.x, geom.a.y);
        context.lineTo(geom.b.x, geom.b.y);
        context.lineTo(geom.d.x, geom.d.y);
        context.lineTo(geom.c.x, geom.c.y);
        context.closePath();
        context.fillStyle = hexToRgba(color, baseFillOpacity);
        context.fill();
      }

      context.beginPath();
      context.moveTo(geom.a.x, geom.a.y);
      context.lineTo(geom.b.x, geom.b.y);
      context.moveTo(geom.c.x, geom.c.y);
      context.lineTo(geom.d.x, geom.d.y);
      context.stroke();

      if (showMidline) {
        context.save();
        context.strokeStyle = hexToRgba(color, 0.55);
        context.lineWidth = Math.max(1, lineWidth - 0.5);
        context.setLineDash([5, 4]);
        context.beginPath();
        context.moveTo(geom.midStart.x, geom.midStart.y);
        context.lineTo(geom.midEnd.x, geom.midEnd.y);
        context.stroke();
        context.restore();
      }

      if (isSelected || isHovered || isDraft) {
        context.setLineDash([]);
        this.drawHandle(context, geom.a, color, drawing.locked);
        this.drawHandle(context, geom.b, color, drawing.locked);
        this.drawHandle(context, geom.widthHandle, color, drawing.locked);
      }
      context.restore();
      return;
    }

    const pts = drawing.points.map((p) => this.project(p));
    if (pts.some((p) => p === null)) {
      context.restore();
      return;
    }
    const validPts = pts as ScreenPoint[];

    if (drawing.type === "hline" && validPts.length >= 1) {
      const y = Math.round(validPts[0].y) + 0.5;
      context.beginPath();
      context.moveTo(0, y);
      context.lineTo(paneWidth, y);
      context.stroke();

      context.setLineDash([]);
      const labelText = formatCryptoPrice(drawing.points[0].price, "USD");
      context.font = LABEL_FONT;
      const textW = context.measureText(labelText).width;
      const tagW = Math.ceil(textW + 10);
      const tagH = 16;
      const tagX = Math.max(4, paneWidth - tagW - 6);
      const tagY = Math.max(2, Math.min(paneHeight - tagH - 2, y - tagH / 2));

      roundedRectPath(context, tagX, tagY, tagW, tagH, 3);
      context.fillStyle = hexToRgba(color, 0.9);
      context.fill();
      context.fillStyle = "#f8fafc";
      context.textAlign = "left";
      context.textBaseline = "middle";
      context.fillText(labelText, tagX + 5, tagY + tagH / 2 + 0.5);

      if (isSelected || isHovered) {
        this.drawHandle(
          context,
          { x: validPts[0].x, y: validPts[0].y },
          color,
          drawing.locked,
        );
      }
      context.restore();
      return;
    }

    if (validPts.length < 2) {
      context.restore();
      return;
    }
    const [a, b] = validPts;

    if (drawing.type === "trend") {
      context.beginPath();
      context.moveTo(a.x, a.y);
      context.lineTo(b.x, b.y);
      context.stroke();
    } else if (drawing.type === "ray") {
      const end = extendRayToBounds(a.x, a.y, b.x, b.y, paneWidth, paneHeight);
      context.beginPath();
      context.moveTo(a.x, a.y);
      context.lineTo(end.x, end.y);
      context.stroke();
    } else if (drawing.type === "rect") {
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const w = Math.max(Math.abs(b.x - a.x), 1);
      const h = Math.max(Math.abs(b.y - a.y), 1);
      if (showFill) {
        context.fillStyle = hexToRgba(color, baseFillOpacity);
        context.fillRect(x, y, w, h);
      }
      if (showBorder) {
        context.strokeRect(
          Math.round(x) + 0.5,
          Math.round(y) + 0.5,
          Math.round(w),
          Math.round(h),
        );
      } else if (isSelected || isHovered || isDraft || !showFill) {
        // Faint focus guide only while interacting (or if both fill & border are off)
        context.save();
        context.strokeStyle = hexToRgba(
          color,
          isSelected || isDraft ? 0.6 : 0.35,
        );
        context.lineWidth = 1;
        context.setLineDash([4, 3]);
        context.strokeRect(
          Math.round(x) + 0.5,
          Math.round(y) + 0.5,
          Math.round(w),
          Math.round(h),
        );
        context.restore();
      }
    } else if (drawing.type === "fib") {
      const p1 = drawing.points[0].price;
      const p2 = drawing.points[1].price;
      const minX = Math.min(a.x, b.x);
      const maxX = Math.max(a.x, b.x);
      const spanX = Math.max(maxX - minX, 40);
      const drawEndX = minX + spanX;
      const series = this.attachedParams?.series;
      const useRainbow = drawing.style.fibRainbow === true;

      if (series) {
        context.save();
        context.strokeStyle = hexToRgba(color, 0.35);
        context.lineWidth = 1;
        context.setLineDash([4, 4]);
        context.beginPath();
        context.moveTo(a.x, a.y);
        context.lineTo(b.x, b.y);
        context.stroke();
        context.restore();

        let prevY: number | null = null;
        for (const level of FIB_LEVELS) {
          const levelPrice = getFibLevelPrice(p1, p2, level.ratio);
          const rawY = series.priceToCoordinate(levelPrice);
          if (rawY === null || !Number.isFinite(rawY)) continue;
          const y = Math.round(Number(rawY)) + 0.5;
          const levelColor = useRainbow ? level.color : color;

          if (showFill && prevY !== null) {
            const bandTop = Math.min(prevY, y);
            const bandH = Math.abs(y - prevY);
            const isGolden = level.ratio === 0.618;
            const bandAlpha = isGolden
              ? Math.min(0.18, baseFillOpacity * 1.25)
              : Math.max(0.025, baseFillOpacity * 0.38);
            context.fillStyle = hexToRgba(levelColor, bandAlpha);
            context.fillRect(minX, bandTop, spanX, bandH);
          }
          prevY = y;

          context.save();
          context.strokeStyle = hexToRgba(levelColor, 0.88);
          context.lineWidth = lineWidth;
          context.setLineDash(dash);
          context.beginPath();
          context.moveTo(minX, y);
          context.lineTo(drawEndX, y);
          context.stroke();

          const text = `${level.ratio} (${formatCryptoPrice(levelPrice, "USD")})`;
          context.font = LABEL_FONT;
          context.setLineDash([]);
          context.textBaseline = "bottom";
          const labelW = context.measureText(text).width;
          const labelX =
            drawEndX + labelW + 10 < paneWidth
              ? drawEndX + 5
              : Math.max(minX + 4, drawEndX - labelW - 4);
          roundedRectPath(context, labelX - 3, y - 14, labelW + 6, 13, 2);
          context.fillStyle = "rgba(14, 16, 23, 0.82)";
          context.fill();
          context.fillStyle = levelColor;
          context.textAlign = "left";
          context.fillText(text, labelX, y - 2);
          context.restore();
        }
      }
    }

    if (isSelected || isHovered || isDraft) {
      context.setLineDash([]);
      for (const pt of validPts) {
        this.drawHandle(context, pt, color, drawing.locked);
      }
    }

    context.restore();
  }

  private drawRuler(
    context: CanvasRenderingContext2D,
    ruler: RulerMeasurement,
    paneWidth: number,
    paneHeight: number,
  ): void {
    const a = this.project(ruler.start);
    const b = this.project(ruler.end);
    if (!a || !b) return;

    const isUp = ruler.end.price >= ruler.start.price;
    const accent = isUp ? "#3b82f6" : "#f13d5e";
    const fill = isUp ? "rgba(59, 130, 246, 0.14)" : "rgba(241, 61, 94, 0.14)";
    const badgeBg = isUp
      ? "rgba(29, 78, 216, 0.94)"
      : "rgba(190, 18, 60, 0.94)";

    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.max(Math.abs(b.x - a.x), 1);
    const h = Math.max(Math.abs(b.y - a.y), 1);
    const midX = x + w / 2;
    const midY = y + h / 2;

    context.save();
    context.fillStyle = fill;
    context.fillRect(x, y, w, h);
    context.strokeStyle = hexToRgba(accent, 0.65);
    context.lineWidth = 1;
    context.strokeRect(
      Math.round(x) + 0.5,
      Math.round(y) + 0.5,
      Math.round(w),
      Math.round(h),
    );

    context.strokeStyle = accent;
    context.lineWidth = 1.25;
    if (h > 10) {
      context.beginPath();
      context.moveTo(midX, a.y);
      context.lineTo(midX, b.y);
      context.stroke();
      drawArrowHead(
        context,
        midX,
        b.y,
        b.y >= a.y ? Math.PI / 2 : -Math.PI / 2,
      );
    }
    if (w > 10) {
      context.beginPath();
      context.moveTo(a.x, midY);
      context.lineTo(b.x, midY);
      context.stroke();
      drawArrowHead(context, b.x, midY, b.x >= a.x ? 0 : Math.PI);
    }

    const priceDelta = ruler.end.price - ruler.start.price;
    const pct =
      ruler.start.price > 0 ? (priceDelta / ruler.start.price) * 100 : 0;
    const sign = priceDelta >= 0 ? "+" : "-";
    const line1 = `${sign}${formatCryptoPrice(Math.abs(priceDelta), "USD")} (${priceDelta >= 0 ? "+" : ""}${pct.toFixed(2)}%)`;

    const l1 = timeToLogical(
      ruler.start.time,
      this.candles,
      this.intervalSeconds,
    );
    const l2 = timeToLogical(
      ruler.end.time,
      this.candles,
      this.intervalSeconds,
    );
    const barCount =
      l1 !== null && l2 !== null ? Math.abs(Math.round(l2 - l1)) : 0;
    const durationText = formatRulerDuration(ruler.end.time - ruler.start.time);
    const line2 = `${barCount} bar${barCount === 1 ? "" : "s"}, ${durationText}`;

    context.font = RULER_FONT_MAIN;
    const w1 = context.measureText(line1).width;
    context.font = RULER_FONT_SUB;
    const w2 = context.measureText(line2).width;
    const boxW = Math.ceil(Math.max(w1, w2) + 18);
    const boxH = 38;
    let boxX = midX - boxW / 2;
    boxX = Math.max(6, Math.min(paneWidth - boxW - 6, boxX));
    let boxY = isUp ? y - boxH - 8 : y + h + 8;
    if (boxY < 6) boxY = y + h + 8;
    if (boxY + boxH > paneHeight - 6) boxY = Math.max(6, y - boxH - 8);

    roundedRectPath(context, boxX, boxY, boxW, boxH, 6);
    context.fillStyle = badgeBg;
    context.fill();
    context.strokeStyle = "rgba(255, 255, 255, 0.18)";
    context.lineWidth = 1;
    context.stroke();

    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = "#f8fafc";
    context.font = RULER_FONT_MAIN;
    context.fillText(line1, boxX + boxW / 2, boxY + 13);
    context.fillStyle = "rgba(241, 245, 249, 0.85)";
    context.font = RULER_FONT_SUB;
    context.fillText(line2, boxX + boxW / 2, boxY + 27);

    context.restore();
  }
}
