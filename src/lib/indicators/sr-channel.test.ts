import { describe, expect, it } from "vitest";
import {
	applySRChannelColors,
	calculateSRChannels,
	classifySRChannelKind,
	computeSRChannelLevels,
	computeSRChannelWidth,
	detectSRPivots,
	reclassifySRChannels,
	type SRChannelBar,
	type SRChannelLevel,
} from "./sr-channel";

const makeBar = (overrides: Partial<SRChannelBar> = {}): SRChannelBar => ({
	open: 95,
	high: 100,
	low: 90,
	close: 95,
	...overrides,
});

const makeBaselineBars = (length: number): SRChannelBar[] =>
	Array.from({ length }, () => makeBar());

describe("SRchannel pivot detection", () => {
	it("confirms strict pivots prd bars later and ignores equal highs", () => {
		const bars = makeBaselineBars(100);
		// Strict pivot high at bar 20 -> confirmed at bar 30.
		bars[20] = makeBar({ high: 130 });
		// Equal plateau at 50/51 is not a strict pivot high.
		bars[50] = makeBar({ high: 130 });
		bars[51] = makeBar({ high: 130 });
		// Strict pivot low at bar 70 -> confirmed at bar 80.
		bars[70] = makeBar({ low: 70 });
		// Unconfirmed peak at the right edge (needs 10 more bars).
		bars[96] = makeBar({ high: 140 });

		const pivots = detectSRPivots(bars);
		expect(pivots).toEqual([
			{
				detectionIndex: 30,
				candidateIndex: 20,
				price: 130,
				type: "high",
			},
			{
				detectionIndex: 80,
				candidateIndex: 70,
				price: 70,
				type: "low",
			},
		]);
	});

	it("supports Close/Open as the pivot source", () => {
		const bars = makeBaselineBars(60);
		bars[20] = makeBar({ open: 110, close: 140, high: 141, low: 89 });
		const pivots = detectSRPivots(bars, { prd: 4, ppsrc: "Close/Open" });
		expect(pivots).toEqual([
			{
				detectionIndex: 24,
				candidateIndex: 20,
				price: 140,
				type: "high",
			},
		]);
	});
});

describe("SRchannel max width and clustering", () => {
	it("computes cwidth from the 300-bar high/low range", () => {
		const bars = makeBaselineBars(300);
		bars[0] = makeBar({ high: 100, low: 90 });
		bars[299] = makeBar({ high: 200, low: 150 });
		expect(computeSRChannelWidth(bars, 299, 5)).toBeCloseTo((200 - 90) * 0.05);
	});

	it("rejects merging pivots wider than cwidth", () => {
		const bars = makeBaselineBars(120);
		bars[20] = makeBar({ high: 130 });
		bars[60] = makeBar({ high: 160 });

		// Range = 160 - 90 = 70, cwidth = 3.5, pivots are 30 apart.
		const narrow = computeSRChannelLevels(bars, {
			prd: 4,
			channelW: 5,
			loopback: 290,
		});
		expect(narrow).toHaveLength(2);
		expect(narrow.map((c) => [c.high, c.low])).toEqual([
			[160, 160],
			[130, 130],
		]);

		// With a wide allowance both pivots form one channel.
		const wide = computeSRChannelLevels(bars, {
			prd: 4,
			channelW: 50,
			loopback: 290,
		});
		expect(wide).toHaveLength(1);
		expect(wide[0]).toMatchObject({ high: 160, low: 130 });
	});

	it("merges nearby pivots and consumes duplicate candidates", () => {
		const bars = makeBaselineBars(140);
		bars[20] = makeBar({ high: 130 });
		bars[50] = makeBar({ high: 130 });
		bars[80] = makeBar({ high: 160 });

		const channels = computeSRChannelLevels(bars, {
			prd: 4,
			channelW: 5,
			minStrength: 1,
			maxNumSR: 6,
			loopback: 290,
		});
		expect(channels).toHaveLength(2);
		// The two 130 pivots merge (+40) and outrank the single 160 pivot (+20).
		expect(channels[0]).toMatchObject({ high: 130, low: 130 });
		expect(channels[1]).toMatchObject({ high: 160, low: 160 });
		expect(channels[0].strength).toBeGreaterThan(channels[1].strength);
		expect(new Set(channels.map((c) => `${c.high}:${c.low}`)).size).toBe(2);
	});

	it("returns at most 6 channels sorted by strength descending", () => {
		const bars = makeBaselineBars(130);
		const levels = [150, 190, 230, 270, 310, 350, 390, 430];
		levels.forEach((level, index) => {
			bars[15 + index * 12] = makeBar({ high: level });
		});

		const channels = computeSRChannelLevels(bars, {
			prd: 4,
			channelW: 5,
			minStrength: 1,
			maxNumSR: 6,
			loopback: 290,
		});
		expect(channels).toHaveLength(6);
		expect(new Set(channels.map((c) => c.high)).size).toBe(6);
		for (let i = 1; i < channels.length; i++) {
			expect(channels[i - 1].strength).toBeGreaterThanOrEqual(
				channels[i].strength,
			);
		}
	});

	it("prunes pivots older than loopback", () => {
		const bars = makeBaselineBars(400);
		bars[20] = makeBar({ high: 130 });
		bars[330] = makeBar({ high: 160 });

		const levels = computeSRChannelLevels(bars, {
			prd: 4,
			channelW: 5,
			loopback: 100,
		});
		expect(levels.some((level) => level.high === 130)).toBe(false);
		expect(levels.some((level) => level.high === 160)).toBe(true);
	});
});

