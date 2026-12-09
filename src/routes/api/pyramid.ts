import type { APIHandler } from "filesystem-routing/api";
import { db, loadPyramidPositions, savePyramidPositions } from "~/lib/db";

export const GET: APIHandler = async () => {
	try {
		if (!db) {
			return Response.json({ error: "Database unavailable" }, { status: 503 });
		}
		const data = await loadPyramidPositions();
		return Response.json(data);
	} catch (error) {
		console.error("API Error - Failed to load pyramid positions:", error);
		return Response.json({ error: "Database error" }, { status: 500 });
	}
};

export const POST: APIHandler = async ({ request }) => {
	try {
		if (!db) {
			return Response.json({ error: "Database unavailable" }, { status: 503 });
		}

		const data = await request.json();
		const success = await savePyramidPositions(data);
		if (success) {
			return Response.json({ success: true });
		}
		return Response.json({ error: "Failed to save" }, { status: 500 });
	} catch (error) {
		console.error("API Error - Failed to save pyramid positions:", error);
		return Response.json(
			{ error: "Internal Server Error" },
			{ status: 500 },
		);
	}
};
