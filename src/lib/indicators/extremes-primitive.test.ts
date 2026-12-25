import type { Time } from "lightweight-charts";
import { describe, expect, it } from "vitest";
import {
	type ExtremeCandle,
	findVisibleExtremes,
	resolveLabelVerticalEdge,
} from "./extremes-primitive";

const makeCandle = (
	timeSec: number,
	high: number,
	low: number,
): ExtremeCandle => ({
	time: timeSec as Time,
	high,
	low,
});

describe("findVisibleExtremes", () => {
	it("finds the highest high and lowest low inside the visible range only", () => {
		const candles = [
			makeCandle(1, 300, 1),
			makeCandle(2, 110, 90),
			makeCandle(3, 150, 70),
			makeCandle(4, 120, 60),
			makeCandle(5, 250, 0.5),
		];

		expect(findVisibleExtremes(candles, { from: 1, to: 3 })).toEqual({
			high: { index: 2, time: 3, value: 150 },
			low: { index: 3, time: 4, value: 60 },
		});
	});

	it("clamps negative, fractional and past-the-end logical ranges", () => {
		const candles = [
			makeCandle(1, 120, 80),
			makeCandle(2, 105, 95),
			makeCandle(3, 140, 85),
			makeCandle(4, 130, 70),
		];

		// from -4.2 and to 1.9 -> only bars 0 and 1 are visible.
		expect(findVisibleExtremes(candles, { from: -4.2, to: 1.9 })).toEqual({
			high: { index: 0, time: 1, value: 120 },
			low: { index: 0, time: 1, value: 80 },
		});

		// from 2.2 and to 99 -> only bars 3 and 4 (bar 3 here) are visible.
		expect(findVisibleExtremes(candles, { from: 2.2, to: 99 })).toEqual({
			high: { index: 3, time: 4, value: 130 },
			low: { index: 3, time: 4, value: 70 },
		});

		// Entirely before or after the data leaves nothing to draw.
		expect(findVisibleExtremes(candles, { from: -10, to: -1 })).toBeNull();
		expect(findVisibleExtremes(candles, { from: 10, to: 20 })).toBeNull();
	});

	it("returns null for empty data or an invalid range", () => {
		const candles = [makeCandle(1, 120, 80)];
		expect(findVisibleExtremes([], { from: 0, to: 10 })).toBeNull();
		expect(findVisibleExtremes(candles, null)).toBeNull();
		expect(findVisibleExtremes(candles, undefined)).toBeNull();
		expect(
			findVisibleExtremes(candles, { from: Number.NaN, to: 1 }),
		).toBeNull();
		expect(
			findVisibleExtremes(candles, { from: 0, to: Number.POSITIVE_INFINITY }),
		).toBeNull();
	});

	it("uses one consistent point when the visible range is flat", () => {
		const candles = [
			makeCandle(1, 100, 100),
			makeCandle(2, 100, 100),
			makeCandle(3, 100, 100),
		];
		const result = findVisibleExtremes(candles, { from: 1, to: 2 });

		expect(result).toEqual({
			high: { index: 1, time: 2, value: 100 },
			low: { index: 1, time: 2, value: 100 },
		});
		expect(result?.high).toEqual(result?.low);
	});

	it("keeps the first point for equal highs and equal lows", () => {
		const candles = [
			makeCandle(1, 100, 90),
			makeCandle(2, 150, 80),
			makeCandle(3, 130, 80),
			makeCandle(4, 150, 70),
			makeCandle(5, 120, 70),
		];

		expect(findVisibleExtremes(candles, { from: 1, to: 4 })).toEqual({
			high: { index: 1, time: 2, value: 150 },
			low: { index: 3, time: 4, value: 70 },
		});
	});

	it("ignores whitespace and non-finite values", () => {
		const candles: ExtremeCandle[] = [
			{ time: 1 as Time },
			{ time: 2 as Time, high: Number.NaN, low: 90 },
			makeCandle(3, 140, 70),
			{ time: 4 as Time, high: Number.POSITIVE_INFINITY, low: Number.NaN },
		];

		expect(findVisibleExtremes(candles, { from: 0, to: 3 })).toEqual({
			high: { index: 2, time: 3, value: 140 },
			low: { index: 2, time: 3, value: 70 },
		});
	});
});

describe("resolveLabelVerticalEdge", () => {
	it("keeps in-pane coordinates and flags offscreen extremes", () => {
		expect(resolveLabelVerticalEdge(0, 400)).toBeNull();
		expect(resolveLabelVerticalEdge(200, 400)).toBeNull();
		expect(resolveLabelVerticalEdge(400, 400)).toBeNull();
		expect(resolveLabelVerticalEdge(-0.01, 400)).toBe("above");
		expect(resolveLabelVerticalEdge(-250, 400)).toBe("above");
		expect(resolveLabelVerticalEdge(400.01, 400)).toBe("below");
		expect(resolveLabelVerticalEdge(900, 400)).toBe("below");
	});

	it("ignores non-finite coordinates and pane sizes", () => {
		expect(resolveLabelVerticalEdge(Number.NaN, 400)).toBeNull();
		expect(resolveLabelVerticalEdge(Number.POSITIVE_INFINITY, 400)).toBeNull();
		expect(resolveLabelVerticalEdge(100, Number.NaN)).toBeNull();
	});
});
