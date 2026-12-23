import { Color, Core, type EncodedImage, type Mode } from './core';
import { Emitter, type Disposable } from './emitter';
import { SearchText, searchPattern, type SearchOptions, type SearchResult } from './search';

export interface Theme {
  foreground?: string; background?: string; cursor?: string; cursorAccent?: string;
  selectionBackground?: string; selectionForeground?: string;
  /** Painted over the background of search matches, so it should be translucent. */
  searchMatchBackground?: string;
  scrollbarSliderBackground?: string;
  black?: string; red?: string; green?: string; yellow?: string;
  blue?: string; magenta?: string; cyan?: string; white?: string;
  brightBlack?: string; brightRed?: string; brightGreen?: string; brightYellow?: string;
  brightBlue?: string; brightMagenta?: string; brightCyan?: string; brightWhite?: string;
}

export interface TerminalOptions {
  cols?: number; rows?: number; scrollback?: number;
  fontFamily?: string; fontSize?: number; lineHeight?: number;
  fontWeight?: string | number; fontWeightBold?: string | number;
  cursorBlink?: boolean; cursorStyle?: 'block' | 'underline' | 'bar';
  drawBoldTextInBrightColors?: boolean;
  theme?: Theme;
  /** Send Alt as an Escape prefix on macOS instead of typing special characters. */
  macOptionIsMeta?: boolean;
  /** Ignore keyboard, mouse and paste input. */
  disableStdin?: boolean;
  /** Fit to the parent element whenever its size changes. */
  autoFit?: boolean;
  /** Show a scrollbar over the right edge while scrolled back or when the mouse is near. */
  scrollbar?: boolean;
  /** Let programs turn on the kitty keyboard protocol, which tells apart keys such as Enter and Shift+Enter. */
  kittyKeyboard?: boolean;
  /**
   * Send words while the keyboard is still composing them, with backspaces when it corrects them.
   * On by default on Android, where keyboards compose every word. Chinese, Japanese and Korean text waits.
   */
  liveComposition?: boolean;
  /** Show pictures sent as sixel or with the iTerm2 or kitty protocol. */
  images?: boolean;
  /** Accepted for xterm.js compatibility; has no effect. */
  allowProposedApi?: boolean;
}

export const DEFAULT_OPTIONS = {
  cols: 80, rows: 24, scrollback: 1000,
  fontFamily: 'monospace', fontSize: 15, lineHeight: 1, fontWeight: 'normal', fontWeightBold: 'bold',
  cursorBlink: false, cursorStyle: 'block', drawBoldTextInBrightColors: true, theme: {} as Theme,
  macOptionIsMeta: false, disableStdin: false, autoFit: false, scrollbar: true, kittyKeyboard: false, images: true, allowProposedApi: false,
  liveComposition: /Android/.test(globalThis.navigator?.userAgent ?? ''),
} satisfies Required<TerminalOptions>;

const ANSI: [keyof Theme, string][] = [
  ['black', '#2e3436'], ['red', '#cc0000'], ['green', '#4e9a06'], ['yellow', '#c4a000'],
  ['blue', '#3465a4'], ['magenta', '#75507b'], ['cyan', '#06989a'], ['white', '#d3d7cf'],
  ['brightBlack', '#555753'], ['brightRed', '#ef2929'], ['brightGreen', '#8ae234'], ['brightYellow', '#fce94f'],
  ['brightBlue', '#729fcf'], ['brightMagenta', '#ad7fa8'], ['brightCyan', '#34e2e2'], ['brightWhite', '#eeeeec'],
];

/** Parse #rgb and #rrggbb (an alpha suffix is ignored). */
export function parseColor(value: string | undefined, fallback: string): number {
  const hex = /^#([\da-f]{3}|[\da-f]{6}(?:[\da-f]{2})?)$/i.exec(value ?? '')?.[1] ?? fallback.slice(1);
  return parseInt(hex.length === 3 ? hex.replace(/./g, '$&$&') : hex.slice(0, 6), 16);
}

export class BufferLine {
  constructor(private readonly text: string, private readonly full: string, readonly isWrapped: boolean, readonly length: number) {}
  translateToString(trimRight = false): string { return trimRight ? this.text : this.full; }
}

/** Live view of the active screen and its scrollback, shaped like xterm.js' `IBuffer`. */
export class BufferView {
  constructor(private readonly core: Core, private readonly size: { cols: number; rows: number }) {}
  get type(): 'normal' | 'alternate' { return this.core.mode('altScreen') ? 'alternate' : 'normal'; }
  get cursorX(): number { return this.core.info().cursorX; }
  get cursorY(): number { return this.core.info().cursorY; }
  get baseY(): number { return this.core.info().history; }
  get viewportY(): number { const i = this.core.info(); return i.history - i.displayOffset; }
  get length(): number { return this.baseY + this.size.rows; }
  getLine(y: number): BufferLine | undefined {
    const full = y < 0 ? undefined : this.core.rowText(y, false);
    if (full === undefined) return undefined;
    return new BufferLine(full.replace(/ +$/, ''), full, y > 0 && this.core.rowWraps(y - 1), this.size.cols);
  }
}

