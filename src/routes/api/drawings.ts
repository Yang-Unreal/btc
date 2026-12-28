import { asc, eq } from "drizzle-orm";
import type { APIHandler } from "filesystem-routing/api";
import { db } from "../../lib/db";
import { withDbRetry } from "../../lib/db/retry";
import { chartDrawings } from "../../lib/db/schema";
import type {
  ChartDrawing,
  DrawingLineStyle,
  DrawingPoint,
  DrawingStyle,
  DrawingType,
} from "../../lib/types";

const VALID_TYPES = new Set<DrawingType>([
  "trend",
  "ray",
  "hline",
  "rect",
  "fib",
]);
const VALID_LINE_STYLES = new Set<DrawingLineStyle>([
  "solid",
  "dashed",
  "dotted",
]);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const MAX_DRAWINGS_PER_SYMBOL = 200;

const sanitizeSymbol = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 32) return null;
  return trimmed;
};

const sanitizeType = (value: unknown): DrawingType | null => {
  if (typeof value !== "string") return null;
  return VALID_TYPES.has(value as DrawingType) ? (value as DrawingType) : null;
};

const sanitizePoints = (
  value: unknown,
  type: DrawingType,
): DrawingPoint[] | null => {
  if (!Array.isArray(value)) return null;
  const expected = type === "hline" ? 1 : 2;
  if (value.length !== expected) return null;
  const out: DrawingPoint[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const time = Number((item as { time?: unknown }).time);
    const price = Number((item as { price?: unknown }).price);
    if (!Number.isFinite(time) || !Number.isFinite(price)) return null;
    out.push({ time: Math.round(time), price });
  }
  return out;
};

const sanitizeStyle = (value: unknown): DrawingStyle => {
  const raw =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const color =
    typeof raw.color === "string" && HEX_COLOR_RE.test(raw.color)
      ? raw.color
      : "#6366f1";
  const rawWidth = Number(raw.lineWidth);
  const lineWidth = Number.isFinite(rawWidth)
    ? Math.max(1, Math.min(4, Math.round(rawWidth)))
    : 1;
  const lineStyle =
    typeof raw.lineStyle === "string" &&
    VALID_LINE_STYLES.has(raw.lineStyle as DrawingLineStyle)
      ? (raw.lineStyle as DrawingLineStyle)
      : "solid";
  const style: DrawingStyle = { color, lineWidth, lineStyle };
  const rawOpacity = Number(raw.fillOpacity);
  if (Number.isFinite(rawOpacity)) {
    style.fillOpacity = Math.max(0, Math.min(0.6, rawOpacity));
  }
  if (typeof raw.showFill === "boolean") {
    style.showFill = raw.showFill;
  }
  if (typeof raw.showBorder === "boolean") {
    style.showBorder = raw.showBorder;
  }
  if (typeof raw.fibRainbow === "boolean") {
    style.fibRainbow = raw.fibRainbow;
  }
  return style;
};

const sanitizeDrawingInput = (raw: unknown): ChartDrawing | null => {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" && UUID_RE.test(obj.id) ? obj.id : null;
  const symbol = sanitizeSymbol(obj.symbol);
  const type = sanitizeType(obj.type);
  if (!symbol || !type) return null;
  const points = sanitizePoints(obj.points, type);
  if (!points) return null;
  const style = sanitizeStyle(obj.style);
  const locked = obj.locked === true || obj.locked === "true";
  return {
    id: id ?? crypto.randomUUID(),
    symbol,
    type,
    points,
    style,
    locked,
  };
};

