// Typed wrapper around the wasm module built from crates/termen-core.
import wasmBytes from '../dist/termen.wasm';

export const CELL_WORDS = 4;

/** Frame flag bits, mirrored from crates/termen-core/src/lib.rs. */
export const Flag = {
  Bold: 1, Italic: 1 << 1, Underline: 1 << 2, Strike: 1 << 3, Wide: 1 << 4, Spacer: 1 << 5,
  Selected: 1 << 6, Link: 1 << 7, Cluster: 1 << 8, DefaultBg: 1 << 9, Undercurl: 1 << 10,
  DoubleUnderline: 1 << 11, Dotted: 1 << 12, Dashed: 1 << 13,
  /** Part of a picture; see `Core.placement`. */
  Image: 1 << 14,
} as const;

export const Color = { Foreground: 256, Background: 257, Cursor: 258 } as const;

const MODES = [
  'showCursor', 'appCursor', 'appKeypad', 'mouseClick', 'mouseDrag', 'mouseMotion', 'sgrMouse',
  'bracketedPaste', 'focusEvents', 'altScreen', 'alternateScroll', 'insert', 'origin', 'wraparound',
  'kittyDisambiguate', 'kittyEvents', 'kittyAlternates', 'kittyAllKeys', 'kittyText',
] as const;
export type Mode = (typeof MODES)[number];
const KITTY_MODES = MODES.slice(-5);

export interface CoreEvents {
  data(text: string): void;
  title(text: string): void;
  bell(): void;
  clipboard(text: string): void;
  image(image: EncodedImage): void;
  /** Nothing refers to the picture any more. */
  imageFree(id: number): void;
}

/** A picture sent by a program. The formats are listed in images.ts. */
export interface EncodedImage { id: number; width: number; height: number; format: number; data: Uint8Array<ArrayBuffer> }

type Box = [left: number, top: number, width: number, height: number];
/** `source` is in fractions of the picture, and `dest` in cells from its top left cell. */
export interface Placement { image: number; source: Box; dest: Box }

export interface Info {
  cursorX: number; cursorY: number; displayOffset: number; history: number; modes: number;
  cursorShape: number; cursorBlink: boolean; cursorColor: number; background: number;
}

export interface Frame { cells: Uint32Array; dirty: Uint8Array; dirtyRows: number }

type Fn = (...args: number[]) => number;
type Exports = Record<string, Fn> & { memory: WebAssembly.Memory };

let compiled: WebAssembly.Module | undefined;
let modeBits: Record<Mode, number> | undefined;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const NONE = 0xffffffff;

/**
 * Compile the wasm off the main thread. Optional: without it the first
 * Terminal compiles synchronously, which takes a few milliseconds.
 */
export async function init(): Promise<void> {
  compiled ??= await WebAssembly.compile(wasmBytes);
}

export class Core {
  private readonly wasm: Exports;
  private ptr: number;
  private highSurrogate = '';
  private syncTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(cols: number, rows: number, scrollback: number, private readonly events: CoreEvents, private readonly onSyncFlush: () => void) {
    compiled ??= new WebAssembly.Module(wasmBytes);
    this.wasm = new WebAssembly.Instance(compiled).exports as unknown as Exports;
    modeBits ??= Object.fromEntries(MODES.map((name, i) => [name, this.wasm.tm_mode_bit(i)])) as Record<Mode, number>;
    this.ptr = this.wasm.tm_new(cols, rows, scrollback);
  }

  /** Call an export with this terminal. Results are normalized to unsigned. */
  private call(name: string, ...args: number[]): number {
    if (!this.ptr) throw new Error('Terminal is disposed');
    return this.wasm[name](this.ptr, ...args) >>> 0;
  }

  write(data: string | Uint8Array): void {
    let length: number;
    if (typeof data === 'string') {
      // A surrogate pair may be split across two writes.
      if (this.highSurrogate) { data = this.highSurrogate + data; this.highSurrogate = ''; }
      const last = data.charCodeAt(data.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) { this.highSurrogate = data.slice(-1); data = data.slice(0, -1); }
      const capacity = data.length * 3;
      const at = this.call('tm_input', capacity);
      length = encoder.encodeInto(data, new Uint8Array(this.wasm.memory.buffer, at, capacity)).written;
    } else {
      const at = this.call('tm_input', data.length);
      new Uint8Array(this.wasm.memory.buffer, at, data.length).set(data);
      length = data.length;
    }
    this.call('tm_write', length);
    this.scheduleSyncFlush();
    this.dispatch();
  }

  /** Programs that begin a synchronized update and never end it must not freeze the screen. */
  private scheduleSyncFlush(): void {
    clearTimeout(this.syncTimer);
    if (!this.call('tm_sync_pending')) return;
    this.syncTimer = setTimeout(() => {
      this.flushSync();
      this.onSyncFlush();
    }, 150);
  }

  /** Apply a held-back synchronized update now. */
  flushSync(): void {
    clearTimeout(this.syncTimer);
    this.call('tm_sync_flush');
    this.dispatch();
  }

