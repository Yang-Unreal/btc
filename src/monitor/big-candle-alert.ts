import { formatNotificationPrice } from "../lib/format";
import { sendTelegramMessage, warmUpTelegram } from "../lib/telegram";
import type { Interval } from "../lib/types";

// Intentionally mainnet: chart & all alerts use Hyperliquid mainnet.
const HL_API = "https://api.hyperliquid.xyz/info";
const FETCH_TIMEOUT_MS = 10_000;
const SYMBOL = process.env.BIG_CANDLE_SYMBOL || "BTC";

const rawMultiplier = Number.parseFloat(
	process.env.BIG_CANDLE_MULTIPLIER || "2",
);
const MULTIPLIER =
	Number.isFinite(rawMultiplier) && rawMultiplier > 0 ? rawMultiplier : 2;

const rawCompare = Number.parseInt(process.env.BIG_CANDLE_COMPARE || "3", 10);
const COMPARE_CANDLES =
	Number.isFinite(rawCompare) && rawCompare >= 1 ? rawCompare : 3;

const rawCooldown = Number.parseInt(
	process.env.BIG_CANDLE_COOLDOWN_MS || "0",
	10,
);
const ALERT_COOLDOWN_MS =
	Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : 0;

const TIMEFRAMES = (process.env.BIG_CANDLE_TIMEFRAMES || "15m,1h,4h,1d")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean) as Interval[];

interface HLCandle {
	t: number;
	T: number;
	o: string;
	c: string;
	h: string;
	l: string;
	v: string;
}

interface Candle {
	ts: number;
	closeTime: number;
	open: number;
	close: number;
	body: number;
}

interface TimeframeState {
	closedCandles: Candle[];
	initialized: boolean;
	lastAlertAt: number;
	inFlight: boolean;
}

function intervalToMs(interval: string): number {
	const num = Number.parseFloat(interval);
	if (Number.isNaN(num) || num <= 0) return 60_000;
	if (interval.endsWith("m")) return num * 60_000;
	if (interval.endsWith("h")) return num * 3_600_000;
	if (interval.endsWith("d")) return num * 86_400_000;
	if (interval.endsWith("w")) return num * 604_800_000;
	if (interval.endsWith("M")) return num * 2_592_000_000;
	return num * 60_000;
}

function pollIntervalFor(interval: string): number {
	const ms = intervalToMs(interval);
	return Math.min(Math.max(ms / 3, 30_000), 300_000);
}

const states: Record<string, TimeframeState> = {};

for (const tf of TIMEFRAMES) {
	states[tf] = {
		closedCandles: [],
		initialized: false,
		lastAlertAt: 0,
		inFlight: false,
	};
}

async function fetchCandles(
	symbol: string,
	interval: string,
	limit = 8,
): Promise<Candle[]> {
	const intervalMs = intervalToMs(interval);
	const now = Date.now();
	const startTime = now - intervalMs * limit;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

	try {
		const res = await fetch(HL_API, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				type: "candleSnapshot",
				req: { coin: symbol, interval, startTime, endTime: now },
			}),
			signal: controller.signal,
		});

		if (!res.ok) return [];

		const raw: unknown = await res.json();
		if (!Array.isArray(raw)) return [];

		const out: Candle[] = [];
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const c = item as HLCandle;
			const open = Number.parseFloat(c.o);
			const close = Number.parseFloat(c.c);
			const ts = Math.floor(c.t / 1000);
			const closeTime = c.T;
			if (
				!Number.isFinite(open) ||
				!Number.isFinite(close) ||
				!Number.isFinite(ts) ||
				!Number.isFinite(closeTime)
			) {
				continue;
			}
			out.push({
				ts,
				closeTime,
				open,
				close,
				body: Math.abs(close - open),
			});
		}
		out.sort((a, b) => a.ts - b.ts);
		return out;
	} finally {
		clearTimeout(timeout);
	}
}

function candlePercent(candle: Candle): number {
	if (candle.open <= 0 || !Number.isFinite(candle.open)) return 0;
	return (candle.body / candle.open) * 100;
}

