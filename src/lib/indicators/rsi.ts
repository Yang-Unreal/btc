export interface RsiBar {
	time: number;
	high: number;
	low: number;
	close: number;
}

export interface RsiPoint {
	time: number;
	value: number;
}

export interface RsiState {
	period: number;
	avgGain: number;
	avgLoss: number;
	lastClose: number;
	lastTime: number;
}

export interface RsiResult {
	points: RsiPoint[];
	byTime: Map<number, number>;
	latestValue: number | null;
	/** State at the end of the last closed candle (`stableCount`), used for O(1) live previews. */
	closedState: RsiState | null;
}

export type RsiDivergenceKind = "bull" | "bear";

export interface RsiDivergence {
	time: number;
	kind: RsiDivergenceKind;
	price: number;
	rsi: number;
	prevTime: number;
	prevPrice: number;
	prevRsi: number;
}

export interface RsiDivergenceOptions {
	pivotLeft?: number;
	pivotRight?: number;
	minBarsBetween?: number;
	maxBarsBetween?: number;
}

export const DEFAULT_RSI_PERIOD = 14;

export const DEFAULT_RSI_DIVERGENCE_OPTIONS: Required<RsiDivergenceOptions> = {
	pivotLeft: 5,
	pivotRight: 5,
	minBarsBetween: 5,
	maxBarsBetween: 60,
};

const rsiFromAvgs = (avgGain: number, avgLoss: number): number => {
	if (avgGain === 0 && avgLoss === 0) return 50;
	if (avgLoss === 0) return 100;
	if (avgGain === 0) return 0;
	const rs = avgGain / avgLoss;
	const rsi = 100 - 100 / (1 + rs);
	if (!Number.isFinite(rsi)) return 50;
	return Math.max(0, Math.min(100, rsi));
};

/**
 * Compute standard Wilder's RSI (RMA / SMMA) matching TradingView & Hyperliquid.
 *
 * `stableCount` marks how many leading bars are closed (defaults to all bars).
 * `closedState` captures the exact Wilder state after bar `stableCount - 1` so
 * live ticks on the forming candle run in O(1) without rescanning history.
 */
export function computeRsiSeries(
	bars: readonly RsiBar[],
	period = DEFAULT_RSI_PERIOD,
	stableCount = bars.length,
): RsiResult {
	const safePeriod = Math.max(2, Math.floor(period));
	const byTime = new Map<number, number>();
	const points: RsiPoint[] = [];

	if (bars.length <= safePeriod) {
		return { points, byTime, latestValue: null, closedState: null };
	}

	const clampedStable = Math.max(0, Math.min(bars.length, stableCount));
	let gainSum = 0;
	let lossSum = 0;

	for (let i = 1; i <= safePeriod; i++) {
		const diff = bars[i].close - bars[i - 1].close;
		if (diff > 0) gainSum += diff;
		else if (diff < 0) lossSum -= diff;
	}

	let avgGain = gainSum / safePeriod;
	let avgLoss = lossSum / safePeriod;
	let closedState: RsiState | null = null;

	const firstValue = rsiFromAvgs(avgGain, avgLoss);
	const firstTime = bars[safePeriod].time;
	if (Number.isFinite(firstTime) && Number.isFinite(firstValue)) {
		points.push({ time: firstTime, value: firstValue });
		byTime.set(firstTime, firstValue);
	}
	if (clampedStable - 1 === safePeriod) {
		closedState = {
			period: safePeriod,
			avgGain,
			avgLoss,
			lastClose: bars[safePeriod].close,
			lastTime: firstTime,
		};
	}

	for (let i = safePeriod + 1; i < bars.length; i++) {
		const diff = bars[i].close - bars[i - 1].close;
		const gain = diff > 0 ? diff : 0;
		const loss = diff < 0 ? -diff : 0;
		avgGain = (avgGain * (safePeriod - 1) + gain) / safePeriod;
		avgLoss = (avgLoss * (safePeriod - 1) + loss) / safePeriod;

		const value = rsiFromAvgs(avgGain, avgLoss);
		const time = bars[i].time;
		if (Number.isFinite(time) && Number.isFinite(value)) {
			points.push({ time, value });
			byTime.set(time, value);
		}
		if (i === clampedStable - 1) {
			closedState = {
				period: safePeriod,
				avgGain,
				avgLoss,
				lastClose: bars[i].close,
				lastTime: time,
			};
		}
	}

	const latestValue =
		points.length > 0 ? points[points.length - 1].value : null;
	return { points, byTime, latestValue, closedState };
}