describe("SRchannel color classification", () => {
	it("classifies resistance, support and inside relative to close", () => {
		expect(classifySRChannelKind(110, 100, 95)).toBe("resistance");
		expect(classifySRChannelKind(110, 100, 115)).toBe("support");
		expect(classifySRChannelKind(110, 100, 105)).toBe("inside");
		// Boundaries count as inside, matching Pine's strict comparisons.
		expect(classifySRChannelKind(110, 100, 100)).toBe("inside");
		expect(classifySRChannelKind(110, 100, 110)).toBe("inside");
	});

	it("reclassifies only when the color actually changes", () => {
		const levels: SRChannelLevel[] = [{ high: 110, low: 100, strength: 40 }];
		const channels = applySRChannelColors(levels, 95);
		expect(channels[0].kind).toBe("resistance");

		const unchanged = reclassifySRChannels(channels, 94);
		expect(unchanged.changed).toBe(false);
		expect(unchanged.channels).toBe(channels);

		const changed = reclassifySRChannels(channels, 115);
		expect(changed.changed).toBe(true);
		expect(changed.channels).not.toBe(channels);
		expect(changed.channels[0].kind).toBe("support");
		expect(channels[0].kind).toBe("resistance");
	});
});

describe("SRchannel performance", () => {
	it("computes 3000 bars well under 5ms", () => {
		const bars: SRChannelBar[] = [];
		let seed = 123456789;
		const random = () => {
			seed = (1664525 * seed + 1013904223) >>> 0;
			return seed / 4294967296;
		};
		let price = 50000;
		for (let i = 0; i < 3000; i++) {
			const open = price;
			const drift = Math.sin(i / 17) * 120 + (random() - 0.5) * 80;
			const close = Math.max(1, open + drift);
			const high = Math.max(open, close) + random() * 60;
			const low = Math.min(open, close) - random() * 60;
			bars.push({ open, high, low, close });
			price = close;
		}

		// Warm up JIT.
		calculateSRChannels(bars);

		const runs: number[] = [];
		for (let i = 0; i < 5; i++) {
			const start = performance.now();
			const channels = calculateSRChannels(bars);
			runs.push(performance.now() - start);
			expect(channels.length).toBeLessThanOrEqual(6);
		}

		const sorted = [...runs].sort((a, b) => a - b);
		const median = sorted[Math.floor(sorted.length / 2)];
		expect(median).toBeLessThan(5);
	});
});