async function evaluateCandle(tf: string, candle: Candle): Promise<void> {
	const state = states[tf];
	const prev = state.closedCandles.filter((c) => c.ts < candle.ts);
	if (prev.length < COMPARE_CANDLES) return;
	const recent = prev.slice(-COMPARE_CANDLES);
	const maxBody = Math.max(...recent.map((c) => c.body));
	if (maxBody <= 0) return;

	const ratio = candle.body / maxBody;
	if (!Number.isFinite(ratio) || ratio < MULTIPLIER) return;

	const now = Date.now();
	if (ALERT_COOLDOWN_MS > 0 && now - state.lastAlertAt < ALERT_COOLDOWN_MS) {
		return;
	}

	const direction =
		candle.close > candle.open ? "🔼 上升 (看涨)" : "🔽 下落 (看跌)";
	const closeTimeStr = new Date(candle.closeTime).toLocaleString("zh-CN", {
		timeZone: "Asia/Shanghai",
	});
	const recentStr = recent
		.map((c) => `${candlePercent(c).toFixed(2)}%`)
		.join(" / ");
	const maxCandle = recent.reduce((m, c) => (c.body > m.body ? c : m));
	const maxPct = candlePercent(maxCandle).toFixed(2);

	const sent = await sendTelegramMessage(
		[
			`🍯 <b>${SYMBOL} ${tf} 大蜡烛信号</b>`,
			"",
			`⏰ 时间: ${closeTimeStr}`,
			`📊 方向: ${direction}`,
			`💥 实体范围: ${formatNotificationPrice(candle.body, "")}  (O: ${formatNotificationPrice(candle.open)} → C: ${formatNotificationPrice(candle.close)})`,
			`📏 实体占比: ${candlePercent(candle).toFixed(2)}%`,
			`📈 前${COMPARE_CANDLES}根最大实体: ${maxPct}%  (逐根: ${recentStr})`,
			`⚡ 放大倍数: <b>${ratio.toFixed(2)}x</b> (阈值: ${MULTIPLIER}x)`,
			"",
			`🚀 当前K线实体是前${COMPARE_CANDLES}根中最长的一根的 <b>${ratio.toFixed(2)}x</b>，显著放大！`,
		].join("\n"),
		"big-candle",
	);

	if (sent) {
		state.lastAlertAt = now;
	} else {
		console.error(
			`[big-candle] FAILED to deliver Telegram notification for ${SYMBOL} ${tf} ts=${candle.ts}`,
		);
	}
}

async function checkTimeframe(tf: string): Promise<void> {
	const state = states[tf];
	if (state.inFlight) return;
	state.inFlight = true;

	try {
		const now = Date.now();
		let candles: Candle[];
		try {
			candles = await fetchCandles(SYMBOL, tf);
		} catch (e) {
			console.error(`[big-candle] ${tf} fetch error:`, e);
			return;
		}

		if (candles.length === 0) return;

		// Only candles whose close time has fully passed are "closed".
		const closed = candles.filter((c) => c.closeTime <= now);
		if (closed.length === 0) return;

		const known = new Set(state.closedCandles.map((c) => c.ts));
		const newClosedMap = new Map<number, Candle>();
		for (const c of closed) {
			if (!known.has(c.ts)) {
				newClosedMap.set(c.ts, c);
			}
		}
		const newClosed = Array.from(newClosedMap.values()).sort(
			(a, b) => a.ts - b.ts,
		);

		const mergedMap = new Map<number, Candle>();
		for (const c of state.closedCandles) mergedMap.set(c.ts, c);
		for (const c of newClosed) mergedMap.set(c.ts, c);
		const bufferSize = Math.max(12, COMPARE_CANDLES + 4);
		state.closedCandles = Array.from(mergedMap.values())
			.sort((a, b) => a.ts - b.ts)
			.slice(-bufferSize);

		if (!state.initialized) {
			state.initialized = true;
			console.log(
				`[big-candle] ${tf} ${SYMBOL} baseline: ${state.closedCandles.length} closed candles (last ts ${state.closedCandles.at(-1)?.ts})`,
			);
			return;
		}

		for (const nc of newClosed) {
			await evaluateCandle(tf, nc);
		}
	} finally {
		state.inFlight = false;
	}
}

const BIG_CANDLE_STARTED_KEY = "__btc_big_candle_monitor_started__";

export function startBigCandleMonitor(): void {
	const g = globalThis as typeof globalThis & {
		[BIG_CANDLE_STARTED_KEY]?: boolean;
	};
	if (g[BIG_CANDLE_STARTED_KEY]) return;
	g[BIG_CANDLE_STARTED_KEY] = true;
	void warmUpTelegram("big-candle");
	for (const tf of TIMEFRAMES) {
		const pollMs = pollIntervalFor(tf);
		console.log(
			`[big-candle] ${SYMBOL} ${tf}: polling every ${Math.round(pollMs / 1000)}s (multiplier=${MULTIPLIER}x, compare=${COMPARE_CANDLES})`,
		);
		checkTimeframe(tf).catch((e) =>
			console.error(`[big-candle] ${tf} initial check error:`, e),
		);
		setInterval(() => {
			checkTimeframe(tf).catch((e) =>
				console.error(`[big-candle] ${tf} check error:`, e),
			);
		}, pollMs);
	}
}

if (
	typeof process !== "undefined" &&
	process.argv[1]?.includes("big-candle-alert")
) {
	startBigCandleMonitor();
}
