import { and, eq, isNull, lt, or } from "drizzle-orm";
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
const PING_INTERVAL_MS = 25_000;
const STALE_SOCKET_TIMEOUT_MS = 70_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const RECENT_TRIGGER_CLEAR_MS = 5 * 60 * 1000;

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
	handshakeTimer: null as ReturnType<typeof setTimeout> | null,
	reconnectTimer: null as ReturnType<typeof setTimeout> | null,
	syncTimer: null as ReturnType<typeof setInterval> | null,
	cleanupTimer: null as ReturnType<typeof setInterval> | null,
	lastActivityAt: 0,
	reconnectAttempts: 0,
	refreshGeneration: 0,
	subscriptions: new Map<string, Subscription>(),
	// In-memory copy of active alerts. The hot path (a trade tick) never waits
	// on a database read round trip.
	alerts: [] as PriceAlert[],
	// Per-alert last observed price, so editing one alert never leaks a stale
	// baseline into another alert (or itself).
	baselines: new Map<string, number>(),
	// Recently triggered timestamps kept in memory until the DB write lands.
	lastTriggeredOverrides: new Map<string, number>(),
	// Alerts currently executing an atomic DB claim / notification task.
	inFlightTriggers: new Set<string>(),
	// Alerts whose baseline/trigger state is being reset by an API edit.
	resetting: new Set<string>(),
	connecting: false,
	recentlyTriggered: new Set<string>(),
};

const HL_COIN_TO_SYMBOL: Record<string, string> = {};
for (const [sym, cfg] of Object.entries(ASSET_MAP)) {
	if (cfg.hlSymbol) HL_COIN_TO_SYMBOL[cfg.hlSymbol] = sym;
}

function clearTimersForSocket() {
	if (state.pingTimer !== null) {
		clearInterval(state.pingTimer);
		state.pingTimer = null;
	}
	if (state.handshakeTimer !== null) {
		clearTimeout(state.handshakeTimer);
		state.handshakeTimer = null;
	}
}

function scheduleReconnect() {
	if (state.reconnectTimer !== null) return;
	const exp = Math.min(state.reconnectAttempts, 5);
	const jitter = Math.floor(Math.random() * 500);
	const delay = Math.min(
		RECONNECT_MAX_MS,
		RECONNECT_BASE_MS * 2 ** exp + jitter,
	);
	state.reconnectAttempts += 1;
	debugLog(
		`scheduling WS reconnect in ${delay}ms (attempt=${state.reconnectAttempts})`,
	);
	state.reconnectTimer = setTimeout(() => {
		state.reconnectTimer = null;
		connect();
	}, delay);
}

function cleanupSocket(ws: WebSocket, shouldReconnect: boolean) {
	if (state.ws !== ws) return;
	clearTimersForSocket();
	state.connecting = false;
	state.ws = null;
	state.subscriptions.clear();
	// Prices observed before the disconnect are stale; comparing the first
	// trade after reconnect against them would cause false triggers.
	state.baselines.clear();
	try {
		if (
			ws.readyState === WebSocket.OPEN ||
			ws.readyState === WebSocket.CONNECTING
		) {
			ws.close();
		}
	} catch {
		// Socket already closing/closed.
	}
	if (shouldReconnect) {
		scheduleReconnect();
	}
}

async function loadActiveAlerts(): Promise<PriceAlert[]> {
	const generation = ++state.refreshGeneration;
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

	// Ignore stale reads that finished after a newer refresh began.
	if (generation !== state.refreshGeneration) {
		return state.alerts;
	}

	const filtered = alerts.filter(
		(alert) => !state.recentlyTriggered.has(alert.id),
	);
	state.alerts = filtered;

	const activeById = new Map(filtered.map((alert) => [alert.id, alert]));
	for (const id of state.baselines.keys()) {
		if (!activeById.has(id)) state.baselines.delete(id);
	}
	for (const [id, overrideTs] of state.lastTriggeredOverrides) {
		const alert = activeById.get(id);
		if (!alert) {
			state.lastTriggeredOverrides.delete(id);
			continue;
		}
		const dbTs = alert.lastTriggeredAt
			? new Date(alert.lastTriggeredAt).getTime()
			: 0;
		if (dbTs >= overrideTs) {
			state.lastTriggeredOverrides.delete(id);
		}
	}

	debugLog(`loaded ${filtered.length} active alert(s)`);
	return filtered;
}

