import { eq } from "drizzle-orm";
import type { APIHandler } from "filesystem-routing/api";
import { HL_INTERVAL_MAP } from "../../lib/constants";
import { db } from "../../lib/db";
import { withDbRetry } from "../../lib/db/retry";
import { type NewUserSettings, userSettings } from "../../lib/db/schema";

const MAX_FAVORITE_INTERVALS = 30;
const MAX_FAVORITE_ASSETS = 200;
const MAX_LEVERAGE = 200;
const SYMBOL_PATTERN = /^[A-Za-z0-9:_-]{1,24}$/;

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export const GET: APIHandler = async () => {
	try {
		let settings = await withDbRetry(() =>
			db.select().from(userSettings).where(eq(userSettings.id, "default")),
		);
		if (settings.length === 0) {
			await withDbRetry(() =>
				db
					.insert(userSettings)
					.values({ id: "default", currency: "USD", interval: "4h" })
					.onConflictDoNothing({ target: userSettings.id }),
			);
			settings = await withDbRetry(() =>
				db.select().from(userSettings).where(eq(userSettings.id, "default")),
			);
		}
		const row = settings[0];
		if (!row) {
			return Response.json(
				{ error: "Failed to initialize settings" },
				{ status: 500 },
			);
		}

		return Response.json({
			interval: row.interval,
			favoriteIntervals: safeJsonParse(row.favoriteIntervals, ["4h"]),
			favoriteAssets: safeJsonParse(row.favoriteAssets, null),
			indicators: safeJsonParse(row.indicators, null),
			indicatorHeights: safeJsonParse(row.indicatorHeights, null),
			accountBalance: row.accountBalance || "10000",
			leverage: row.leverage || "10",
			activeAsset: row.activeAsset || "BTC",
		});
	} catch (e) {
		console.error("Failed to fetch settings:", e);
		return Response.json(
			{ error: "Failed to fetch settings" },
			{ status: 500 },
		);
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

		const {
			interval,
			favoriteIntervals,
			favoriteAssets,
			indicators,
			indicatorHeights,
			accountBalance,
			leverage,
			activeAsset,
		} = body;

		const updateData: Partial<NewUserSettings> = { updatedAt: new Date() };

		if (
			typeof interval === "string" &&
			Object.hasOwn(HL_INTERVAL_MAP, interval)
		) {
			updateData.interval = interval;
		}
		if (Array.isArray(favoriteIntervals)) {
			const clean = favoriteIntervals
				.filter(
					(item): item is string =>
						typeof item === "string" && Object.hasOwn(HL_INTERVAL_MAP, item),
				)
				.slice(0, MAX_FAVORITE_INTERVALS);
			updateData.favoriteIntervals = JSON.stringify(clean);
		}
		if (Array.isArray(favoriteAssets)) {
			const seen = new Set<string>();
			const clean: string[] = [];
			for (const item of favoriteAssets) {
				if (typeof item !== "string") continue;
				const sym = item.trim();
				if (!SYMBOL_PATTERN.test(sym) || seen.has(sym)) continue;
				seen.add(sym);
				clean.push(sym);
				if (clean.length >= MAX_FAVORITE_ASSETS) break;
			}
			updateData.favoriteAssets = JSON.stringify(clean);
		}
		if (
			indicators !== null &&
			typeof indicators === "object" &&
			!Array.isArray(indicators)
		) {
			updateData.indicators = JSON.stringify(indicators);
		}
		if (
			indicatorHeights !== null &&
			typeof indicatorHeights === "object" &&
			!Array.isArray(indicatorHeights)
		) {
			updateData.indicatorHeights = JSON.stringify(indicatorHeights);
		}
		if (
			accountBalance !== undefined &&
			accountBalance !== null &&
			accountBalance !== ""
		) {
			const parsedBalance = Number(accountBalance);
			if (Number.isFinite(parsedBalance) && parsedBalance >= 0) {
				updateData.accountBalance = String(parsedBalance);
			}
		}
		if (leverage !== undefined && leverage !== null && leverage !== "") {
			const parsedLeverage = Number(leverage);
			if (
				Number.isFinite(parsedLeverage) &&
				parsedLeverage > 0 &&
				parsedLeverage <= MAX_LEVERAGE
			) {
				updateData.leverage = String(parsedLeverage);
			}
		}
		if (typeof activeAsset === "string") {
			const sym = activeAsset.trim();
			if (SYMBOL_PATTERN.test(sym)) {
				updateData.activeAsset = sym;
			}
		}

		if (Object.keys(updateData).length <= 1) {
			return Response.json(
				{ error: "No valid data to update" },
				{ status: 400 },
			);
		}

		await withDbRetry(() =>
			db
				.insert(userSettings)
				.values({ id: "default", ...updateData })
				.onConflictDoUpdate({
					target: userSettings.id,
					set: updateData,
				}),
		);

		return Response.json({ success: true });
	} catch (e) {
		console.error("Failed to update settings:", e);
		return Response.json(
			{ error: "Failed to update settings" },
			{ status: 500 },
		);
	}
};
