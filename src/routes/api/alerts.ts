import { desc, eq, inArray } from "drizzle-orm";
import type { APIHandler } from "filesystem-routing/api";
import {
	buildAlertEditUpdate,
	normalizeCooldownSeconds,
	normalizeRepeatMode,
	parseCooldownSeconds,
	parsePositivePrice,
} from "../../lib/alert-trigger";
import { db } from "../../lib/db";
import { withDbRetry } from "../../lib/db/retry";
import { priceAlerts } from "../../lib/db/schema";
import { notifyPriceAlertsChanged } from "../../monitor/price-alerts-ws";

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SYMBOL_PATTERN = /^[A-Za-z0-9:_-]{1,24}$/;
const MAX_BATCH_DELETE = 200;

function isValidUuid(value: unknown): value is string {
	return typeof value === "string" && UUID_PATTERN.test(value);
}

export const GET: APIHandler = async () => {
	try {
		const alerts = await withDbRetry(() =>
			db.select().from(priceAlerts).orderBy(desc(priceAlerts.createdAt)),
		);
		return Response.json(alerts);
	} catch (e) {
		console.error("Failed to fetch alerts:", e);
		return Response.json({ error: "Failed to fetch alerts" }, { status: 500 });
	}
};

export const POST: APIHandler = async ({ request }) => {
	try {
		const body = (await request.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}

		const { type, id, targetPrice, enabled } = body;

		if (type === "DELETE") {
			if (!isValidUuid(id)) {
				return Response.json(
					{ error: "Valid UUID id required" },
					{ status: 400 },
				);
			}
			await withDbRetry(() =>
				db.delete(priceAlerts).where(eq(priceAlerts.id, id)),
			);
			notifyPriceAlertsChanged();
			return Response.json({ success: true });
		}

		if (type === "DELETE_BATCH") {
			const rawIds = body.ids;
			if (!Array.isArray(rawIds) || rawIds.length === 0) {
				return Response.json({ error: "IDs array required" }, { status: 400 });
			}
			if (rawIds.length > MAX_BATCH_DELETE) {
				return Response.json(
					{ error: `Too many IDs (max ${MAX_BATCH_DELETE})` },
					{ status: 400 },
				);
			}
			const ids = Array.from(new Set(rawIds.filter(isValidUuid)));
			if (ids.length === 0) {
				return Response.json(
					{ error: "At least one valid UUID is required" },
					{ status: 400 },
				);
			}
			await withDbRetry(() =>
				db.delete(priceAlerts).where(inArray(priceAlerts.id, ids)),
			);
			notifyPriceAlertsChanged();
			return Response.json({ success: true });
		}

		if (type === "TOGGLE") {
			if (!isValidUuid(id)) {
				return Response.json(
					{ error: "Valid UUID id required" },
					{ status: 400 },
				);
			}
			const nextEnabled = enabled === true;

			// When enabling an alert, reset triggered status, cooldown and baseline
			// so it can trigger again only after a fresh crossing.
			const updateData: {
				enabled: string;
				updatedAt: Date;
				triggered?: string;
				lastTriggeredAt?: null;
			} = {
				enabled: nextEnabled ? "true" : "false",
				updatedAt: new Date(),
			};
			if (nextEnabled) {
				updateData.triggered = "false";
				updateData.lastTriggeredAt = null;
			}

			const updated = await withDbRetry(() =>
				db
					.update(priceAlerts)
					.set(updateData)
					.where(eq(priceAlerts.id, id))
					.returning({ id: priceAlerts.id }),
			);
			if (updated.length === 0) {
				return Response.json({ error: "Alert not found" }, { status: 404 });
			}
			notifyPriceAlertsChanged({ rearmedId: nextEnabled ? id : undefined });
			return Response.json({ success: true });
		}

		// Add new alert
		if (targetPrice === undefined || targetPrice === null) {
			return Response.json({ error: "Target price required" }, { status: 400 });
		}
		const price = parsePositivePrice(targetPrice);
		if (price === null) {
			return Response.json(
				{ error: "Target price must be a finite positive number" },
				{ status: 400 },
			);
		}
		if (
			body.repeatMode !== undefined &&
			body.repeatMode !== "once" &&
			body.repeatMode !== "repeat"
		) {
			return Response.json(
				{ error: "repeatMode must be 'once' or 'repeat'" },
				{ status: 400 },
			);
		}
		const repeatMode = normalizeRepeatMode(body.repeatMode);
		let cooldownSeconds: number;
		if (body.cooldownSeconds === undefined) {
			cooldownSeconds = normalizeCooldownSeconds(body.cooldownSeconds);
		} else {
			const parsedCooldown = parseCooldownSeconds(body.cooldownSeconds);
			if (parsedCooldown === null) {
				return Response.json(
					{ error: "cooldownSeconds must be a positive integer" },
					{ status: 400 },
				);
			}
			cooldownSeconds = parsedCooldown;
		}

		const rawSymbol =
			typeof body.symbol === "string" && body.symbol.trim() !== ""
				? body.symbol.trim()
				: "BTC";
		if (!SYMBOL_PATTERN.test(rawSymbol)) {
			return Response.json({ error: "Invalid symbol" }, { status: 400 });
		}

		await withDbRetry(() =>
			db.insert(priceAlerts).values({
				symbol: rawSymbol,
				targetPrice: String(price),
				enabled: "true",
				triggered: "false",
				repeatMode,
				cooldownSeconds,
				lastTriggeredAt: null,
			}),
		);
		notifyPriceAlertsChanged();

		return Response.json({ success: true });
	} catch (e) {
		console.error("Failed to process alert:", e);
		return Response.json({ error: "Failed to process alert" }, { status: 500 });
	}
};

