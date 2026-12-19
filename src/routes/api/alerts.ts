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
import { priceAlerts } from "../../lib/db/schema";
import { notifyPriceAlertsChanged } from "../../monitor/price-alerts-ws";

export const GET: APIHandler = async () => {
	try {
		const alerts = await db
			.select()
			.from(priceAlerts)
			.orderBy(desc(priceAlerts.createdAt));

		return Response.json(alerts);
	} catch (e) {
		console.error(e);
		return Response.json({ error: "Failed to fetch alerts" }, { status: 500 });
	}
};

export const POST: APIHandler = async ({ request }) => {
	try {
		const body = await request.json();
		const { type, id, targetPrice, enabled } = body;

		if (type === "DELETE") {
			if (!id) return Response.json({ error: "ID required" }, { status: 400 });
			await db.delete(priceAlerts).where(eq(priceAlerts.id, id));
			notifyPriceAlertsChanged();
			return Response.json({ success: true });
		}

		if (type === "DELETE_BATCH") {
			const ids = body.ids;
			if (!ids || !Array.isArray(ids) || ids.length === 0) {
				return Response.json({ error: "IDs array required" }, { status: 400 });
			}
			await db.delete(priceAlerts).where(inArray(priceAlerts.id, ids));
			notifyPriceAlertsChanged();
			return Response.json({ success: true });
		}

		if (type === "TOGGLE") {
			if (!id) return Response.json({ error: "ID required" }, { status: 400 });

			// When enabling an alert, reset triggered status, cooldown and baseline
			// so it can trigger again only after a fresh crossing.
			const updateData: {
				enabled: string;
				updatedAt: Date;
				triggered?: string;
				lastTriggeredAt?: null;
			} = {
				enabled: enabled ? "true" : "false",
				updatedAt: new Date(),
			};
			if (enabled) {
				updateData.triggered = "false";
				updateData.lastTriggeredAt = null;
			}

			await db
				.update(priceAlerts)
				.set(updateData)
				.where(eq(priceAlerts.id, id));
			notifyPriceAlertsChanged({ rearmedId: enabled ? id : undefined });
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
		const symbol =
			typeof body.symbol === "string" && body.symbol.trim() !== ""
				? body.symbol.trim()
				: "BTC";

		await db.insert(priceAlerts).values({
			symbol,
			targetPrice: String(price),
			enabled: "true",
			triggered: "false",
			repeatMode,
			cooldownSeconds,
			lastTriggeredAt: null,
		});
		notifyPriceAlertsChanged();

		return Response.json({ success: true });
	} catch (e) {
		console.error(e);
		return Response.json({ error: "Failed to process alert" }, { status: 500 });
	}
};

export const PATCH: APIHandler = async ({ request }) => {
	try {
		const body = (await request.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		const id = typeof body.id === "string" ? body.id : "";
		if (!id) return Response.json({ error: "ID required" }, { status: 400 });

		const existing = await db
			.select()
			.from(priceAlerts)
			.where(eq(priceAlerts.id, id))
			.limit(1);
		if (existing.length === 0) {
			return Response.json({ error: "Alert not found" }, { status: 404 });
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
			return Response.json({ error: built.error }, { status: 400 });
		}

		await db
			.update(priceAlerts)
			.set(built.update)
			.where(eq(priceAlerts.id, id));
		notifyPriceAlertsChanged({
			editedId: id,
			resetTrigger: built.resetTrigger,
		});
		return Response.json({ success: true });
	} catch (e) {
		console.error(e);
		return Response.json({ error: "Failed to update alert" }, { status: 500 });
	}
};
