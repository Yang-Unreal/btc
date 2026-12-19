import {
	createMemo,
	createSignal,
	createStore,
	For,
	onSettled,
	reconcile,
	Show,
} from "solid-js";
import {
	type AlertRepeatMode,
	cooldownLabel,
	normalizeCooldownSeconds,
	normalizeRepeatMode,
	parsePositivePrice,
} from "../lib/alert-trigger";
import { SUPPORTED_ASSETS } from "../lib/constants";
import { formatCryptoPrice } from "../lib/format";

interface PriceAlert {
	id: string;
	symbol: string;
	targetPrice: string;
	enabled: string;
	triggered: string;
	repeatMode?: string | null;
	cooldownSeconds?: number | string | null;
	lastTriggeredAt?: string | null;
}

interface ToastMessage {
	id: number;
	kind: "error" | "success";
	message: string;
}

/** Poll cadence while the tab is visible. */
const POLL_INTERVAL_MS = 5_000;
/** On returning to the foreground, refetch if the last sync is older than this. */
const FOREGROUND_REFRESH_MS = 1_000;
/** How long a delete button stays armed before it disarms itself. */
const CONFIRM_TIMEOUT_MS = 4_000;
/** Optimistic rows carry this prefix until the server assigns a real id. */
const PENDING_PREFIX = "pending-";

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : "network error";

/** Deterministic UTC clock label so SSR and hydration always match. */
const formatLastTriggered = (value: string | null | undefined): string => {
	if (!value) return "";
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "";
	const hh = String(date.getUTCHours()).padStart(2, "0");
	const mm = String(date.getUTCMinutes()).padStart(2, "0");
	return `last ${hh}:${mm} UTC`;
};

const COOLDOWN_CHOICES = [
	{ seconds: 60, label: "1m" },
	{ seconds: 300, label: "5m" },
	{ seconds: 900, label: "15m" },
] as const;