function safeSend(ws: WebSocket, payload: unknown): boolean {
	if (ws.readyState !== WebSocket.OPEN) return false;
	try {
		ws.send(JSON.stringify(payload));
		return true;
	} catch {
		return false;
	}
}

function subscribe(ws: WebSocket, coin: string) {
	if (state.subscriptions.has(coin)) return;
	const hlKey = ASSET_MAP[coin]?.hlSymbol || coin;
	if (
		safeSend(ws, {
			method: "subscribe",
			subscription: { type: "trades", coin: hlKey },
		})
	) {
		state.subscriptions.set(coin, { coin, hlKey });
	}
}

function unsubscribe(ws: WebSocket, coin: string) {
	const sub = state.subscriptions.get(coin);
	if (!sub) return;
	state.subscriptions.delete(coin);
	safeSend(ws, {
		method: "unsubscribe",
		subscription: { type: "trades", coin: sub.hlKey },
	});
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
		state.inFlightTriggers.delete(options.rearmedId);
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

async function claimAndNotify(
	alert: PriceAlert,
	sym: string,
	px: number,
	target: number,
	repeat: boolean,
	cooldownSeconds: number,
): Promise<void> {
	const now = new Date();
	try {
		// Atomically claim the alert in PostgreSQL so concurrent processes or
		// overlapping edits cannot double-notify or overwrite a user's change.
		const whereClause = repeat
			? cooldownSeconds > 0
				? and(
						eq(priceAlerts.id, alert.id),
						eq(priceAlerts.enabled, "true"),
						eq(priceAlerts.triggered, "false"),
						or(
							isNull(priceAlerts.lastTriggeredAt),
							lt(
								priceAlerts.lastTriggeredAt,
								new Date(now.getTime() - cooldownSeconds * 1000),
							),
						),
					)
				: and(
						eq(priceAlerts.id, alert.id),
						eq(priceAlerts.enabled, "true"),
						eq(priceAlerts.triggered, "false"),
					)
			: and(
					eq(priceAlerts.id, alert.id),
					eq(priceAlerts.enabled, "true"),
					eq(priceAlerts.triggered, "false"),
				);

		const setValues = repeat
			? { lastTriggeredAt: now, updatedAt: now }
			: {
					triggered: "true",
					enabled: "false",
					lastTriggeredAt: now,
					updatedAt: now,
				};

		const claimed = await withDbRetry(() =>
			db
				.update(priceAlerts)
				.set(setValues)
				.where(whereClause)
				.returning({ id: priceAlerts.id }),
		);

		if (claimed.length === 0) {
			debugLog(
				`instance=${INSTANCE_ID} skipped alert=${alert.id} (already claimed, cooling down, or modified)`,
			);
			if (!repeat) {
				state.recentlyTriggered.add(alert.id);
				state.alerts = state.alerts.filter((a) => a.id !== alert.id);
			}
			return;
		}

		if (repeat) {
			alert.lastTriggeredAt = now;
			state.lastTriggeredOverrides.set(alert.id, now.getTime());
		} else {
			state.recentlyTriggered.add(alert.id);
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

		console.log(
			`[price-alerts-ws] TRIGGERED ${sym} @ ${px} (target ${target}, mode=${repeat ? "repeat" : "once"}, instance=${INSTANCE_ID}), notifying Telegram`,
		);

		const delivered = await sendTelegramMessage(message, "price-alerts-ws");
		if (!delivered) {
			console.error(
				`[price-alerts-ws] FAILED to deliver Telegram notification for alert=${alert.id} (${sym} @ ${px})`,
			);
		}
	} catch (e) {
		console.error(
			`[price-alerts-ws] failed to claim/process alert=${alert.id}:`,
			e,
		);
	} finally {
		state.inFlightTriggers.delete(alert.id);
	}
}

function triggerAlert(
	alert: PriceAlert,
	sym: string,
	px: number,
	target: number,
	cooldownSeconds: number,
) {
	if (state.inFlightTriggers.has(alert.id)) return;
	state.inFlightTriggers.add(alert.id);
	const repeat = normalizeRepeatMode(alert.repeatMode) === "repeat";
	void claimAndNotify(alert, sym, px, target, repeat, cooldownSeconds);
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
		if (state.inFlightTriggers.has(alert.id)) continue;
		if (state.resetting.has(alert.id)) continue;
		const sym = alert.symbol || "BTC";
		const list = bySymbol.get(sym);
		if (list) list.push(alert);
		else bySymbol.set(sym, [alert]);
	}
	if (bySymbol.size === 0) return;

	for (const trade of data) {
		const px = Number.parseFloat(trade.px);
		if (!trade.coin || !Number.isFinite(px) || px <= 0) continue;

		const sym = HL_COIN_TO_SYMBOL[trade.coin] || trade.coin;
		const list = bySymbol.get(sym);
		if (!list) continue;

		const now = Date.now();
		for (const alert of list) {
			if (state.recentlyTriggered.has(alert.id)) continue;
			if (state.inFlightTriggers.has(alert.id)) continue;
			if (state.resetting.has(alert.id)) continue;

			const target = Number(alert.targetPrice);
			if (!Number.isFinite(target) || target <= 0) continue;

			const mode = normalizeRepeatMode(alert.repeatMode);
			const cooldownSeconds =
				alert.cooldownSeconds === null || alert.cooldownSeconds === undefined
					? DEFAULT_COOLDOWN_SECONDS
					: normalizeCooldownSeconds(alert.cooldownSeconds);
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
				cooldownSeconds,
				now,
			});
			state.baselines.set(alert.id, evaluation.nextObservedPrice);
			if (evaluation.shouldTrigger) {
				triggerAlert(alert, sym, px, target, cooldownSeconds);
			}
		}
	}
}

