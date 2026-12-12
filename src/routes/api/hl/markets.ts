import type { APIHandler } from "filesystem-routing/api";
import { getMarketsSnapshot } from "../../../lib/hl-markets";

export const GET: APIHandler = async () => {
	try {
		const snapshot = await getMarketsSnapshot();
		return Response.json(snapshot, {
			// The server keeps its own short-lived cache; let the browser reuse
			// the response briefly too so fast back/forward navigation is free.
			headers: { "Cache-Control": "private, max-age=5" },
		});
	} catch (e) {
		console.error("Failed to load Hyperliquid markets:", e);
		const message = e instanceof Error ? e.message : "Failed to load markets";
		return Response.json({ error: message }, { status: 500 });
	}
};
