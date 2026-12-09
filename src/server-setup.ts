import { startBigCandleMonitor } from "./monitor/big-candle-alert";
import { startPriceAlertMonitor } from "./monitor/price-alerts-ws";

const SERVER_SETUP_KEY = "__btc_server_setup_initialized__";

const g = globalThis as typeof globalThis & {
	[SERVER_SETUP_KEY]?: boolean;
};

if (!g[SERVER_SETUP_KEY]) {
	g[SERVER_SETUP_KEY] = true;
	startPriceAlertMonitor().catch(console.error);
	startBigCandleMonitor();
}
