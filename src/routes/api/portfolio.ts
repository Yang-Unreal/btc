import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIHandler } from "filesystem-routing/api";

const DATA_FILE = join(process.cwd(), "src", "data", "portfolio.json");

interface Transaction {
	id: string;
	ticker: string;
	type: "BUY" | "SELL";
	amount: number;
	price: number;
	fee: number;
	date: string;
}

interface AssetHolding {
	amount: number;
	totalCost: number;
	averageBuyPrice: number;
	realizedPnL: number;
}

interface PortfolioData {
	transactions: Transaction[];
	favorites: string[];
	balance?: string;
}

export const GET: APIHandler = async () => {
	try {
		let rawData: PortfolioData = { transactions: [], favorites: [] };
		try {
			const fileContent = await readFile(DATA_FILE, "utf-8");
			rawData = JSON.parse(fileContent);
		} catch {
			// ignore
		}

		if (!rawData.transactions) rawData.transactions = [];
		if (!rawData.favorites) rawData.favorites = [];

		const holdings: Record<string, AssetHolding> = {};

		// Sort Ascending for calculation
		const sorted = [...rawData.transactions].sort(
			(a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
		);

		for (const tx of sorted) {
			if (!holdings[tx.ticker]) {
				holdings[tx.ticker] = {
					amount: 0,
					totalCost: 0,
					averageBuyPrice: 0,
					realizedPnL: 0,
				};
			}

			const h = holdings[tx.ticker];

			if (tx.type === "BUY") {
				const cost = tx.amount * tx.price + (tx.fee || 0);
				h.totalCost += cost;
				h.amount += tx.amount;
				h.averageBuyPrice = h.totalCost / h.amount;
			} else if (tx.type === "SELL") {
				h.amount -= tx.amount;
				if (h.amount < 0) h.amount = 0;

				const costBasisRemoved = tx.amount * h.averageBuyPrice;
				h.totalCost -= costBasisRemoved;

				const proceeds = tx.amount * tx.price;
				const pnl = proceeds - costBasisRemoved - (tx.fee || 0);
				h.realizedPnL += pnl;
			}
		}

		return Response.json({
			transactions: rawData.transactions,
			holdings,
			favorites: rawData.favorites,
			balance: rawData.balance || "10000",
		});
	} catch (e) {
		console.error(e);
		return Response.json(
			{ error: "Failed to fetch portfolio" },
			{ status: 500 },
		);
	}
};

export const POST: APIHandler = async ({ request }) => {
	try {
		const body = await request.json();
		const { type, ticker, amount, price, fee = 0 } = body;

		let rawData: PortfolioData = { transactions: [], favorites: [] };
		try {
			const fileContent = await readFile(DATA_FILE, "utf-8");
			rawData = JSON.parse(fileContent);
		} catch {
			// ignore
		}
		if (!rawData.transactions) rawData.transactions = [];
		if (!rawData.favorites) rawData.favorites = [];

		if (type === "TOGGLE_FAVORITE") {
			const idx = rawData.favorites.indexOf(ticker);
			if (idx > -1) {
				rawData.favorites.splice(idx, 1);
			} else {
				rawData.favorites.push(ticker);
			}
		} else if (type === "DELETE") {
			const { id } = body;
			rawData.transactions = rawData.transactions.filter((tx) => tx.id !== id);
		} else if (type === "UPDATE_BALANCE") {
			rawData.balance = String(body.balance || "10000");
		} else if (type === "UPDATE") {
			const { id, ticker: nextTicker, txType, amount: amt, price: px, fee: f } =
				body;
			const txIndex = rawData.transactions.findIndex((tx) => tx.id === id);
			if (txIndex !== -1) {
				rawData.transactions[txIndex] = {
					...rawData.transactions[txIndex],
					ticker: nextTicker,
					type: txType,
					amount: Number(amt),
					price: Number(px),
					fee: Number(f),
				};
			}
			rawData.transactions.sort(
				(a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
			);
		} else {
			const newTx: Transaction = {
				id: randomUUID(),
				date: new Date().toISOString(),
				ticker,
				type,
				amount: Number(amount),
				price: Number(price),
				fee: Number(fee),
			};

			rawData.transactions.push(newTx);
			rawData.transactions.sort(
				(a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
			);
		}

		await writeFile(DATA_FILE, JSON.stringify(rawData, null, 2));

		return Response.json({ success: true });
	} catch (e) {
		console.error(e);
		return Response.json(
			{ error: "Failed to update portfolio" },
			{ status: 500 },
		);
	}
};
