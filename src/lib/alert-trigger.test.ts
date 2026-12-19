import { describe, expect, it } from "vitest";
import {
	buildAlertEditUpdate,
	cooldownLabel,
	evaluateAlertTrigger,
	isPriceCrossing,
	parseCooldownSeconds,
	parsePositivePrice,
} from "./alert-trigger";

describe("alert trigger evaluation", () => {
	it("seeds baseline on first observation and triggers repeat only on a real crossing", () => {
		const seeded = evaluateAlertTrigger({
			mode: "repeat",
			targetPrice: 110,
			currentPrice: 100,
			lastObservedPrice: null,
			lastTriggeredAt: null,
			cooldownSeconds: 60,
			now: 0,
		});
		expect(seeded).toEqual({
			shouldTrigger: false,
			nextObservedPrice: 100,
			reason: "seeded",
		});

		const sameSide = evaluateAlertTrigger({
			mode: "repeat",
			targetPrice: 110,
			currentPrice: 109,
			lastObservedPrice: 100,
			lastTriggeredAt: null,
			cooldownSeconds: 60,
			now: 1_000,
		});
		expect(sameSide.shouldTrigger).toBe(false);
		expect(sameSide.reason).toBe("no-crossing");

		const crossed = evaluateAlertTrigger({
			mode: "repeat",
			targetPrice: 110,
			currentPrice: 111,
			lastObservedPrice: 109,
			lastTriggeredAt: null,
			cooldownSeconds: 60,
			now: 2_000,
		});
		expect(crossed.shouldTrigger).toBe(true);
		expect(crossed.reason).toBe("triggered");
	});

	it("detects downward crossings too", () => {
		expect(isPriceCrossing(112, 108, 110)).toBe(true);
		expect(isPriceCrossing(112, 110, 110)).toBe(true);
		expect(isPriceCrossing(110, 112, 110)).toBe(false);
		expect(isPriceCrossing(105, 109, 110)).toBe(false);
	});

	it("blocks oscillating crossings during the repeat cooldown and fires after it expires", () => {
		const target = 110;
		const cooldownSeconds = 60;
		const triggeredAt = 1_000_000;
		let previous = 111;
		let fired = 0;

		// Oscillate across the target during the 60s window; every crossing is blocked.
		const oscillation: Array<[number, number]> = [
			[10_000, 109],
			[20_000, 111],
			[30_000, 109],
			[40_000, 111],
			[50_000, 109],
			[59_000, 111],
		];
		for (const [offset, price] of oscillation) {
			const result = evaluateAlertTrigger({
				mode: "repeat",
				targetPrice: target,
				currentPrice: price,
				lastObservedPrice: previous,
				lastTriggeredAt: triggeredAt,
				cooldownSeconds,
				now: triggeredAt + offset,
			});
			expect(result.shouldTrigger).toBe(false);
			expect(result.reason).toBe("cooldown");
			previous = result.nextObservedPrice;
		}
		// A fresh crossing exactly at the cooldown boundary fires again.
		const afterCooldown = evaluateAlertTrigger({
			mode: "repeat",
			targetPrice: target,
			currentPrice: 109,
			lastObservedPrice: previous,
			lastTriggeredAt: triggeredAt,
			cooldownSeconds,
			now: triggeredAt + 60_000,
		});
		expect(afterCooldown.shouldTrigger).toBe(true);
		fired += 1;
		expect(fired).toBe(1);
	});

	it("blocks all oscillation before the boundary and allows firing once cooldown has elapsed", () => {
		const triggeredAt = 5_000;
		const whileCooling = evaluateAlertTrigger({
			mode: "repeat",
			targetPrice: 110,
			currentPrice: 109,
			lastObservedPrice: 111,
			lastTriggeredAt: triggeredAt,
			cooldownSeconds: 300,
			now: triggeredAt + 299_999,
		});
		expect(whileCooling.shouldTrigger).toBe(false);
		expect(whileCooling.reason).toBe("cooldown");

		const after = evaluateAlertTrigger({
			mode: "repeat",
			targetPrice: 110,
			currentPrice: 109,
			lastObservedPrice: 111,
			lastTriggeredAt: triggeredAt,
			cooldownSeconds: 300,
			now: triggeredAt + 300_000,
		});
		expect(after.shouldTrigger).toBe(true);
		expect(after.reason).toBe("triggered");
	});

	it("once alerts trigger only once until reset", () => {
		const first = evaluateAlertTrigger({
			mode: "once",
			targetPrice: 50,
			currentPrice: 51,
			lastObservedPrice: 49,
			lastTriggeredAt: null,
			cooldownSeconds: 60,
			now: 10_000,
		});
		expect(first.shouldTrigger).toBe(true);

		const second = evaluateAlertTrigger({
			mode: "once",
			targetPrice: 50,
			currentPrice: 51,
			lastObservedPrice: 49,
			lastTriggeredAt: 10_000,
			cooldownSeconds: 60,
			now: 999_999,
		});
		expect(second.shouldTrigger).toBe(false);
		expect(second.reason).toBe("already-triggered");
	});

	it("repeat mode allows a second crossing after cooldown", () => {
		const first = evaluateAlertTrigger({
			mode: "repeat",
			targetPrice: 50,
			currentPrice: 51,
			lastObservedPrice: 49,
			lastTriggeredAt: null,
			cooldownSeconds: 60,
			now: 10_000,
		});
		expect(first.shouldTrigger).toBe(true);
		const second = evaluateAlertTrigger({
			mode: "repeat",
			targetPrice: 50,
			currentPrice: 51,
			lastObservedPrice: 49,
			lastTriggeredAt: 10_000,
			cooldownSeconds: 60,
			now: 70_000,
		});
		expect(second.shouldTrigger).toBe(true);
	});
});

