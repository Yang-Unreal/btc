import type {
	IPrimitivePaneRenderer,
	IPrimitivePaneView,
	ISeriesPrimitive,
	Time,
} from "lightweight-charts";
import type { SRChannel, SRChannelKind } from "./sr-channel";

type CanvasRenderingTarget2D = Parameters<IPrimitivePaneRenderer["draw"]>[0];
type AttachedParams = Parameters<
	NonNullable<ISeriesPrimitive<Time>["attached"]>
>[0];

interface ChannelPalette {
	fill: string;
	border: string;
}

const CHANNEL_PALETTE: Record<SRChannelKind, ChannelPalette> = {
	resistance: {
		fill: "rgba(239, 68, 68, 0.18)",
		border: "rgba(239, 68, 68, 0.72)",
	},
	support: {
		fill: "rgba(34, 197, 94, 0.18)",
		border: "rgba(34, 197, 94, 0.72)",
	},
	inside: {
		fill: "rgba(148, 163, 184, 0.18)",
		border: "rgba(148, 163, 184, 0.65)",
	},
};

const hasSameRenderState = (
	a: readonly SRChannel[],
	b: readonly SRChannel[],
): boolean => {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i];
		const right = b[i];
		if (
			left.high !== right.high ||
			left.low !== right.low ||
			left.kind !== right.kind
		) {
			return false;
		}
	}
	return true;
};

/**
 * Canvas primitive that paints the SR channels as full-width translucent bands
 * with thin high/low borders, in the main price pane behind candles and grid.
 */
export class SRChannelPrimitive implements ISeriesPrimitive<Time> {
	private attachedParams: AttachedParams | null = null;
	private channels: readonly SRChannel[] = [];
	private readonly views: readonly IPrimitivePaneView[];

	constructor() {
		const renderer: IPrimitivePaneRenderer = {
			draw: (target) => this.draw(target),
		};
		this.views = [
			{
				zOrder: () => "bottom",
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
		// The renderer reads channels and price coordinates directly, so pan / zoom
		// and price-scale updates need no additional cached state.
	}

	setChannels(channels: readonly SRChannel[]): void {
		if (hasSameRenderState(this.channels, channels)) return;
		this.channels = channels;
		this.attachedParams?.requestUpdate();
	}

	clear(): void {
		this.setChannels([]);
	}

	private draw(target: CanvasRenderingTarget2D): void {
		const series = this.attachedParams?.series;
		if (!series || this.channels.length === 0) return;

		target.useMediaCoordinateSpace(({ context, mediaSize }) => {
			const width = mediaSize.width;
			const height = mediaSize.height;
			if (width <= 0 || height <= 0) return;

			for (const channel of this.channels) {
				const highCoord = series.priceToCoordinate(channel.high);
				const lowCoord = series.priceToCoordinate(channel.low);
				if (highCoord === null || lowCoord === null) continue;

				const top = Math.min(highCoord, lowCoord);
				const bottom = Math.max(highCoord, lowCoord);
				if (
					!Number.isFinite(top) ||
					!Number.isFinite(bottom) ||
					bottom < 0 ||
					top > height
				) {
					continue;
				}

				const bandHeight = Math.max(bottom - top, 1);
				const palette = CHANNEL_PALETTE[channel.kind];
				context.fillStyle = palette.fill;
				context.fillRect(0, top, width, bandHeight);

				context.strokeStyle = palette.border;
				context.lineWidth = 1;
				const topLine = Math.round(top) + 0.5;
				const bottomLine = Math.round(bottom) + 0.5;
				context.beginPath();
				context.moveTo(0, topLine);
				context.lineTo(width, topLine);
				if (bottomLine !== topLine) {
					context.moveTo(0, bottomLine);
					context.lineTo(width, bottomLine);
				}
				context.stroke();
			}
		});
	}
}
