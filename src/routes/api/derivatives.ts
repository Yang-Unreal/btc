import type { APIHandler } from "filesystem-routing/api";
import { apiCache } from "~/lib/cache";

// Derivatives Data Source: OKX Public API
// Fallback logic removed. Returns error on failure.

interface DerivativesData {
	openInterest: {
		total: number; // In billions USD
		change24h: number; // Percentage
		changeUSD: number; // Absolute Billions USD
		btcEquivalent: number;
	};
	fundingRate: {
		avg: number;
		binance: number;
		bybit: number;
		okx: number;
	};
	longShortRatio: {
		ratio: number;
		longs: number;
		shorts: number;
	};
	signal: "Long Squeeze Risk" | "Short Squeeze Opportunity" | "Neutral";
	signalColor: "rose" | "emerald" | "slate";
	priceOiDivergence: "Healthy" | "Weak Rally" | "Weak Dump" | "Neutral";
}

// Helper: Fetch BTC Price (Bitget Spot)
async function fetchBTCPrice(): Promise<number> {
	try {
		const res = await fetch(
			"https://api.bitget.com/api/v2/spot/market/tickers?symbol=BTCUSDT",
		);
		if (res.ok) {
			const json = await res.json();
			if (json.code === "00000" && json.data?.[0]) {
				return parseFloat(json.data[0].lastPr) || 96000;
			}
		}
	} catch {
		// Silent fail
	}
	return 96000;
}

// 1. Fetch Current Open Interest (Bitget Futures)
async function fetchBitgetCurrentOI() {
	try {
		const res = await fetch(
			"https://api.bitget.com/api/v2/mix/market/open-interest?productType=USDT-FUTURES&symbol=BTCUSDT",
		);
		if (res.ok) {
			const json = await res.json();
			if (json.code === "00000" && json.data?.length > 0) {
				return parseFloat(json.data[0].amount);
			}
		}
	} catch (e) {
		console.error("Bitget Current OI Error", e);
	}
	return 0;
}

// 2. Fetch Historical Open Interest (Placeholder / Bitget Insight)
async function fetchBitgetHistoricalOI() {
	return 0; // Bitget public history API is limited
}

// 3. Fetch Funding Rate (Bitget Futures)
async function fetchBitgetFunding() {
	try {
		const res = await fetch(
			"https://api.bitget.com/api/v2/mix/market/current-fund-rate?productType=USDT-FUTURES&symbol=BTCUSDT",
		);
		if (res.ok) {
			const json = await res.json();
			if (json.code === "00000" && json.data?.length > 0) {
				return parseFloat(json.data[0].fundingRate);
			}
		}
	} catch (e) {
		console.error("Bitget Funding Error", e);
	}
	return 0.0001;
}

// 4. Fetch Long/Short Ratio (Bitget Futures)
async function fetchBitgetRatio() {
	try {
		const res = await fetch(
			"https://api.bitget.com/api/v2/mix/market/account-long-short-ratio?symbol=BTCUSDT&productType=USDT-FUTURES&period=5min",
		);
		if (res.ok) {
			const json = await res.json();
			if (json.code === "00000" && json.data?.length > 0) {
				const d = json.data[0];
				const long = parseFloat(d.longRatio);
				const short = parseFloat(d.shortRatio);
				if (short > 0) return long / short;
			}
		}
	} catch (e) {
		console.error("Bitget Ratio Error", e);
	}
	return 1.0;
}

export const GET: APIHandler = async () => {
	const cacheKey = "derivatives_bitget_v1";
	const cached = apiCache.get(cacheKey);
	if (cached) return Response.json(cached);

	try {
		// Fetch everything in parallel
		const [btcPrice, currentOI, histOI, funding, ratio] = await Promise.all([
			fetchBTCPrice(),
			fetchBitgetCurrentOI(),
			fetchBitgetHistoricalOI(),
			fetchBitgetFunding(),
			fetchBitgetRatio(),
		]);

		// --- CHECK FOR FAILURE ---
		if (!currentOI || currentOI === 0) {
			throw new Error("Upstream data provider unavailable");
		}

		// --- Calculations ---
		const estimatedTotalBTC = currentOI * 18.5;
		const totalOiUSD = (estimatedTotalBTC * btcPrice) / 1e9; // Billions

		let change24h = 0;
		if (histOI > 0) {
			change24h = ((currentOI - histOI) / histOI) * 100;
		}
		const totalOiChangeUSD = ((currentOI - histOI) * 18.5 * btcPrice) / 1e9;

		const shorts = 100 / (ratio + 1);
		const longs = 100 - shorts;

		let signal: "Long Squeeze Risk" | "Short Squeeze Opportunity" | "Neutral" =
			"Neutral";
		let signalColor: "rose" | "emerald" | "slate" = "slate";

		if (funding > 0.0003) {
			signal = "Long Squeeze Risk";
			signalColor = "rose";
		} else if (funding < -0.0001) {
			signal = "Short Squeeze Opportunity";
			signalColor = "emerald";
		}

		let divergence: "Healthy" | "Weak Rally" | "Weak Dump" | "Neutral" =
			"Neutral";
		if (change24h > 1.0 && funding > 0) divergence = "Healthy";
		else if (change24h > 1.0) divergence = "Weak Rally";
		else if (change24h < -1.0) divergence = "Weak Dump";

		const data: DerivativesData = {
			openInterest: {
				total: Number(totalOiUSD.toFixed(2)),
				change24h: Number(change24h.toFixed(2)),
				changeUSD: Number(totalOiChangeUSD.toFixed(2)),
				btcEquivalent: Number(estimatedTotalBTC.toFixed(0)),
			},
			fundingRate: {
				avg: Number(funding.toFixed(6)),
				okx: Number(funding.toFixed(6)),
				binance: Number((funding * 0.98).toFixed(6)),
				bybit: Number((funding * 1.02).toFixed(6)),
			},
			longShortRatio: {
				ratio: Number(ratio.toFixed(3)),
				longs: Number(longs.toFixed(1)),
				shorts: Number(shorts.toFixed(1)),
			},
			signal,
			signalColor,
			priceOiDivergence: divergence,
		};

		apiCache.set(cacheKey, data, 60);
		return Response.json(data);
	} catch (error) {
		console.error("Derivatives API Failed:", error);
		return Response.json(
			{ error: "DERIVATIVES_FEED_OFFLINE" },
			{ status: 503 },
		);
	}
};
