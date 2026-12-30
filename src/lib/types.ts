export type Interval =
  | "1m"
  | "3m"
  | "5m"
  | "15m"
  | "30m"
  | "1h"
  | "2h"
  | "4h"
  | "12h"
  | "1d"
  | "3d"
  | "1w"
  | "1M";

export interface AssetConfig {
  symbol: string;
  name: string;
  krakenId: string; // Used for WS pair construction
  hlSymbol?: string; // Override for Hyperliquid API symbol (e.g. "xyz:SNDK" for stocks)
}

export type DrawingTool =
  "select" | "trend" | "ray" | "channel" | "hline" | "rect" | "fib" | "ruler";

export type DrawingType =
  "trend" | "ray" | "channel" | "hline" | "rect" | "fib";

export type DrawingLineStyle = "solid" | "dashed" | "dotted";

export type MagnetMode = "off" | "weak" | "strong";

export interface DrawingPoint {
  time: number; // UTC timestamp in seconds
  price: number;
}

export interface DrawingStyle {
  color: string;
  lineWidth: number;
  lineStyle: DrawingLineStyle;
  fillOpacity?: number;
  showFill?: boolean;
  showBorder?: boolean;
  showMidline?: boolean;
  fibRainbow?: boolean;
}

export interface ChartDrawing {
  id: string;
  symbol: string;
  type: DrawingType;
  points: DrawingPoint[];
  style: DrawingStyle;
  locked: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface RulerMeasurement {
  start: DrawingPoint;
  end: DrawingPoint;
  locked: boolean;
}
