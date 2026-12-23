import { CELL_WORDS, Flag, type Frame, type Info, type Placement } from './core';
import type { Picture } from './images';

export interface Style {
  fontFamily: string; fontSize: number; lineHeight: number;
  fontWeight: string | number; fontWeightBold: string | number;
  selectionBackground: string; selectionForeground: string | undefined; searchMatchBackground: string; cursorAccent: string | undefined;
}
export interface Cursor { visible: boolean; focused: boolean; x: number; y: number }
export interface Hover { y: number; from: number; to: number }
/** Highlighted cells of a row; `to` is the last column. */
export interface Mark { from: number; to: number }
/** Look up what does not fit in the frame, by column and row. */
export interface Lookup {
  text(x: number, y: number): string;
  placement(x: number, y: number): Placement | undefined;
  /** Undefined while the picture is being decoded, or if that failed. */
  picture(id: number): Picture | undefined;
}

const hexCache = new Map<number, string>();
function css(rgb: number): string {
  let value = hexCache.get(rgb);
  if (!value) {
    if (hexCache.size > 4096) hexCache.clear();
    hexCache.set(rgb, value = '#' + rgb.toString(16).padStart(6, '0'));
  }
  return value;
}

/** Arms of light box-drawing characters: up 1, right 2, down 4, left 8. */
const BOX: Record<string, number> = {
  '─': 10, '│': 5, '┌': 6, '┐': 12, '└': 3, '┘': 9, '├': 7, '┤': 13, '┬': 14, '┴': 11, '┼': 15,
  '╴': 8, '╵': 1, '╶': 2, '╷': 4,
};
const ROUND: Record<string, number> = { '╭': 6, '╮': 12, '╰': 3, '╯': 9 };
/** Quadrants for U+2596..U+259F: upper left 1, upper right 2, lower left 4, lower right 8. */
const QUADRANTS = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14];

/** Canvas 2D renderer that repaints only the rows the core reports as changed. */
export class Renderer {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  /** Cell size in CSS pixels. */
  cellWidth = 0;
  cellHeight = 0;
  // Cell size in device pixels. Whole numbers keep box drawing free of seams.
  private w = 0;
  private h = 0;
  private baseline = 0;
  private ratio = 1;
  private fonts: string[] = [];
  /** Letter spacing that snaps each font to the cell grid; undefined if text cannot be drawn in runs. */
  private spacing: (string | undefined)[] = [];
  private all = true;

  constructor(doc: Document, private style: Style) {
    this.canvas = doc.createElement('canvas');
    this.canvas.style.display = 'block';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.ctx = this.canvas.getContext('2d', { alpha: false })!;
    this.setStyle(style);
  }

  setStyle(style: Style): void {
    this.style = style;
    this.ratio = this.canvas.ownerDocument.defaultView?.devicePixelRatio || 1;
    const size = style.fontSize * this.ratio;
    this.fonts = [0, 1, 2, 3].map(i =>
      `${i & 2 ? 'italic ' : ''}${i & 1 ? style.fontWeightBold : style.fontWeight} ${size}px ${style.fontFamily}`);
    // Leftover spacing from painting would be included in the measurements.
    if ('letterSpacing' in this.ctx) this.ctx.letterSpacing = '0px';
    this.ctx.font = this.fonts[0];
    const m = this.ctx.measureText('W');
    const height = Math.ceil(m.fontBoundingBoxAscent + m.fontBoundingBoxDescent);
    this.w = Math.max(1, Math.round(m.width));
    this.h = Math.max(1, Math.floor(height * style.lineHeight));
    this.spacing = this.fonts.map(font => {
      this.ctx.font = font;
      const advance = this.ctx.measureText('W').width;
      const monospace = Math.abs(this.ctx.measureText('i').width - advance) < 0.01;
      return monospace && 'letterSpacing' in this.ctx ? `${this.w - advance}px` : undefined;
    });
    this.baseline = Math.round((this.h - height) / 2 + m.fontBoundingBoxAscent);
    this.cellWidth = this.w / this.ratio;
    this.cellHeight = this.h / this.ratio;
    this.all = true;
  }

