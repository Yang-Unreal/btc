import { Title } from "@solidjs/meta";
import {
	createEffect,
	createMemo,
	createSignal,
	For,
	onSettled,
	Show,
} from "solid-js";

interface Market {
	symbol: string;
	szDecimals: number;
	maxLeverage: number;
	mid: string | null;
}

interface MarketsResponse {
	network: string;
	address: string;
	/** Network-matched WS endpoint supplied by the server (Testnet/Mainnet). */
	wsUrl?: string;
	markets: Market[];
	error?: string;
}

type OrderStatus = "submitting" | "accepted" | "failed";

interface RecentOrder {
	id: string;
	coin: string;
	isBuy: boolean;
	size: string;
	leverage: string;
	status: OrderStatus;
	createdAt: number;
	summary: string;
	reason?: string;
}

interface ToastMessage {
	id: number;
	kind: "error" | "success";
	message: string;
}

interface OrderStatusEntry {
	filled?: { avgPx: string; totalSz: string; oid: number };
	error?: string;
	resting?: { oid: number };
}

interface OrderResult {
	result?: {
		response?: {
			data?: {
				statuses?: Array<OrderStatusEntry | string>;
			};
		};
	};
	error?: string;
}

const MAX_RECENT_ORDERS = 20;
const MIN_ORDER_VALUE_USD = 10;

let orderSeq = 0;
let toastSeq = 0;

/** Validate a size string against the market's `szDecimals` and the $10 minimum. */
function validateOrderInput(
	rawSize: string,
	market: Market | null,
	leverage: string,
	price: number | null,
): string {
	if (!market) return "Select a market first.";
	const raw = rawSize.trim();
	if (!raw) return "Enter an order size.";
	if (!/^\d*\.?\d+$/.test(raw)) return "Size must be a positive number.";
	const size = Number(raw);
	if (!Number.isFinite(size) || size <= 0)
		return "Size must be greater than 0.";

	const dot = raw.indexOf(".");
	const decimals = dot === -1 ? 0 : raw.length - dot - 1;
	if (decimals > market.szDecimals) {
		return `${market.symbol} accepts at most ${market.szDecimals} size decimal${
			market.szDecimals === 1 ? "" : "s"
		}.`;
	}

	const lev = Number(leverage);
	if (!Number.isFinite(lev) || lev < 1 || lev > market.maxLeverage) {
		return `Leverage must be between 1x and ${market.maxLeverage}x for ${market.symbol}.`;
	}

	if (price && price > 0) {
		const notional = size * price;
		if (notional < MIN_ORDER_VALUE_USD) {
			return `Order value must be at least $${MIN_ORDER_VALUE_USD}.`;
		}
	}

	return "";
}

function summarizeStatuses(statuses: Array<OrderStatusEntry | string>): {
	ok: boolean;
	summary: string;
	reason?: string;
} {
	if (statuses.length === 0) return { ok: true, summary: "Accepted" };
	const parts: string[] = [];
	for (const status of statuses) {
		if (typeof status === "string") {
			parts.push(status);
			continue;
		}
		if (status.error) {
			return { ok: false, summary: "Rejected", reason: status.error };
		}
		if (status.filled) {
			parts.push(
				`Filled ${Number(status.filled.totalSz)} @ ${status.filled.avgPx}`,
			);
			continue;
		}
		if (status.resting) {
			parts.push(`Resting #${status.resting.oid}`);
		}
	}
	return { ok: true, summary: parts.join(" • ") || "Accepted" };
}

