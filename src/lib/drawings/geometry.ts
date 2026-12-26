import type {
  ITimeScaleApi,
  Logical,
  Time,
  UTCTimestamp,
} from "lightweight-charts";
import type { ChartDrawing, DrawingPoint, DrawingStyle } from "../types";

export interface OhlcCandle {
  time: UTCTimestamp | number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export const DRAWING_COLORS = [
  "#6366f1", // Indigo (accent)
  "#00d68f", // Emerald (buy)
  "#f13d5e", // Rose (sell)
  "#f59e0b", // Amber
  "#38bdf8", // Sky
  "#cbd5e1", // Slate
] as const;

export const DEFAULT_DRAWING_STYLE: DrawingStyle = {
  color: "#6366f1",
  lineWidth: 2,
  lineStyle: "solid",
  fillOpacity: 0.14,
};

export const FIB_LEVELS: readonly { ratio: number; color: string }[] = [
  { ratio: 0, color: "#94a3b8" },
  { ratio: 0.236, color: "#f43f5e" },
  { ratio: 0.382, color: "#f59e0b" },
  { ratio: 0.5, color: "#10b981" },
  { ratio: 0.618, color: "#38bdf8" },
  { ratio: 0.786, color: "#818cf8" },
  { ratio: 1, color: "#94a3b8" },
];

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface DrawingHitResult {
  drawing: ChartDrawing;
  kind: "handle" | "body";
  handleIndex: number;
}

const getCandleTime = (candle: OhlcCandle): number => Number(candle.time);

export const findSurroundingIndex = (
  candles: readonly OhlcCandle[],
  targetTime: number,
): number => {
  let lo = 0;
  let hi = candles.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const midTime = getCandleTime(candles[mid]);
    if (midTime === targetTime) return mid;
    if (midTime < targetTime) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, lo - 1);
};

export const findNearestCandleIndex = (
  candles: readonly OhlcCandle[],
  targetTime: number,
): number => {
  if (candles.length === 0) return -1;
  const idx = findSurroundingIndex(candles, targetTime);
  if (idx + 1 >= candles.length) return idx;
  const d0 = Math.abs(targetTime - getCandleTime(candles[idx]));
  const d1 = Math.abs(getCandleTime(candles[idx + 1]) - targetTime);
  return d1 < d0 ? idx + 1 : idx;
};

/**
 * Convert a UTC timestamp (seconds) into a logical bar index, interpolating
 * smoothly between bars across timeframes and extrapolating into the future
 * right-offset area.
 */
export const timeToLogical = (
  time: number,
  candles: readonly OhlcCandle[],
  intervalSeconds: number,
): number | null => {
  if (candles.length === 0 || !Number.isFinite(time)) return null;
  const safeStep = intervalSeconds > 0 ? intervalSeconds : 30 * 86_400;
  const firstTime = getCandleTime(candles[0]);
  const lastIdx = candles.length - 1;
  const lastTime = getCandleTime(candles[lastIdx]);

  if (time <= firstTime) {
    return (time - firstTime) / safeStep;
  }
  if (time >= lastTime) {
    return lastIdx + (time - lastTime) / safeStep;
  }
  const i = findSurroundingIndex(candles, time);
  const t0 = getCandleTime(candles[i]);
  const t1 = getCandleTime(candles[i + 1]);
  if (t1 <= t0) return i;
  return i + (time - t0) / (t1 - t0);
};

export const logicalToTime = (
  logical: number,
  candles: readonly OhlcCandle[],
  intervalSeconds: number,
): number | null => {
  if (candles.length === 0 || !Number.isFinite(logical)) return null;
  const safeStep = intervalSeconds > 0 ? intervalSeconds : 30 * 86_400;
  const lastIdx = candles.length - 1;

  if (logical < 0) {
    return Math.round(getCandleTime(candles[0]) + logical * safeStep);
  }
  if (logical > lastIdx) {
    return Math.round(
      getCandleTime(candles[lastIdx]) + (logical - lastIdx) * safeStep,
    );
  }
  return getCandleTime(candles[Math.round(logical)]);
};

export const timeToCoord = (
  time: number,
  candles: readonly OhlcCandle[],
  timeScale: ITimeScaleApi<Time>,
  intervalSeconds: number,
): number | null => {
  const direct = timeScale.timeToCoordinate(time as UTCTimestamp);
  if (direct !== null && Number.isFinite(direct)) return Number(direct);
  const logical = timeToLogical(time, candles, intervalSeconds);
  if (logical === null) return null;
  const mapped = timeScale.logicalToCoordinate(logical as Logical);
  return mapped !== null && Number.isFinite(mapped) ? Number(mapped) : null;
};

export const coordToTime = (
  x: number,
  candles: readonly OhlcCandle[],
  timeScale: ITimeScaleApi<Time>,
  intervalSeconds: number,
): number | null => {
  const logical = timeScale.coordinateToLogical(x);
  if (logical !== null && Number.isFinite(logical)) {
    return logicalToTime(Number(logical), candles, intervalSeconds);
  }
  const direct = timeScale.coordinateToTime(x);
  return typeof direct === "number" && Number.isFinite(direct) ? direct : null;
};

