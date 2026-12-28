import type { APIHandler } from "filesystem-routing/api";
import { db } from "~/lib/db";
import { withDbRetry } from "~/lib/db/retry";
import { favorites } from "~/lib/db/schema";

const MAX_FAVORITES = 200;
const SYMBOL_PATTERN = /^[A-Za-z0-9:_-]{1,24}$/;

export const GET: APIHandler = async () => {
	try {
		if (!db) {
			return Response.json({ error: "Database unavailable" }, { status: 503 });
		}
		const rows = await withDbRetry(() => db.select().from(favorites));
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

		const body = (await request.json().catch(() => null)) as {
			symbols?: unknown;
		} | null;
		if (!body || typeof body !== "object" || !Array.isArray(body.symbols)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}

		if (body.symbols.length > MAX_FAVORITES) {
			return Response.json(
				{ error: `Too many favorites (max ${MAX_FAVORITES})` },
				{ status: 400 },
			);
		}

		const seen = new Set<string>();
		const sanitized: string[] = [];
		for (const item of body.symbols) {
			if (typeof item !== "string") continue;
			const sym = item.trim();
			if (!SYMBOL_PATTERN.test(sym) || seen.has(sym)) continue;
			seen.add(sym);
			sanitized.push(sym);
		}

		await withDbRetry(() =>
			db.transaction(async (tx) => {
				await tx.delete(favorites);
				if (sanitized.length > 0) {
					await tx
						.insert(favorites)
						.values(sanitized.map((symbol) => ({ symbol })))
						.onConflictDoNothing({ target: favorites.symbol });
				}
			}),
		);

		return Response.json({ success: true });
	} catch (e) {
		console.error("Failed to save favorites:", e);
		return Response.json({ error: "Database error" }, { status: 500 });
	}
};
