import { eq } from "drizzle-orm";
import type { APIHandler } from "filesystem-routing/api";
import { db } from "../../lib/db";
import { withDbRetry } from "../../lib/db/retry";
import { type NewUserSettings, userSettings } from "../../lib/db/schema";

export const GET: APIHandler = async () => {
  try {
    let settings = await db
      .select()
      .from(userSettings)
      .where(eq(userSettings.id, "default"));
    if (settings.length === 0) {
      await db
        .insert(userSettings)
        .values({ id: "default", currency: "USD", interval: "4h" });
      settings = await db
        .select()
        .from(userSettings)
        .where(eq(userSettings.id, "default"));
    }
    return Response.json({
      interval: settings[0].interval,
      favoriteIntervals: settings[0].favoriteIntervals
        ? JSON.parse(settings[0].favoriteIntervals)
        : ["4h"],
      favoriteAssets: settings[0].favoriteAssets
        ? JSON.parse(settings[0].favoriteAssets)
        : null,
      indicators: settings[0].indicators
        ? JSON.parse(settings[0].indicators)
        : null,
      indicatorHeights: settings[0].indicatorHeights
        ? JSON.parse(settings[0].indicatorHeights)
        : null,
      accountBalance: settings[0].accountBalance || "10000",
      leverage: settings[0].leverage || "10",
      activeAsset: settings[0].activeAsset || "BTC",
    });
  } catch (e) {
    console.error(e);
    return Response.json(
      { error: "Failed to fetch settings" },
      { status: 500 },
    );
  }
};

export const POST: APIHandler = async ({ request }) => {
  try {
    const body = await request.json();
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
      interval &&
      [
        "1m",
        "3m",
        "5m",
        "15m",
        "30m",
        "1h",
        "2h",
        "4h",
        "12h",
        "1d",
        "3d",
        "1w",
        "1M",
      ].includes(interval)
    ) {
      updateData.interval = interval;
    }
    if (favoriteIntervals && Array.isArray(favoriteIntervals)) {
      updateData.favoriteIntervals = JSON.stringify(favoriteIntervals);
    }
    if (favoriteAssets && Array.isArray(favoriteAssets)) {
      updateData.favoriteAssets = JSON.stringify(
        favoriteAssets.filter((symbol: unknown) => typeof symbol === "string"),
      );
    }
    if (indicators) {
      updateData.indicators = JSON.stringify(indicators);
    }
    if (indicatorHeights) {
      updateData.indicatorHeights = JSON.stringify(indicatorHeights);
    }
    if (accountBalance && !Number.isNaN(Number(accountBalance))) {
      updateData.accountBalance = String(accountBalance);
    }
    if (leverage && !Number.isNaN(Number(leverage))) {
      updateData.leverage = String(leverage);
    }
    if (activeAsset && typeof activeAsset === "string") {
      updateData.activeAsset = activeAsset;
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
    console.error(e);
    return Response.json(
      { error: "Failed to update settings" },
      { status: 500 },
    );
  }
};
