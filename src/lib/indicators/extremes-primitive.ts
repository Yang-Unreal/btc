import type {
	IPrimitivePaneRenderer,
	IPrimitivePaneView,
	ISeriesPrimitive,
	Time,
} from "lightweight-charts";
import { formatCryptoPrice } from "../format";

type CanvasRenderingTarget2D = Parameters<IPrimitivePaneRenderer["draw"]>[0];
type AttachedParams = Parameters<
	NonNullable<ISeriesPrimitive<Time>["attached"]>
>[0];

export interface LogicalRange {
	from: number;
	to: number;
}

export interface ExtremeCandle {
	time: Time;
	high?: number | null;
	low?: number | null;
}

export interface VisibleExtreme {
	index: number;
	time: Time;
	value: number;
}

export interface VisibleExtremes {
	high: VisibleExtreme;
	low: VisibleExtreme;
}

/**
 * Scan only the logical bars currently inside the viewport. The logical range
 * comes straight from the time scale, so panning and zooming require no
 * additional bookkeeping; clipping keeps fractional/negative ranges safe.
 */
export function findVisibleExtremes(
	candles: readonly ExtremeCandle[],
	range: LogicalRange | null | undefined,
): VisibleExtremes | null {
	if (
		!range ||
		!Number.isFinite(range.from) ||
		!Number.isFinite(range.to) ||
		candles.length === 0
	) {
		return null;
	}

	const first = Math.max(0, Math.ceil(range.from));
	const last = Math.min(candles.length - 1, Math.floor(range.to));
	if (first > last) return null;

	let high: VisibleExtreme | null = null;
	let low: VisibleExtreme | null = null;
	for (let index = first; index <= last; index += 1) {
		const candle = candles[index];
		if (!candle) continue;

		const highValue = candle.high;
		if (
			typeof highValue === "number" &&
			Number.isFinite(highValue) &&
			(high === null || highValue > high.value)
		) {
			high = { index, time: candle.time, value: highValue };
		}

		const lowValue = candle.low;
		if (
			typeof lowValue === "number" &&
			Number.isFinite(lowValue) &&
			(low === null || lowValue < low.value)
		) {
			low = { index, time: candle.time, value: lowValue };
		}
	}

	if (!high || !low) return null;
	return { high, low };
}

export type LabelVerticalEdge = "above" | "below" | null;

/**
 * Price coordinates can leave the pane when the price scale is dragged or
 * stretched vertically. Keep the extreme visible and flag which side it went.
 */
export function resolveLabelVerticalEdge(
	y: number,
	paneHeight: number,
): LabelVerticalEdge {
	if (!Number.isFinite(y) || !Number.isFinite(paneHeight)) return null;
	if (y < 0) return "above";
	if (y > paneHeight) return "below";
	return null;
}

const FONT =
	'600 10px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
const LABEL_BG = "rgba(14, 16, 23, 0.94)";
const LABEL_HEIGHT = 18;
const PAD_X = 6;
const LABEL_RADIUS = 4;
const EDGE = 6;
const DOT_RADIUS = 2.75;
const LINE_LENGTH = 12;
const LINE_OFFSET = 2;
const LABEL_GAP = 2;

interface LabelSpec {
	prefix: string;
	prefixColor: string;
	valueColor: string;
	accent: string;
	border: string;
}

interface ExtremeAnchor {
	x: number;
	y: number;
	verticalEdge: LabelVerticalEdge;
	markerVisible: boolean;
}

interface LabelLayout {
	anchorX: number;
	anchorY: number;
	side: 1 | -1;
	x: number;
	top: number;
	width: number;
	height: number;
	prefix: string;
	prefixWidth: number;
	spaceWidth: number;
	lineStartX: number;
	lineEndX: number;
	lineY: number;
	markerVisible: boolean;
}

const HIGH_STYLE: LabelSpec = {
	prefix: "High",
	prefixColor: "#6ee7b7",
	valueColor: "#f4f4f5",
	accent: "#34d399",
	border: "rgba(52, 211, 153, 0.42)",
};

