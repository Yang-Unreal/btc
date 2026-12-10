import type { APIHandler } from "filesystem-routing/api";
import { db } from "~/lib/db";
import { favorites } from "~/lib/db/schema";

export const GET: APIHandler = async () => {
	try {
		if (!db) {
			return Response.json({ error: "Database unavailable" }, { status: 503 });
		}
		const rows = await db.select().from(favorites);
		const symbols = rows.map((r) => r.symbol);
		return Response.json({ favorites: symbols });
	} catch (e) {
		console.error("Failed to load favorites:", e);
		return Response.json({ error: "Database error" }, { status: 500 });
	}
};

export const POST: APIHandler = async ({ request }) => {
	try {
		if (!db) {
			return Response.json({ error: "Database unavailable" }, { status: 503 });
		}

		const body = await request.json();
		const { symbols } = body as { symbols?: string[] };

		if (!Array.isArray(symbols)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}

		await db.delete(favorites);

		if (symbols.length > 0) {
			await db
				.insert(favorites)
				.values(symbols.map((symbol) => ({ symbol })))
				.onConflictDoNothing({ target: favorites.symbol });
		}

		return Response.json({ success: true });
	} catch (e) {
		console.error("Failed to save favorites:", e);
		return Response.json({ error: "Database error" }, { status: 500 });
	}
};
