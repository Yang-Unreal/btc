import { describe, expect, it } from "vitest";
import {
	advanceRsiState,
	computeRsiSeries,
	detectRsiDivergences,
	previewRsiNext,
	type RsiBar,
} from "./rsi";

const makeBars = (closes: number[]): RsiBar[] =>
	closes.map((close, index) => ({
		time: 1_700_000_000 + index * 3600,
		high: close + 1,
		low: close - 1,
		close,
	}));

describe("computeRsiSeries", () => {
	it("returns empty when there are not enough bars", () => {
		const res = computeRsiSeries(makeBars([1, 2, 3]), 14);
		expect(res.points).toEqual([]);
		expect(res.latestValue).toBeNull();
		expect(res.closedState).toBeNull();
	});

	it("returns 100 on strictly rising closes", () => {
		const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
		const res = computeRsiSeries(makeBars(closes), 14);
		expect(res.latestValue).toBe(100);
		expect(res.points.every((p) => p.value === 100)).toBe(true);
	});

	it("returns 0 on strictly falling closes", () => {
		const closes = Array.from({ length: 30 }, (_, i) => 200 - i);
		const res = computeRsiSeries(makeBars(closes), 14);
		expect(res.latestValue).toBe(0);
		expect(res.points.every((p) => p.value === 0)).toBe(true);
	});

	it("returns 50 on flat closes", () => {
		const closes = Array.from({ length: 30 }, () => 100);
		const res = computeRsiSeries(makeBars(closes), 14);
		expect(res.latestValue).toBe(50);
	});

	it("matches O(1) previewRsiNext and advanceRsiState with full recomputation", () => {
		const closes = [
			44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08,
			45.89, 46.03, 45.61, 46.28, 46.28, 46.0, 46.03, 46.41, 46.22, 45.64,
			46.21, 46.25, 45.71, 46.45, 45.78, 45.35, 44.03, 44.18, 44.22, 44.57,
		];
		const bars = makeBars(closes);
		const stable = computeRsiSeries(bars.slice(0, -1), 14);
		const full = computeRsiSeries(bars, 14);
		expect(stable.closedState).not.toBeNull();
		const closedState = stable.closedState;
		if (!closedState) throw new Error("expected closed state");

		const liveBar = bars[bars.length - 1];
		const preview = previewRsiNext(closedState, liveBar.close);
		const advanced = advanceRsiState(closedState, liveBar.close, liveBar.time);
		expect(preview).toBeCloseTo(full.latestValue ?? 0, 10);
		expect(advanced.value).toBeCloseTo(full.latestValue ?? 0, 10);
	});

	it("computes 3000 bars well within frame budget", () => {
		const closes = Array.from(
			{ length: 3000 },
			(_, i) => 100 + Math.sin(i / 10) * 10 + i * 0.01,
		);
		const bars = makeBars(closes);
		const start = performance.now();
		const res = computeRsiSeries(bars, 14);
		const elapsed = performance.now() - start;
		expect(res.points.length).toBe(3000 - 14);
		expect(elapsed).toBeLessThan(15);
	});
});

describe("detectRsiDivergences", () => {
	it("detects a confirmed bearish divergence without future lookahead", () => {
		const bars: RsiBar[] = Array.from({ length: 40 }, (_, i) => ({
			time: 1_700_000_000 + i * 3600,
			high: 100,
			low: 90,
			close: 95,
		}));
		bars[10] = { time: bars[10].time, high: 120, low: 95, close: 110 };
		bars[24] = { time: bars[24].time, high: 130, low: 96, close: 112 };

		const rsiByTime = new Map<number, number>();
		for (const bar of bars) rsiByTime.set(bar.time, 50);
		rsiByTime.set(bars[10].time, 76);
		rsiByTime.set(bars[24].time, 64);

		// Before right=5 confirmation bars arrive, divergence must NOT appear.
		const unconfirmed = detectRsiDivergences(bars.slice(0, 29), rsiByTime, {
			pivotLeft: 5,
			pivotRight: 5,
		});
		expect(unconfirmed).toHaveLength(0);

		const confirmed = detectRsiDivergences(bars, rsiByTime, {
			pivotLeft: 5,
			pivotRight: 5,
		});
		expect(confirmed).toHaveLength(1);
		expect(confirmed[0].kind).toBe("bear");
		expect(confirmed[0].time).toBe(bars[24].time);
	});

	it("detects a confirmed bullish divergence", () => {
		const bars: RsiBar[] = Array.from({ length: 40 }, (_, i) => ({
			time: 1_700_000_000 + i * 3600,
			high: 110,
			low: 100,
			close: 105,
		}));
		bars[10] = { time: bars[10].time, high: 105, low: 80, close: 90 };
		bars[24] = { time: bars[24].time, high: 104, low: 72, close: 88 };

		const rsiByTime = new Map<number, number>();
		for (const bar of bars) rsiByTime.set(bar.time, 50);
		rsiByTime.set(bars[10].time, 24);
		rsiByTime.set(bars[24].time, 36);

		const confirmed = detectRsiDivergences(bars, rsiByTime, {
			pivotLeft: 5,
			pivotRight: 5,
		});
		expect(confirmed).toHaveLength(1);
		expect(confirmed[0].kind).toBe("bull");
		expect(confirmed[0].time).toBe(bars[24].time);
	});
});