const LOW_STYLE: LabelSpec = {
	prefix: "Low",
	prefixColor: "#fda4af",
	valueColor: "#f4f4f5",
	accent: "#fb7185",
	border: "rgba(251, 113, 133, 0.42)",
};

const FLAT_STYLE: LabelSpec = {
	prefix: "High / Low",
	prefixColor: "#d4d4d8",
	valueColor: "#f4f4f5",
	accent: "#a1a1aa",
	border: "rgba(161, 161, 170, 0.38)",
};

const roundedRectPath = (
	context: CanvasRenderingContext2D,
	x: number,
	y: number,
	width: number,
	height: number,
	radius: number,
) => {
	const r = Math.min(radius, width / 2, height / 2);
	context.beginPath();
	context.moveTo(x + r, y);
	context.lineTo(x + width - r, y);
	context.quadraticCurveTo(x + width, y, x + width, y + r);
	context.lineTo(x + width, y + height - r);
	context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
	context.lineTo(x + r, y + height);
	context.quadraticCurveTo(x, y + height, x, y + height - r);
	context.lineTo(x, y + r);
	context.quadraticCurveTo(x, y, x + r, y);
	context.closePath();
};

const layoutLabel = (
	context: CanvasRenderingContext2D,
	spec: LabelSpec,
	valueText: string,
	anchor: ExtremeAnchor,
	paneWidth: number,
	paneHeight: number,
	preferSide: 1 | -1,
): LabelLayout => {
	context.font = FONT;
	const arrow =
		anchor.verticalEdge === "above"
			? "↑ "
			: anchor.verticalEdge === "below"
				? "↓ "
				: "";
	const prefix = `${arrow}${spec.prefix}`;
	const prefixWidth = context.measureText(prefix).width;
	const spaceWidth = context.measureText(" ").width;
	const valueWidth = context.measureText(valueText).width;
	const width = Math.ceil(prefixWidth + spaceWidth + valueWidth + PAD_X * 2);
	const height = LABEL_HEIGHT;
	const trail = DOT_RADIUS + LINE_OFFSET + LINE_LENGTH + LABEL_GAP + width;
	const anchorX = anchor.x;
	const anchorY = anchor.y;

	const fits = (side: 1 | -1) =>
		side === 1 ? anchorX + trail <= paneWidth - EDGE : anchorX - trail >= EDGE;

	let side = preferSide;
	if (!fits(side)) {
		const other = side === 1 ? -1 : 1;
		if (fits(other)) {
			side = other;
		} else {
			const rightSpace = paneWidth - EDGE - anchorX;
			const leftSpace = anchorX - EDGE;
			side = rightSpace >= leftSpace ? 1 : -1;
		}
	}

	let x = side === 1 ? anchorX + trail - width : anchorX - trail;
	const maxX = Math.max(EDGE, paneWidth - EDGE - width);
	x = Math.max(EDGE, Math.min(maxX, x));

	if (width > paneWidth - EDGE * 2) {
		x = EDGE;
	}

	const maxTop = Math.max(EDGE, paneHeight - EDGE - height);
	let top: number;
	if (anchor.verticalEdge === "above") {
		top = EDGE;
	} else if (anchor.verticalEdge === "below") {
		top = maxTop;
	} else {
		top = Math.max(EDGE, Math.min(maxTop, anchorY - height / 2));
	}

	const lineStartX = anchorX + side * (DOT_RADIUS + LINE_OFFSET);
	const lineEndX = side === 1 ? x - LABEL_GAP : x + width + LABEL_GAP;

	return {
		anchorX,
		anchorY,
		side,
		x,
		top,
		width,
		height,
		prefix,
		prefixWidth,
		spaceWidth,
		lineStartX,
		lineEndX,
		lineY: top + height / 2,
		markerVisible: anchor.markerVisible,
	};
};

const rectsOverlap = (a: LabelLayout, b: LabelLayout): boolean =>
	a.x < b.x + b.width + 2 &&
	a.x + a.width + 2 > b.x &&
	a.top < b.top + b.height + 2 &&
	a.top + a.height + 2 > b.top;

