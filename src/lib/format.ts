const SUBSCRIPTS = ["₀", "₁", "₂", "₃", "₄", "₅", "₆", "₇", "₈", "₉"];

// Cache formatters module-wide
const formatters = new Map<string, Intl.NumberFormat>();

const CURRENCY_SYMBOLS: Record<string, string> = {
	USD: "$",
	EUR: "€",
};

function getFormatter(fractionDigits: number, currency: string) {
	const key = `${currency.toLowerCase()}_${fractionDigits}`;
	let formatter = formatters.get(key);
	if (!formatter) {
		formatter = new Intl.NumberFormat(currency === "USD" ? "en-US" : "de-DE", {
			style: "currency",
			currency: currency,
			maximumFractionDigits: fractionDigits,
		});
		formatters.set(key, formatter);
	}
	return formatter;
}

function getDecimalFormatter(
	minFractionDigits: number,
	maxFractionDigits: number,
	locale: string,
) {
	const key = `dec_${locale}_${minFractionDigits}_${maxFractionDigits}`;
	let formatter = formatters.get(key);
	if (!formatter) {
		formatter = new Intl.NumberFormat(locale, {
			style: "decimal",
			minimumFractionDigits: minFractionDigits,
			maximumFractionDigits: maxFractionDigits,
		});
		formatters.set(key, formatter);
	}
	return formatter;
}

/**
 * Formats a number into a subscript notation for leading zeros.
 * Example: 0.000006588 -> $0.0₅6588
 */
export function formatCryptoPrice(price: number, currency = "USD"): string {
	const symbol = CURRENCY_SYMBOLS[currency] || currency;
	if (price === 0) return `${symbol}0.00`;

	// Use standard formatter for "normal" prices
	if (price >= 0.0001) {
		return getFormatter(price < 1 ? 4 : 2, currency).format(price); // Intl handles symbol placement
	}

	// For very small numbers, we do manual subscript logic + symbol
	const priceStr = price.toFixed(20);
	const match = priceStr.match(/^0\.(0+)/);
	if (!match) return `${symbol}${price.toFixed(4)}`;

	const zerosCount = match[1].length;
	if (zerosCount <= 4) {
		// For small but not "subscript-small" numbers, show up to 8 decimals but trim trailing zeros
		return `${symbol}${price.toFixed(8).replace(/\.?0+$/, "")}`;
	}

	const significantPart = priceStr.slice(match[0].length).replace(/0+$/, "");
	// Take up to 4 significant digits
	const displayDigits = significantPart.slice(0, 4);

	const subscriptCount = zerosCount
		.toString()
		.split("")
		.map((d) => SUBSCRIPTS[Number.parseInt(d, 10)])
		.join("");

	return `${symbol}0.0${subscriptCount}${displayDigits}`;
}

/**
 * Plain-text price formatter for notifications (Telegram, logs, etc.).
 * Preserves real decimals for low-price coins without subscript unicode
 * characters or scientific notation.
 * Pass `currency = ""` to omit the currency symbol (e.g. for price deltas).
 */
export function formatNotificationPrice(
	price: number,
	currency = "USD",
): string {
	if (!Number.isFinite(price)) return "—";
	const symbol = currency ? (CURRENCY_SYMBOLS[currency] ?? currency) : "";
	const locale = currency === "EUR" ? "de-DE" : "en-US";
	const abs = Math.abs(price);
	if (abs === 0) return `${symbol}0.00`;

	const sign = price < 0 ? "-" : "";

	if (abs >= 100) {
		return `${sign}${symbol}${getDecimalFormatter(2, 4, locale).format(abs)}`;
	}
	if (abs >= 1) {
		return `${sign}${symbol}${getDecimalFormatter(2, 6, locale).format(abs)}`;
	}
	if (abs >= 0.0001) {
		return `${sign}${symbol}${getDecimalFormatter(2, 8, locale).format(abs)}`;
	}

	// Sub-0.0001 prices: expand up to 4 significant digits past the leading zeros.
	const leadingZeros = Math.max(0, -Math.floor(Math.log10(abs)) - 1);
	const decimals = Math.min(18, Math.max(4, leadingZeros + 4));
	const plain = abs.toFixed(decimals).replace(/\.?0+$/, "");
	return `${sign}${symbol}${plain}`;
}

/**
 * Formats large numbers into a compact form (e.g., 1.2M, 500K)
 */
export function formatCompact(val: number) {
	return new Intl.NumberFormat("en-US", {
		notation: "compact",
		maximumFractionDigits: 1,
	}).format(val);
}
