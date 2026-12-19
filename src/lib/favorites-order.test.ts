import { describe, expect, it } from "vitest";
import {
	intervalToSeconds,
	moveFavoriteAsset,
	pinFavoriteAsset,
	sortIntervalsAsc,
} from "./favorites-order";

describe("intervalToSeconds", () => {
	it("converts minutes, hours, days, weeks and months to seconds", () => {
		expect(intervalToSeconds("1m")).toBe(60);
		expect(intervalToSeconds("3m")).toBe(180);
		expect(intervalToSeconds("15m")).toBe(900);
		expect(intervalToSeconds("1h")).toBe(3_600);
		expect(intervalToSeconds("2h")).toBe(7_200);
		expect(intervalToSeconds("6h")).toBe(21_600);
		expect(intervalToSeconds("8h")).toBe(28_800);
		expect(intervalToSeconds("1d")).toBe(86_400);
		expect(intervalToSeconds("3d")).toBe(259_200);
		expect(intervalToSeconds("1w")).toBe(604_800);
		expect(intervalToSeconds("1M")).toBe(2_592_000);
	});

	it("keeps lowercase m (minute) and uppercase M (month) distinct", () => {
		expect(intervalToSeconds("1m")).toBeLessThan(intervalToSeconds("1h"));
		expect(intervalToSeconds("1M")).toBeGreaterThan(intervalToSeconds("1w"));
		expect(intervalToSeconds("1m")).not.toBe(intervalToSeconds("1M"));
		expect(Number.isNaN(intervalToSeconds("1y"))).toBe(true);
		expect(Number.isNaN(intervalToSeconds("1"))).toBe(true);
	});
});

describe("sortIntervalsAsc", () => {
	it("sorts shuffled interval favorites by ascending time span", () => {
		expect(sortIntervalsAsc(["1w", "1m", "4h", "1M", "15m"])).toEqual([
			"1m",
			"15m",
			"4h",
			"1w",
			"1M",
		]);
	});

	it("orders the full supported interval set without toLowerCase casing bugs", () => {
		const list = [
			"1M",
			"1w",
			"3d",
			"1d",
			"12h",
			"8h",
			"6h",
			"4h",
			"2h",
			"1h",
			"30m",
			"15m",
			"5m",
			"3m",
			"1m",
		];
		expect(sortIntervalsAsc(list)).toEqual([
			"1m",
			"3m",
			"5m",
			"15m",
			"30m",
			"1h",
			"2h",
			"4h",
			"6h",
			"8h",
			"12h",
			"1d",
			"3d",
			"1w",
			"1M",
		]);
	});

	it("removes duplicates while preserving one of each interval", () => {
		expect(sortIntervalsAsc(["4h", "1m", "4h", "1M", "1m"])).toEqual([
			"1m",
			"4h",
			"1M",
		]);
	});

	it("does not mutate the input array", () => {
		const input = ["1w", "1m"];
		const output = sortIntervalsAsc(input);
		expect(input).toEqual(["1w", "1m"]);
		expect(output).not.toBe(input);
	});
});

describe("moveFavoriteAsset", () => {
	it("moves an item down and keeps every other item in relative order", () => {
		const list = ["BTC", "ETH", "SOL", "XRP"];
		expect(moveFavoriteAsset(list, 0, 2)).toEqual(["ETH", "SOL", "BTC", "XRP"]);
		expect(moveFavoriteAsset(list, 3, 1)).toEqual(["BTC", "XRP", "ETH", "SOL"]);
	});

	it("clamps out-of-range target indices and ignores invalid source indices", () => {
		const list = ["BTC", "ETH", "SOL"];
		expect(moveFavoriteAsset(list, 0, 99)).toEqual(["ETH", "SOL", "BTC"]);
		expect(moveFavoriteAsset(list, 2, -5)).toEqual(["SOL", "BTC", "ETH"]);
		expect(moveFavoriteAsset(list, -1, 1)).toEqual(["BTC", "ETH", "SOL"]);
		expect(moveFavoriteAsset(list, 3, 1)).toEqual(["BTC", "ETH", "SOL"]);
	});

	it("returns a fresh copy and never mutates the input", () => {
		const list = ["BTC", "ETH", "SOL"];
		const same = moveFavoriteAsset(list, 1, 1);
		expect(same).toEqual(list);
		expect(same).not.toBe(list);
		expect(list).toEqual(["BTC", "ETH", "SOL"]);
	});
});

describe("pinFavoriteAsset", () => {
	it("pins a favorite to the front without changing other items", () => {
		expect(pinFavoriteAsset(["BTC", "ETH", "SOL", "XRP"], "SOL")).toEqual([
			"SOL",
			"BTC",
			"ETH",
			"XRP",
		]);
	});

	it("is idempotent when the symbol is already first", () => {
		const list = ["BTC", "ETH"];
		const result = pinFavoriteAsset(list, "BTC");
		expect(result).toEqual(["BTC", "ETH"]);
		expect(result).not.toBe(list);
		expect(list).toEqual(["BTC", "ETH"]);
	});
});