  private dispatch(): void {
    const length = this.call('tm_events_len');
    if (!length) return;
    // Copy first: a listener may write again and move the wasm memory.
    const bytes = new Uint8Array(this.wasm.memory.buffer, this.call('tm_events'), length).slice();
    this.call('tm_events_clear');
    const view = new DataView(bytes.buffer);
    for (let at = 0; at < length;) {
      const kind = bytes[at];
      const size = view.getUint32(at + 1, true);
      const payload = bytes.subarray(at + 5, at + 5 + size);
      if (kind === 5 || kind === 6) {
        const [id, width, height, format] = [0, 4, 8, 12].map(i => i < size ? view.getUint32(at + 5 + i, true) : 0);
        at += 5 + size;
        if (kind === 5) this.events.image({ id, width, height, format, data: payload.subarray(16) });
        else this.events.imageFree(id);
        continue;
      }
      const text = decoder.decode(payload);
      at += 5 + size;
      if (kind === 1) this.events.data(text);
      else if (kind === 2) this.events.title(text);
      else if (kind === 3) this.events.bell();
      else if (kind === 4) this.events.clipboard(text);
    }
  }

  private text(length: number): string | undefined {
    if (length === NONE) return undefined;
    return decoder.decode(new Uint8Array(this.wasm.memory.buffer, this.call('tm_text'), length));
  }

  resize(cols: number, rows: number): void { this.call('tm_resize', cols, rows); }

  /** Copied out, since any later call may grow the wasm memory and detach views. */
  render(cols: number, rows: number): Frame {
    const dirtyRows = this.call('tm_render');
    const cells = this.call('tm_frame'), dirty = this.call('tm_dirty');
    const { buffer } = this.wasm.memory;
    return { cells: new Uint32Array(buffer, cells, cols * rows * CELL_WORDS).slice(), dirty: new Uint8Array(buffer, dirty, rows).slice(), dirtyRows };
  }

  info(): Info {
    const at = this.call('tm_info');
    const v = new Uint32Array(this.wasm.memory.buffer, at, 8);
    return {
      cursorX: v[0], cursorY: v[1], displayOffset: v[2], history: v[3], modes: v[4],
      cursorShape: v[5] & 0xff, cursorBlink: v[5] > 0xff, cursorColor: v[6], background: v[7],
    };
  }

  mode(name: Mode, modes = this.info().modes): boolean { return (modes & modeBits![name]) !== 0; }
  /** Flags of the kitty keyboard protocol, as the protocol numbers them. */
  keyboardFlags(): number {
    const { modes } = this.info();
    return KITTY_MODES.reduce((flags, name, i) => flags | (this.mode(name, modes) ? 1 << i : 0), 0);
  }
  rowText(index: number, trim: boolean): string | undefined { return this.text(this.call('tm_row_text', index, trim ? 1 : 0)); }
  rowWraps(index: number): boolean { return this.call('tm_row_wraps', index) !== 0; }
  private units(): Uint32Array {
    const at = this.call('tm_units'), length = this.call('tm_units_len');
    return new Uint32Array(this.wasm.memory.buffer, at, length).slice();
  }
  /**
   * Text of some rows. Wrapped rows run together and other rows end in a newline.
   * `lengths` holds the length of each row in that text.
   */
  scan(start: number, count: number): { text: string; lengths: Uint32Array } {
    const text = this.text(this.call('tm_scan', start, count))!;
    return { text, lengths: this.units() };
  }
  /** First column, and last column in the high 16 bits, behind each character of a row. */
  rowColumns(index: number): Uint32Array { this.call('tm_row_columns', index); return this.units(); }
  cellText(x: number, y: number): string { return this.text(this.call('tm_cell_text', x, y)) ?? ''; }
  cellLink(x: number, y: number): string | undefined { return this.text(this.call('tm_cell_link', x, y)); }
  /** The picture shown in a cell of the view. */
  placement(x: number, y: number): Placement | undefined {
    const at = this.call('tm_placement', x, y), { buffer } = this.wasm.memory;
    const image = new Uint32Array(buffer, at, 1)[0], box = [...new Float32Array(buffer, at + 4, 8)];
    return image ? { image, source: box.slice(0, 4) as Box, dest: box.slice(4) as Box } : undefined;
  }
  /** Positive scrolls towards older output. */
  scroll(lines: number): void { this.call('tm_scroll', lines); }
  scrollToBottom(): void { this.call('tm_scroll_bottom'); }
  clear(): void { this.call('tm_clear'); }
  selectStart(x: number, y: number, right: boolean, kind: number): void { this.call('tm_select_start', x, y, right ? 1 : 0, kind); }
  selectUpdate(x: number, y: number, right: boolean): void { this.call('tm_select_update', x, y, right ? 1 : 0); }
  selectAll(): void { this.call('tm_select_all'); }
  /** Both ends are buffer lines and columns, and included. */
  selectRange(from: number, fromX: number, to: number, toX: number): void { this.call('tm_select_range', from, fromX, to, toX); }
  selectionStart(): { row: number; x: number } | undefined {
    this.call('tm_selection_start');
    const [row, x] = this.units();
    return row === undefined ? undefined : { row, x };
  }
  selectClear(): void { this.call('tm_select_clear'); }
  selectionText(): string { return this.text(this.call('tm_selection_text')) ?? ''; }
  setColor(index: number, rgb: number): void { this.call('tm_set_color', index, rgb); }
  /** Pixels per cell, reported to programs and used to size pictures. */
  setCellSize(width: number, height: number): void { this.call('tm_set_cell_px', width, height); }
  setOptions(scrollback: number, shape: number, blink: boolean, boldIsBright: boolean, kittyKeyboard: boolean, images: boolean): void {
    this.call('tm_set_options', scrollback, shape, blink ? 1 : 0, boldIsBright ? 1 : 0, kittyKeyboard ? 1 : 0, images ? 1 : 0);
  }

  dispose(): void {
    clearTimeout(this.syncTimer);
    // The instance owns its memory, so dropping it frees everything.
    this.ptr = 0;
  }
}
