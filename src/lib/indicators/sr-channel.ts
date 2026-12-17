/**
 * Support / Resistance Channels (SRchannel).
 *
 * TypeScript port of LonesomeTheBlue's "Support Resistance Channels" Pine
 * Script v6 indicator (MPL 2.0). The defaults mirror the indicator inputs:
 * prd = 10, High/Low source, max channel width 5%, min strength 1, top 6
 * channels and a 290-bar loopback window.
 */

export type SRChannelSource = "High/Low" | "Close/Open";
export type SRChannelKind = "resistance" | "support" | "inside";
export type SRPivotType = "high" | "low";

export interface SRChannelBar {
	open?: number;
	high: number;
	low: number;
	close: number;
}

export interface SRChannelOptions {
	/** Left/right bars used to confirm a pivot point. */
	prd: number;
	/** Pivot source. Defaults to High/Low. */
	ppsrc: SRChannelSource;
	/** Maximum channel width as a percentage of the 300-bar high/low range. */
	channelW: number;
	/** Minimum strength: channel must reach `minStrength * 20`. */
	minStrength: number;
	/** Maximum number of strongest channels to output (Pine input 6 -> 0..5). */
	maxNumSR: number;
	/** Bars used to look back for pivots and count channel touches. */
	loopback: number;
}

export const DEFAULT_SR_CHANNEL_OPTIONS: Readonly<SRChannelOptions> = {
	prd: 10,
	ppsrc: "High/Low",
	channelW: 5,
	minStrength: 1,
	maxNumSR: 6,
	loopback: 290,
};

export interface SRChannelLevel {
	high: number;
	low: number;
	strength: number;
}

export interface SRChannel extends SRChannelLevel {
	kind: SRChannelKind;
}

export interface SRPivot {
	/** Bar index where Pine's `ta.pivothigh` / `ta.pivotlow` returns a value. */
	detectionIndex: number;
	/** Bar index of the actual pivot (detectionIndex - prd). */
	candidateIndex: number;
	price: number;
	type: SRPivotType;
}

const resolveOptions = (
	overrides?: Partial<SRChannelOptions>,
): SRChannelOptions => ({
	...DEFAULT_SR_CHANNEL_OPTIONS,
	...overrides,
});

interface SourceSeries {
	upper: Float64Array;
	lower: Float64Array;
}

const buildSourceSeries = (
	bars: readonly SRChannelBar[],
	ppsrc: SRChannelSource,
): SourceSeries => {
	const length = bars.length;
	const upper = new Float64Array(length);
	const lower = new Float64Array(length);
	const useHighLow = ppsrc === "High/Low";
	for (let i = 0; i < length; i++) {
		const bar = bars[i];
		if (useHighLow) {
			upper[i] = bar.high;
			lower[i] = bar.low;
		} else {
			const open = bar.open ?? bar.close;
			upper[i] = Math.max(bar.close, open);
			lower[i] = Math.min(bar.close, open);
		}
	}
	return { upper, lower };
};

const isStrictPivotHigh = (
	upper: Float64Array,
	candidateIndex: number,
	prd: number,
): boolean => {
	const value = upper[candidateIndex];
	for (let k = candidateIndex - prd; k < candidateIndex; k++) {
		if (upper[k] >= value) return false;
	}
	for (let k = candidateIndex + 1; k <= candidateIndex + prd; k++) {
		if (upper[k] >= value) return false;
	}
	return true;
};

const isStrictPivotLow = (
	lower: Float64Array,
	candidateIndex: number,
	prd: number,
): boolean => {
	const value = lower[candidateIndex];
	for (let k = candidateIndex - prd; k < candidateIndex; k++) {
		if (lower[k] <= value) return false;
	}
	for (let k = candidateIndex + 1; k <= candidateIndex + prd; k++) {
		if (lower[k] <= value) return false;
	}
	return true;
};

