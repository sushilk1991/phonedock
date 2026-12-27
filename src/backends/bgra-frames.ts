// Raw BGRA frames from `axe stream-video --format bgra`: the simulator's framebuffer, scaled, at a steady rate whether
// or not the picture changed. No header says how big a frame is, and AXe versions differ in how they lay one out.
export interface BgraLayout { stride: number; size: number }

const PAGE = 16384;
/** How AXe can lay out a w×h frame: rows padded to 64 bytes (1.8.0), the same rounded up to whole memory pages (1.8.0
 *  at scale 1, where it hands over the framebuffer itself), or packed rows (later versions). */
export function bgraLayouts(w: number, h: number): BgraLayout[] {
  const padded = Math.ceil(w * 4 / 64) * 64;
  return [{ stride: padded, size: padded * h }, { stride: padded, size: Math.ceil(padded * h / PAGE) * PAGE }, { stride: w * 4, size: w * 4 * h }];
}

/** AXe pauses between frames; a quiet input this long ends one. */
const QUIET_MS = 8;
/** AXe 1.8.0 writes its first two frames at the same time: they arrive mixed together, in 64 KB pieces. */
const MIXED_FRAMES = 2;

/** Startup input held at most, in frames, while no layout fits. */
const MAX_HELD_FRAMES = 8;

/** The bytes are a w×h picture with this layout: every pixel opaque, the padding after each row zero. */
function looksRight(px: Buffer, w: number, h: number, stride: number): boolean {
  for (let y = 0; y < h; y++) for (let x = 0; x < stride; x += 4) if (px[y * stride + x + 3] !== (x < w * 4 ? 255 : 0)) return false;
  return true;
}

/** Cuts the stream into frames and passes on those that differ from the one before (not the first two, see above). The
 *  layout is the one whose size divides what arrived up to a pause and whose pixels line up; nothing comes out until one
 *  fits, and `onUnknown` is called if none does. */
export class BgraFrames {
  private w: number; private h: number;
  private layouts: BgraLayout[];
  private onFrame: (pixels: Buffer, stride: number) => void;
  private onUnknown: () => void;
  private layout: BgraLayout | undefined;
  private head: Buffer[] = []; private headBytes = 0;
  private quiet: NodeJS.Timeout | undefined;
  private cur: Buffer = Buffer.alloc(0); private filled = 0;
  private last: Buffer | undefined;

  constructor(w: number, h: number, onFrame: (pixels: Buffer, stride: number) => void, onUnknown: () => void) {
    this.w = w; this.h = h; this.layouts = bgraLayouts(w, h); this.onFrame = onFrame; this.onUnknown = onUnknown;
  }

  push(chunk: Buffer): void {
    if (this.layout) { this.fill(chunk, this.layout); return; }
    this.head.push(chunk); this.headBytes += chunk.length;
    clearTimeout(this.quiet);
    if (this.headBytes > MAX_HELD_FRAMES * this.layouts[1].size) { this.head = []; this.onUnknown(); return; }
    this.quiet = setTimeout(() => this.detect(), QUIET_MS);
  }

  stop(): void { clearTimeout(this.quiet); this.head = []; }

  private detect() {
    const sized = this.layouts.filter((l) => this.headBytes % l.size === 0 && this.headBytes / l.size > MIXED_FRAMES);
    if (!sized.length) return;   // the mixed frames, or a pause inside a frame: look again at the next one
    const all = Buffer.concat(this.head);
    const l = sized.find((x) => looksRight(all.subarray(all.length - x.size), this.w, this.h, x.stride));
    if (!l) return;
    this.layout = l; this.cur = Buffer.allocUnsafe(l.size); this.head = [];
    this.fill(all.subarray(MIXED_FRAMES * l.size), l);
  }

  private fill(chunk: Buffer, l: BgraLayout) {
    for (let at = 0; at < chunk.length;) {
      const n = chunk.copy(this.cur, this.filled, at);
      at += n; this.filled += n;
      if (this.filled < l.size) return;
      this.filled = 0;
      if (this.last?.equals(this.cur)) continue;
      this.last = this.cur; this.cur = Buffer.allocUnsafe(l.size);
      this.onFrame(this.last.subarray(0, l.stride * this.h), l.stride);
    }
  }
}
