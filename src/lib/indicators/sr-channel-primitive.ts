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

const CHANNEL_FILL: Record<SRChannelKind, string> = {
  resistance: "rgba(241, 61, 94, 0.16)",
  support: "rgba(0, 214, 143, 0.16)",
  inside: "rgba(148, 163, 184, 0.13)",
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
 * Canvas primitive that paints SR channels as borderless translucent bands
 * above the background grid and strictly behind candles (`zOrder: "normal"`
 * with `drawBackground`).
 */
export class SRChannelPrimitive implements ISeriesPrimitive<Time> {
  private attachedParams: AttachedParams | null = null;
  private channels: readonly SRChannel[] = [];
  private readonly views: readonly IPrimitivePaneView[];

  constructor() {
    const renderer: IPrimitivePaneRenderer = {
      draw: () => {},
      drawBackground: (target) => this.draw(target),
    };
    this.views = [
      {
        zOrder: () => "normal",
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
    // Coordinates are computed live against the current price scale.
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
        context.fillStyle = CHANNEL_FILL[channel.kind];
        context.fillRect(0, top, width, bandHeight);
      }
    });
  }
}