export const snapPriceToCandle = (
  rawPrice: number,
  time: number,
  candles: readonly OhlcCandle[],
  enabled: boolean,
): number => {
  if (!enabled || candles.length === 0) return rawPrice;
  const idx = findNearestCandleIndex(candles, time);
  if (idx < 0) return rawPrice;
  const candle = candles[idx];
  const candidates = [candle.open, candle.high, candle.low, candle.close];
  let best = rawPrice;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    if (!Number.isFinite(candidate)) continue;
    const diff = Math.abs(candidate - rawPrice);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best;
};

export const distanceToSegment = (
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
};

export const distanceToRay = (
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, ((px - x1) * dx + (py - y1) * dy) / lenSq);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
};

export const extendRayToBounds = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  width: number,
  height: number,
): ScreenPoint => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (Math.hypot(dx, dy) < 1e-3) return { x: x2, y: y2 };
  const scale = Math.max(width, height) * 2.5;
  const len = Math.hypot(dx, dy);
  return { x: x1 + (dx / len) * scale, y: y1 + (dy / len) * scale };
};

export const getFibLevelPrice = (
  p1: number,
  p2: number,
  ratio: number,
): number => p2 + (p1 - p2) * ratio;

export const hitTestDrawings = (
  x: number,
  y: number,
  drawings: readonly ChartDrawing[],
  selectedId: string | null,
  project: (point: DrawingPoint) => ScreenPoint | null,
  paneWidth: number,
): DrawingHitResult | null => {
  const handleRadius = 10;
  const bodyTolerance = 7;

  // Prefer handles on the currently selected drawing first
  if (selectedId) {
    const selected = drawings.find((d) => d.id === selectedId);
    if (selected) {
      for (let i = 0; i < selected.points.length; i++) {
        const pt = project(selected.points[i]);
        if (!pt) continue;
        if (Math.hypot(x - pt.x, y - pt.y) <= handleRadius) {
          return { drawing: selected, kind: "handle", handleIndex: i };
        }
      }
    }
  }

  // Scan topmost (latest) drawings first
  for (let dIdx = drawings.length - 1; dIdx >= 0; dIdx--) {
    const drawing = drawings[dIdx];
    const pts = drawing.points.map(project);
    if (pts.some((p) => p === null)) continue;
    const validPts = pts as ScreenPoint[];

    // Handle check
    for (let i = 0; i < validPts.length; i++) {
      if (Math.hypot(x - validPts[i].x, y - validPts[i].y) <= handleRadius) {
        return { drawing, kind: "handle", handleIndex: i };
      }
    }

    // Body check
    if (drawing.type === "hline" && validPts.length >= 1) {
      if (
        x >= 0 &&
        x <= paneWidth &&
        Math.abs(y - validPts[0].y) <= bodyTolerance
      ) {
        return { drawing, kind: "body", handleIndex: -1 };
      }
      continue;
    }

    if (validPts.length < 2) continue;
    const [a, b] = validPts;

    if (drawing.type === "trend") {
      if (distanceToSegment(x, y, a.x, a.y, b.x, b.y) <= bodyTolerance) {
        return { drawing, kind: "body", handleIndex: -1 };
      }
    } else if (drawing.type === "ray") {
      if (distanceToRay(x, y, a.x, a.y, b.x, b.y) <= bodyTolerance) {
        return { drawing, kind: "body", handleIndex: -1 };
      }
    } else if (drawing.type === "rect") {
      const minX = Math.min(a.x, b.x);
      const maxX = Math.max(a.x, b.x);
      const minY = Math.min(a.y, b.y);
      const maxY = Math.max(a.y, b.y);
      if (
        x >= minX - bodyTolerance &&
        x <= maxX + bodyTolerance &&
        y >= minY - bodyTolerance &&
        y <= maxY + bodyTolerance
      ) {
        return { drawing, kind: "body", handleIndex: -1 };
      }
    } else if (drawing.type === "fib") {
      const minX = Math.min(a.x, b.x);
      const maxX = Math.max(a.x, b.x);
      if (x >= minX - 6 && x <= maxX + 48) {
        for (const level of FIB_LEVELS) {
          const lp = getFibLevelPrice(
            drawing.points[0].price,
            drawing.points[1].price,
            level.ratio,
          );
          const pStart = project({ time: drawing.points[0].time, price: lp });
          if (pStart && Math.abs(y - pStart.y) <= bodyTolerance) {
            return { drawing, kind: "body", handleIndex: -1 };
          }
        }
      }
    }
  }

  return null;
};

export const formatRulerDuration = (seconds: number): string => {
  const abs = Math.max(0, Math.round(Math.abs(seconds)));
  const days = Math.floor(abs / 86_400);
  const hours = Math.floor((abs % 86_400) / 3_600);
  const minutes = Math.floor((abs % 3_600) / 60);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
};