const rowToDrawing = (
  row: typeof chartDrawings.$inferSelect,
): ChartDrawing | null => {
  const type = sanitizeType(row.type);
  if (!type) return null;
  try {
    const parsedPoints = JSON.parse(row.points);
    const points = sanitizePoints(parsedPoints, type);
    if (!points) return null;
    const style = sanitizeStyle(JSON.parse(row.style));
    return {
      id: row.id,
      symbol: row.symbol,
      type,
      points,
      style,
      locked: row.locked === "true",
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  } catch {
    return null;
  }
};

export const GET: APIHandler = async ({ request }) => {
  const url = new URL(request.url);
  const symbol = sanitizeSymbol(url.searchParams.get("symbol"));
  if (!symbol) {
    return Response.json(
      { error: "Missing or invalid symbol" },
      { status: 400 },
    );
  }
  try {
    const rows = await withDbRetry(() =>
      db
        .select()
        .from(chartDrawings)
        .where(eq(chartDrawings.symbol, symbol))
        .orderBy(asc(chartDrawings.createdAt)),
    );
    const drawings: ChartDrawing[] = [];
    for (const row of rows) {
      const parsed = rowToDrawing(row);
      if (parsed) drawings.push(parsed);
    }
    return Response.json({ drawings });
  } catch (e) {
    console.error("Failed to fetch chart drawings:", e);
    return Response.json(
      { error: "Failed to fetch drawings" },
      { status: 500 },
    );
  }
};

export const POST: APIHandler = async ({ request }) => {
  try {
    const body = (await request.json()) as Record<string, unknown>;

    // Atomic replace mode (used by Undo after Clear All)
    if (
      typeof body.replaceSymbol === "string" &&
      Array.isArray(body.drawings)
    ) {
      const symbol = sanitizeSymbol(body.replaceSymbol);
      if (!symbol) {
        return Response.json(
          { error: "Invalid replaceSymbol" },
          { status: 400 },
        );
      }
      const next: ChartDrawing[] = [];
      for (const item of body.drawings.slice(0, MAX_DRAWINGS_PER_SYMBOL)) {
        const drawing = sanitizeDrawingInput({
          ...(item && typeof item === "object" ? item : {}),
          symbol,
        });
        if (drawing) next.push(drawing);
      }
      await withDbRetry(() =>
        db.transaction(async (tx) => {
          await tx
            .delete(chartDrawings)
            .where(eq(chartDrawings.symbol, symbol));
          if (next.length > 0) {
            const now = new Date();
            await tx.insert(chartDrawings).values(
              next.map((d) => ({
                id: d.id,
                symbol,
                type: d.type,
                points: JSON.stringify(d.points),
                style: JSON.stringify(d.style),
                locked: d.locked ? "true" : "false",
                createdAt: now,
                updatedAt: now,
              })),
            );
          }
        }),
      );
      return Response.json({ drawings: next });
    }

    // Create / upsert single drawing
    const drawing = sanitizeDrawingInput(body);
    if (!drawing) {
      return Response.json(
        { error: "Invalid drawing payload" },
        { status: 400 },
      );
    }

    const now = new Date();
    await withDbRetry(() =>
      db
        .insert(chartDrawings)
        .values({
          id: drawing.id,
          symbol: drawing.symbol,
          type: drawing.type,
          points: JSON.stringify(drawing.points),
          style: JSON.stringify(drawing.style),
          locked: drawing.locked ? "true" : "false",
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: chartDrawings.id,
          set: {
            points: JSON.stringify(drawing.points),
            style: JSON.stringify(drawing.style),
            locked: drawing.locked ? "true" : "false",
            updatedAt: now,
          },
        }),
    );

    return Response.json({
      drawing: {
        ...drawing,
        updatedAt: now.toISOString(),
      },
    });
  } catch (e) {
    console.error("Failed to save chart drawing:", e);
    return Response.json({ error: "Failed to save drawing" }, { status: 500 });
  }
};

export const PUT: APIHandler = async ({ request }) => {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const id =
      typeof body.id === "string" && UUID_RE.test(body.id) ? body.id : null;
    if (!id) {
      return Response.json({ error: "Invalid drawing id" }, { status: 400 });
    }

    const existingRows = await withDbRetry(() =>
      db.select().from(chartDrawings).where(eq(chartDrawings.id, id)).limit(1),
    );
    if (existingRows.length === 0) {
      return Response.json({ error: "Drawing not found" }, { status: 404 });
    }
    const existing = existingRows[0];
    const type = sanitizeType(existing.type);
    if (!type) {
      return Response.json(
        { error: "Corrupted drawing type" },
        { status: 500 },
      );
    }

    const updateSet: Partial<typeof chartDrawings.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (body.points !== undefined) {
      const points = sanitizePoints(body.points, type);
      if (!points) {
        return Response.json({ error: "Invalid points" }, { status: 400 });
      }
      updateSet.points = JSON.stringify(points);
    }
    if (body.style !== undefined) {
      updateSet.style = JSON.stringify(sanitizeStyle(body.style));
    }
    if (body.locked !== undefined) {
      updateSet.locked = body.locked === true ? "true" : "false";
    }

    const [updated] = await withDbRetry(() =>
      db
        .update(chartDrawings)
        .set(updateSet)
        .where(eq(chartDrawings.id, id))
        .returning(),
    );
    const drawing = updated ? rowToDrawing(updated) : null;
    return Response.json({ drawing });
  } catch (e) {
    console.error("Failed to update chart drawing:", e);
    return Response.json(
      { error: "Failed to update drawing" },
      { status: 500 },
    );
  }
};

export const DELETE: APIHandler = async ({ request }) => {
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const symbol = sanitizeSymbol(url.searchParams.get("symbol"));
  const clearAll = url.searchParams.get("all") === "1";

  try {
    if (clearAll && symbol) {
      await withDbRetry(() =>
        db.delete(chartDrawings).where(eq(chartDrawings.symbol, symbol)),
      );
      return Response.json({ success: true });
    }
    if (!id || !UUID_RE.test(id)) {
      return Response.json({ error: "Invalid drawing id" }, { status: 400 });
    }
    await withDbRetry(() =>
      db.delete(chartDrawings).where(eq(chartDrawings.id, id)),
    );
    return Response.json({ success: true });
  } catch (e) {
    console.error("Failed to delete chart drawing:", e);
    return Response.json(
      { error: "Failed to delete drawing" },
      { status: 500 },
    );
  }
};
