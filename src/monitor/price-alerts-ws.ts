import { and, eq } from "drizzle-orm";
import {
	DEFAULT_COOLDOWN_SECONDS,
	evaluateAlertTrigger,
	normalizeCooldownSeconds,
	normalizeRepeatMode,
} from "../lib/alert-trigger";
import { ASSET_MAP } from "../lib/constants";
import { assertDb, db } from "../lib/db";
import { withDbRetry } from "../lib/db/retry";
import { type PriceAlert, priceAlerts } from "../lib/db/schema";
import { formatNotificationPrice } from "../lib/format";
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
	// Per-alert last observed price, so editing one alert never leaks a stale
	// baseline into another alert (or itself).
	baselines: new Map<string, number>(),
	// Recently triggered timestamps kept in memory until the DB write lands.
	lastTriggeredOverrides: new Map<string, number>(),
	// Alerts whose baseline/trigger state is being reset by an API edit.
	resetting: new Set<string>(),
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

	state.alerts = alerts;
	const activeIds = new Set(alerts.map((alert) => alert.id));
	for (const id of state.baselines.keys()) {
		if (!activeIds.has(id)) state.baselines.delete(id);
	}
	for (const id of state.lastTriggeredOverrides.keys()) {
		if (!activeIds.has(id)) state.lastTriggeredOverrides.delete(id);
	}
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

async function refreshAlertsAndSubscriptions(
	resetIds: string[] = [],
): Promise<void> {
	try {
		const alerts = await loadActiveAlerts();
		const ws = state.ws;
		if (ws && ws.readyState === WebSocket.OPEN) {
			applySubscriptions(ws, alerts);
		}
	} finally {
		for (const id of resetIds) {
			state.baselines.delete(id);
			state.lastTriggeredOverrides.delete(id);
			state.resetting.delete(id);
		}
	}
}

/**
 * Called by the alerts API after a create/toggle/delete/edit so changes take
 * effect immediately instead of on the next 30s reconciliation poll.
 * `rearmedId` / `editedId` let a manually re-armed or edited alert start from
 * a fresh crossing baseline and reset cooldown as appropriate.
 */
export function notifyPriceAlertsChanged(options?: {
	rearmedId?: string;
	editedId?: string;
	resetTrigger?: boolean;
}): void {
	if (options?.rearmedId) {
		state.recentlyTriggered.delete(options.rearmedId);
		state.baselines.delete(options.rearmedId);
		state.lastTriggeredOverrides.delete(options.rearmedId);
	}
	const resetIds: string[] = [];
	if (options?.editedId) {
		state.recentlyTriggered.delete(options.editedId);
		if (options.resetTrigger) {
			state.resetting.add(options.editedId);
			state.lastTriggeredOverrides.delete(options.editedId);
			resetIds.push(options.editedId);
		}
	}
	debugLog(
		`instance=${INSTANCE_ID} alerts changed, refreshing (ws=${
			state.ws?.readyState ?? "none"
		})`,
	);
	refreshAlertsAndSubscriptions(resetIds).catch((e) =>
		console.error("[price-alerts-ws] alert refresh failed:", e),
	);
}

function triggerAlert(
	alert: PriceAlert,
	sym: string,
	px: number,
	target: number,
) {
	const repeat = normalizeRepeatMode(alert.repeatMode) === "repeat";
	const now = new Date();
	if (repeat) {
		// Repeat alerts stay active after notifying; only the cooldown timestamp
		// advances (in memory immediately, persisted asynchronously).
		alert.lastTriggeredAt = now;
		state.lastTriggeredOverrides.set(alert.id, now.getTime());
	} else {
		state.recentlyTriggered.add(alert.id);
		// Drop it from the in-memory list right away so another trade tick in the
		// same batch cannot notify twice.
		state.alerts = state.alerts.filter((a) => a.id !== alert.id);
	}

	const timeStr = now.toLocaleString("zh-CN", {
		timeZone: "Asia/Shanghai",
	});
	const message = [
		`🔔 <b>${sym} 价格提醒触发!</b>`,
		"",
		`⏰ 时间: ${timeStr}`,
		`💰 当前价格: <b>${formatNotificationPrice(px)}</b>`,
		`🎯 目标价格: <b>${formatNotificationPrice(target)}</b>`,
		"",
		repeat
			? "🔁 重复提醒已触发，冷却结束后可再次提醒。"
			: "🚀 价格已达到您的预设目标！",
	].join("\n");

	const setValues = repeat
		? { lastTriggeredAt: now, updatedAt: now }
		: {
				triggered: "true",
				enabled: "false",
				lastTriggeredAt: now,
				updatedAt: now,
			};

	// Fire the notification immediately; persistence is bookkeeping and must
	// not add latency in front of Telegram (nor block the next trade tick).
	console.log(
		`[price-alerts-ws] TRIGGERED ${sym} @ ${px} (target ${target}, mode=${repeat ? "repeat" : "once"}), notifying Telegram`,
	);
	void sendTelegramMessage(message, "price-alerts-ws");
	withDbRetry(() =>
		db.update(priceAlerts).set(setValues).where(eq(priceAlerts.id, alert.id)),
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
		if (state.resetting.has(alert.id)) continue;
		const sym = alert.symbol || "BTC";
		const list = bySymbol.get(sym);
		if (list) list.push(alert);
		else bySymbol.set(sym, [alert]);
	}
	if (bySymbol.size === 0) return;

	for (const trade of data) {
		const px = Number.parseFloat(trade.px);
		if (!trade.coin || !Number.isFinite(px)) continue;

		const sym = HL_COIN_TO_SYMBOL[trade.coin] || trade.coin;
		const list = bySymbol.get(sym);
		if (!list) continue;

		const now = Date.now();
		for (const alert of list) {
			if (state.recentlyTriggered.has(alert.id)) continue;
			if (state.resetting.has(alert.id)) continue;

			const target = Number(alert.targetPrice);
			const mode = normalizeRepeatMode(alert.repeatMode);
			const lastObserved = state.baselines.has(alert.id)
				? (state.baselines.get(alert.id) ?? null)
				: null;
			const dbTriggeredAt = alert.lastTriggeredAt
				? new Date(alert.lastTriggeredAt).getTime()
				: null;
			const override = state.lastTriggeredOverrides.get(alert.id) ?? null;
			const lastTriggeredAt =
				override !== null &&
				(dbTriggeredAt === null || override > dbTriggeredAt)
					? override
					: dbTriggeredAt;
			const evaluation = evaluateAlertTrigger({
				mode,
				targetPrice: target,
				currentPrice: px,
				lastObservedPrice: lastObserved,
				lastTriggeredAt,
				cooldownSeconds:
					alert.cooldownSeconds === null || alert.cooldownSeconds === undefined
						? DEFAULT_COOLDOWN_SECONDS
						: normalizeCooldownSeconds(alert.cooldownSeconds),
				now,
			});
			state.baselines.set(alert.id, evaluation.nextObservedPrice);
			if (evaluation.shouldTrigger) {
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
		state.baselines.clear();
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
