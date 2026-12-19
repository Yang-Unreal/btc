export type AlertRepeatMode = "once" | "repeat";

export const DEFAULT_COOLDOWN_SECONDS = 60;
export const MAX_COOLDOWN_SECONDS = 86_400;

export function normalizeRepeatMode(value: unknown): AlertRepeatMode {
	return value === "repeat" ? "repeat" : "once";
}

/** Strict parser for API/UI input; returns null for anything but an integer in range. */
export function parseCooldownSeconds(value: unknown): number | null {
	let numeric: number;
	if (typeof value === "number") {
		numeric = value;
	} else if (typeof value === "string" && value.trim() !== "") {
		numeric = Number(value);
	} else {
		return null;
	}
	if (!Number.isInteger(numeric)) return null;
	if (numeric < 1 || numeric > MAX_COOLDOWN_SECONDS) return null;
	return numeric;
}

/** Lenient normalizer for legacy rows / DB values. */
export function normalizeCooldownSeconds(value: unknown): number {
	const parsed = parseCooldownSeconds(value);
	return parsed ?? DEFAULT_COOLDOWN_SECONDS;
}

export function cooldownLabel(seconds: number): string {
	const normalized = normalizeCooldownSeconds(seconds);
	if (normalized % 3600 === 0) return `${normalized / 3600}h`;
	if (normalized % 60 === 0) return `${normalized / 60}m`;
	return `${normalized}s`;
}

/** Strict parser for target prices: finite and strictly positive. */
export function parsePositivePrice(value: unknown): number | null {
	let numeric: number;
	if (typeof value === "number") {
		numeric = value;
	} else if (typeof value === "string" && value.trim() !== "") {
		numeric = Number(value);
	} else {
		return null;
	}
	if (!Number.isFinite(numeric) || numeric <= 0) return null;
	return numeric;
}

/** True when `current` crosses `target` starting from the previous observed side. */
export function isPriceCrossing(
	previous: number,
	current: number,
	target: number,
): boolean {
	if (
		!Number.isFinite(previous) ||
		!Number.isFinite(current) ||
		!Number.isFinite(target)
	) {
		return false;
	}
	const crossedUp = previous < target && current >= target;
	const crossedDown = previous > target && current <= target;
	return crossedUp || crossedDown;
}

export type AlertTriggerReason =
	| "seeded"
	| "no-crossing"
	| "cooldown"
	| "already-triggered"
	| "triggered";

export interface AlertTriggerInput {
	mode: AlertRepeatMode;
	targetPrice: number;
	currentPrice: number;
	lastObservedPrice: number | null;
	/** Epoch milliseconds of the last notification, if any. */
	lastTriggeredAt: number | null;
	cooldownSeconds: number;
	/** Epoch milliseconds for the current tick. */
	now: number;
}

export interface AlertTriggerEvaluation {
	shouldTrigger: boolean;
	nextObservedPrice: number;
	reason: AlertTriggerReason;
}

/**
 * Pure alert evaluation:
 * - The first observed tick only seeds the per-alert baseline.
 * - A notification requires a real crossing of the target price.
 * - `once` alerts fire at most once until their trigger state is reset.
 * - `repeat` alerts additionally require the cooldown to have elapsed.
 */
