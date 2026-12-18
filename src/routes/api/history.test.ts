import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiCache } from "../../lib/cache";
import { GET } from "./history";

type HistoryContext = Parameters<typeof GET>[0];

const callHistory = async (query: string): Promise<Response> => {
	const request = new Request(`http://localhost/api/history?${query}`);
	const response = await GET({ request } as unknown as HistoryContext);
	return response as Response;
};

const hlCandle = (tSec: number, symbol = "BTC") => ({
	t: tSec * 1000,
	T: (tSec + 3600) * 1000,
	s: symbol,
	i: "4h",
	o: "100",
	c: "101",
	h: "102",
	l: "99",
	v: "10",
	n: 1,
});

const makeRows = (count: number, startSec = 1_700_000_000) =>
	Array.from({ length: count }, (_, index) =>
		hlCandle(startSec + index * 14_400),
	);

const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});

describe("/api/history upstream resilience", () => {
	beforeEach(() => {
		apiCache.clear();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("retries a 429 once, returns the fresh candles and caches them", async () => {
		const rows = makeRows(2000);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ error: "slow down" }, 429))
			.mockImplementation(async () => jsonResponse(rows));
		vi.stubGlobal("fetch", fetchMock);

		const res = await callHistory("interval=4h&currency=USD&symbol=TEST429");
		expect(res.status).toBe(200);
		const data = (await res.json()) as number[][];
		expect(data).toHaveLength(2000);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		for (let i = 1; i < data.length; i++) {
			expect(data[i][0]).toBeGreaterThan(data[i - 1][0]);
		}

		// Cached success: a repeat request must not hit the upstream again.
		const cached = await callHistory("interval=4h&currency=USD&symbol=TEST429");
		expect(cached.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("returns 502 for repeated 500s without poisoning the cache", async () => {
		const rows = makeRows(2000);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ error: "boom" }, 500))
			.mockResolvedValueOnce(jsonResponse({ error: "boom" }, 500))
			.mockImplementation(async () => jsonResponse(rows));
		vi.stubGlobal("fetch", fetchMock);

		const failed = await callHistory("interval=4h&symbol=TEST500");
		expect(failed.status).toBe(502);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const errorBody = (await failed.json()) as { error?: string };
		expect(errorBody.error).toBeTruthy();

		const recovered = await callHistory("interval=4h&symbol=TEST500");
		expect(recovered.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("rejects an initial empty payload after retry and recovers later", async () => {
		const rows = makeRows(2000);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse([]))
			.mockResolvedValueOnce(jsonResponse([]))
			.mockImplementation(async () => jsonResponse(rows));
		vi.stubGlobal("fetch", fetchMock);

		const failed = await callHistory("interval=4h&symbol=TESTEMPTY");
		expect(failed.status).toBe(502);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Empty failures must not be served from cache on the next attempt.
		const recovered = await callHistory("interval=4h&symbol=TESTEMPTY");
		expect(recovered.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("retries a malformed (non-array) payload then succeeds", async () => {
		const rows = makeRows(2000);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ unexpected: true }))
			.mockImplementation(async () => jsonResponse(rows));
		vi.stubGlobal("fetch", fetchMock);

		const res = await callHistory("interval=4h&symbol=TESTMALFORMED");
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect((await res.json()) as number[][]).toHaveLength(2000);
	});

	it("does not retry or hide a non-retryable upstream 400", async () => {
		const fetchMock = vi.fn(async () =>
			jsonResponse({ error: "bad request" }, 400),
		);
		vi.stubGlobal("fetch", fetchMock);

		const res = await callHistory("interval=4h&symbol=TEST400");
		expect(res.status).toBe(502);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("deduplicates and sorts upstream candles before caching", async () => {
		const rows = makeRows(2000);
		const shuffledAndDuped = [
			rows[1],
			rows[0],
			rows[0],
			...rows.slice(2).reverse(),
		];
		const fetchMock = vi.fn(async () => jsonResponse(shuffledAndDuped));
		vi.stubGlobal("fetch", fetchMock);

		const res = await callHistory("interval=4h&symbol=TESTDEDUPE");
		expect(res.status).toBe(200);
		const data = (await res.json()) as number[][];
		expect(data).toHaveLength(2000);
		for (let i = 1; i < data.length; i++) {
			expect(data[i][0]).toBeGreaterThan(data[i - 1][0]);
		}
	});

	it("returns an empty pagination page as a cacheless best-effort answer", async () => {
		const fetchMock = vi.fn(async () => jsonResponse([]));
		vi.stubGlobal("fetch", fetchMock);

		const endMs = 1_800_000_000_000;
		const first = await callHistory(`interval=4h&symbol=TESTPAGE&to=${endMs}`);
		expect(first.status).toBe(200);
		expect(await first.json()).toEqual([]);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const second = await callHistory(`interval=4h&symbol=TESTPAGE&to=${endMs}`);
		expect(second.status).toBe(200);
		expect(await second.json()).toEqual([]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
