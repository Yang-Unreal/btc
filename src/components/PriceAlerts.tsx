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
import {
  getSettings,
  primeSettings,
  readSettingsSnapshot,
} from "../lib/settings-client";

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

const POLL_INTERVAL_MS = 5_000;
const FOREGROUND_REFRESH_MS = 1_000;
const CONFIRM_TIMEOUT_MS = 4_000;
const PENDING_PREFIX = "pending-";

const STAR_PATH =
  "M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z";

const SUPPORTED_ASSET_MAP = new Map(
  SUPPORTED_ASSETS.map((asset) => [asset.symbol, asset]),
);

const sanitizeFavoriteAssets = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const symbols: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      seen.has(item) ||
      !SUPPORTED_ASSET_MAP.has(item)
    ) {
      continue;
    }
    seen.add(item);
    symbols.push(item);
  }
  return symbols;
};

const writeFavoriteAssetsLocal = (symbols: string[]) => {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("btc_favorite_assets", JSON.stringify(symbols));
    }
  } catch {
    // ignore
  }
};

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : "network error";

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
  const [state, setState] = createStore<{ alerts: PriceAlert[] }>({
    alerts: [],
  });

  const [newPrice, setNewPrice] = createSignal("");
  const [selectedSymbol, setSelectedSymbol] = createSignal("BTC");
  const [loading, setLoading] = createSignal(false);
  const [selectedIds, setSelectedIds] = createSignal<Set<string>>(new Set());
  const [showAssetDropdown, setShowAssetDropdown] = createSignal(false);
  const [assetSearchQuery, setAssetSearchQuery] = createSignal("");
  // Initialized empty so SSR and hydration always match; populated in onSettled.
  const [favoriteAssets, setFavoriteAssets] = createSignal<string[]>([]);
  const [toast, setToast] = createSignal<ToastMessage | null>(null);
  const [confirmId, setConfirmId] = createSignal<string | null>(null);
  const [confirmBatch, setConfirmBatch] = createSignal(false);
  const [newRepeatMode, setNewRepeatMode] =
    createSignal<AlertRepeatMode>("once");
  const [newCooldown, setNewCooldown] = createSignal(60);
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [draftPrice, setDraftPrice] = createSignal("");
  const [draftMode, setDraftMode] = createSignal<AlertRepeatMode>("once");
  const [draftCooldown, setDraftCooldown] = createSignal(60);
  const [draftError, setDraftError] = createSignal<string | null>(null);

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
  // Preserve the user's exact custom order from BTCChart's favoriteAssets list.
  const favoriteRows = createMemo(() => {
    const rows: (typeof SUPPORTED_ASSETS)[number][] = [];
    for (const symbol of favoriteAssets()) {
      const asset = SUPPORTED_ASSET_MAP.get(symbol);
      if (asset) rows.push(asset);
    }
    return rows;
  });
  const showFavorites = createMemo(
    () => !assetQuery() && favoriteRows().length > 0,
  );
  const noMatches = createMemo(
    () => assetQuery() !== "" && visibleAssets().length === 0,
  );

  let epoch = 0;
  let fetchSeq = 0;
  let busy = 0;
  let lastSyncedAt = 0;
  let tempSeq = 0;
  let toastSeq = 0;
  let favoriteSaveSeq = 0;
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
      if (seq !== fetchSeq) return;
      if (epochAtStart !== epoch) return;
      if (busy > 0) return;
      setState((store) => {
        reconcile(data, "id")(store.alerts);
      });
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
    if (busy === 0) await fetchAlerts();
  };

  const applySnapshotFavorites = () => {
    const snapshot = readSettingsSnapshot();
    if (Array.isArray(snapshot?.favoriteAssets)) {
      setFavoriteAssets(sanitizeFavoriteAssets(snapshot.favoriteAssets));
      return true;
    }
    try {
      if (typeof localStorage !== "undefined") {
        const saved = localStorage.getItem("btc_favorite_assets");
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed)) {
            setFavoriteAssets(sanitizeFavoriteAssets(parsed));
            return true;
          }
        }
      }
    } catch {
      // ignore
    }
    return false;
  };

  const loadFavorites = async (options: { force?: boolean } = {}) => {
    const saveSeqAtStart = favoriteSaveSeq;
    if (!options.force) applySnapshotFavorites();
    try {
      const settings = await getSettings(options);
      if (saveSeqAtStart !== favoriteSaveSeq) return;
      if (Array.isArray(settings.favoriteAssets)) {
        const next = sanitizeFavoriteAssets(settings.favoriteAssets);
        setFavoriteAssets(next);
        writeFavoriteAssetsLocal(next);
        primeSettings({ favoriteAssets: next });
        return;
      }
      // Legacy fallback if favoriteAssets has never been written to user_settings.
      const res = await fetch("/api/favorites");
      if (saveSeqAtStart !== favoriteSaveSeq) return;
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.favorites)) {
          const next = sanitizeFavoriteAssets(data.favorites);
          setFavoriteAssets(next);
          writeFavoriteAssetsLocal(next);
          primeSettings({ favoriteAssets: next });
        }
      }
    } catch (e) {
      console.error("Failed to load favorites:", e);
    }
  };

  const toggleFavorite = (symbol: string) => {
    const prev = favoriteAssets();
    const next = prev.includes(symbol)
      ? prev.filter((s) => s !== symbol)
      : [...prev, symbol];

    setFavoriteAssets(next);
    writeFavoriteAssetsLocal(next);
    primeSettings({ favoriteAssets: next });

    const seq = ++favoriteSaveSeq;
    void (async () => {
      try {
        const res = await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ favoriteAssets: next }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch (e) {
        console.error("Failed to save favorite:", e);
        if (seq !== favoriteSaveSeq) return;
        const current = favoriteAssets();
        const stillOptimistic =
          current.length === next.length &&
          current.every((s, i) => s === next[i]);
        if (!stillOptimistic) return;
        setFavoriteAssets(prev);
        writeFavoriteAssetsLocal(prev);
        primeSettings({ favoriteAssets: prev });
        showToast("error", "Could not save favorite markets.");
      }
    })();
  };

  onSettled(() => {
    void fetchAlerts();
    void loadFavorites();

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
        void loadFavorites();
      }
      startPolling();
    };
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === "btc_settings_snapshot_v1" ||
        event.key === "btc_favorite_assets"
      ) {
        applySnapshotFavorites();
      }
    };

    if (!document.hidden) startPolling();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("storage", onStorage);

    return () => {
      stopPolling();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("storage", onStorage);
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
    <div class="directive-card overflow-visible p-5 sm:p-6 space-y-5">
      <Show when={toast()}>
        {(current) => (
          <div
            role={current().kind === "error" ? "alert" : "status"}
            aria-live={current().kind === "error" ? "assertive" : "polite"}
            class={[
              "toast-enter fixed top-20 right-4 z-50 max-w-sm w-[calc(100%-2rem)] sm:w-auto sm:min-w-72 rounded-lg border px-4 py-3 shadow-2xl backdrop-blur-md",
              current().kind === "error"
                ? "bg-[#1a1014]/95 border-rose-500/40 text-rose-100"
                : "bg-[#0c1a16]/95 border-emerald-500/40 text-emerald-100",
            ]}
          >
            <div class="flex items-start gap-3">
              <p class="text-xs font-mono leading-relaxed grow wrap-break-word">
                {current().message}
              </p>
              <button
                type="button"
                class="text-[10px] uppercase tracking-widest text-slate-300/70 hover:text-white transition-colors"
                onClick={() => setToast(null)}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
      </Show>

      {/* Header */}
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <h3 class="text-base sm:text-lg font-semibold text-slate-100 tracking-tight flex items-center gap-2.5">
          <span class="w-8 h-8 rounded-lg bg-amber-500/[0.1] border border-amber-500/20 flex items-center justify-center text-amber-400 shrink-0">
            <svg
              class="w-4 h-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.8"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"
              />
            </svg>
          </span>
          <span>Price Alerts</span>
        </h3>
        <div class="flex items-center gap-3">
          <Show when={state.alerts.length > 0}>
            <label class="flex items-center gap-2 text-xs text-[var(--color-text-secondary)] hover:text-slate-200 transition-colors cursor-pointer select-none">
              <input
                type="checkbox"
                checked={selectedIds().size === state.alerts.length}
                onChange={toggleSelectAll}
                class="terminal-checkbox"
              />
              <span>Select All</span>
            </label>
          </Show>
          <Show when={selectedIds().size > 0}>
            <button
              type="button"
              onClick={requestDeleteSelected}
              class={[
                "text-white text-xs font-semibold px-3.5 py-1.5 rounded-lg transition-[background-color,transform] duration-150 active:scale-[0.97]",
                confirmBatch()
                  ? "bg-rose-500 ring-2 ring-rose-300/35"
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
            class="terminal-control h-[42px] pl-3.5 pr-8 text-slate-100 text-xs font-mono font-semibold cursor-pointer flex items-center gap-2 min-w-[116px]"
            onClick={() => {
              const nextOpen = !showAssetDropdown();
              setShowAssetDropdown(nextOpen);
              setAssetSearchQuery("");
              if (nextOpen) void loadFavorites();
            }}
          >
            <span>{selectedSymbol()}/USDC</span>
          </button>
          <svg
            class="w-3.5 h-3.5 text-slate-400 pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M19 9l-7 7-7-7"
            />
          </svg>
          <Show when={showAssetDropdown()}>
            <div
              class="fixed inset-0 z-40"
              onClick={() => setShowAssetDropdown(false)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setShowAssetDropdown(false);
              }}
              tabindex={-1}
              role="button"
              aria-label="Close asset dropdown"
            />
            <div class="panel-enter absolute top-full left-0 mt-1.5 z-50 bg-[var(--color-surface-elevated)] border border-[var(--color-border-strong)] shadow-2xl rounded-lg py-1 min-w-[216px]">
              <div class="px-2 py-1.5 border-b border-[var(--color-border)]">
                <input
                  type="text"
                  placeholder="Search assets..."
                  value={assetSearchQuery()}
                  onInput={(e) => setAssetSearchQuery(e.currentTarget.value)}
                  class="terminal-control w-full px-2.5 py-1.5 text-xs placeholder:text-slate-500"
                />
              </div>
              <Show when={showFavorites()}>
                <div class="px-3 py-1.5 border-b border-[var(--color-border)]">
                  <span class="text-[9px] font-semibold text-amber-400 uppercase tracking-wider">
                    Favorites
                  </span>
                </div>
                <div class="max-h-32 overflow-y-auto overscroll-contain no-scrollbar">
                  <For each={favoriteRows()}>
                    {(asset) => (
                      <div
                        class={[
                          "w-full flex items-center gap-2 px-3 py-2 text-xs cursor-pointer transition-colors",
                          selectedSymbol() === asset.symbol
                            ? "bg-indigo-500/15 text-indigo-300"
                            : "text-slate-300 hover:bg-white/[0.04]",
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
                        <span class="font-semibold">{asset.symbol}</span>
                        <span class="text-[var(--color-text-dim)] truncate">
                          {asset.name}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleFavorite(asset.symbol);
                          }}
                          class="ml-auto p-0.5 hover:bg-white/10 rounded transition-colors"
                          aria-label="Remove from favorites"
                        >
                          <svg
                            class="w-3.5 h-3.5 text-amber-400"
                            fill="currentColor"
                            viewBox="0 0 20 20"
                            aria-hidden="true"
                          >
                            <path d={STAR_PATH} />
                          </svg>
                        </button>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
              <div class="max-h-52 overflow-y-auto overscroll-contain no-scrollbar">
                <For each={visibleAssets()}>
                  {(asset) => (
                    <div
                      class={[
                        "w-full flex items-center gap-2 px-3 py-2 text-xs cursor-pointer transition-colors",
                        selectedSymbol() === asset.symbol
                          ? "bg-indigo-500/15 text-indigo-300"
                          : "text-slate-300 hover:bg-white/[0.04]",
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
                      <span class="font-semibold">{asset.symbol}</span>
                      <span class="text-[var(--color-text-dim)] truncate">
                        {asset.name}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleFavorite(asset.symbol);
                        }}
                        class="ml-auto p-0.5 hover:bg-white/10 rounded transition-colors"
                        aria-label={
                          favoriteAssets().includes(asset.symbol)
                            ? "Remove from favorites"
                            : "Add to favorites"
                        }
                      >
                        <svg
                          class={[
                            "w-3.5 h-3.5",
                            favoriteAssets().includes(asset.symbol)
                              ? "text-amber-400"
                              : "text-slate-600 hover:text-slate-300",
                          ]}
                          fill={
                            favoriteAssets().includes(asset.symbol)
                              ? "currentColor"
                              : "none"
                          }
                          stroke={
                            favoriteAssets().includes(asset.symbol)
                              ? "none"
                              : "currentColor"
                          }
                          stroke-width="1.5"
                          viewBox="0 0 20 20"
                          aria-hidden="true"
                        >
                          <path d={STAR_PATH} />
                        </svg>
                      </button>
                    </div>
                  )}
                </For>
                <Show when={noMatches()}>
                  <div class="px-3 py-2 text-xs text-[var(--color-text-dim)]">
                    No assets found
                  </div>
                </Show>
              </div>
            </div>
          </Show>
        </div>

        <div class="relative flex-1 min-w-[160px]">
          <span class="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--color-text-dim)] font-mono text-sm">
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
            class="terminal-control w-full h-[42px] pl-8 pr-3.5 text-sm font-mono tabular-nums placeholder:text-slate-500"
          />
        </div>

        <div class="flex items-center gap-1.5 shrink-0">
          <div
            role="group"
            aria-label="New alert repeat mode"
            class="inline-flex items-center h-[42px] rounded-lg bg-[var(--color-bg)] border border-[var(--color-border)] p-1"
          >
            <button
              type="button"
              aria-pressed={newRepeatMode() === "once" ? "true" : "false"}
              onClick={() => setNewRepeatMode("once")}
              class={[
                "h-full px-2.5 rounded-md text-[10px] font-semibold uppercase tracking-wider transition-[background-color,color] duration-150",
                newRepeatMode() === "once"
                  ? "bg-[var(--color-accent)] text-white"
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
                "h-full px-2.5 rounded-md text-[10px] font-semibold uppercase tracking-wider transition-[background-color,color] duration-150",
                newRepeatMode() === "repeat"
                  ? "bg-[var(--color-accent)] text-white"
                  : "text-slate-400 hover:text-slate-200",
              ]}
            >
              Repeat
            </button>
          </div>
          <Show when={newRepeatMode() === "repeat"}>
            <div class="relative">
              <select
                aria-label="Repeat cooldown"
                value={String(newCooldown())}
                onChange={(e) => setNewCooldown(Number(e.currentTarget.value))}
                class="terminal-control appearance-none h-[42px] pl-2.5 pr-7 text-[11px] font-mono font-semibold cursor-pointer"
              >
                <For each={COOLDOWN_CHOICES}>
                  {(choice) => (
                    <option value={String(choice.seconds)}>
                      {choice.label}
                    </option>
                  )}
                </For>
              </select>
              <svg
                class="w-3 h-3 text-slate-400 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M19 9l-7 7-7-7"
                />
              </svg>
            </div>
          </Show>
        </div>

        <button
          type="submit"
          disabled={loading()}
          class="h-[42px] px-5 bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50 text-white text-xs font-semibold uppercase tracking-wider rounded-lg transition-[background-color,opacity,transform] duration-150 active:scale-[0.98]"
        >
          Add
        </button>
      </form>

      {/* Alerts List */}
      <div class="space-y-2.5">
        <For each={state.alerts}>
          {(alert) => {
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
                  "flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 rounded-lg border transition-[background-color,border-color,opacity] duration-150",
                  isSelected()
                    ? "bg-indigo-500/[0.08] border-indigo-500/35"
                    : isEnabled()
                      ? "bg-[var(--color-surface-subtle)] border-[var(--color-border)] hover:border-[var(--color-border-strong)]"
                      : "bg-black/20 border-white/[0.05] opacity-60",
                  isPendingRow() ? "animate-pulse" : "",
                  isEditing()
                    ? "border-indigo-500/45 bg-[var(--color-surface-elevated)]"
                    : "",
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
                          class="terminal-checkbox"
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
                          <div class="text-slate-100 text-sm font-semibold font-mono tabular-nums wrap-break-word">
                            {alert.symbol}/USDC:{" "}
                            {formatCryptoPrice(
                              Number(alert.targetPrice),
                              "USD",
                            )}
                          </div>
                          <div class="mt-1 flex flex-wrap items-center gap-1.5">
                            <span class="text-[10px] text-[var(--color-text-secondary)] uppercase font-medium tracking-wider">
                              {isTriggered() ? "Triggered" : "Active"}
                            </span>
                            <span
                              class={[
                                "px-1.5 py-px rounded text-[9px] font-semibold uppercase tracking-wider border",
                                mode() === "repeat"
                                  ? "text-indigo-300 bg-indigo-500/12 border-indigo-500/25"
                                  : "text-slate-300 bg-white/[0.04] border-[var(--color-border)]",
                              ]}
                            >
                              {mode() === "repeat" ? "Repeat" : "Once"}
                            </span>
                            <Show when={mode() === "repeat"}>
                              <span
                                data-alert-cooldown={String(cooldown())}
                                class="text-[10px] font-mono uppercase tracking-wider text-slate-400"
                              >
                                {cooldownLabel(cooldown())}
                              </span>
                              <Show when={alert.lastTriggeredAt}>
                                <span
                                  data-alert-last-triggered
                                  class="text-[10px] font-mono text-slate-400"
                                >
                                  · {formatLastTriggered(alert.lastTriggeredAt)}
                                </span>
                              </Show>
                            </Show>
                          </div>
                        </div>
                      </div>

                      <div class="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={isPendingRow()}
                          onClick={() => toggleAlert(alert.id, isEnabled())}
                          class={[
                            "px-2.5 py-1 rounded-md text-[10px] font-semibold tracking-wider border transition-[background-color,border-color,color,opacity] duration-150 disabled:opacity-40",
                            isEnabled()
                              ? "bg-emerald-500/[0.12] border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20"
                              : "bg-white/[0.04] border-[var(--color-border)] text-slate-400 hover:text-slate-200 hover:bg-white/[0.08]",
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
                          class="p-2 rounded-md text-slate-400 hover:text-indigo-300 hover:bg-white/[0.04] transition-colors disabled:opacity-40"
                        >
                          <svg
                            class="w-3.5 h-3.5"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                            stroke-width="1.8"
                          >
                            <title>Edit alert</title>
                            <path
                              stroke-linecap="round"
                              stroke-linejoin="round"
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
                              class="p-2 rounded-md text-slate-400 hover:text-rose-400 hover:bg-white/[0.04] transition-colors disabled:opacity-40"
                            >
                              <svg
                                class="w-3.5 h-3.5"
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                                stroke-width="1.8"
                              >
                                <title>Delete alert</title>
                                <path
                                  stroke-linecap="round"
                                  stroke-linejoin="round"
                                  d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                                />
                              </svg>
                            </button>
                          }
                        >
                          <div
                            role="group"
                            aria-label="Confirm delete"
                            class="panel-enter flex items-center gap-1"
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
                              class="px-2.5 py-1 rounded-md text-[10px] font-semibold uppercase tracking-wider bg-rose-600 text-white hover:bg-rose-500 transition-colors"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              data-confirm-cancel
                              onClick={cancelDelete}
                              class="px-2 py-1 rounded-md text-[10px] font-medium text-slate-300 hover:text-white hover:bg-white/[0.06] transition-colors"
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
                    class="panel-enter flex flex-1 flex-wrap items-center gap-2 min-w-0"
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
                        "terminal-control w-32 sm:w-44 h-9 px-3 text-xs font-mono tabular-nums",
                        draftError() ? "border-rose-500" : "",
                      ]}
                    />
                    <div
                      role="group"
                      aria-label="Repeat mode"
                      class="inline-flex items-center h-9 rounded-lg bg-[var(--color-bg)] border border-[var(--color-border)] p-0.5"
                    >
                      <button
                        type="button"
                        aria-pressed={draftMode() === "once" ? "true" : "false"}
                        onClick={() => setDraftMode("once")}
                        class={[
                          "h-full px-2.5 rounded-md text-[10px] font-semibold uppercase tracking-wider transition-colors",
                          draftMode() === "once"
                            ? "bg-[var(--color-accent)] text-white"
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
                          "h-full px-2.5 rounded-md text-[10px] font-semibold uppercase tracking-wider transition-colors",
                          draftMode() === "repeat"
                            ? "bg-[var(--color-accent)] text-white"
                            : "text-slate-400 hover:text-slate-200",
                        ]}
                      >
                        Repeat
                      </button>
                    </div>
                    <Show when={draftMode() === "repeat"}>
                      <div class="relative">
                        <select
                          aria-label="Repeat cooldown"
                          value={String(draftCooldown())}
                          onChange={(e) =>
                            setDraftCooldown(Number(e.currentTarget.value))
                          }
                          class="terminal-control appearance-none h-9 pl-2.5 pr-7 text-[10px] font-mono font-semibold cursor-pointer"
                        >
                          <For each={COOLDOWN_CHOICES}>
                            {(choice) => (
                              <option value={String(choice.seconds)}>
                                {choice.label}
                              </option>
                            )}
                          </For>
                        </select>
                        <svg
                          class="w-3 h-3 text-slate-400 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          stroke-width="2"
                          aria-hidden="true"
                        >
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            d="M19 9l-7 7-7-7"
                          />
                        </svg>
                      </div>
                    </Show>
                    <button
                      type="button"
                      onClick={() => saveEdit(alert)}
                      class="h-9 px-3.5 rounded-lg text-[10px] font-semibold uppercase tracking-wider bg-[var(--color-accent)] text-white hover:bg-[var(--color-accent-hover)] transition-colors"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => cancelEdit(alert.id)}
                      class="h-9 px-2.5 rounded-lg text-[10px] font-medium text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                  <Show when={draftError()}>
                    <p
                      role="alert"
                      class="w-full text-[11px] text-rose-400 font-mono"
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
          <div class="text-center py-12 border border-dashed border-[var(--color-border)] rounded-lg text-[var(--color-text-dim)] text-sm">
            No price alerts set
          </div>
        </Show>
      </div>
    </div>
  );
}