  /** Cell size in device pixels. */
  get deviceCell(): [number, number] { return [this.w, this.h]; }

  /** Repaint every row next time. */
  invalidate(): void { this.all = true; }

  resize(cols: number, rows: number): void {
    const width = cols * this.w, height = rows * this.h;
    if (this.canvas.width === width && this.canvas.height === height) return;
    this.canvas.width = width;
    this.canvas.height = height;
    this.canvas.style.width = `${width / this.ratio}px`;
    this.canvas.style.height = `${height / this.ratio}px`;
    this.all = true;
  }

  /** `touched` lists rows whose cursor, hover or highlights changed. */
  paint(frame: Frame, info: Info, cols: number, rows: number, cursor: Cursor, hover: Hover[] | undefined, marks: Mark[][], touched: Set<number>, lookup: Lookup): void {
    this.ctx.textBaseline = 'alphabetic';
    for (let y = 0; y < rows; y++) {
      if (!this.all && !frame.dirty[y] && !touched.has(y)) continue;
      this.row(frame.cells, info, cols, y, cursor, hover?.find(row => row.y === y), marks[y], lookup);
    }
    this.all = false;
  }

  private row(cells: Uint32Array, info: Info, cols: number, y: number, cursor: Cursor, hover: Hover | undefined, marks: Mark[] | undefined, lookup: Lookup): void {
    const { ctx, w, h } = this;
    const top = y * h, start = y * cols * CELL_WORDS;
    ctx.fillStyle = css(info.background);
    ctx.fillRect(0, top, cols * w, h);

    // Backgrounds first, merged into runs, so glyphs may overhang their cell.
    for (let x = 0; x < cols;) {
      const at = start + x * CELL_WORDS, bg = cells[at + 2], key = cells[at + 3] & (Flag.Selected | Flag.DefaultBg);
      let end = x + 1;
      while (end < cols) {
        const next = start + end * CELL_WORDS;
        if (cells[next + 2] !== bg || (cells[next + 3] & (Flag.Selected | Flag.DefaultBg)) !== key) break;
        end++;
      }
      if (key !== Flag.DefaultBg) {
        ctx.fillStyle = key & Flag.Selected ? this.style.selectionBackground : css(bg);
        ctx.fillRect(x * w, top, (end - x) * w, h);
      }
      x = end;
    }

    if (marks?.length) {
      ctx.fillStyle = this.style.searchMatchBackground;
      for (const { from, to } of marks) {
        // The current match is selected and keeps the selection colour.
        for (let x = from; x <= to; x++) if (!(cells[start + x * CELL_WORDS + 3] & Flag.Selected)) ctx.fillRect(x * w, top, w, h);
      }
    }

    // ASCII in one style is drawn as a run, which is far cheaper than per cell.
    let font = -1, run = '', runAt = 0, runColor = '';
    const setFont = (style: number, spacing: string) => {
      if (style !== font) ctx.font = this.fonts[font = style];
      if (ctx.letterSpacing !== spacing && 'letterSpacing' in ctx) ctx.letterSpacing = spacing;
    };
    const flush = () => {
      if (!run) return;
      ctx.fillStyle = runColor;
      ctx.fillText(run, runAt * w, top + this.baseline);
      run = '';
    };
    const block = cursor.visible && cursor.focused && info.cursorShape === 0 && cursor.y === y ? cursor.x : -1;
    if (block >= 0) {
      const wide = cells[start + block * CELL_WORDS + 3] & Flag.Wide ? 2 : 1;
      ctx.fillStyle = css(info.cursorColor);
      ctx.fillRect(block * w, top, w * wide, h);
    }
    for (let x = 0; x < cols; x++) {
      const at = start + x * CELL_WORDS, code = cells[at], flags = cells[at + 3];
      if (flags & Flag.Spacer) continue;
      if (flags & Flag.Image) {
        flush();
        x = this.picture(cells, start, cols, x, y, block, info, lookup);
        continue;
      }
      const underlined = hover && x >= hover.from && x < hover.to;
      const lines = flags & (Flag.Underline | Flag.DoubleUnderline | Flag.Undercurl | Flag.Dotted | Flag.Dashed | Flag.Strike | Flag.Link);
      if ((code === 32 || code === 0) && !lines && !underlined && !(flags & Flag.Cluster)) {
        if (run) run += ' ';
        continue;
      }
      const width = flags & Flag.Wide ? w * 2 : w;
      const color = x === block ? this.style.cursorAccent ?? css(info.background)
        : flags & Flag.Selected && this.style.selectionForeground || css(cells[at + 1]);
      const style = flags & 3;
      if (code > 32 && code < 127 && !lines && !underlined && !(flags & Flag.Cluster) && this.spacing[style] !== undefined) {
        if (style !== font || color !== runColor) flush();
        if (!run) { setFont(style, this.spacing[style]!); runAt = x; runColor = color; }
        run += String.fromCharCode(code);
        continue;
      }
      flush();
      ctx.fillStyle = color;
      if (code > 32) {
        const text = flags & Flag.Cluster ? lookup.text(x, y) : String.fromCodePoint(code);
        if (code < 0x2500 || code > 0x259f || !this.shape(text, code, x * w, top)) {
          setFont(style, '0px');
          ctx.fillText(text, x * w, top + this.baseline);
        }
      }
      if (lines || underlined) this.lines(flags, !!underlined, x * w, top, width);
    }

    flush();

    if (cursor.visible && cursor.y === y && block < 0) this.cursor(info, cursor, top);
  }

