/**
 * Pure ordering helpers for the chart's favorite markets and intervals.
 *
 * Kept free of Solid/DOM imports so both the chart and unit tests can use them
 * without booting a browser environment.
 */

const UNIT_SECONDS: Record<string, number> = {
	m: 60, // minute (lowercase m only)
	h: 60 * 60,
	d: 24 * 60 * 60,
	w: 7 * 24 * 60 * 60,
	M: 30 * 24 * 60 * 60, // month (uppercase M only)
};

/**
 * Convert a chart interval such as "1m", "4h" or "1M" to seconds.
 * Case matters: `1m` is one minute while `1M` is one month.
 */
export function intervalToSeconds(interval: string): number {
	const match = /^(\d+)([mhdwM])$/.exec(interval);
	if (!match) return Number.NaN;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount <= 0) return Number.NaN;
	return amount * UNIT_SECONDS[match[2]];
}

/**
 * Return a de-duplicated list ordered by ascending time span. Unknown
 * intervals are kept after known ones, in their original relative order.
 */
export function sortIntervalsAsc<T extends string>(list: readonly T[]): T[] {
	const seen = new Set<T>();
	const unique: T[] = [];
	for (const item of list) {
		if (seen.has(item)) continue;
		seen.add(item);
		unique.push(item);
	}
	return unique.sort((a, b) => {
		const aSeconds = intervalToSeconds(a);
		const bSeconds = intervalToSeconds(b);
		const aUnknown = Number.isNaN(aSeconds);
		const bUnknown = Number.isNaN(bSeconds);
		if (aUnknown && bUnknown) return 0;
		if (aUnknown) return 1;
		if (bUnknown) return -1;
		return aSeconds - bSeconds;
	});
}

/**
 * Move one favorite market to a new index without mutating the input.
 * Out-of-range source indices leave the list unchanged; out-of-range target
 * indices are clamped to the nearest valid slot.
 */
export function moveFavoriteAsset(
	list: readonly string[],
	fromIndex: number,
	toIndex: number,
): string[] {
	const next = [...list];
	if (
		!Number.isInteger(fromIndex) ||
		fromIndex < 0 ||
		fromIndex >= next.length
	) {
		return next;
	}
	const clampedTo = Math.max(
		0,
		Math.min(
			Number.isFinite(toIndex) ? Math.trunc(toIndex) : fromIndex,
			next.length - 1,
		),
	);
	if (fromIndex === clampedTo) return next;
	const [moved] = next.splice(fromIndex, 1);
	next.splice(clampedTo, 0, moved);
	return next;
}

/**
 * Pin a favorite market to the front of the list while preserving the
 * relative order of every other item.
 */
export function pinFavoriteAsset(
	list: readonly string[],
	symbol: string,
): string[] {
	return [symbol, ...list.filter((entry) => entry !== symbol)];
}
