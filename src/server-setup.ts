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
	// in one of their timers must not take the server down.
	process.on("unhandledRejection", (reason) => {
		console.error(
			"[server] unhandled rejection:",
			reason instanceof Error ? (reason.stack ?? reason.message) : reason,
		);
	});

	if (process.env.DISABLE_MONITORS === "1") {
		console.log(
			"[server] DISABLE_MONITORS=1, skipping price-alerts & big-candle monitors",
		);
	} else {
		startPriceAlertMonitor().catch((e) =>
			console.error("[server] failed to start price alert monitor:", e),
		);
		startBigCandleMonitor();
	}

	// Fetch the Hyperliquid market list before the first visitor arrives, so
	// opening the trade page never waits on the upstream round trip.
	warmMarketsCache().catch((e) =>
		console.error("[server] markets cache warm-up failed:", e),
	);
}