function connect() {
	if (typeof WebSocket === "undefined") return;
	if (state.connecting) return;
	if (
		state.ws &&
		(state.ws.readyState === WebSocket.OPEN ||
			state.ws.readyState === WebSocket.CONNECTING)
	) {
		return;
	}

	if (state.reconnectTimer !== null) {
		clearTimeout(state.reconnectTimer);
		state.reconnectTimer = null;
	}

	state.connecting = true;

	const ws = new WebSocket(HL_WS);
	state.ws = ws;

	state.handshakeTimer = setTimeout(() => {
		if (state.ws !== ws) return;
		if (ws.readyState === WebSocket.CONNECTING) {
			console.warn(
				"[price-alerts-ws] WS handshake timed out, recycling socket...",
			);
			cleanupSocket(ws, true);
		}
	}, HANDSHAKE_TIMEOUT_MS);

	ws.onopen = async () => {
		if (state.ws !== ws) return;
		clearTimersForSocket();
		state.connecting = false;
		state.reconnectAttempts = 0;
		state.lastActivityAt = Date.now();
		console.log("[price-alerts-ws] WS connected, syncing subscriptions...");

		await refreshAlertsAndSubscriptions().catch((e) =>
			console.error("[price-alerts-ws] initial sync failed:", e),
		);

		// Guard against the socket closing during the async alert sync.
		if (state.ws !== ws || ws.readyState !== WebSocket.OPEN) return;

		state.pingTimer = setInterval(() => {
			if (state.ws !== ws) return;
			const idleMs = Date.now() - state.lastActivityAt;
			if (idleMs > STALE_SOCKET_TIMEOUT_MS) {
				console.warn(
					`[price-alerts-ws] WS stale for ${Math.round(idleMs / 1000)}s (no pong/data), forcing reconnect...`,
				);
				cleanupSocket(ws, true);
				return;
			}
			safeSend(ws, { method: "ping" });
		}, PING_INTERVAL_MS);
	};

	ws.onmessage = (event) => {
		if (state.ws !== ws) return;
		state.lastActivityAt = Date.now();

		let msg: {
			channel?: string;
			data?: unknown;
		};
		try {
			msg = JSON.parse(String(event.data));
		} catch {
			return;
		}
		if (
			!msg ||
			msg.channel === "subscriptionResponse" ||
			msg.channel === "pong"
		) {
			return;
		}

		if (msg.channel === "trades" && Array.isArray(msg.data)) {
			try {
				handleTrades(msg.data as TradeData[]);
			} catch (e) {
				console.error("[price-alerts-ws] handleTrades failed:", e);
			}
		}
	};

	ws.onclose = () => {
		cleanupSocket(ws, true);
	};

	ws.onerror = () => {
		if (state.ws !== ws) return;
		cleanupSocket(ws, true);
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
	state.syncTimer = setInterval(() => {
		refreshAlertsAndSubscriptions().catch((e) =>
			console.error("[price-alerts-ws] sync failed:", e),
		);
	}, CHECK_INTERVAL_MS);
	state.cleanupTimer = setInterval(() => {
		for (const id of state.recentlyTriggered) {
			if (!state.inFlightTriggers.has(id)) {
				state.recentlyTriggered.delete(id);
			}
		}
	}, RECENT_TRIGGER_CLEAR_MS);
}
