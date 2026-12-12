import { and, eq } from "drizzle-orm";
import { ASSET_MAP } from "../lib/constants";
import { assertDb, db } from "../lib/db";
import { withDbRetry } from "../lib/db/retry";
import { type PriceAlert, priceAlerts } from "../lib/db/schema";
import { sendTelegramMessage, warmUpTelegram } from "../lib/telegram";

const HL_WS = "wss://api.hyperliquid.xyz/ws";
const CHECK_INTERVAL_MS = 30_000;
// Set PRICE_ALERTS_DEBUG=1 to trace the monitor when diagnosing missed alerts.
const DEBUG = process.env.PRICE_ALERTS_DEBUG === "1";
const INSTANCE_ID = Math.random().toString(36).slice(2, 7);

function debugLog(...args: unknown[]) {
	if (DEBUG) console.log("[price-alerts-ws]", ...args);
}

type Subscription = { coin: string; hlKey: string };

const state = {
	ws: null as WebSocket | null,
	pingTimer: null as ReturnType<typeof setInterval> | null,
	reconnectTimer: null as ReturnType<typeof setTimeout> | null,
	subscriptions: new Map<string, Subscription>(),
	// In-memory copy of the active alerts. The hot path (a trade tick) must
	// never wait on a database round trip.
	alerts: [] as PriceAlert[],
	previousPrices: {} as Record<string, number>,
	connecting: false,
	recentlyTriggered: new Set<string>(),
};

const HL_COIN_TO_SYMBOL: Record<string, string> = {};
for (const [sym, cfg] of Object.entries(ASSET_MAP)) {
	if (cfg.hlSymbol) HL_COIN_TO_SYMBOL[cfg.hlSymbol] = sym;
}

async function loadActiveAlerts(): Promise<PriceAlert[]> {
	const alerts = await withDbRetry(() =>
		db
			.select()
			.from(priceAlerts)
			.where(
				and(
					eq(priceAlerts.enabled, "true"),
					eq(priceAlerts.triggered, "false"),
				),
			),
	);

	const previousSymbols = new Set(state.alerts.map((a) => a.symbol || "BTC"));
	for (const alert of alerts) {
		const sym = alert.symbol || "BTC";
		// First alert for a symbol: no previous price is meaningful yet, so
		// let the first trade tick seed it instead of comparing against stale
		// data from a previous alert.
		if (!previousSymbols.has(sym)) delete state.previousPrices[sym];
	}
	state.alerts = alerts;
	debugLog(`loaded ${alerts.length} active alert(s)`);
	return alerts;
}

function subscribe(ws: WebSocket, coin: string) {
	if (state.subscriptions.has(coin)) return;
	const hlKey = ASSET_MAP[coin]?.hlSymbol || coin;
	state.subscriptions.set(coin, { coin, hlKey });
	ws.send(
		JSON.stringify({
			method: "subscribe",
			subscription: { type: "trades", coin: hlKey },
		}),
	);
}

function unsubscribe(ws: WebSocket, coin: string) {
	const sub = state.subscriptions.get(coin);
	if (!sub) return;
	state.subscriptions.delete(coin);
	ws.send(
		JSON.stringify({
			method: "unsubscribe",
			subscription: { type: "trades", coin: sub.hlKey },
		}),
	);
}

function applySubscriptions(ws: WebSocket, alerts: PriceAlert[]) {
	const needed = new Set(alerts.map((a) => a.symbol || "BTC"));

	for (const [coin] of state.subscriptions) {
		if (!needed.has(coin)) unsubscribe(ws, coin);
	}
	for (const coin of needed) {
		if (!state.subscriptions.has(coin)) subscribe(ws, coin);
	}
}

async function refreshAlertsAndSubscriptions(): Promise<void> {
	const alerts = await loadActiveAlerts();
	const ws = state.ws;
	if (ws && ws.readyState === WebSocket.OPEN) {
		applySubscriptions(ws, alerts);
	}
}

/**
 * Called by the alerts API after a create/toggle/delete so a new alert is
 * armed immediately instead of on the next 30s reconciliation poll.
 * `rearmedId` lets a manually re-enabled alert trigger right away even if it
 * fired within the last few minutes.
 */
export function notifyPriceAlertsChanged(options?: {
	rearmedId?: string;
}): void {
	if (options?.rearmedId) state.recentlyTriggered.delete(options.rearmedId);
	debugLog(
		`instance=${INSTANCE_ID} alerts changed, refreshing (ws=${
			state.ws?.readyState ?? "none"
		})`,
	);
	refreshAlertsAndSubscriptions().catch((e) =>
		console.error("[price-alerts-ws] alert refresh failed:", e),
	);
}

