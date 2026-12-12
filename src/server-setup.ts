import { warmMarketsCache } from "./lib/hl-markets";
import { startBigCandleMonitor } from "./monitor/big-candle-alert";
import { startPriceAlertMonitor } from "./monitor/price-alerts-ws";

const SERVER_SETUP_KEY = "__btc_server_setup_initialized__";

const g = globalThis as typeof globalThis & {
	[SERVER_SETUP_KEY]?: boolean;
};

if (!g[SERVER_SETUP_KEY]) {
	g[SERVER_SETUP_KEY] = true;
	// Background monitors talk to a remote DB/WS; a transient network failure
	// in one of their timers must not take the dev server down.
	process.on("unhandledRejection", (reason) => {
		console.error("[server] unhandled rejection:", reason);
	});
	startPriceAlertMonitor().catch(console.error);
	startBigCandleMonitor();
	// Fetch the Hyperliquid market list before the first visitor arrives, so
	// opening the trade page never waits on the upstream round trip.
	void warmMarketsCache();
}