  /** Draw one row of a picture from column `from` on. Returns the last column it covers. */
  private picture(cells: Uint32Array, start: number, cols: number, from: number, y: number, block: number, info: Info, lookup: Lookup): number {
    const { ctx, w, h } = this, top = y * h;
    const first = start + from * CELL_WORDS, serial = cells[first], position = cells[first + 1];
    const flag = (x: number) => cells[start + x * CELL_WORDS + 3];
    let end = from + 1;
    while (end < cols && flag(end) & Flag.Image && cells[start + end * CELL_WORDS] === serial && cells[start + end * CELL_WORDS + 1] === position + end - from) end++;
    const placement = lookup.placement(from, y), picture = placement && lookup.picture(placement.image);
    if (picture) {
      const { width, height } = picture, [sx, sy, sw, sh] = placement.source, [dx, dy, dw, dh] = placement.dest;
      const left = (from - (position & 0xffff)) * w, up = top - (position >>> 16) * h;
      ctx.save();
      ctx.beginPath();
      ctx.rect(from * w, top, (end - from) * w, h);
      ctx.clip();
      ctx.imageSmoothingQuality = 'high';
      // Always draw it whole: smoothing separate parts would leave seams between rows.
      ctx.drawImage(picture, sx * width, sy * height, sw * width, sh * height,
        left + Math.round(dx * w), up + Math.round(dy * h), Math.max(1, Math.round(dw * w)), Math.max(1, Math.round(dh * h)));
      ctx.restore();
    }
    for (let x = from; x < end; x++) {
      if (x === block) { ctx.fillStyle = css(info.cursorColor); ctx.fillRect(x * w, top, w, h); }
      else if (flag(x) & Flag.Selected) {
        ctx.globalAlpha = 0.5;
        ctx.fillStyle = this.style.selectionBackground;
        ctx.fillRect(x * w, top, w, h);
        ctx.globalAlpha = 1;
      }
    }
    return end - 1;
  }

  private cursor(info: Info, cursor: Cursor, top: number): void {
    const { ctx, w, h } = this, line = Math.max(1, Math.round(this.ratio)), left = cursor.x * w;
    ctx.fillStyle = ctx.strokeStyle = css(info.cursorColor);
    if (!cursor.focused) {
      ctx.lineWidth = line;
      ctx.strokeRect(left + line / 2, top + line / 2, w - line, h - line);
    } else if (info.cursorShape === 1) ctx.fillRect(left, top + h - line * 2, w, line * 2);
    else ctx.fillRect(left, top, line * 2, h);
  }

