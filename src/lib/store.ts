import { createRoot, createSignal } from "solid-js";
import { getSettings, type SettingsSnapshot } from "./settings-client";

interface AssetHolding {
	amount: number;
	averageBuyPrice: number;
	totalCost: number;
	realizedPnL: number;
}

function createGlobalStore() {
	const [loaded, setLoaded] = createSignal(false);
	const [settings, setSettings] = createSignal<SettingsSnapshot | null>(null);
	const [portfolio, setPortfolio] = createSignal<Record<string, AssetHolding>>(
		{},
	);
	const [portfolioLoaded, setPortfolioLoaded] = createSignal(false);

	const loadSettings = async () => {
		try {
			// Shared, deduplicated request: the chart reads the same payload, so
			// the page only ever asks `/api/settings` once per boot.
			const snapshot = await getSettings();
			setSettings(snapshot);
		} catch {
			// ignore
		} finally {
			setLoaded(true);
		}
	};

	const loadPortfolio = async () => {
		try {
			const res = await fetch("/api/portfolio");
			const data = await res.json();
			if (data.holdings) {
				setPortfolio(data.holdings);
			}
		} catch (e) {
			console.error("Failed to load portfolio:", e);
		} finally {
			setPortfolioLoaded(true);
		}
	};

	return {
		loadSettings,
		loaded,
		settings,
		portfolio,
		setPortfolio,
		loadPortfolio,
		portfolioLoaded,
	};
}

export const globalStore = createRoot(createGlobalStore);