export const PATCH: APIHandler = async ({ request }) => {
	try {
		const body = (await request.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		if (!isValidUuid(body.id)) {
			return Response.json(
				{ error: "Valid UUID id required" },
				{ status: 400 },
			);
		}
		const id = body.id;

		if (
			body.symbol !== undefined &&
			(typeof body.symbol !== "string" ||
				!SYMBOL_PATTERN.test(body.symbol.trim()))
		) {
			return Response.json({ error: "Invalid symbol" }, { status: 400 });
		}

		const result = await withDbRetry(() =>
			db.transaction(async (tx) => {
				const existing = await tx
					.select()
					.from(priceAlerts)
					.where(eq(priceAlerts.id, id))
					.limit(1);
				if (existing.length === 0) {
					return { kind: "not_found" as const };
				}

				const built = buildAlertEditUpdate(
					existing[0],
					{
						symbol: body.symbol,
						targetPrice: body.targetPrice,
						repeatMode: body.repeatMode,
						cooldownSeconds: body.cooldownSeconds,
					},
					new Date(),
				);
				if (!built.ok) {
					return { kind: "invalid" as const, error: built.error };
				}

				const updated = await tx
					.update(priceAlerts)
					.set(built.update)
					.where(eq(priceAlerts.id, id))
					.returning({ id: priceAlerts.id });
				if (updated.length === 0) {
					return { kind: "not_found" as const };
				}
				return { kind: "ok" as const, resetTrigger: built.resetTrigger };
			}),
		);

		if (result.kind === "not_found") {
			return Response.json({ error: "Alert not found" }, { status: 404 });
		}
		if (result.kind === "invalid") {
			return Response.json({ error: result.error }, { status: 400 });
		}

		notifyPriceAlertsChanged({
			editedId: id,
			resetTrigger: result.resetTrigger,
		});
		return Response.json({ success: true });
	} catch (e) {
		console.error("Failed to update alert:", e);
		return Response.json({ error: "Failed to update alert" }, { status: 500 });
	}
};