const createAnchor = (
	rawX: number,
	y: number,
	paneWidth: number,
	paneHeight: number,
): ExtremeAnchor => {
	const horizontallyVisible = rawX >= 0 && rawX <= paneWidth;
	const x = horizontallyVisible
		? rawX
		: rawX < 0
			? EDGE
			: Math.max(EDGE, paneWidth - EDGE);
	const verticalEdge = resolveLabelVerticalEdge(y, paneHeight);
	return {
		x,
		y,
		verticalEdge,
		markerVisible: horizontallyVisible && verticalEdge === null,
	};
};

/**
 * Canvas primitive that marks the visible-range high and low on its attached
 * series (pane 0). It keeps no candle snapshot of its own: every paint reads
 * the live series data and logical viewport, so live updates, pagination,
 * panning and zooming stay in sync without extra listeners.
 */
export class ExtremesPrimitive implements ISeriesPrimitive<Time> {
	private attachedParams: AttachedParams | null = null;
	private suspended = false;
	private readonly isActive: (() => boolean) | undefined;
	private readonly views: readonly IPrimitivePaneView[];

	constructor(isActive?: () => boolean) {
		this.isActive = isActive;
		const renderer: IPrimitivePaneRenderer = {
			draw: (target) => this.draw(target),
		};
		this.views = [
			{
				zOrder: () => "top",
				renderer: () => renderer,
			},
		];
	}

	attached(params: AttachedParams): void {
		this.attachedParams = params;
	}

	detached(): void {
		this.attachedParams = null;
	}

	paneViews(): readonly IPrimitivePaneView[] {
		return this.views;
	}

	updateAllViews(): void {
		// Rendering reads the live series data and visible logical range directly.
	}

	/** Hide labels while history is loading so a switched symbol never flashes stale extremes. */
	setSuspended(suspended: boolean): void {
		if (this.suspended === suspended) return;
		this.suspended = suspended;
		this.attachedParams?.requestUpdate();
	}

	refresh(): void {
		this.attachedParams?.requestUpdate();
	}