/**
 * Detect pivot events in chronological order. A pivot at index `j` is only
 * confirmed `prd` bars later, so its event lands at `j + prd`, matching
 * `ta.pivothigh(src1, prd, prd)` / `ta.pivotlow(src2, prd, prd)`.
 *
 * Pine pushes only one pivot per detection bar (`bool(ph) ? ph : pl`); the
 * same precedence is used here when both a high and a low are valid.
 */
export function detectSRPivots(
	bars: readonly SRChannelBar[],
	options: Partial<SRChannelOptions> = {},
): SRPivot[] {
	const { prd, ppsrc } = resolveOptions(options);
	if (bars.length <= prd * 2) return [];

	const { upper, lower } = buildSourceSeries(bars, ppsrc);
	const pivots: SRPivot[] = [];

	for (
		let detectionIndex = prd * 2;
		detectionIndex < bars.length;
		detectionIndex++
	) {
		const candidateIndex = detectionIndex - prd;
		if (isStrictPivotHigh(upper, candidateIndex, prd)) {
			pivots.push({
				detectionIndex,
				candidateIndex,
				price: upper[candidateIndex],
				type: "high",
			});
			continue;
		}
		if (isStrictPivotLow(lower, candidateIndex, prd)) {
			pivots.push({
				detectionIndex,
				candidateIndex,
				price: lower[candidateIndex],
				type: "low",
			});
		}
	}

	return pivots;
}

/** `(ta.highest(high, 300) - ta.lowest(low, 300)) * channelW / 100`. */
export function computeSRChannelWidth(
	bars: readonly SRChannelBar[],
	endIndex: number,
	channelW: number,
): number {
	const start = Math.max(0, endIndex - 299);
	const end = Math.min(endIndex, bars.length - 1);
	let highest = -Infinity;
	let lowest = Infinity;
	for (let i = start; i <= end; i++) {
		const bar = bars[i];
		if (bar.high > highest) highest = bar.high;
		if (bar.low < lowest) lowest = bar.low;
	}
	if (!Number.isFinite(highest) || !Number.isFinite(lowest)) return 0;
	return ((highest - lowest) * channelW) / 100;
}

const getChannelParticipants = (
	pivotPrices: Float64Array,
	index: number,
	cwidth: number,
): { high: number; low: number; pivotStrength: number } => {
	let lo = pivotPrices[index];
	let hi = lo;
	let numpp = 0;
	for (let y = 0; y < pivotPrices.length; y++) {
		const cpp = pivotPrices[y];
		const wdth = cpp <= hi ? hi - cpp : cpp - lo;
		if (wdth <= cwidth) {
			if (cpp <= hi) {
				lo = Math.min(lo, cpp);
			} else {
				hi = Math.max(hi, cpp);
			}
			numpp += 20;
		}
	}
	return { high: hi, low: lo, pivotStrength: numpp };
};

/**
 * Compute the strongest support/resistance channel levels for the bar series.
 *
 * Pine recalculates the channel list whenever a new pivot is confirmed and
 * overwrites the previous list, so only the state at the most recent pivot
 * event matters. Computing that final state directly keeps the full scan
 * linear-ish while preserving the exact Pine output.
 */