function triggerAlert(
	alert: PriceAlert,
	sym: string,
	px: number,
	target: number,
) {
	state.recentlyTriggered.add(alert.id);
	// Drop it from the in-memory list right away so another trade tick in the
	// same batch cannot notify twice.
	state.alerts = state.alerts.filter((a) => a.id !== alert.id);

	const timeStr = new Date().toLocaleString("zh-CN", {
		timeZone: "Asia/Shanghai",
	});
	const message = [
		`🔔 <b>${sym} 价格提醒触发!</b>`,
		"",
		`⏰ 时间: ${timeStr}`,
		`💰 当前价格: <b>$${px.toFixed(2)}</b>`,
		`🎯 目标价格: <b>$${target.toFixed(2)}</b>`,
		"",
		"🚀 价格已达到您的预设目标！",
	].join("\n");

	// Fire the notification immediately; persistence is bookkeeping and must
	// not add latency in front of Telegram (nor block the next trade tick).
	console.log(
		`[price-alerts-ws] TRIGGERED ${sym} @ ${px} (target ${target}), notifying Telegram`,
	);
	void sendTelegramMessage(message, "price-alerts-ws");
	withDbRetry(() =>
		db
			.update(priceAlerts)
			.set({ triggered: "true", enabled: "false", updatedAt: new Date() })
			.where(eq(priceAlerts.id, alert.id)),
	).catch((e) =>
		console.error("[price-alerts-ws] failed to mark alert triggered:", e),
	);
}

interface TradeData {
	coin: string;
	px: string;
}

function handleTrades(data: TradeData[]) {
	if (state.alerts.length === 0) return;

	const bySymbol = new Map<string, PriceAlert[]>();
	for (const alert of state.alerts) {
		if (state.recentlyTriggered.has(alert.id)) continue;
		const sym = alert.symbol || "BTC";
		const list = bySymbol.get(sym);
		if (list) list.push(alert);
		else bySymbol.set(sym, [alert]);
	}
	if (bySymbol.size === 0) return;

	for (const trade of data) {
		const px = Number.parseFloat(trade.px);
		if (!trade.coin || Number.isNaN(px)) continue;

		const sym = HL_COIN_TO_SYMBOL[trade.coin] || trade.coin;
		const list = bySymbol.get(sym);
		if (!list) continue;

		const prev = state.previousPrices[sym] || 0;
		state.previousPrices[sym] = px;
		if (prev <= 0) continue;

		for (const alert of list) {
			if (state.recentlyTriggered.has(alert.id)) continue;

			const target = Number(alert.targetPrice);
			const crossedUp = prev < target && px >= target;
			const crossedDown = prev > target && px <= target;

			if (crossedUp || crossedDown) {
				triggerAlert(alert, sym, px, target);
			}
		}
	}
}

function connect() {
	if (typeof WebSocket === "undefined") return;
	if (state.connecting) return;
	if (state.ws && state.ws.readyState === WebSocket.OPEN) return;

	state.connecting = true;

	const ws = new WebSocket(HL_WS);
	state.ws = ws;

	ws.onopen = async () => {
		state.connecting = false;
		console.log("[price-alerts-ws] WS connected, syncing subscriptions...");
		await refreshAlertsAndSubscriptions().catch((e) =>
			console.error("[price-alerts-ws] initial sync failed:", e),
		);

		state.pingTimer = setInterval(() => {
			if (ws.readyState === WebSocket.OPEN)
				ws.send(JSON.stringify({ method: "ping" }));
		}, 30_000);
	};

	ws.onmessage = (event) => {
		let msg: {
			channel?: string;
			data?: unknown;
		};
		try {
			msg = JSON.parse(event.data);
		} catch {
			return;
		}
		if (
			!msg ||
			msg.channel === "subscriptionResponse" ||
			msg.channel === "pong"
		)
			return;

		if (msg.channel === "trades" && Array.isArray(msg.data)) {
			try {
				handleTrades(msg.data);
			} catch (e) {
				console.error("[price-alerts-ws] handleTrades failed:", e);
			}
		}
	};

	ws.onclose = () => {
		if (state.pingTimer !== null) {
			clearInterval(state.pingTimer);
			state.pingTimer = null;
		}
		state.connecting = false;
		state.ws = null;
		state.subscriptions.clear();
		// Prices observed before the disconnect are stale; comparing the first
		// trade after reconnect against them would cause false triggers.
		state.previousPrices = {};
		state.reconnectTimer = setTimeout(connect, 2000);
	};

	ws.onerror = () => {
		state.connecting = false;
		ws.close();
	};
}

const PRICE_ALERT_STARTED_KEY = "__btc_price_alert_monitor_started__";

export async function startPriceAlertMonitor() {
	const g = globalThis as typeof globalThis & {
		[PRICE_ALERT_STARTED_KEY]?: boolean;
	};
	if (g[PRICE_ALERT_STARTED_KEY]) return;
	g[PRICE_ALERT_STARTED_KEY] = true;

	assertDb();
	if (typeof WebSocket === "undefined") {
		console.log("[price-alerts-ws] WebSocket not available, skipping monitor");
		return;
	}
	debugLog(`starting monitor instance=${INSTANCE_ID}`);
	void warmUpTelegram("price-alerts-ws");
	connect();
	setInterval(() => {
		refreshAlertsAndSubscriptions().catch((e) =>
			console.error("[price-alerts-ws] sync failed:", e),
		);
	}, CHECK_INTERVAL_MS);
	setInterval(
		() => {
			state.recentlyTriggered.clear();
		},
		5 * 60 * 1000,
	);
}