describe("alert edit validation and trigger reset", () => {
	const now = new Date("2026-12-19T00:00:00.000Z");

	it("editing targetPrice resets triggered state and cooldown timestamp", () => {
		const result = buildAlertEditUpdate(
			{ symbol: "BTC", targetPrice: "100", repeatMode: "once" },
			{ targetPrice: 120 },
			now,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.resetTrigger).toBe(true);
		expect(result.update.targetPrice).toBe("120");
		expect(result.update.triggered).toBe("false");
		expect(result.update.lastTriggeredAt).toBeNull();
		expect(result.update.updatedAt).toBe(now);
	});

	it("switching back to once resets triggered state even with the same price", () => {
		const result = buildAlertEditUpdate(
			{ symbol: "ETH", targetPrice: "50", repeatMode: "repeat" },
			{ targetPrice: 50, repeatMode: "once" },
			now,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.resetTrigger).toBe(true);
		expect(result.update.repeatMode).toBe("once");
		expect(result.update.triggered).toBe("false");
		expect(result.update.lastTriggeredAt).toBeNull();
	});

	it("updating only cooldown in repeat mode does not reset triggered state", () => {
		const result = buildAlertEditUpdate(
			{
				symbol: "ETH",
				targetPrice: "50",
				repeatMode: "repeat",
				cooldownSeconds: 60,
			},
			{ cooldownSeconds: 300 },
			now,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.resetTrigger).toBe(false);
		expect(result.update.cooldownSeconds).toBe(300);
		expect(result.update.triggered).toBeUndefined();
		expect(result.update.lastTriggeredAt).toBeUndefined();
	});

	it("rejects non-positive or non-finite prices and invalid modes", () => {
		const base = { symbol: "BTC", targetPrice: "100", repeatMode: "once" };
		expect(buildAlertEditUpdate(base, { targetPrice: 0 }, now).ok).toBe(false);
		expect(buildAlertEditUpdate(base, { targetPrice: -5 }, now).ok).toBe(false);
		expect(buildAlertEditUpdate(base, { targetPrice: "abc" }, now).ok).toBe(
			false,
		);
		expect(
			buildAlertEditUpdate(base, { targetPrice: "Infinity" }, now).ok,
		).toBe(false);
		expect(
			buildAlertEditUpdate(base, { targetPrice: Number.NaN }, now).ok,
		).toBe(false);
		expect(
			buildAlertEditUpdate(base, { repeatMode: "sometimes" }, now).ok,
		).toBe(false);
		expect(buildAlertEditUpdate(base, {}, now).ok).toBe(false);
	});

	it("parses prices and cooldowns strictly", () => {
		expect(parsePositivePrice("123.45")).toBe(123.45);
		expect(parsePositivePrice(0.0001)).toBe(0.0001);
		expect(parsePositivePrice("")).toBeNull();
		expect(parsePositivePrice(null)).toBeNull();
		expect(parseCooldownSeconds(60)).toBe(60);
		expect(parseCooldownSeconds("900")).toBe(900);
		expect(parseCooldownSeconds(1.5)).toBeNull();
		expect(parseCooldownSeconds(0)).toBeNull();
		expect(cooldownLabel(60)).toBe("1m");
		expect(cooldownLabel(300)).toBe("5m");
		expect(cooldownLabel(900)).toBe("15m");
	});
});