export function computeSRChannelLevels(
	bars: readonly SRChannelBar[],
	options: Partial<SRChannelOptions> = {},
): SRChannelLevel[] {
	const resolved = resolveOptions(options);
	if (bars.length === 0) return [];

	const pivots = detectSRPivots(bars, resolved);
	if (pivots.length === 0) return [];

	const pivotPrices: number[] = [];
	const pivotLocs: number[] = [];
	let lastEventIndex = -1;

	for (const pivot of pivots) {
		// Pine uses array.unshift for both prices and locations.
		pivotPrices.unshift(pivot.price);
		pivotLocs.unshift(pivot.detectionIndex);
		while (
			pivotPrices.length > 0 &&
			pivot.detectionIndex - pivotLocs[pivotLocs.length - 1] > resolved.loopback
		) {
			pivotPrices.pop();
			pivotLocs.pop();
		}
		lastEventIndex = pivot.detectionIndex;
	}

	if (lastEventIndex < 0 || pivotPrices.length === 0) return [];

	const prices = Float64Array.from(pivotPrices);
	const cwidth = computeSRChannelWidth(bars, lastEventIndex, resolved.channelW);
	const count = prices.length;
	const candidateHigh = new Float64Array(count);
	const candidateLow = new Float64Array(count);
	const candidateStrength = new Float64Array(count);
	const touchStart = Math.max(0, lastEventIndex - resolved.loopback);

	for (let x = 0; x < count; x++) {
		const merged = getChannelParticipants(prices, x, cwidth);
		candidateHigh[x] = merged.high;
		candidateLow[x] = merged.low;

		// Pine loops y = 0..loopback inclusive and checks whether high or low
		// falls inside the candidate channel.
		let touches = 0;
		for (let k = lastEventIndex; k >= touchStart; k--) {
			const bar = bars[k];
			if (
				(bar.high <= merged.high && bar.high >= merged.low) ||
				(bar.low <= merged.high && bar.low >= merged.low)
			) {
				touches++;
			}
		}
		candidateStrength[x] = merged.pivotStrength + touches;
	}

	const threshold = resolved.minStrength * 20;
	const remaining = candidateStrength.slice();
	const selected: SRChannelLevel[] = [];
	const maxChannels = Math.max(0, Math.floor(resolved.maxNumSR));

	for (let pick = 0; pick < maxChannels; pick++) {
		let bestStrength = -1;
		let bestIndex = -1;
		for (let y = 0; y < count; y++) {
			if (remaining[y] > bestStrength && remaining[y] >= threshold) {
				bestStrength = remaining[y];
				bestIndex = y;
			}
		}
		if (bestIndex < 0) break;

		const hh = candidateHigh[bestIndex];
		const ll = candidateLow[bestIndex];
		selected.push({ high: hh, low: ll, strength: bestStrength });

		// Consume every pivot whose candidate channel touches the selected one.
		for (let y = 0; y < count; y++) {
			const hy = candidateHigh[y];
			const ly = candidateLow[y];
			if ((hy <= hh && hy >= ll) || (ly <= hh && ly >= ll)) {
				remaining[y] = -1;
			}
		}
	}

	// Stable descending sort by strength, matching the Pine bubble sort.
	selected.sort((a, b) => b.strength - a.strength);
	return selected;
}

/**
 * Pine's get_color: resistance above price, support below price, inside when
 * price is within [lo, hi] (including the boundaries).
 */
export function classifySRChannelKind(
	high: number,
	low: number,
	close: number,
): SRChannelKind {
	if (high > close && low > close) return "resistance";
	if (high < close && low < close) return "support";
	return "inside";
}

export function applySRChannelColors(
	levels: readonly SRChannelLevel[],
	close: number,
): SRChannel[] {
	return levels.map((level) => ({
		...level,
		kind: classifySRChannelKind(level.high, level.low, close),
	}));
}

/**
 * O(channels) color refresh for realtime ticks. Returns the same array
 * reference when no channel changed category so callers can skip redraws.
 */
export function reclassifySRChannels(
	channels: readonly SRChannel[],
	close: number,
): { channels: readonly SRChannel[]; changed: boolean } {
	let changed = false;
	const next = channels.map((channel) => {
		const kind = classifySRChannelKind(channel.high, channel.low, close);
		if (kind === channel.kind) return channel;
		changed = true;
		return { ...channel, kind };
	});
	return { channels: changed ? next : channels, changed };
}

/**
 * Convenience entry point: computes the strongest channels and classifies
 * them against `close` (defaults to the last bar's close).
 */
export function calculateSRChannels(
	bars: readonly SRChannelBar[],
	options?: Partial<SRChannelOptions>,
	close?: number,
): SRChannel[] {
	if (bars.length === 0) return [];
	const levels = computeSRChannelLevels(bars, options);
	const reference = close ?? bars[bars.length - 1].close;
	return applySRChannelColors(levels, reference);
}
