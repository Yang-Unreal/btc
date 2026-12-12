import { desc, eq, inArray } from "drizzle-orm";
import type { APIHandler } from "filesystem-routing/api";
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
		const { type, id, symbol, targetPrice, enabled } = body;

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

			// When enabling an alert, also reset triggered status so it can trigger again
			const updateData: {
				enabled: string;
				updatedAt: Date;
				triggered?: string;
			} = {
				enabled: enabled ? "true" : "false",
				updatedAt: new Date(),
			};
			if (enabled) {
				updateData.triggered = "false";
			}

			await db
				.update(priceAlerts)
				.set(updateData)
				.where(eq(priceAlerts.id, id));
			notifyPriceAlertsChanged();
			return Response.json({ success: true });
		}

		if (type === "TRIGGER") {
			if (!id) return Response.json({ error: "ID required" }, { status: 400 });

			await db
				.update(priceAlerts)
				.set({
					triggered: "true",
					enabled: "false",
					updatedAt: new Date(),
				})
				.where(eq(priceAlerts.id, id));
			notifyPriceAlertsChanged();
			return Response.json({ success: true });
		}

		// Add new alert
		if (!targetPrice) {
			return Response.json({ error: "Target price required" }, { status: 400 });
		}

		await db.insert(priceAlerts).values({
			symbol: symbol || "BTC",
			targetPrice: String(targetPrice),
			enabled: "true",
			triggered: "false",
		});
		notifyPriceAlertsChanged();

		return Response.json({ success: true });
	} catch (e) {
		console.error(e);
		return Response.json({ error: "Failed to process alert" }, { status: 500 });
	}
};