/** Terminal state without a DOM. The browser `Terminal` extends it. */
export class HeadlessTerminal {
  cols: number;
  rows: number;
  /** Assign a property to change it at runtime, e.g. `options.fontSize = 14`. */
  readonly options: Required<TerminalOptions>;
  readonly buffer: { readonly active: BufferView };
  protected readonly core: Core;
  protected disposed = false;
  /** What to highlight, set by the last search. */
  protected searchPattern: RegExp | undefined;
  private addons: Disposable[] = [];

  protected readonly dataEmitter = new Emitter<string>();
  protected readonly binaryEmitter = new Emitter<string>();
  protected readonly selectionEmitter = new Emitter<void>();
  protected readonly scrollEmitter = new Emitter<number>();
  protected readonly renderEmitter = new Emitter<{ start: number; end: number }>();
  private readonly titleEmitter = new Emitter<string>();
  private readonly bellEmitter = new Emitter<void>();
  private readonly clipboardEmitter = new Emitter<string>();
  private readonly resizeEmitter = new Emitter<{ cols: number; rows: number }>();
  private readonly parsedEmitter = new Emitter<void>();
  /** Bytes to send to the PTY: typed input and replies to queries. */
  readonly onData = this.dataEmitter.event;
  /** Legacy mouse reports, whose characters are raw bytes rather than UTF-8. */
  readonly onBinary = this.binaryEmitter.event;
  readonly onTitleChange = this.titleEmitter.event;
  readonly onBell = this.bellEmitter.event;
  /** A program asked to set the clipboard (OSC 52). Nothing is copied unless you do so. */
  readonly onClipboard = this.clipboardEmitter.event;
  readonly onResize = this.resizeEmitter.event;
  readonly onSelectionChange = this.selectionEmitter.event;
  readonly onScroll = this.scrollEmitter.event;
  readonly onRender = this.renderEmitter.event;
  readonly onWriteParsed = this.parsedEmitter.event;

  constructor(options: TerminalOptions = {}) {
    const values = { ...DEFAULT_OPTIONS, ...options } as Required<TerminalOptions>;
    this.cols = Math.max(2, Math.floor(values.cols));
    this.rows = Math.max(1, Math.floor(values.rows));
    this.core = new Core(this.cols, this.rows, values.scrollback, {
      data: text => this.dataEmitter.fire(text),
      title: text => this.titleEmitter.fire(text),
      bell: () => this.bellEmitter.fire(),
      clipboard: text => this.clipboardEmitter.fire(text),
      image: image => this.imageAdded(image),
      imageFree: id => this.imageFreed(id),
    }, () => this.refresh());
    this.buffer = { active: new BufferView(this.core, this) };
    this.options = new Proxy(values, {
      set: (target, key, value) => {
        if ((target as any)[key] === value) return true;
        (target as any)[key] = value;
        this.applyOptions();
        return true;
      },
    });
    this.pushOptions(values);
  }

  private pushOptions(o: Required<TerminalOptions>): void {
    this.core.setOptions(o.scrollback, ['block', 'underline', 'bar'].indexOf(o.cursorStyle), o.cursorBlink, o.drawBoldTextInBrightColors, o.kittyKeyboard, o.images);
    ANSI.forEach(([name, fallback], i) => this.core.setColor(i, parseColor(o.theme[name], fallback)));
    const foreground = parseColor(o.theme.foreground, '#ffffff');
    this.core.setColor(Color.Foreground, foreground);
    this.core.setColor(Color.Background, parseColor(o.theme.background, '#000000'));
    this.core.setColor(Color.Cursor, parseColor(o.theme.cursor, '#ffffff'));
  }

  /** The headless terminal lets pictures take up their cells, but does not decode them. */
  protected imageAdded(_image: EncodedImage): void {}
  protected imageFreed(_id: number): void {}

  protected applyOptions(): void {
    this.pushOptions(this.options);
    this.refresh();
  }

  /** Schedule a repaint; the headless terminal has nothing to paint. */
  refresh(): void {}

  get modes() {
    const modes = this.core.info().modes;
    const on = (name: Mode) => this.core.mode(name, modes);
    return {
      applicationCursorKeysMode: on('appCursor'),
      applicationKeypadMode: on('appKeypad'),
      bracketedPasteMode: on('bracketedPaste'),
      insertMode: on('insert'),
      originMode: on('origin'),
      sendFocusMode: on('focusEvents'),
      wraparoundMode: on('wraparound'),
      mouseTrackingMode: on('mouseMotion') ? 'any' : on('mouseDrag') ? 'drag' : on('mouseClick') ? 'vt200' : 'none',
    } as const;
  }