export default function PriceAlerts() {
	// A store (not a signal) so a poll that returns unchanged data reconciles
	// into the existing rows: `<For>` then keeps every row's DOM and focus.
	const [state, setState] = createStore<{ alerts: PriceAlert[] }>({
		alerts: [],
	});

	const [newPrice, setNewPrice] = createSignal("");
	const [selectedSymbol, setSelectedSymbol] = createSignal("BTC");
	const [loading, setLoading] = createSignal(false);
	const [selectedIds, setSelectedIds] = createSignal<Set<string>>(new Set());
	const [showAssetDropdown, setShowAssetDropdown] = createSignal(false);
	const [assetSearchQuery, setAssetSearchQuery] = createSignal("");
	const [favoriteAssets, setFavoriteAssets] = createSignal<string[]>([]);
	const [toast, setToast] = createSignal<ToastMessage | null>(null);
	const [confirmId, setConfirmId] = createSignal<string | null>(null);
	const [confirmBatch, setConfirmBatch] = createSignal(false);
	const [newRepeatMode, setNewRepeatMode] =
		createSignal<AlertRepeatMode>("once");
	const [newCooldown, setNewCooldown] = createSignal(60);
	// Inline edit state lives in independent local signals so the 5s poll can
	// reconcile the store without touching the draft or stealing focus.
	const [editingId, setEditingId] = createSignal<string | null>(null);
	const [draftPrice, setDraftPrice] = createSignal("");
	const [draftMode, setDraftMode] = createSignal<AlertRepeatMode>("once");
	const [draftCooldown, setDraftCooldown] = createSignal(60);
	const [draftError, setDraftError] = createSignal<string | null>(null);

	// --- asset dropdown, computed once per query change instead of per row ---
	const assetQuery = createMemo(() => assetSearchQuery().trim().toLowerCase());
	const visibleAssets = createMemo(() => {
		const query = assetQuery();
		if (!query) return SUPPORTED_ASSETS;
		return SUPPORTED_ASSETS.filter(
			(asset) =>
				asset.symbol.toLowerCase().includes(query) ||
				asset.name.toLowerCase().includes(query),
		);
	});
	const favoriteRows = createMemo(() => {
		const favorites = new Set(favoriteAssets());
		return visibleAssets().filter((asset) => favorites.has(asset.symbol));
	});
	const showFavorites = createMemo(
		() => !assetQuery() && favoriteRows().length > 0,
	);
	const noMatches = createMemo(
		() => assetQuery() !== "" && visibleAssets().length === 0,
	);

	// --- request bookkeeping (race guards) ---
	// `epoch` bumps on every local mutation: a poll whose request started before
	// the mutation is stale even if it lands after it, and must not overwrite the
	// optimistic row. `busy` keeps polls from landing while a mutation is in
	// flight; the mutation itself re-syncs once it is the last one out.
	let epoch = 0;
	let fetchSeq = 0;
	let busy = 0;
	let lastSyncedAt = 0;
	let tempSeq = 0;
	let toastSeq = 0;
	let toastTimer: number | undefined;
	let confirmTimer: number | undefined;

	const showToast = (kind: ToastMessage["kind"], message: string) => {
		const id = ++toastSeq;
		setToast({ id, kind, message });
		if (toastTimer !== undefined) window.clearTimeout(toastTimer);
		toastTimer = window.setTimeout(() => {
			toastTimer = undefined;
			setToast((current) => (current && current.id === id ? null : current));
		}, 6_000);
	};

	const fetchAlerts = async () => {
		const seq = ++fetchSeq;
		const epochAtStart = epoch;
		try {
			const res = await fetch("/api/alerts");
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as PriceAlert[];
			if (!Array.isArray(data)) throw new Error("Unexpected payload");
			if (seq !== fetchSeq) return; // a newer request owns the list
			if (epochAtStart !== epoch) return; // user changed rows meanwhile
			if (busy > 0) return; // optimistic state is still being written
			setState((store) => {
				reconcile(data, "id")(store.alerts);
			});
			// Drop selections whose rows no longer exist (deleted elsewhere).
			setSelectedIds((previous) => {
				if (previous.size === 0) return previous;
				const alive = new Set(data.map((alert) => alert.id));
				let changed = false;
				const next = new Set<string>();
				for (const id of previous) {
					if (alive.has(id)) next.add(id);
					else changed = true;
				}
				return changed ? next : previous;
			});
			lastSyncedAt = Date.now();
		} catch (error) {
			if (seq === fetchSeq) {
				console.error("Failed to fetch alerts", error);
			}
		}
	};

	/** Apply â†’ request â†’ (re-sync | roll back + toast), with the race guards set. */
	const runMutation = async (options: {
		apply: () => void;
		rollback: () => void;
		request: () => Promise<Response>;
		failure: string;
	}) => {
		epoch += 1;
		busy += 1;
		options.apply();
		try {
			const res = await options.request();
			if (!res.ok) {
				const body = (await res.json().catch(() => null)) as {
					error?: string;
				} | null;
				throw new Error(body?.error ?? `HTTP ${res.status}`);
			}
		} catch (error) {
			busy -= 1;
			options.rollback();
			showToast("error", `${options.failure}: ${messageOf(error)}`);
			return;
		}
		busy -= 1;
		// Re-sync once nothing else is pending: this replaces optimistic rows
		// with the authoritative ones (and is the last word after a toggle).
		if (busy === 0) await fetchAlerts();
	};

	const loadFavorites = async () => {
		try {
			const res = await fetch("/api/favorites");
			if (res.ok) {
				const data = await res.json();
				if (Array.isArray(data.favorites)) {
					setFavoriteAssets(data.favorites);
				}
			}
		} catch (e) {
			console.error("Failed to load favorites:", e);
		}
	};

	const toggleFavorite = async (symbol: string) => {
		const current = favoriteAssets();
		const next = current.includes(symbol)
			? current.filter((s) => s !== symbol)
			: [...current, symbol];
		setFavoriteAssets(next);
		try {
			await fetch("/api/favorites", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ symbols: next }),
			});
		} catch (e) {
			console.error("Failed to save favorite:", e);
		}
	};

	onSettled(() => {
		void fetchAlerts();
		void loadFavorites();

		// Triggers are detected and persisted by the server monitor (which also
		// sends Telegram). Poll so the UI reflects them without a racing
		// client-side trigger that could suppress the notification. Hidden tabs
		// stop polling entirely; coming back refreshes immediately when the last
		// sync is stale.
		let pollTimer: number | undefined;
		const startPolling = () => {
			stopPolling();
			pollTimer = window.setInterval(() => {
				void fetchAlerts();
			}, POLL_INTERVAL_MS);
		};
		const stopPolling = () => {
			if (pollTimer !== undefined) {
				window.clearInterval(pollTimer);
				pollTimer = undefined;
			}
		};
		const onVisibilityChange = () => {
			if (document.hidden) {
				stopPolling();
				return;
			}
			if (Date.now() - lastSyncedAt >= FOREGROUND_REFRESH_MS) {
				void fetchAlerts();
			}
			startPolling();
		};

		// A tab that mounts in the background has nothing to poll for yet; the
		// listener below starts the timer the moment it becomes visible.
		if (!document.hidden) startPolling();
		document.addEventListener("visibilitychange", onVisibilityChange);

		return () => {
			stopPolling();
			document.removeEventListener("visibilitychange", onVisibilityChange);
			if (toastTimer !== undefined) window.clearTimeout(toastTimer);
			if (confirmTimer !== undefined) window.clearTimeout(confirmTimer);
		};
	});

	const addAlert = async (e: Event) => {
		e.preventDefault();
		const priceText = newPrice().trim();
		if (!priceText || loading()) return;
		if (parsePositivePrice(priceText) === null) {
			showToast("error", "Enter a positive target price");
			return;
		}
		const symbol = selectedSymbol();
		const repeatMode = normalizeRepeatMode(newRepeatMode());
		const cooldownSeconds = normalizeCooldownSeconds(newCooldown());
		const tempId = `${PENDING_PREFIX}${++tempSeq}`;
		setNewPrice("");
		setLoading(true);
		try {
			await runMutation({
				apply: () =>
					setState((store) => {
						store.alerts.push({
							id: tempId,
							symbol,
							targetPrice: priceText,
							enabled: "true",
							triggered: "false",
							repeatMode,
							cooldownSeconds,
							lastTriggeredAt: null,
						});
					}),
				rollback: () => {
					setState((store) => {
						const index = store.alerts.findIndex(
							(alert) => alert.id === tempId,
						);
						if (index >= 0) store.alerts.splice(index, 1);
					});
					setNewPrice(priceText);
				},
				request: () =>
					fetch("/api/alerts", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							targetPrice: priceText,
							symbol,
							repeatMode,
							cooldownSeconds,
						}),
					}),
				failure: "Could not add alert",
			});
		} finally {
			setLoading(false);
		}
	};

	const toggleAlert = (id: string, currentlyEnabled: boolean) => {
		const row = state.alerts.find((alert) => alert.id === id);
		if (!row) return;
		const previousTriggered = row.triggered;
		const next = !currentlyEnabled;
		void runMutation({
			apply: () =>
				setState((store) => {
					const target = store.alerts.find((alert) => alert.id === id);
					if (!target) return;
					target.enabled = next ? "true" : "false";
					// Re-enabling re-arms the alert, matching the server rule.
					if (next) target.triggered = "false";
				}),
			rollback: () =>
				setState((store) => {
					const target = store.alerts.find((alert) => alert.id === id);
					if (!target) return;
					target.enabled = currentlyEnabled ? "true" : "false";
					target.triggered = previousTriggered;
				}),
			request: () =>
				fetch("/api/alerts", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ type: "TOGGLE", id, enabled: next }),
				}),
			failure: "Could not update alert",
		});
	};

	const removeAlerts = async (ids: string[]) => {
		const idSet = new Set(ids);
		// Snapshot rows + positions so a failed delete can put them back in place.
		const removed = ids
			.map((id) => {
				const index = state.alerts.findIndex((alert) => alert.id === id);
				return index >= 0 ? { index, row: { ...state.alerts[index] } } : null;
			})
			.filter(
				(entry): entry is { index: number; row: PriceAlert } => entry !== null,
			)
			.sort((a, b) => a.index - b.index);
		if (removed.length === 0) return;

		setSelectedIds((previous) => {
			const next = new Set(previous);
			for (const id of ids) next.delete(id);
			return next;
		});

		await runMutation({
			apply: () =>
				setState((store) => {
					for (let i = store.alerts.length - 1; i >= 0; i -= 1) {
						if (idSet.has(store.alerts[i].id)) store.alerts.splice(i, 1);
					}
				}),
			rollback: () =>
				setState((store) => {
					for (const { index, row } of removed) {
						if (store.alerts.some((alert) => alert.id === row.id)) continue;
						store.alerts.splice(Math.min(index, store.alerts.length), 0, row);
					}
				}),
			request: () =>
				fetch("/api/alerts", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(
						ids.length === 1
							? { type: "DELETE", id: ids[0] }
							: { type: "DELETE_BATCH", ids },
					),
				}),
			failure:
				ids.length === 1
					? "Could not delete alert"
					: `Could not delete ${ids.length} alerts`,
		});
	};

	const armConfirm = (clear: () => void) => {
		if (confirmTimer !== undefined) window.clearTimeout(confirmTimer);
		confirmTimer = window.setTimeout(() => {
			confirmTimer = undefined;
			clear();
		}, CONFIRM_TIMEOUT_MS);
	};

	const disarmConfirm = () => {
		if (confirmTimer !== undefined) {
			window.clearTimeout(confirmTimer);
			confirmTimer = undefined;
		}
	};

	// `setConfirmId` only schedules the DOM swap (writes are batched into the
	// next microtask), so focus has to be moved one microtask later, once the
	// armed buttons exist. Destructive actions never take focus on their own.
	const focusInRow = (id: string, selector: string) => {
		queueMicrotask(() => {
			const row = Array.from(
				document.querySelectorAll<HTMLElement>("[data-alert-id]"),
			).find((element) => element.dataset.alertId === id);
			row?.querySelector<HTMLElement>(selector)?.focus();
		});
	};

	const focusEditPrice = (id: string) => {
		queueMicrotask(() => {
			const row = Array.from(
				document.querySelectorAll<HTMLElement>("[data-alert-id]"),
			).find((element) => element.dataset.alertId === id);
			const input = row?.querySelector<HTMLInputElement>("[data-edit-price]");
			input?.focus();
			input?.select();
		});
	};

	const beginEdit = (alert: PriceAlert) => {
		setEditingId(alert.id);
		setDraftPrice(String(alert.targetPrice));
		setDraftMode(normalizeRepeatMode(alert.repeatMode));
		setDraftCooldown(normalizeCooldownSeconds(alert.cooldownSeconds));
		setDraftError(null);
		focusEditPrice(alert.id);
	};

	const cancelEdit = (id: string) => {
		setEditingId(null);
		setDraftError(null);
		focusInRow(id, "[data-edit-alert]");
	};

	const saveEdit = (alert: PriceAlert) => {
		const parsedPrice = parsePositivePrice(draftPrice());
		if (parsedPrice === null) {
			setDraftError("Enter a positive target price");
			return;
		}
		const mode = draftMode();
		const currentPrice = Number(alert.targetPrice);
		const currentMode = normalizeRepeatMode(alert.repeatMode);
		const currentCooldown = normalizeCooldownSeconds(alert.cooldownSeconds);
		const nextCooldown =
			mode === "repeat"
				? normalizeCooldownSeconds(draftCooldown())
				: currentCooldown;
		const priceChanged = parsedPrice !== currentPrice;
		const modeChanged = mode !== currentMode;
		const cooldownChanged =
			mode === "repeat" && nextCooldown !== currentCooldown;
		const id = alert.id;

		if (!priceChanged && !modeChanged && !cooldownChanged) {
			setEditingId(null);
			setDraftError(null);
			focusInRow(id, "[data-edit-alert]");
			return;
		}

		const previous = {
			targetPrice: alert.targetPrice,
			repeatMode: alert.repeatMode,
			cooldownSeconds: alert.cooldownSeconds,
			triggered: alert.triggered,
			lastTriggeredAt: alert.lastTriggeredAt,
		};
		const resetTrigger = priceChanged || mode === "once";

		// Leave edit mode immediately: the row flips optimistically and Save is
		// not blocked by the network round trip.
		setEditingId(null);
		setDraftError(null);
		focusInRow(id, "[data-edit-alert]");

		void runMutation({
			apply: () =>
				setState((store) => {
					const target = store.alerts.find((row) => row.id === id);
					if (!target) return;
					target.targetPrice = String(parsedPrice);
					target.repeatMode = mode;
					target.cooldownSeconds = nextCooldown;
					if (resetTrigger) {
						target.triggered = "false";
						target.lastTriggeredAt = null;
					}
				}),
			rollback: () =>
				setState((store) => {
					const target = store.alerts.find((row) => row.id === id);
					if (!target) return;
					target.targetPrice = previous.targetPrice;
					target.repeatMode = previous.repeatMode;
					target.cooldownSeconds = previous.cooldownSeconds;
					target.triggered = previous.triggered;
					target.lastTriggeredAt = previous.lastTriggeredAt;
				}),
			request: () =>
				fetch("/api/alerts", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						id,
						targetPrice: parsedPrice,
						repeatMode: mode,
						cooldownSeconds: nextCooldown,
					}),
				}),
			failure: "Could not update alert",
		});
	};

	/** First click arms the row (no blocking dialog), second click deletes. */
	const requestDelete = (id: string) => {
		if (confirmId() === id) {
			disarmConfirm();
			setConfirmId(null);
			void removeAlerts([id]);
			return;
		}
		setConfirmId(id);
		armConfirm(() => setConfirmId(null));
		focusInRow(id, "[data-confirm-cancel]");
	};

	const cancelDelete = () => {
		const id = confirmId();
		disarmConfirm();
		setConfirmId(null);
		if (id !== null) focusInRow(id, "[data-delete-trigger]");
	};

	const requestDeleteSelected = () => {
		const ids = Array.from(selectedIds());
		if (ids.length === 0) return;
		if (!confirmBatch()) {
			setConfirmBatch(true);
			armConfirm(() => setConfirmBatch(false));
			return;
		}
		disarmConfirm();
		setConfirmBatch(false);
		void removeAlerts(ids);
	};

	const toggleSelect = (id: string) => {
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const toggleSelectAll = () => {
		const allIds = state.alerts.map((a) => a.id);
		const current = selectedIds();
		if (current.size === allIds.length && allIds.length > 0) {
			setSelectedIds(new Set<string>());
		} else {
			setSelectedIds(new Set(allIds));
		}
	};

	return (
		<div class="bg-zinc-900/50 backdrop-blur-xl border border-white/5 rounded-3xl p-6 shadow-xl space-y-6">
			<Show when={toast()}>
				{(current) => (
					<div
						role={current().kind === "error" ? "alert" : "status"}
						aria-live={current().kind === "error" ? "assertive" : "polite"}
						class={[
							"fixed top-20 right-4 z-50 max-w-sm w-[calc(100%-2rem)] sm:w-auto sm:min-w-72 rounded-lg border px-4 py-3 shadow-2xl backdrop-blur-md",
							current().kind === "error"
								? "bg-rose-950/90 border-rose-500/50 text-rose-100"
								: "bg-emerald-950/90 border-emerald-500/50 text-emerald-100",
						]}
					>
						<div class="flex items-start gap-3">
							<p class="text-xs font-mono leading-relaxed grow wrap-break-word">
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

			<div class="flex items-center justify-between">
				<h3 class="text-lg font-bold text-white flex items-center gap-2">
					<span class="text-indigo-400">ðŸ””</span> Price Alerts
				</h3>
				<div class="flex items-center gap-3">
					<Show when={state.alerts.length > 0}>
						<label class="flex items-center gap-2 text-xs text-slate-400 cursor-pointer select-none">
							<input
								type="checkbox"
								checked={selectedIds().size === state.alerts.length}
								onChange={toggleSelectAll}
								class="w-3.5 h-3.5 rounded border-white/20 bg-black/40 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0 cursor-pointer"
							/>
							<span>Select All</span>
						</label>
					</Show>
					<Show when={selectedIds().size > 0}>
						<button
							type="button"
							onClick={requestDeleteSelected}
							class={[
								"text-white text-xs font-bold px-4 py-2 rounded-xl transition-[background-color,transform] active:scale-95",
								confirmBatch()
									? "bg-rose-500 ring-2 ring-rose-300/40"
									: "bg-rose-600 hover:bg-rose-500",
							]}
						>
							{confirmBatch()
								? `Confirm delete (${selectedIds().size})`
								: `Delete (${selectedIds().size})`}
						</button>
					</Show>
				</div>
			</div>

			{/* Quick Add Form */}
			<form
				onSubmit={(e) => {
					void addAlert(e);
				}}
				class="flex flex-wrap gap-2"
			>
				<div class="relative shrink-0">
					<button
						type="button"
						class="bg-black/40 border border-white/10 rounded-xl pl-3 pr-8 py-3 text-white text-xs font-bold focus:outline-none focus:border-indigo-500 transition-colors appearance-none cursor-pointer flex items-center gap-2 min-w-[110px]"
						onClick={() => {
							setShowAssetDropdown(!showAssetDropdown());
							setAssetSearchQuery("");
						}}
					>
						<span>{selectedSymbol()}/USDC</span>
					</button>
					<span class="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 text-xs pointer-events-none">
						â–¼
					</span>
					<Show when={showAssetDropdown()}>
						<div class="absolute top-full left-0 mt-1 z-50 bg-slate-800 border border-white/10 shadow-2xl rounded-xl py-1 min-w-[200px]">
							<div class="px-2 py-2">
								<input
									type="text"
									placeholder="Search assets..."
									value={assetSearchQuery()}
									onInput={(e) => setAssetSearchQuery(e.currentTarget.value)}
									class="w-full bg-black/40 border border-white/10 rounded-lg px-3 py-2 text-white text-xs focus:outline-none focus:border-indigo-500 transition-colors"
								/>
							</div>
							<Show when={showFavorites()}>
								<div class="px-2 py-1 border-b border-white/5">
									<span class="text-[10px] font-bold text-amber-400 uppercase tracking-wider">
										Favorites
									</span>
								</div>
								<div class="max-h-32 overflow-y-auto no-scrollbar">
									<For each={favoriteRows()}>
										{(asset) => (
											<div
												class={[
													"w-full flex items-center gap-2 px-3 py-2 text-xs cursor-pointer transition-colors",
													selectedSymbol() === asset.symbol
														? "bg-indigo-500/20 text-indigo-300"
														: "text-slate-300 hover:bg-white/5",
												]}
												onClick={() => {
													setSelectedSymbol(asset.symbol);
													setShowAssetDropdown(false);
													setAssetSearchQuery("");
												}}
											>
												<span class="font-bold">{asset.symbol}</span>
												<span class="text-slate-500">{asset.name}</span>
												<button
													type="button"
													onClick={(e) => {
														e.stopPropagation();
														void toggleFavorite(asset.symbol);
													}}
													class="ml-auto p-0.5 hover:bg-white/10 rounded transition-colors"
												>
													<svg
														class="w-3.5 h-3.5 text-amber-400"
														fill="currentColor"
														viewBox="0 0 20 20"
													>
														<path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
													</svg>
												</button>
											</div>
										)}
									</For>
								</div>
							</Show>
							<div class="max-h-48 overflow-y-auto no-scrollbar">
								<For each={visibleAssets()}>
									{(asset) => (
										<div
											class={[
												"w-full flex items-center gap-2 px-3 py-2 text-xs cursor-pointer transition-colors",
												selectedSymbol() === asset.symbol
													? "bg-indigo-500/20 text-indigo-300"
													: "text-slate-300 hover:bg-white/5",
											]}
											onClick={() => {
												setSelectedSymbol(asset.symbol);
												setShowAssetDropdown(false);
												setAssetSearchQuery("");
											}}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ") {
													setSelectedSymbol(asset.symbol);
													setShowAssetDropdown(false);
													setAssetSearchQuery("");
												}
											}}
											role="option"
											tabindex={0}
										>
											<span class="font-bold">{asset.symbol}</span>
											<span class="text-slate-500">{asset.name}</span>
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													void toggleFavorite(asset.symbol);
												}}
												class="ml-auto p-0.5 hover:bg-white/10 rounded transition-colors"
											>
												<svg
													class={[
														"w-3.5 h-3.5",
														favoriteAssets().includes(asset.symbol)
															? "text-amber-400"
															: "text-slate-600 hover:text-slate-400",
													]}
													fill="currentColor"
													viewBox="0 0 20 20"
												>
													<path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
												</svg>
											</button>
										</div>
									)}
								</For>
								<Show when={noMatches()}>
									<div class="px-3 py-2 text-xs text-slate-500">
										No assets found
									</div>
								</Show>
							</div>
						</div>
					</Show>
				</div>
				<div class="relative flex-1 min-w-[150px]">
					<span class="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 font-mono">
						$
					</span>
					<input
						type="number"
						step="any"
						inputmode="decimal"
						placeholder="Enter target price..."
						aria-label="New alert target price"
						value={newPrice()}
						onInput={(e) => setNewPrice(e.currentTarget.value)}
						class="w-full bg-black/40 border border-white/10 rounded-xl pl-8 pr-4 py-3 text-white focus:outline-none focus:border-indigo-500 transition-colors font-mono tabular-nums"
					/>
				</div>
				<div class="flex items-center gap-1.5 shrink-0">
					<div
						role="group"
						aria-label="New alert repeat mode"
						class="inline-flex items-center rounded-xl bg-black/40 border border-white/10 p-0.5"
					>
						<button
							type="button"
							aria-pressed={newRepeatMode() === "once" ? "true" : "false"}
							onClick={() => setNewRepeatMode("once")}
							class={[
								"px-2.5 py-2 rounded-lg text-[10px] font-black uppercase tracking-wider transition-colors",
								newRepeatMode() === "once"
									? "bg-indigo-600 text-white"
									: "text-slate-400 hover:text-slate-200",
							]}
						>
							Once
						</button>
						<button
							type="button"
							aria-pressed={newRepeatMode() === "repeat" ? "true" : "false"}
							onClick={() => setNewRepeatMode("repeat")}
							class={[
								"px-2.5 py-2 rounded-lg text-[10px] font-black uppercase tracking-wider transition-colors",
								newRepeatMode() === "repeat"
									? "bg-indigo-600 text-white"
									: "text-slate-400 hover:text-slate-200",
							]}
						>
							Repeat
						</button>
					</div>
					<Show when={newRepeatMode() === "repeat"}>
						<select
							aria-label="Repeat cooldown"
							value={String(newCooldown())}
							onChange={(e) => setNewCooldown(Number(e.currentTarget.value))}
							class="bg-black/40 border border-white/10 rounded-xl px-2 py-3 text-white text-[10px] font-bold focus:outline-none focus:border-indigo-500 cursor-pointer"
						>
							<For each={COOLDOWN_CHOICES}>
								{(choice) => (
									<option value={String(choice.seconds)}>{choice.label}</option>
								)}
							</For>
						</select>
					</Show>
				</div>
				<button
					type="submit"
					disabled={loading()}
					class="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold px-6 rounded-xl transition-[background-color,transform] active:scale-95"
				>
					Add
				</button>
			</form>

			{/* Alerts List */}
			<div class="space-y-3">
				<For each={state.alerts}>
					{(alert) => {
						// Row fields are read through accessors: the store row is kept
						// across polls, so a plain const would freeze the first value.
						const isEnabled = () => alert.enabled === "true";
						const isTriggered = () => alert.triggered === "true";
						const isSelected = () => selectedIds().has(alert.id);
						const isPendingRow = () => alert.id.startsWith(PENDING_PREFIX);
						const isArmed = () => confirmId() === alert.id;
						const mode = () => normalizeRepeatMode(alert.repeatMode);
						const cooldown = () =>
							normalizeCooldownSeconds(alert.cooldownSeconds);
						const isEditing = () => editingId() === alert.id;

						return (
							<div
								data-alert-id={alert.id}
								data-alert-mode={mode()}
								data-alert-editing={isEditing() ? "true" : "false"}
								class={[
									"flex flex-wrap items-center justify-between gap-3 p-4 rounded-2xl border transition-colors",
									isSelected()
										? "bg-indigo-500/10 border-indigo-500/30"
										: isEnabled()
											? "bg-white/5 border-white/10"
											: "bg-black/20 border-white/5 opacity-60",
									isPendingRow() ? "animate-pulse" : "",
									isEditing() ? "ring-1 ring-indigo-500/40" : "",
								]}
							>
								<Show
									when={isEditing()}
									fallback={
										<>
											<div class="flex items-center gap-3 min-w-0 flex-1">
												<input
													type="checkbox"
													checked={isSelected()}
													onChange={() => toggleSelect(alert.id)}
													class="w-4 h-4 rounded border-white/20 bg-black/40 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0 cursor-pointer shrink-0"
												/>
												<div
													class={[
														"w-2 h-2 rounded-full shrink-0",
														isEnabled()
															? isTriggered()
																? "bg-amber-400"
																: "bg-emerald-400"
															: "bg-slate-600",
													]}
												/>
												<div class="min-w-0">
													<div class="text-white font-bold font-mono tabular-nums break-words">
														{alert.symbol}/USDC:{" "}
														{formatCryptoPrice(
															Number(alert.targetPrice),
															"USD",
														)}
													</div>
													<div class="mt-0.5 flex flex-wrap items-center gap-1.5">
														<span class="text-[10px] text-slate-500 uppercase font-bold tracking-wider">
															{isTriggered() ? "Triggered" : "Active"}
														</span>
														<span
															class={[
																"px-1.5 py-[1px] rounded-md text-[9px] font-black uppercase tracking-wider border",
																mode() === "repeat"
																	? "text-indigo-300 bg-indigo-500/10 border-indigo-500/20"
																	: "text-slate-400 bg-white/5 border-white/10",
															]}
														>
															{mode() === "repeat" ? "Repeat" : "Once"}
														</span>
														<Show when={mode() === "repeat"}>
															<span
																data-alert-cooldown={String(cooldown())}
																class="text-[9px] font-mono uppercase tracking-wider text-slate-500"
															>
																{cooldownLabel(cooldown())}
															</span>
															<Show when={alert.lastTriggeredAt}>
																<span
																	data-alert-last-triggered
																	class="text-[9px] font-mono text-slate-600"
																>
																	{formatLastTriggered(alert.lastTriggeredAt)}
																</span>
															</Show>
														</Show>
													</div>
												</div>
											</div>

											<div class="flex items-center gap-1.5 shrink-0">
												<button
													type="button"
													disabled={isPendingRow()}
													onClick={() => toggleAlert(alert.id, isEnabled())}
													class={[
														"px-3 py-1.5 rounded-lg text-xs font-black transition-colors disabled:opacity-40",
														isEnabled()
															? "bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30"
															: "bg-zinc-800 text-slate-500 hover:bg-zinc-700",
													]}
												>
													{isEnabled() ? "ON" : "OFF"}
												</button>
												<button
													type="button"
													data-edit-alert
													disabled={isPendingRow()}
													aria-label="Edit alert"
													onClick={() => beginEdit(alert)}
													class="p-2 text-slate-500 hover:text-indigo-300 transition-colors disabled:opacity-40"
												>
													<svg
														class="w-4 h-4"
														fill="none"
														stroke="currentColor"
														viewBox="0 0 24 24"
													>
														<title>Edit alert</title>
														<path
															stroke-linecap="round"
															stroke-linejoin="round"
															stroke-width="2"
															d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
														/>
													</svg>
												</button>
												<Show
													when={isArmed()}
													fallback={
														<button
															type="button"
															data-delete-trigger
															disabled={isPendingRow()}
															aria-label={`Delete ${alert.symbol} alert at ${formatCryptoPrice(Number(alert.targetPrice), "USD")}`}
															onClick={() => requestDelete(alert.id)}
															class="p-2 text-slate-500 hover:text-rose-400 transition-colors disabled:opacity-40"
														>
															<svg
																class="w-4 h-4"
																fill="none"
																stroke="currentColor"
																viewBox="0 0 24 24"
															>
																<title>Delete alert</title>
																<path
																	stroke-linecap="round"
																	stroke-linejoin="round"
																	stroke-width="2"
																	d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
																/>
															</svg>
														</button>
													}
												>
													<div
														role="group"
														aria-label="Confirm delete"
														class="flex items-center gap-1"
														onKeyDown={(e) => {
															if (e.key === "Escape") {
																e.preventDefault();
																e.stopPropagation();
																cancelDelete();
															}
														}}
													>
														<button
															type="button"
															onClick={() => requestDelete(alert.id)}
															class="px-2.5 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider bg-rose-600 text-white hover:bg-rose-500 transition-colors"
														>
															Delete
														</button>
														<button
															type="button"
															data-confirm-cancel
															onClick={cancelDelete}
															class="px-2 py-1.5 text-[10px] font-bold text-slate-400 hover:text-slate-200 transition-colors"
														>
															Cancel
														</button>
													</div>
												</Show>
											</div>
										</>
									}
								>
									<div
										role="group"
										aria-label="Edit alert"
										class="flex flex-1 flex-wrap items-center gap-2 min-w-0"
										onKeyDown={(e) => {
											if (e.key === "Escape") {
												e.preventDefault();
												e.stopPropagation();
												cancelEdit(alert.id);
											}
										}}
									>
										<input
											type="number"
											step="any"
											inputmode="decimal"
											data-edit-price
											aria-label="New target price"
											aria-invalid={draftError() ? "true" : undefined}
											value={draftPrice()}
											onInput={(e) => {
												setDraftPrice(e.currentTarget.value);
												if (draftError()) setDraftError(null);
											}}
											onKeyDown={(e) => {
												if (e.key === "Enter") {
													e.preventDefault();
													saveEdit(alert);
												}
											}}
											class={[
												"w-32 sm:w-44 bg-black/40 border rounded-lg px-3 py-2 text-white text-xs font-mono tabular-nums focus:outline-none transition-colors",
												draftError()
													? "border-rose-500"
													: "border-white/10 focus:border-indigo-500",
											]}
										/>
										<div
											role="group"
											aria-label="Repeat mode"
											class="inline-flex items-center rounded-lg bg-black/40 border border-white/10 p-0.5"
										>
											<button
												type="button"
												aria-pressed={draftMode() === "once" ? "true" : "false"}
												onClick={() => setDraftMode("once")}
												class={[
													"px-2.5 py-1.5 rounded-md text-[10px] font-black uppercase tracking-wider transition-colors",
													draftMode() === "once"
														? "bg-indigo-600 text-white"
														: "text-slate-400 hover:text-slate-200",
												]}
											>
												Once
											</button>
											<button
												type="button"
												aria-pressed={
													draftMode() === "repeat" ? "true" : "false"
												}
												onClick={() => setDraftMode("repeat")}
												class={[
													"px-2.5 py-1.5 rounded-md text-[10px] font-black uppercase tracking-wider transition-colors",
													draftMode() === "repeat"
														? "bg-indigo-600 text-white"
														: "text-slate-400 hover:text-slate-200",
												]}
											>
												Repeat
											</button>
										</div>
										<Show when={draftMode() === "repeat"}>
											<select
												aria-label="Repeat cooldown"
												value={String(draftCooldown())}
												onChange={(e) =>
													setDraftCooldown(Number(e.currentTarget.value))
												}
												class="bg-black/40 border border-white/10 rounded-lg px-2 py-2 text-white text-[10px] font-bold focus:outline-none focus:border-indigo-500 cursor-pointer"
											>
												<For each={COOLDOWN_CHOICES}>
													{(choice) => (
														<option value={String(choice.seconds)}>
															{choice.label}
														</option>
													)}
												</For>
											</select>
										</Show>
										<button
											type="button"
											onClick={() => saveEdit(alert)}
											class="px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider bg-indigo-600 text-white hover:bg-indigo-500 transition-colors"
										>
											Save
										</button>
										<button
											type="button"
											onClick={() => cancelEdit(alert.id)}
											class="px-2 py-1.5 text-[10px] font-bold text-slate-400 hover:text-slate-200 transition-colors"
										>
											Cancel
										</button>
									</div>
									<Show when={draftError()}>
										<p
											role="alert"
											class="w-full text-[10px] text-rose-400 font-mono"
										>
											{draftError()}
										</p>
									</Show>
								</Show>
							</div>
						);
					}}
				</For>

				<Show when={state.alerts.length === 0}>
					<div class="text-center py-10 border border-dashed border-white/10 rounded-2xl text-slate-600 text-sm">
						No price alerts set
					</div>
				</Show>
			</div>
		</div>
	);
}