/** Advance Wilder's RSI state by one newly closed candle in O(1). */
export function advanceRsiState(
	state: RsiState,
	close: number,
	time: number,
): { state: RsiState; value: number } {
	const diff = close - state.lastClose;
	const gain = diff > 0 ? diff : 0;
	const loss = diff < 0 ? -diff : 0;
	const avgGain = (state.avgGain * (state.period - 1) + gain) / state.period;
	const avgLoss = (state.avgLoss * (state.period - 1) + loss) / state.period;
	return {
		state: {
			period: state.period,
			avgGain,
			avgLoss,
			lastClose: close,
			lastTime: time,
		},
		value: rsiFromAvgs(avgGain, avgLoss),
	};
}

/**
 * Pure O(1) preview of the current forming candle's RSI from the last closed
 * state. Does not mutate `closedState`.
 */
export function previewRsiNext(closedState: RsiState, close: number): number {
	const diff = close - closedState.lastClose;
	const gain = diff > 0 ? diff : 0;
	const loss = diff < 0 ? -diff : 0;
	const avgGain =
		(closedState.avgGain * (closedState.period - 1) + gain) /
		closedState.period;
	const avgLoss =
		(closedState.avgLoss * (closedState.period - 1) + loss) /
		closedState.period;
	return rsiFromAvgs(avgGain, avgLoss);
}

/**
 * Detect regular bullish and bearish RSI divergences strictly on confirmed
 * pivots (`pivotRight` bars after the pivot). Zero look-ahead / zero repaint.
 */
export function detectRsiDivergences(
	bars: readonly RsiBar[],
	rsiByTime: ReadonlyMap<number, number>,
	options: RsiDivergenceOptions = {},
): RsiDivergence[] {
	const { pivotLeft, pivotRight, minBarsBetween, maxBarsBetween } = {
		...DEFAULT_RSI_DIVERGENCE_OPTIONS,
		...options,
	};

	if (bars.length < pivotLeft + pivotRight + 2) return [];

	type Pivot = { index: number; time: number; price: number; rsi: number };
	const highs: Pivot[] = [];
	const lows: Pivot[] = [];
	const divergences: RsiDivergence[] = [];

	const lastPivotIdx = bars.length - 1 - pivotRight;
	for (let i = pivotLeft; i <= lastPivotIdx; i++) {
		const bar = bars[i];
		const rsi = rsiByTime.get(bar.time);
		if (rsi === undefined || !Number.isFinite(rsi)) continue;

		let isHigh = true;
		let isLow = true;
		for (let j = i - pivotLeft; j <= i + pivotRight; j++) {
			if (j === i) continue;
			if (bars[j].high >= bar.high) isHigh = false;
			if (bars[j].low <= bar.low) isLow = false;
			if (!isHigh && !isLow) break;
		}

		if (isHigh) {
			const prev = highs[highs.length - 1];
			if (prev) {
				const gap = i - prev.index;
				if (
					gap >= minBarsBetween &&
					gap <= maxBarsBetween &&
					bar.high > prev.price &&
					rsi < prev.rsi &&
					prev.rsi >= 50
				) {
					divergences.push({
						time: bar.time,
						kind: "bear",
						price: bar.high,
						rsi,
						prevTime: prev.time,
						prevPrice: prev.price,
						prevRsi: prev.rsi,
					});
				}
			}
			highs.push({ index: i, time: bar.time, price: bar.high, rsi });
		}

		if (isLow) {
			const prev = lows[lows.length - 1];
			if (prev) {
				const gap = i - prev.index;
				if (
					gap >= minBarsBetween &&
					gap <= maxBarsBetween &&
					bar.low < prev.price &&
					rsi > prev.rsi &&
					prev.rsi <= 50
				) {
					divergences.push({
						time: bar.time,
						kind: "bull",
						price: bar.low,
						rsi,
						prevTime: prev.time,
						prevPrice: prev.price,
						prevRsi: prev.rsi,
					});
				}
			}
			lows.push({ index: i, time: bar.time, price: bar.low, rsi });
		}
	}

	divergences.sort((a, b) => a.time - b.time);
	return divergences;
}
