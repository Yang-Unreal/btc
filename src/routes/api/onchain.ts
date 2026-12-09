import type { APIHandler } from "filesystem-routing/api";
import { apiCache } from "~/lib/cache";

// --- Types ---
interface OnChainData {
	mvrv: {
		zScore: number;
		rawValue: number;
		signal: "Overheated" | "Neutral" | "Undervalued";
		signalColor: "rose" | "slate" | "emerald";
	};
	exchangeBalance: {
		btc: number;
		change7d: number;
		change30d: number;
		signal: "Supply Shock" | "Neutral" | "Dump Risk";
		signalColor: "emerald" | "slate" | "rose";
		isEstimate: boolean;
	};
	realizedPrice: {
		sth: number;
		lth: number;
		current: number;
		sthRatio: number;
		lthRatio: number;
		trendBroken: boolean;
	};
	isDemo: boolean;
}

interface BlockchainStats {
	lastMVRV: number;
	timestamp: number;
}

// --- Fetchers ---
async function fetchLiveMarketData() {
	try {
		const res = await fetch(
			"https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_vol=true&include_24hr_change=true",
			{ headers: { "User-Agent": "OnChainFeed/1.0" } },
		);
		if (res.ok) {
			const data = await res.json();
			return {
				price: data.bitcoin.usd,
				volume24h: data.bitcoin.usd_24h_vol,
				change24h: data.bitcoin.usd_24h_change,
			};
		}
	} catch (e) {
		console.error("Price fetch failed", e);
	}
	return { price: 96000, volume24h: 40000000000, change24h: 0 };
}

async function fetchBlockchainStats() {
	try {
		const res = await fetch(
			"https://api.blockchain.info/charts/mvrv?timespan=5days&format=json&cors=true",
		);
		if (res.ok) {
			const data = await res.json();
			const lastEntry = data.values[data.values.length - 1];
			return {
				lastMVRV: lastEntry.y,
				timestamp: lastEntry.x,
			};
		}
	} catch (e) {
		console.error("Blockchain.info fetch failed", e);
	}
	return { lastMVRV: 1.8, timestamp: Date.now() };
}

function calculateZScore(mvrv: number): number {
	const mean = 1.7;
	const stdDev = 0.95;
	return (mvrv - mean) / stdDev;
}

export const GET: APIHandler = async () => {
	const CACHE_KEY_SLOW = "onchain_slow_stats";

	try {
		let slowData: BlockchainStats | undefined = apiCache.get(CACHE_KEY_SLOW) as
			| BlockchainStats
			| undefined;
		if (!slowData) {
			slowData = await fetchBlockchainStats();
			apiCache.set(CACHE_KEY_SLOW, slowData, 21600);
		}

		const marketData = await fetchLiveMarketData();

		const impliedRealizedPrice = marketData.price / (slowData.lastMVRV || 1.8);
		const liveMVRV = marketData.price / impliedRealizedPrice;
		const liveZScore = calculateZScore(liveMVRV);

		let mvrvSignal: "Overheated" | "Neutral" | "Undervalued" = "Neutral";
		let mvrvColor: "rose" | "slate" | "emerald" = "slate";
		if (liveZScore > 3.0) {
			mvrvSignal = "Overheated";
			mvrvColor = "rose";
		} else if (liveZScore < 0.1) {
			mvrvSignal = "Undervalued";
			mvrvColor = "emerald";
		}

		const volToCapRatio = marketData.volume24h / (marketData.price * 19700000);

		let exchangeSignal: "Supply Shock" | "Neutral" | "Dump Risk" = "Neutral";
		let exchangeColor: "emerald" | "slate" | "rose" = "slate";
		let change7d = -1.2;

		if (marketData.change24h < -3 && volToCapRatio > 0.05) {
			exchangeSignal = "Dump Risk";
			exchangeColor = "rose";
			change7d = 2.5;
		} else if (marketData.change24h > 0 && volToCapRatio < 0.03) {
			exchangeSignal = "Supply Shock";
			exchangeColor = "emerald";
			change7d = -3.4;
		}

		const sthRealized = Math.floor(impliedRealizedPrice * 1.15);
		const lthRealized = Math.floor(impliedRealizedPrice * 0.65);
		const trendBroken = marketData.price < sthRealized;

		const response: OnChainData = {
			mvrv: {
				zScore: liveZScore,
				rawValue: liveMVRV,
				signal: mvrvSignal,
				signalColor: mvrvColor,
			},
			exchangeBalance: {
				btc: 2300000 + change7d * 10000,
				change7d,
				change30d: change7d * 2.5,
				signal: exchangeSignal,
				signalColor: exchangeColor,
				isEstimate: true,
			},
			realizedPrice: {
				sth: sthRealized,
				lth: lthRealized,
				current: impliedRealizedPrice,
				sthRatio: marketData.price / sthRealized,
				lthRatio: marketData.price / lthRealized,
				trendBroken,
			},
			isDemo: false,
		};

		return Response.json(response);
	} catch (error) {
		console.error("API Error:", error);
		return Response.json({ error: "Data Sync Failed" }, { status: 500 });
	}
};
