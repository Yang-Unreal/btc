import { timingSafeEqual } from "node:crypto";
import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import type { APIHandler } from "filesystem-routing/api";
import { getConverter, getHL } from "../../../lib/hyperliquid";

/** Price buffer applied to the mid to ensure an aggressive market fill. */
const PRICE_TOLERANCE = 0.01; // 1%
const SYMBOL_PATTERN = /^[A-Za-z0-9:_-]{1,24}$/;
const MAX_LEVERAGE = 100;

interface OrderRequestBody {
	coin?: unknown;
	isBuy?: unknown;
	size?: unknown;
	leverage?: unknown;
}

function parseBool(value: unknown): boolean {
	return value === true || value === "true" || value === "1";
}

function tokensEqual(provided: string, expected: string): boolean {
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function isAuthorized(
	request: Request,
): { ok: true } | { ok: false; status: number; error: string } {
	const expectedToken = process.env.ORDER_API_TOKEN?.trim() || "";
	if (expectedToken.length > 0) {
		const authHeader = request.headers.get("authorization") || "";
		const bearerToken = authHeader.startsWith("Bearer ")
			? authHeader.slice(7).trim()
			: "";
		const headerToken = request.headers.get("x-order-token")?.trim() || "";
		const provided = bearerToken || headerToken;
		if (!provided || !tokensEqual(provided, expectedToken)) {
			return { ok: false, status: 401, error: "Unauthorized" };
		}
		return { ok: true };
	}

	// Fail closed unless explicitly opted in (e.g. local isolated dev).
	if (process.env.ALLOW_UNAUTH_TRADING === "1") {
		return { ok: true };
	}

	return {
		ok: false,
		status: 403,
		error: "Trading endpoint disabled: configure ORDER_API_TOKEN",
	};
}

export const POST: APIHandler = async ({ request }) => {
	const auth = isAuthorized(request);
	if (!auth.ok) {
		return Response.json({ error: auth.error }, { status: auth.status });
	}

	try {
		const body = (await request
			.json()
			.catch(() => null)) as OrderRequestBody | null;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
		}

		const coin = typeof body.coin === "string" ? body.coin.trim() : "";
		if (!coin || !SYMBOL_PATTERN.test(coin)) {
			return Response.json(
				{ error: "Valid coin is required" },
				{ status: 400 },
			);
		}

		const isBuy = parseBool(body.isBuy);
		const size = Number(body.size);
		if (!Number.isFinite(size) || size <= 0 || size > 1_000_000_000) {
			return Response.json(
				{ error: "size must be a finite number greater than 0" },
				{ status: 400 },
			);
		}

		let leverage = Number(body.leverage);
		if (!Number.isFinite(leverage) || leverage <= 0) {
			leverage = 10;
		}
		leverage = Math.min(Math.max(1, Math.floor(leverage)), MAX_LEVERAGE);

		const converter = await getConverter();
		const assetId = converter.getAssetId(coin);
		if (assetId === undefined) {
			return Response.json(
				{ error: `Unknown or unsupported coin: ${coin}` },
				{ status: 400 },
			);
		}
		const szDecimals = converter.getSzDecimals(coin) ?? 0;

		const hl = getHL();

		// Leverage is persisted on the account, but set explicitly each time to
		// guarantee the requested leverage for the new position.
		await hl.exchange.updateLeverage({
			asset: assetId,
			isCross: true,
			leverage,
		});

		const mids = await hl.info.allMids();
		const midStr = mids[coin];
		if (!midStr) {
			return Response.json(
				{ error: `No market price available for ${coin}` },
				{ status: 400 },
			);
		}
		const mid = Number(midStr);
		if (!Number.isFinite(mid) || mid <= 0) {
			return Response.json(
				{ error: `Invalid market price for ${coin}` },
				{ status: 400 },
			);
		}

		const price = mid * (isBuy ? 1 + PRICE_TOLERANCE : 1 - PRICE_TOLERANCE);
		const priceStr = formatPrice(price, szDecimals);
		const sizeStr = formatSize(size, szDecimals);

		const result = await hl.exchange.order({
			orders: [
				{
					a: assetId,
					b: isBuy,
					p: priceStr,
					s: sizeStr,
					r: false,
					t: { limit: { tif: "Ioc" } },
				},
			],
			grouping: "na",
		});

		return Response.json({ result });
	} catch (e) {
		console.error("Hyperliquid order failed:", e);
		return Response.json({ error: "Order placement failed" }, { status: 500 });
	}
};