export function evaluateAlertTrigger(
	input: AlertTriggerInput,
): AlertTriggerEvaluation {
	const { targetPrice, currentPrice } = input;
	if (
		!Number.isFinite(currentPrice) ||
		!Number.isFinite(targetPrice) ||
		targetPrice <= 0
	) {
		return {
			shouldTrigger: false,
			nextObservedPrice: currentPrice,
			reason: "no-crossing",
		};
	}
	if (
		input.lastObservedPrice === null ||
		!Number.isFinite(input.lastObservedPrice)
	) {
		return {
			shouldTrigger: false,
			nextObservedPrice: currentPrice,
			reason: "seeded",
		};
	}
	if (!isPriceCrossing(input.lastObservedPrice, currentPrice, targetPrice)) {
		return {
			shouldTrigger: false,
			nextObservedPrice: currentPrice,
			reason: "no-crossing",
		};
	}
	if (input.mode === "once") {
		if (
			input.lastTriggeredAt !== null &&
			Number.isFinite(input.lastTriggeredAt)
		) {
			return {
				shouldTrigger: false,
				nextObservedPrice: currentPrice,
				reason: "already-triggered",
			};
		}
		return {
			shouldTrigger: true,
			nextObservedPrice: currentPrice,
			reason: "triggered",
		};
	}
	const cooldownMs = normalizeCooldownSeconds(input.cooldownSeconds) * 1000;
	if (
		input.lastTriggeredAt !== null &&
		Number.isFinite(input.lastTriggeredAt) &&
		input.now - input.lastTriggeredAt < cooldownMs
	) {
		return {
			shouldTrigger: false,
			nextObservedPrice: currentPrice,
			reason: "cooldown",
		};
	}
	return {
		shouldTrigger: true,
		nextObservedPrice: currentPrice,
		reason: "triggered",
	};
}

export interface AlertEditExisting {
	symbol: string;
	targetPrice: string | number;
	repeatMode?: string | null;
	cooldownSeconds?: number | string | null;
}

export interface AlertEditPatch {
	symbol?: unknown;
	targetPrice?: unknown;
	repeatMode?: unknown;
	cooldownSeconds?: unknown;
}

export interface AlertEditUpdate {
	symbol?: string;
	targetPrice?: string;
	repeatMode?: AlertRepeatMode;
	cooldownSeconds?: number;
	triggered?: string;
	lastTriggeredAt?: null;
	updatedAt: Date;
}

export type BuildAlertEditResult =
	| { ok: true; resetTrigger: boolean; update: AlertEditUpdate }
	| { ok: false; error: string };

/** Validate an inline edit and derive the DB update + trigger-state reset. */
export function buildAlertEditUpdate(
	existing: AlertEditExisting,
	patch: AlertEditPatch,
	now: Date,
): BuildAlertEditResult {
	const update: AlertEditUpdate = { updatedAt: now };
	let provided = 0;
	let priceChanged = false;

	if (patch.symbol !== undefined) {
		if (typeof patch.symbol !== "string" || patch.symbol.trim() === "") {
			return { ok: false, error: "symbol must be a non-empty string" };
		}
		const symbol = patch.symbol.trim();
		provided += 1;
		if (symbol !== existing.symbol) update.symbol = symbol;
	}

	if (patch.targetPrice !== undefined) {
		const price = parsePositivePrice(patch.targetPrice);
		if (price === null) {
			return {
				ok: false,
				error: "targetPrice must be a finite positive number",
			};
		}
		provided += 1;
		const existingPrice = Number(existing.targetPrice);
		if (!Number.isFinite(existingPrice) || price !== existingPrice) {
			update.targetPrice = String(price);
			priceChanged = true;
		}
	}

	if (patch.repeatMode !== undefined) {
		if (patch.repeatMode !== "once" && patch.repeatMode !== "repeat") {
			return { ok: false, error: "repeatMode must be 'once' or 'repeat'" };
		}
		provided += 1;
		if (normalizeRepeatMode(existing.repeatMode) !== patch.repeatMode) {
			update.repeatMode = patch.repeatMode;
		}
	}

	if (patch.cooldownSeconds !== undefined) {
		const cooldown = parseCooldownSeconds(patch.cooldownSeconds);
		if (cooldown === null) {
			return {
				ok: false,
				error: "cooldownSeconds must be a positive integer",
			};
		}
		provided += 1;
		if (normalizeCooldownSeconds(existing.cooldownSeconds) !== cooldown) {
			update.cooldownSeconds = cooldown;
		}
	}

	if (provided === 0) {
		return { ok: false, error: "No valid fields to update" };
	}

	const resetTrigger = priceChanged || patch.repeatMode === "once";
	if (resetTrigger) {
		update.triggered = "false";
		update.lastTriggeredAt = null;
	}

	return { ok: true, resetTrigger, update };
}