  private lines(flags: number, hovered: boolean, left: number, top: number, width: number): void {
    const { ctx } = this, thick = Math.max(1, Math.round(this.ratio));
    const y = Math.min(top + this.baseline + thick * 2, top + this.h - thick);
    if (flags & Flag.Strike) ctx.fillRect(left, top + Math.round(this.baseline * 0.68), width, thick);
    if (flags & Flag.Undercurl) {
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = thick;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.bezierCurveTo(left + width / 2, y - thick * 3, left + width / 2, y + thick * 3, left + width, y);
      ctx.stroke();
    } else if (flags & (Flag.Dotted | Flag.Dashed) || (flags & Flag.Link && !hovered && !(flags & Flag.Underline))) {
      const step = flags & Flag.Dashed ? thick * 3 : thick;
      for (let x = left; x < left + width; x += step * 2) ctx.fillRect(x, y, Math.min(step, left + width - x), thick);
    } else if (hovered || flags & (Flag.Underline | Flag.DoubleUnderline)) {
      ctx.fillRect(left, y, width, thick);
      if (flags & Flag.DoubleUnderline) ctx.fillRect(left, y - thick * 2, width, thick);
    }
  }

  /** Draw lines and blocks to the cell edges, since fonts leave gaps between rows. */
  private shape(text: string, code: number, left: number, top: number): boolean {
    const { ctx, w, h } = this;
    const thick = Math.max(1, Math.round(this.ratio * this.style.fontSize / 14));
    const mx = left + ((w - thick) >> 1), my = top + ((h - thick) >> 1);
    const arms = BOX[text];
    if (arms) {
      if (arms & 1) ctx.fillRect(mx, top, thick, my + thick - top);
      if (arms & 4) ctx.fillRect(mx, my, thick, top + h - my);
      if (arms & 2) ctx.fillRect(mx, my, left + w - mx, thick);
      if (arms & 8) ctx.fillRect(left, my, mx + thick - left, thick);
      return true;
    }
    const corner = ROUND[text];
    if (corner) {
      const cx = mx + thick / 2, cy = my + thick / 2;
      const x = corner & 2 ? left + w : left, y = corner & 4 ? top + h : top;
      const radius = Math.min(Math.abs(x - cx), Math.abs(y - cy));
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = thick;
      ctx.beginPath();
      ctx.moveTo(cx, y);
      ctx.arcTo(cx, cy, x, cy, radius);
      ctx.lineTo(x, cy);
      ctx.stroke();
      return true;
    }
    if (code < 0x2580) return false;
    if (code === 0x2580) ctx.fillRect(left, top, w, Math.round(h / 2));
    else if (code <= 0x2588) { const n = Math.round(h * (code - 0x2580) / 8); ctx.fillRect(left, top + h - n, w, n); }
    else if (code <= 0x258f) ctx.fillRect(left, top, Math.round(w * (0x2590 - code) / 8), h);
    else if (code === 0x2590) { const n = Math.round(w / 2); ctx.fillRect(left + n, top, w - n, h); }
    else if (code <= 0x2593) {
      ctx.globalAlpha = (code - 0x2590) / 4;
      ctx.fillRect(left, top, w, h);
      ctx.globalAlpha = 1;
    } else if (code === 0x2594) ctx.fillRect(left, top, w, Math.round(h / 8));
    else if (code === 0x2595) { const n = Math.round(w / 8); ctx.fillRect(left + w - n, top, n, h); }
    else {
      const parts = QUADRANTS[code - 0x2596], hw = Math.round(w / 2), hh = Math.round(h / 2);
      if (parts & 1) ctx.fillRect(left, top, hw, hh);
      if (parts & 2) ctx.fillRect(left + hw, top, w - hw, hh);
      if (parts & 4) ctx.fillRect(left, top + hh, hw, h - hh);
      if (parts & 8) ctx.fillRect(left + hw, top + hh, w - hw, h - hh);
    }
    return true;
  }
}