export default function Trade() {
	const [markets, setMarkets] = createSignal<Market[]>([]);
	const [network, setNetwork] = createSignal("");
	const [address, setAddress] = createSignal("");
	const [wsUrl, setWsUrl] = createSignal("");
	const [loadError, setLoadError] = createSignal("");

	// Live price for the selected coin, streamed over the Hyperliquid trades
	// subscription. Cleared synchronously on market switch so the previous
	// coin's price can never bleed into the new market's form.
	const [livePrice, setLivePrice] = createSignal<string | null>(null);
	const [feedLive, setFeedLive] = createSignal(false);

	const [coin, setCoin] = createSignal("BTC");
	const [isBuy, setIsBuy] = createSignal(true);
	const [size, setSize] = createSignal("");
	const [leverage, setLeverage] = createSignal("10");

	const [submitting, setSubmitting] = createSignal(false);
	const [result, setResult] = createSignal<OrderResult | null>(null);
	const [orderError, setOrderError] = createSignal("");

	const [recentOrders, setRecentOrders] = createSignal<RecentOrder[]>([]);
	const [toast, setToast] = createSignal<ToastMessage | null>(null);

	const resultStatuses = createMemo(
		() => result()?.result?.response?.data?.statuses ?? null,
	);

	// Synchronous re-entry guard: signals are microtask-batched, so two clicks in
	// the same tick would both observe `submitting() === false`.
	let submitLock = false;
	let toastTimer: number | undefined;
	let disposed = false;

	const selectedMarket = createMemo(
		() => markets().find((m) => m.symbol === coin()) ?? null,
	);

	const displayPrice = () => {
		const raw = livePrice() ?? selectedMarket()?.mid ?? null;
		const value = raw ? Number(raw) : 0;
		return Number.isFinite(value) ? value : 0;
	};

	const priceText = () => {
		const raw = livePrice() ?? selectedMarket()?.mid;
		return raw ? `$${Number(raw).toLocaleString()}` : "—";
	};

	const validationError = createMemo(() => {
		const raw = size().trim();
		if (!raw) return "";
		return validateOrderInput(
			raw,
			selectedMarket(),
			leverage(),
			displayPrice(),
		);
	});

	const sizeHint = createMemo(() => {
		const market = selectedMarket();
		return market
			? `${market.szDecimals} size decimals · min order $${MIN_ORDER_VALUE_USD}`
			: "";
	});

	const canSubmit = () =>
		!submitting() &&
		markets().length > 0 &&
		coin() !== "" &&
		Number(size()) > 0 &&
		validationError() === "";

	const showToast = (kind: ToastMessage["kind"], message: string) => {
		const id = ++toastSeq;
		setToast({ id, kind, message });
		if (toastTimer !== undefined) window.clearTimeout(toastTimer);
		toastTimer = window.setTimeout(() => {
			toastTimer = undefined;
			setToast((current) => (current && current.id === id ? null : current));
		}, 6000);
	};

	const updateRecentOrder = (id: string, patch: Partial<RecentOrder>) => {
		setRecentOrders((prev) =>
			prev.map((order) => (order.id === id ? { ...order, ...patch } : order)),
		);
	};

	const addRecentOrder = (order: RecentOrder) => {
		setRecentOrders((prev) => [order, ...prev].slice(0, MAX_RECENT_ORDERS));
	};

	// --- Price feed lifecycle (single network source + generation guard) ---
	let priceWs: WebSocket | undefined;
	let pricePing: number | undefined;
	let reconnectTimer: number | undefined;
	let reconnectAttempt = 0;
	let feedGeneration = 0;
	let activeSymbol = "";
	let activeWsUrl = "";
	let pendingHiddenPrice: string | null = null;

	const stopPing = () => {
		if (pricePing === undefined) return;
		window.clearInterval(pricePing);
		pricePing = undefined;
	};

	const closeFeed = () => {
		stopPing();
		if (reconnectTimer !== undefined) {
			window.clearTimeout(reconnectTimer);
			reconnectTimer = undefined;
		}
		const socket = priceWs;
		priceWs = undefined;
		if (!socket) return;
		socket.onopen = null;
		socket.onmessage = null;
		socket.onclose = null;
		socket.onerror = null;
		if (socket.readyState === WebSocket.CONNECTING) {
			// Closing a socket mid-handshake makes Chrome log "closed before the
			// connection is established". Let it settle and close right away, so
			// rapid market switching stays quiet in the console.
			const drop = () => {
				try {
					socket.close();
				} catch {
					// already closed
				}
			};
			socket.addEventListener("open", drop, { once: true });
			socket.addEventListener("error", drop, { once: true });
			return;
		}
		try {
			socket.close();
		} catch {
			// already closed
		}
	};

	const startPriceFeed = (symbol: string, url: string, generation: number) => {
		closeFeed();
		if (disposed || !symbol || !url) return;

		const connect = () => {
			if (disposed || generation !== feedGeneration || !symbol) return;
			// Hidden tabs do not need a fresh socket; visibilitychange reconnects.
			if (document.hidden) return;

			const socket = new WebSocket(url);
			priceWs = socket;
			// Tracked per-connection: `trades` gives the true last price, but on
			// testnet many coins barely trade. Fall back to the per-block
			// `activeAssetCtx` mid when no trade has landed recently, so the
			// form never sits on a stale cached price for long.
			let lastTradeAt = 0;

			socket.onopen = () => {
				if (priceWs !== socket || generation !== feedGeneration) return;
				reconnectAttempt = 0;
				socket.send(
					JSON.stringify({
						method: "subscribe",
						subscription: { type: "trades", coin: symbol },
					}),
				);
				socket.send(
					JSON.stringify({
						method: "subscribe",
						subscription: { type: "activeAssetCtx", coin: symbol },
					}),
				);
				stopPing();
				pricePing = window.setInterval(() => {
					if (socket.readyState === WebSocket.OPEN) {
						socket.send(JSON.stringify({ method: "ping" }));
					}
				}, 30_000);
			};

			socket.onmessage = (event) => {
				if (priceWs !== socket || generation !== feedGeneration) return;
				try {
					const msg = JSON.parse(event.data);
					let px: string | null = null;
					if (msg.channel === "trades" && Array.isArray(msg.data)) {
						const lastTrade = msg.data[msg.data.length - 1];
						if (lastTrade?.coin === symbol && lastTrade?.px) {
							px = String(lastTrade.px);
							lastTradeAt = Date.now();
						}
					} else if (msg.channel === "activeAssetCtx") {
						const ctx = msg.data?.ctx;
						const mid = ctx?.midPx ?? ctx?.markPx;
						// Only fill the gap when trades have gone quiet; a fresh
						// trade is the more accurate "last price".
						if (
							msg.data?.coin === symbol &&
							mid &&
							Date.now() - lastTradeAt > 3_000
						) {
							px = String(mid);
						}
					}
					if (!px) return;
					if (document.hidden) {
						// Keep only the newest value; write once on restore.
						pendingHiddenPrice = px;
						return;
					}
					setLivePrice(px);
					setFeedLive(true);
				} catch (e) {
					console.error("Trade price WS error:", e);
				}
			};

			socket.onclose = () => {
				if (priceWs !== socket) return;
				priceWs = undefined;
				stopPing();
				setFeedLive(false);
				scheduleReconnect();
			};

			socket.onerror = () => {
				if (priceWs !== socket) return;
				setFeedLive(false);
			};
		};

		const scheduleReconnect = () => {
			if (disposed || generation !== feedGeneration) return;
			if (reconnectTimer !== undefined) return;
			if (document.hidden) return;
			const delay = Math.min(
				30_000,
				1_000 * 2 ** Math.min(reconnectAttempt, 5),
			);
			reconnectAttempt += 1;
			reconnectTimer = window.setTimeout(() => {
				reconnectTimer = undefined;
				connect();
			}, delay);
		};

		connect();
	};

	const selectCoin = (symbol: string) => {
		if (symbol === coin()) return;
		// Invalidate in-flight callbacks and wipe the old price in the same batch
		// as the market change, so one frame can never show the wrong coin.
		feedGeneration += 1;
		pendingHiddenPrice = null;
		setLivePrice(null);
		setFeedLive(false);
		const market = markets().find((m) => m.symbol === symbol);
		if (market && Number(leverage()) > market.maxLeverage) {
			setLeverage(String(market.maxLeverage));
		}
		setCoin(symbol);
	};

	onSettled(() => {
		const handleVisibility = () => {
			if (document.hidden) return;
			if (pendingHiddenPrice) {
				setLivePrice(pendingHiddenPrice);
				setFeedLive(true);
				pendingHiddenPrice = null;
			}
			if (!priceWs) {
				const symbol = coin();
				const url = wsUrl();
				if (symbol && url) {
					feedGeneration += 1;
					startPriceFeed(symbol, url, feedGeneration);
				}
			}
		};
		document.addEventListener("visibilitychange", handleVisibility);

		void (async () => {
			try {
				const res = await fetch("/api/hl/markets");
				const data = (await res.json()) as MarketsResponse;
				if (disposed) return;

				if (data.error) {
					setLoadError(data.error);
					return;
				}
				setMarkets(data.markets);
				setNetwork(data.network);
				setAddress(data.address);
				setWsUrl(data.wsUrl ?? "");

				const currentCoin = coin();
				if (
					data.markets.length > 0 &&
					!data.markets.some((m) => m.symbol === currentCoin)
				) {
					selectCoin(data.markets[0].symbol);
				} else {
					const market = data.markets.find((m) => m.symbol === currentCoin);
					if (market && Number(leverage()) > market.maxLeverage) {
						setLeverage(String(market.maxLeverage));
					}
				}
			} catch (e) {
				if (!disposed) {
					setLoadError(
						e instanceof Error ? e.message : "Failed to load markets",
					);
				}
			}
		})();

		return () => {
			disposed = true;
			document.removeEventListener("visibilitychange", handleVisibility);
			closeFeed();
			if (toastTimer !== undefined) window.clearTimeout(toastTimer);
		};
	});

	// Rebuild the feed whenever the market or the server-provided endpoint
	// changes. Cleanup of the previous run closes the old socket first.
	createEffect(
		() => ({ symbol: coin(), url: wsUrl() }),
		({ symbol, url }) => {
			if (disposed) return;
			const isNewSymbol = symbol !== activeSymbol;
			const isNewUrl = url !== activeWsUrl;
			feedGeneration += 1;
			const generation = feedGeneration;

			if (isNewSymbol) {
				activeSymbol = symbol;
				pendingHiddenPrice = null;
				setLivePrice(null);
				setFeedLive(false);
			}
			activeWsUrl = url;

			if (!url || !symbol) return;
			// A benign re-run (e.g. same data re-read) must not churn the socket.
			if (
				!isNewSymbol &&
				!isNewUrl &&
				priceWs &&
				(priceWs.readyState === WebSocket.OPEN ||
					priceWs.readyState === WebSocket.CONNECTING)
			) {
				return;
			}
			startPriceFeed(symbol, url, generation);
		},
	);

	const submit = () => {
		if (submitLock) return;
		submitLock = true;

		// Capture inputs synchronously so a market switch mid-flight cannot change
		// what was submitted.
		const symbol = coin();
		const market = markets().find((m) => m.symbol === symbol) ?? null;
		const rawSize = size().trim();
		const lev = leverage();
		const side = isBuy();
		const price = displayPrice();

		// Tracked outside the async body so a thrown fetch (offline, aborted,
		// gateway HTML) can still roll the optimistic row out of "Submitting".
		let pendingId: string | null = null;

		void (async () => {
			setSubmitting(true);
			setOrderError("");
			setResult(null);
			try {
				const invalid = validateOrderInput(rawSize, market, lev, price);
				if (invalid) {
					showToast("error", invalid);
					return;
				}

				const id = `${Date.now()}-${++orderSeq}`;
				pendingId = id;
				addRecentOrder({
					id,
					coin: symbol,
					isBuy: side,
					size: rawSize,
					leverage: lev,
					status: "submitting",
					createdAt: Date.now(),
					summary: "Submitting…",
				});

				const res = await fetch("/api/hl/order", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						coin: symbol,
						isBuy: side,
						size: rawSize,
						leverage: lev,
					}),
				});
				const text = await res.text();
				let data: OrderResult = {};
				if (text) {
					try {
						data = JSON.parse(text) as OrderResult;
					} catch {
						data = {};
					}
				}

				if (!res.ok || data.error) {
					const reason =
						data.error ??
						`Order failed (HTTP ${res.status}${text ? "" : ", empty response"})`;
					updateRecentOrder(id, {
						status: "failed",
						summary: "Rejected",
						reason,
					});
					setOrderError(reason);
					showToast("error", reason);
					return;
				}

				const statuses = data.result?.response?.data?.statuses ?? [];
				const outcome = summarizeStatuses(statuses);
				setResult(data);

				if (outcome.ok) {
					updateRecentOrder(id, {
						status: "accepted",
						summary: outcome.summary,
					});
					showToast(
						"success",
						`${side ? "Buy" : "Sell"} ${rawSize} ${symbol} ${outcome.summary.toLowerCase()}`,
					);
				} else {
					const reason = outcome.reason ?? "Order rejected";
					updateRecentOrder(id, {
						status: "failed",
						summary: outcome.summary,
						reason,
					});
					setOrderError(reason);
					showToast("error", reason);
				}
			} catch (e) {
				// A dropped connection or aborted request lands here. Make it
				// obvious the order was never delivered instead of echoing
				// "Failed to fetch".
				const reason =
					e instanceof TypeError
						? "Network error — the order was not delivered. Please retry."
						: e instanceof Error && e.message
							? e.message
							: "Network error";
				if (pendingId) {
					updateRecentOrder(pendingId, {
						status: "failed",
						summary: "Network error",
						reason,
					});
				}
				setOrderError(reason);
				showToast("error", reason);
			} finally {
				submitLock = false;
				setSubmitting(false);
			}
		})();
	};

	const formatTime = (ts: number) =>
		new Date(ts).toLocaleTimeString(undefined, { hour12: false });

	return (
		<div class="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
			<Title>Trade | Hyperliquid Terminal</Title>

			<Show when={toast()}>
				{(current) => (
					<div
						role="status"
						aria-live="polite"
						class={[
							"fixed top-20 right-4 z-50 max-w-sm w-[calc(100%-2rem)] sm:w-auto sm:min-w-72 rounded-lg border px-4 py-3 shadow-2xl backdrop-blur-md",
							current().kind === "error"
								? "bg-rose-950/90 border-rose-500/50 text-rose-100"
								: "bg-emerald-950/90 border-emerald-500/50 text-emerald-100",
						]}
					>
						<div class="flex items-start gap-3">
							<p class="text-xs font-mono leading-relaxed grow break-words">
								{current().message}
							</p>
							<button
								type="button"
								class="text-[10px] uppercase tracking-widest opacity-70 hover:opacity-100"
								onClick={() => setToast(null)}
							>
								Dismiss
							</button>
						</div>
					</div>
				)}
			</Show>

			<div class="space-y-6">
				<section class="flex items-center justify-between flex-wrap gap-3">
					<div class="flex items-center gap-3">
						<div class="w-1 h-1 rounded-full bg-indigo-500" />
						<h1 class="text-xl font-semibold text-white tracking-tight">
							Hyperliquid Order Terminal
						</h1>
					</div>
					<Show when={network()}>
						<span
							class={[
								"badge-directive",
								network() === "Testnet"
									? "text-amber-300 border-amber-500/40"
									: "text-rose-300 border-rose-500/40",
							]}
						>
							{network()} · {address().slice(0, 6)}…{address().slice(-4)}
						</span>
					</Show>
				</section>

				<Show when={loadError()}>
					<div class="directive-card p-4 border-rose-500/30">
						<p class="text-rose-300 text-sm font-mono">{loadError()}</p>
						<p class="text-slate-400 text-xs mt-1">
							Set <span class="font-mono">HL_PRIVATE_KEY</span> in your{" "}
							<span class="font-mono">.env</span> file to enable trading.
						</p>
					</div>
				</Show>

				<Show when={!loadError() && markets().length === 0}>
					<div class="directive-card p-4">
						<p class="text-slate-400 text-sm">Loading markets…</p>
					</div>
				</Show>

				<Show when={!loadError() && markets().length > 0}>
					<div class="directive-card p-5 space-y-5">
						{/* Coin + Price */}
						<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
							<label class="block">
								<span class="label-mono text-slate-400">Market</span>
								<select
									class="mt-1 w-full bg-[#0b0e14] border border-white/10 rounded-lg px-3 py-2.5 text-white font-mono text-sm focus:border-indigo-500/60 outline-none"
									value={coin()}
									onChange={(e) => selectCoin(e.currentTarget.value)}
								>
									<For each={markets()}>
										{(m) => <option value={m.symbol}>{m.symbol}/USDC</option>}
									</For>
								</select>
							</label>

							<div class="block">
								<div class="flex items-center justify-between gap-2">
									<span class="label-mono text-slate-400">Last Price</span>
									<Show
										when={feedLive()}
										fallback={
											<Show when={priceText() !== "—"}>
												<span class="flex items-center gap-1.5 text-[10px] uppercase tracking-widest text-slate-400">
													<span class="inline-flex h-1.5 w-1.5 rounded-full bg-slate-500" />
													Cached · stale
												</span>
											</Show>
										}
									>
										<span class="flex items-center gap-1.5 text-[10px] uppercase tracking-widest text-emerald-400/80">
											<span class="relative flex h-1.5 w-1.5">
												<span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
												<span class="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" />
											</span>
											Live
										</span>
									</Show>
								</div>
								<div
									data-price={livePrice() ?? selectedMarket()?.mid ?? ""}
									data-feed={feedLive() ? "live" : "stale"}
									class="mt-1 w-full bg-[#0b0e14] border border-white/10 rounded-lg px-3 py-2.5 data-value text-white text-sm tabular-nums"
								>
									{priceText()}
								</div>
							</div>
						</div>

						{/* Side */}
						<div class="grid grid-cols-2 gap-3">
							<button
								type="button"
								onClick={() => setIsBuy(true)}
								class={[
									"py-3 rounded-lg font-bold uppercase tracking-widest text-sm transition-colors",
									isBuy()
										? "bg-emerald-600/30 border border-emerald-500/60 text-emerald-300 shadow-lg shadow-emerald-500/20"
										: "bg-white/5 border border-white/10 text-slate-400 hover:text-slate-200",
								]}
							>
								Buy / Long
							</button>
							<button
								type="button"
								onClick={() => setIsBuy(false)}
								class={[
									"py-3 rounded-lg font-bold uppercase tracking-widest text-sm transition-colors",
									!isBuy()
										? "bg-rose-600/30 border border-rose-500/60 text-rose-300 shadow-lg shadow-rose-500/20"
										: "bg-white/5 border border-white/10 text-slate-400 hover:text-slate-200",
								]}
							>
								Sell / Short
							</button>
						</div>

						{/* Size */}
						<label class="block">
							<span class="label-mono text-slate-400">
								Size ({coin()} units)
							</span>
							<input
								type="text"
								inputmode="decimal"
								autocomplete="off"
								placeholder="0.00"
								class="mt-1 w-full bg-[#0b0e14] border border-white/10 rounded-lg px-3 py-2.5 text-white font-mono text-sm tabular-nums outline-none focus:border-indigo-500/60"
								value={size()}
								onInput={(e) => setSize(e.currentTarget.value)}
							/>
							<Show
								when={validationError()}
								fallback={
									<p class="mt-1 text-[10px] text-slate-500">{sizeHint()}</p>
								}
							>
								<p class="mt-1 text-[11px] text-rose-300">
									{validationError()}
								</p>
							</Show>
						</label>

						{/* Leverage */}
						<label class="block">
							<div class="flex items-center justify-between">
								<span class="label-mono text-slate-400">Leverage</span>
								<span class="data-value text-indigo-300 text-sm tabular-nums">
									{leverage()}x
								</span>
							</div>
							<input
								type="range"
								min="1"
								max={selectedMarket()?.maxLeverage ?? 40}
								class="mt-2 w-full accent-indigo-500"
								value={leverage()}
								onInput={(e) => setLeverage(e.currentTarget.value)}
							/>
						</label>

						{/* Submit */}
						<button
							type="button"
							disabled={!canSubmit()}
							aria-busy={submitting() ? "true" : undefined}
							onClick={submit}
							class={[
								"w-full h-12 inline-flex items-center justify-center rounded-lg font-bold uppercase tracking-widest text-sm transition-colors",
								canSubmit()
									? isBuy()
										? "bg-linear-to-r from-emerald-600 to-emerald-700 text-white hover:opacity-90 shadow-lg shadow-emerald-500/20"
										: "bg-linear-to-r from-rose-600 to-rose-700 text-white hover:opacity-90 shadow-lg shadow-rose-500/20"
									: "bg-white/5 border border-white/10 text-slate-500 cursor-not-allowed",
							]}
						>
							{submitting()
								? "Placing order…"
								: `${isBuy() ? "Buy" : "Sell"} ${coin()} @ Market`}
						</button>

						<p class="text-[10px] text-slate-500 leading-relaxed">
							Market orders are executed as aggressive IOC limit orders (1%
							price buffer). Trading involves risk — especially on leverage.
						</p>
					</div>
				</Show>

				<Show when={orderError()}>
					<div class="directive-card p-4 border-rose-500/30">
						<p class="label-mono text-rose-400">Order rejected</p>
						<p class="text-rose-200 text-sm font-mono mt-1 wrap-break-word">
							{orderError()}
						</p>
					</div>
				</Show>

				<Show when={resultStatuses()}>
					{(statuses) => (
						<div class="directive-card p-4 border-emerald-500/30">
							<p class="label-mono text-emerald-400">Order result</p>
							<For each={statuses()}>
								{(s) => {
									if (typeof s === "string") {
										return (
											<div class="mt-2 text-sm font-mono text-slate-400">
												{s}
											</div>
										);
									}
									const filled = "filled" in s ? s.filled : null;
									const resting = "resting" in s ? s.resting : null;
									const err = "error" in s ? s.error : null;
									return (
										<div class="mt-2 text-sm font-mono text-slate-200 tabular-nums">
											<Show when={filled}>
												<span class="text-emerald-300">
													Filled {Number(filled?.totalSz)} @ {filled?.avgPx}
												</span>
											</Show>
											<Show when={resting}>
												<span class="text-amber-300">
													Resting order #{resting?.oid}
												</span>
											</Show>
											<Show when={err}>
												<span class="text-rose-300">{err}</span>
											</Show>
										</div>
									);
								}}
							</For>
						</div>
					)}
				</Show>

				{/* Session-local order journal: optimistic Submitting row, capped at 20 */}
				<Show when={recentOrders().length > 0}>
					<div class="directive-card p-4">
						<div class="flex items-center justify-between gap-3">
							<p class="label-mono text-slate-400">Recent orders (session)</p>
							<span class="text-[10px] text-slate-500 tabular-nums">
								{recentOrders().length}/{MAX_RECENT_ORDERS}
							</span>
						</div>
						<div class="mt-2 space-y-2">
							<For each={recentOrders()}>
								{(order) => (
									<div
										data-order-status={order.status}
										class="grid grid-cols-[3.25rem_1fr_auto] items-start gap-2 border-t border-white/5 pt-2 first:border-0 first:pt-0"
									>
										<span
											class={[
												"inline-flex items-center justify-center rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wider",
												order.isBuy
													? "bg-emerald-500/15 text-emerald-300"
													: "bg-rose-500/15 text-rose-300",
											]}
										>
											{order.isBuy ? "BUY" : "SELL"}
										</span>
										<div class="min-w-0">
											<div class="text-sm text-white font-mono tabular-nums">
												{order.coin} · {order.size} @ {order.leverage}x
											</div>
											<div
												class={[
													"text-[11px] font-mono tabular-nums break-words",
													order.status === "accepted"
														? "text-emerald-300"
														: order.status === "failed"
															? "text-rose-300"
															: "text-amber-300",
												]}
											>
												{order.summary}
											</div>
											<Show when={order.reason}>
												<div class="text-[11px] text-rose-300/90 font-mono break-words">
													{order.reason}
												</div>
											</Show>
										</div>
										<span class="text-[10px] text-slate-500 font-mono tabular-nums">
											{formatTime(order.createdAt)}
										</span>
									</div>
								)}
							</For>
						</div>
					</div>
				</Show>
			</div>
		</div>
	);
}