	private draw(target: CanvasRenderingTarget2D): void {
		if (this.suspended || (this.isActive && !this.isActive())) return;
		const attached = this.attachedParams;
		if (!attached) return;

		const series = attached.series;
		const timeScale = attached.chart.timeScale();
		const range = timeScale.getVisibleLogicalRange();
		if (!range) return;

		const candles = series.data() as unknown as readonly ExtremeCandle[];
		const extremes = findVisibleExtremes(candles, range);
		if (!extremes) return;

		target.useMediaCoordinateSpace(({ context, mediaSize }) => {
			const paneWidth = mediaSize.width;
			const paneHeight = mediaSize.height;
			if (paneWidth <= 0 || paneHeight <= 0) return;

			const highX = timeScale.timeToCoordinate(extremes.high.time);
			const highY = series.priceToCoordinate(extremes.high.value);
			const lowX = timeScale.timeToCoordinate(extremes.low.time);
			const lowY = series.priceToCoordinate(extremes.low.value);
			if (
				highX === null ||
				highY === null ||
				lowX === null ||
				lowY === null ||
				!Number.isFinite(highX) ||
				!Number.isFinite(highY) ||
				!Number.isFinite(lowX) ||
				!Number.isFinite(lowY)
			) {
				return;
			}

			// Vertical price-scale drags can push an extreme beyond the pane.
			// Keep its label clamped inside the canvas instead of dropping it.
			const highAnchor = createAnchor(highX, highY, paneWidth, paneHeight);
			const lowAnchor = createAnchor(lowX, lowY, paneWidth, paneHeight);

			// A flat range shares one marker; drawing both would stack identical labels.
			if (extremes.high.value === extremes.low.value) {
				const valueText = formatCryptoPrice(extremes.high.value, "USD");
				const flat = layoutLabel(
					context,
					FLAT_STYLE,
					valueText,
					highAnchor,
					paneWidth,
					paneHeight,
					1,
				);
				this.drawLabel(context, FLAT_STYLE, valueText, flat);
				return;
			}

			const highValueText = formatCryptoPrice(extremes.high.value, "USD");
			const lowValueText = formatCryptoPrice(extremes.low.value, "USD");
			let high = layoutLabel(
				context,
				HIGH_STYLE,
				highValueText,
				highAnchor,
				paneWidth,
				paneHeight,
				1,
			);
			let low = layoutLabel(
				context,
				LOW_STYLE,
				lowValueText,
				lowAnchor,
				paneWidth,
				paneHeight,
				1,
			);

			if (rectsOverlap(high, low)) {
				const highAlt = layoutLabel(
					context,
					HIGH_STYLE,
					highValueText,
					highAnchor,
					paneWidth,
					paneHeight,
					-1,
				);
				if (!rectsOverlap(highAlt, low)) {
					high = highAlt;
				} else {
					const lowAlt = layoutLabel(
						context,
						LOW_STYLE,
						lowValueText,
						lowAnchor,
						paneWidth,
						paneHeight,
						-1,
					);
					if (!rectsOverlap(high, lowAlt)) {
						low = lowAlt;
					} else {
						const maxTop = Math.max(EDGE, paneHeight - EDGE - low.height);
						const belowTop = high.top + high.height + 3;
						const aboveTop = low.top - low.height - 3;
						if (belowTop <= maxTop) {
							low.top = Math.max(EDGE, belowTop);
						} else if (aboveTop >= EDGE) {
							high.top = aboveTop;
							high.lineY = high.top + high.height / 2;
						}
						low.lineY = low.top + low.height / 2;
					}
				}
			}

			this.drawLabel(context, HIGH_STYLE, highValueText, high);
			this.drawLabel(context, LOW_STYLE, lowValueText, low);
		});
	}

	private drawLabel(
		context: CanvasRenderingContext2D,
		spec: LabelSpec,
		valueText: string,
		layout: LabelLayout,
	): void {
		context.save();

		if (layout.markerVisible) {
			// Short 1px horizontal leader from the wick extreme toward the label.
			context.strokeStyle = spec.accent;
			context.globalAlpha = 0.72;
			context.lineWidth = 1;
			context.beginPath();
			context.moveTo(
				Math.round(layout.lineStartX) + 0.5,
				Math.round(layout.lineY) + 0.5,
			);
			context.lineTo(
				Math.round(layout.lineEndX) + 0.5,
				Math.round(layout.lineY) + 0.5,
			);
			context.stroke();

			// Small vertex dot with a dark halo keeps the marker readable over wicks and bands.
			context.globalAlpha = 1;
			context.beginPath();
			context.arc(
				layout.anchorX,
				layout.anchorY,
				DOT_RADIUS + 1.25,
				0,
				Math.PI * 2,
			);
			context.fillStyle = LABEL_BG;
			context.fill();
			context.beginPath();
			context.arc(layout.anchorX, layout.anchorY, DOT_RADIUS, 0, Math.PI * 2);
			context.fillStyle = spec.accent;
			context.fill();
		}

		// Compact dark tag with a hairline semantic border.
		roundedRectPath(
			context,
			layout.x,
			layout.top,
			layout.width,
			layout.height,
			LABEL_RADIUS,
		);
		context.fillStyle = LABEL_BG;
		context.fill();
		context.strokeStyle = spec.border;
		context.lineWidth = 1;
		context.stroke();

		context.font = FONT;
		context.textAlign = "left";
		context.textBaseline = "middle";
		const textY = layout.top + layout.height / 2 + 0.5;
		context.fillStyle = spec.prefixColor;
		context.fillText(layout.prefix, layout.x + PAD_X, textY);
		context.fillStyle = spec.valueColor;
		context.fillText(
			valueText,
			layout.x + PAD_X + layout.prefixWidth + layout.spaceWidth,
			textY,
		);

		context.restore();
	}
}