  /** Parse output. The buffer is up to date on return; `callback` runs right after. */
  write(data: string | Uint8Array, callback?: () => void): void {
    if (this.disposed) return;
    if (data.length) this.core.write(data);
    this.refresh();
    this.parsedEmitter.fire();
    if (callback) queueMicrotask(callback);
  }
  writeln(data: string, callback?: () => void): void { this.write(data + '\r\n', callback); }

  /** Send text to the PTY as if typed. */
  input(data: string): void {
    if (this.disposed || this.options.disableStdin) return;
    this.scrollToBottom();
    this.dataEmitter.fire(data);
  }

  paste(text: string): void {
    // Strip Escape so that pasted text cannot end bracketed paste and run commands.
    const clean = text.replace(/\r?\n/g, '\r').replace(/\x1b/g, '');
    this.input(this.core.mode('bracketedPaste') ? `\x1b[200~${clean}\x1b[201~` : clean);
  }

  resize(cols: number, rows: number): void {
    cols = Math.max(2, Math.floor(cols));
    rows = Math.max(1, Math.floor(rows));
    if (!Number.isFinite(cols + rows)) throw new Error('resize needs finite numbers');
    if (this.disposed || (cols === this.cols && rows === this.rows)) return;
    this.core.resize(cols, rows);
    this.cols = cols;
    this.rows = rows;
    this.refresh();
    this.resizeEmitter.fire({ cols, rows });
  }

  /** Negative scrolls up into the scrollback, positive scrolls down. */
  scrollLines(lines: number): void {
    const before = this.core.info().displayOffset;
    this.core.scroll(-Math.trunc(lines));
    this.scrolled(before);
  }
  scrollPages(pages: number): void { this.scrollLines(pages * (this.rows - 1)); }
  scrollToTop(): void { this.scrollLines(-this.core.info().history); }
  scrollToBottom(): void {
    const before = this.core.info().displayOffset;
    if (before) { this.core.scrollToBottom(); this.scrolled(before); }
  }
  private scrolled(before: number): void {
    const info = this.core.info();
    if (info.displayOffset === before) return;
    this.refresh();
    this.scrollEmitter.fire(info.history - info.displayOffset);
  }

  /** Drop the scrollback and everything above the prompt line. */
  clear(): void { this.core.clear(); this.refresh(); }
  reset(): void {
    if (this.disposed) return;
    // Otherwise an update its program never finished would swallow the reset.
    this.core.flushSync();
    // CAN first abandons a partly received escape sequence.
    this.write('\x18\x1bc');
  }

  hasSelection(): boolean { return this.getSelection() !== ''; }
  getSelection(): string { return this.core.selectionText(); }
  selectAll(): void { this.core.selectAll(); this.selectionChanged(); }
  clearSelection(): void { this.core.selectClear(); this.selectionChanged(); }
  protected selectionChanged(): void { this.refresh(); this.selectionEmitter.fire(); }

  /**
   * Select the next match below the selection, wrapping around at the end, and
   * scroll to it. Without a selection it starts at the top of the view. All
   * matches stay highlighted until `clearSearch`. Returns undefined if nothing
   * matches or a regular expression is invalid.
   */
  findNext(query: string, options: SearchOptions = {}): SearchResult | undefined { return this.find(query, options, true); }
  /** Like `findNext`, but upwards, and starting at the bottom of the view. */
  findPrevious(query: string, options: SearchOptions = {}): SearchResult | undefined { return this.find(query, options, false); }
  /** Remove the highlights. The last match stays selected. */
  clearSearch(): void { this.searchPattern = undefined; this.refresh(); }

  private find(query: string, options: SearchOptions, forward: boolean): SearchResult | undefined {
    const pattern = this.searchPattern = searchPattern(query, options);
    const { history, displayOffset } = this.core.info(), top = history - displayOffset;
    const text = pattern && new SearchText(this.core, 0, history + this.rows);
    const matches = pattern ? text!.matches(pattern) : [];
    if (!matches.length) { this.clearSelection(); return undefined; }
    const selected = this.core.selectionStart();
    const origin = selected ? text!.offset(selected.row, selected.x) : text!.offset(forward ? top : top + this.rows, 0);
    const stay = !selected || options.incremental;
    // The first match below, and for searching upwards the one before it.
    const below = matches.findIndex(([start]) => start > origin || (start === origin && forward === !!stay));
    const index = forward ? Math.max(0, below) : (below > 0 ? below : matches.length) - 1;
    const cells = text!.cells(matches[index]), first = cells[0], last = cells.at(-1)!;
    this.core.selectRange(first.row, first.from, last.row, last.to);
    if (first.row < top || last.row >= top + this.rows) this.scrollLines(first.row - Math.floor(this.rows / 2) - top);
    this.selectionChanged();
    return { index, count: matches.length };
  }

  loadAddon(addon: { activate(terminal: any): void; dispose(): void }): void {
    addon.activate(this);
    this.addons.push(addon);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const addon of this.addons) addon.dispose();
    this.core.dispose();
  }
}
