import { Emitter, type Disposable } from './emitter';
import { HeadlessTerminal, parseColor, type TerminalOptions } from './headless';
import type { EncodedImage, Frame, Info } from './core';
import { ImageStore } from './images';
import { encodeKey, encodeKittyKey, KeyEvent, type KittyContext } from './keyboard';
import { Renderer, type Hover, type Lookup, type Mark, type Style } from './renderer';
import { Scrollbar } from './scrollbar';
import { SearchText } from './search';

const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>`{}|\\^│]+/g;
/** Scripts whose composition is a draft to pick from, not text being typed. */
const DRAFT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;
const isMac = () => /Mac|iP(hone|ad|od)/.test(globalThis.navigator?.platform ?? '');

/** A link under the mouse, with its cells on each row. */
interface Link { uri: string; rows: Hover[] }

export class Terminal extends HeadlessTerminal {
  element: HTMLElement | undefined;
  /** Receives keyboard, IME and clipboard input. */
  textarea: HTMLTextAreaElement | undefined;
  private renderer: Renderer | undefined;
  private preedit: HTMLElement | undefined;
  private keyHandler: ((event: KeyboardEvent) => boolean) | undefined;
  private linkHandler = (_event: MouseEvent, uri: string) => { window.open(uri, '_blank', 'noopener,noreferrer'); };
  private frameRequest = 0;
  private blinkTimer: ReturnType<typeof setInterval> | undefined;
  private blinkOn = true;
  private focused = false;
  private composing = false;
  /** The part of the composition that was already sent. */
  private composed = '';
  private lastCursor = -1;
  private hover: Link | undefined;
  private touched = new Set<number>();
  private marks: Mark[][] = [];
  private markedPattern: RegExp | undefined;
  private scrollbar: Scrollbar | undefined;
  private readonly images = new ImageStore(() => { this.renderer?.invalidate(); this.refresh(); });
  private readonly lookup: Lookup = {
    text: (x, y) => this.core.cellText(x, y),
    placement: (x, y) => this.core.placement(x, y),
    picture: id => this.images.get(id),
  };
  private wheelRemainder = 0;
  private lastMouseCell = '';
  private cleanup: (() => void)[] = [];
  private readonly keyEmitter = new Emitter<{ key: string; domEvent: KeyboardEvent }>();
  readonly onKey = this.keyEmitter.event;

  constructor(options: TerminalOptions = {}) { super(options); }

  /** Return false from the handler to stop the terminal from handling a key. */
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void { this.keyHandler = handler; }
  /** Replace what a Cmd/Ctrl+click on a link does. The default opens a new tab. */
  setLinkHandler(handler: (event: MouseEvent, uri: string) => void): void { this.linkHandler = handler; }

  open(parent: HTMLElement): void {
    if (this.element) { parent.append(this.element); return; }
    const doc = parent.ownerDocument;
    const root = doc.createElement('div');
    root.className = 'termen';
    root.style.cssText = 'position:relative;overflow:hidden;width:100%;height:100%;cursor:text;user-select:none;-webkit-user-select:none';
    const area = doc.createElement('textarea');
    area.setAttribute('aria-label', 'Terminal input');
    for (const name of ['autocapitalize', 'autocomplete', 'autocorrect']) area.setAttribute(name, 'off');
    area.spellcheck = false;
    // 16px stops iOS from zooming the page on focus.
    area.style.cssText = 'position:absolute;opacity:0;width:1px;height:1em;padding:0;border:0;margin:0;resize:none;outline:0;overflow:hidden;white-space:nowrap;font-size:16px;z-index:-1';
    const preedit = doc.createElement('div');
    preedit.style.cssText = 'position:absolute;display:none;white-space:pre;text-decoration:underline;z-index:1;pointer-events:none';
    this.renderer = new Renderer(doc, this.style());
    this.scrollbar = new Scrollbar(root, line => this.scrollLines(line - this.buffer.active.viewportY));
    root.append(this.renderer.canvas, area, preedit, this.scrollbar.element);
    parent.append(root);
    this.element = root;
    this.textarea = area;
    this.preedit = preedit;
    this.layout();
    this.bindKeyboard(area);
    this.bindMouse(root);
    this.watch(parent);
    this.updateBlink();
  }

  private listen<K extends keyof HTMLElementEventMap>(target: HTMLElement | Document, type: K, handler: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions): void {
    target.addEventListener(type, handler as EventListener, options);
    this.cleanup.push(() => target.removeEventListener(type, handler as EventListener, options));
  }

  private style(): Style {
    const o = this.options;
    return {
      fontFamily: o.fontFamily, fontSize: o.fontSize, lineHeight: o.lineHeight, fontWeight: o.fontWeight, fontWeightBold: o.fontWeightBold,
      selectionBackground: o.theme.selectionBackground ?? '#4d6a94', selectionForeground: o.theme.selectionForeground,
      searchMatchBackground: o.theme.searchMatchBackground ?? 'rgba(255, 200, 0, 0.4)', cursorAccent: o.theme.cursorAccent,
    };
  }

  private layout(): void {
    const { renderer, element } = this;
    if (!renderer || !element) return;
    renderer.setStyle(this.style());
    // Device pixels, so that pictures are sharp and one of their pixels is one on the screen.
    this.core.setCellSize(...renderer.deviceCell);
    const background = parseColor(this.options.theme.background, '#000000');
    element.style.backgroundColor = '#' + background.toString(16).padStart(6, '0');
    const foreground = parseColor(this.options.theme.foreground, '#ffffff').toString(16).padStart(6, '0');
    this.scrollbar?.setStyle(this.options.scrollbar, this.options.theme.scrollbarSliderBackground ?? `#${foreground}80`);
    if (this.options.autoFit) this.fit();
    this.refresh();
  }

  private watch(parent: HTMLElement): void {
    const win = parent.ownerDocument.defaultView!;
    if (win.ResizeObserver) {
      const observer = new win.ResizeObserver(() => { if (this.options.autoFit) this.fit(); });
      observer.observe(parent);
      this.cleanup.push(() => observer.disconnect());
    }
    // Zooming, or moving to another display, changes the pixel ratio.
    let query: MediaQueryList | undefined;
    const changed = () => { this.layout(); arm(); };
    const arm = () => {
      query?.removeEventListener('change', changed);
      query = win.matchMedia?.(`(resolution: ${win.devicePixelRatio}dppx)`);
      query?.addEventListener('change', changed);
    };
    arm();
    this.cleanup.push(() => query?.removeEventListener('change', changed));
    // Glyph metrics are wrong until a web font has loaded.
    parent.ownerDocument.fonts?.ready.then(() => { if (!this.disposed) this.layout(); });
  }

  protected override applyOptions(): void {
    super.applyOptions();
    this.layout();
    this.updateBlink();
  }

  /** Grid size that fills the parent, or undefined while it is hidden. */
  proposeDimensions(): { cols: number; rows: number } | undefined {
    const parent = this.element?.parentElement;
    if (!parent || !this.renderer) return undefined;
    const style = getComputedStyle(parent);
    const width = parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const height = parent.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    if (!(width > 0 && height > 0)) return undefined;
    return { cols: Math.max(2, Math.floor(width / this.renderer.cellWidth)), rows: Math.max(1, Math.floor(height / this.renderer.cellHeight)) };
  }
  fit(): void {
    const size = this.proposeDimensions();
    if (size) this.resize(size.cols, size.rows);
  }

  // --- painting ---

  protected override imageAdded(image: EncodedImage): void { this.images.add(image); }
  protected override imageFreed(id: number): void { this.images.delete(id); }

  override refresh(): void {
    if (this.renderer && !this.frameRequest && !this.disposed) this.frameRequest = requestAnimationFrame(() => this.paint());
  }

  private paint(): void {
    this.frameRequest = 0;
    const { renderer, core, cols, rows, touched } = this;
    if (!renderer || this.disposed) return;
    renderer.resize(cols, rows);
    const info = core.info();
    const y = info.cursorY + info.displayOffset;
    const visible = core.mode('showCursor', info.modes) && y < rows && (!this.composing || !!this.composed) && (!info.cursorBlink || !this.focused || this.blinkOn);
    if (this.lastCursor >= 0) touched.add(this.lastCursor);
    if (visible) touched.add(y);
    this.lastCursor = visible ? y : -1;
    const frame = core.render(cols, rows);
    this.updateMarks(frame, info);
    renderer.paint(frame, info, cols, rows, { visible, focused: this.focused, x: info.cursorX, y }, this.hover?.rows, this.marks, touched, this.lookup);
    touched.clear();
    this.scrollbar?.update(info.history, info.history - info.displayOffset, rows, rows * renderer.cellHeight);
    const { textarea } = this;
    if (textarea) {
      // Keep the IME candidate window next to the cursor.
      textarea.style.left = `${Math.min(info.cursorX, cols - 1) * renderer.cellWidth}px`;
      textarea.style.top = `${Math.min(y, rows - 1) * renderer.cellHeight}px`;
    }
    this.renderEmitter.fire({ start: 0, end: rows - 1 });
  }

  /** Find the search matches in view again, since output and scrolling move them. */
  private updateMarks(frame: Frame, info: Info): void {
    const { core, rows, searchPattern: pattern, marks: old } = this;
    if (pattern === this.markedPattern && (!pattern || !frame.dirtyRows)) return;
    this.markedPattern = pattern;
    const marks: Mark[][] = Array.from({ length: rows }, () => []);
    if (pattern) {
      const top = info.history - info.displayOffset;
      let first = top, end = top + rows;
      while (first > 0 && core.rowWraps(first - 1)) first--;
      while (core.rowWraps(end - 1)) end++;
      const text = new SearchText(core, first, end - first);
      for (const match of text.matches(pattern)) for (const { row, from, to } of text.cells(match)) marks[row - top]?.push({ from, to });
    }
    const key = (row: Mark[] | undefined) => (row ?? []).map(m => `${m.from}-${m.to}`).join();
    marks.forEach((row, y) => { if (key(row) !== key(old[y])) this.touched.add(y); });
    this.marks = marks;
  }

  private updateBlink(): void {
    clearInterval(this.blinkTimer);
    this.blinkOn = true;
    if (this.focused) this.blinkTimer = setInterval(() => {
      if (!this.core.info().cursorBlink) return;
      this.blinkOn = !this.blinkOn;
      this.refresh();
    }, 600);
  }

  // --- keyboard, IME and clipboard ---

  focus(): void { this.textarea?.focus({ preventScroll: true }); }
  blur(): void { this.textarea?.blur(); }

  private type(data: string): void {
    this.updateBlink();
    if (this.hasSelection()) this.clearSelection();
    this.input(data);
  }

  private bindKeyboard(area: HTMLTextAreaElement): void {
    let handledDelete = false;
    // Keys whose press reached the terminal, so that only their release is reported.
    const pressed = new Set<string>();
    this.listen(area, 'keydown', e => {
      if (this.keyHandler?.(e) === false) return;
      if (e.isComposing || e.keyCode === 229) return;
      // Handled keys stop here, so page shortcuts do not fire as well.
      if (this.shortcut(e)) { e.preventDefault(); e.stopPropagation(); return; }
      if (this.isPaste(e)) { e.stopPropagation(); return; }
      const data = this.encode(e, e.repeat ? KeyEvent.Repeat : KeyEvent.Press);
      if (e.code && e.key !== 'Dead' && (data !== undefined || !e.metaKey)) pressed.add(e.code);
      if (data === undefined) return;
      if (/^(Shift|Control|Alt|AltGraph|Meta|CapsLock|NumLock|ScrollLock)$/.test(e.key)) {
        // Not typing, so keep the selection and the scroll position.
        if (!this.options.disableStdin) this.dataEmitter.fire(data);
        return;
      }
      handledDelete = true;
      e.preventDefault();
      e.stopPropagation();
      this.keyEmitter.fire({ key: data, domEvent: e });
      this.type(data);
    });
    this.listen(area, 'keyup', e => {
      handledDelete = false;
      const known = pressed.delete(e.code);
      if (this.keyHandler?.(e) === false || !known || this.options.disableStdin) return;
      const data = this.encode(e, KeyEvent.Release);
      if (data !== undefined) this.dataEmitter.fire(data);
    });
    this.listen(area, 'beforeinput', e => {
      // Mobile keyboards report Backspace only here, not as a key press.
      if (!this.composing && !handledDelete && (e as InputEvent).inputType === 'deleteContentBackward') { e.preventDefault(); this.type('\x7f'); }
    });
    this.listen(area, 'input', () => { if (!this.composing) this.flush(area); });
    this.listen(area, 'compositionstart', () => { this.composing = true; this.composed = ''; this.showPreedit(''); });
    this.listen(area, 'compositionupdate', e => {
      const live = this.options.liveComposition && !DRAFT.test(e.data);
      if (this.options.liveComposition) this.amend(live ? e.data : '');
      this.showPreedit(live ? '' : e.data);
    });
    this.listen(area, 'compositionend', () => {
      this.composing = false;
      this.preedit!.style.display = 'none';
      this.flush(area);
      this.refresh();
    });
    this.listen(area, 'paste', e => {
      e.preventDefault();
      e.stopPropagation();
      const text = e.clipboardData?.getData('text/plain');
      if (text) this.paste(text);
      area.value = '';
    });
    this.listen(area, 'copy', e => {
      const text = this.getSelection();
      if (!text) return;
      e.preventDefault();
      e.clipboardData?.setData('text/plain', text);
    });
    const focus = (on: boolean) => {
      this.focused = on;
      this.updateBlink();
      if (!on) { clearInterval(this.blinkTimer); pressed.clear(); }
      if (this.core.mode('focusEvents')) this.dataEmitter.fire(on ? '\x1b[I' : '\x1b[O');
      this.refresh();
    };
    this.listen(area, 'focus', () => focus(true));
    this.listen(area, 'blur', () => focus(false));
  }

  private encode(e: KeyboardEvent, type: KittyContext['type']): string | undefined {
    const mac = isMac(), altIsMeta = !mac || this.options.macOptionIsMeta, appCursor = this.core.mode('appCursor');
    const flags = this.core.keyboardFlags();
    if (!flags) return type === KeyEvent.Release ? undefined : encodeKey(e, appCursor, altIsMeta);
    return encodeKittyKey(e, {
      flags, type, appCursor, altIsMeta, mac,
      // Firefox on macOS reports Option as AltGraph.
      altGraph: !mac && e.getModifierState('AltGraph'), capsLock: e.getModifierState('CapsLock'), numLock: e.getModifierState('NumLock'),
    });
  }

  private flush(area: HTMLTextAreaElement): void {
    const text = area.value;
    area.value = '';
    this.amend(text.replace(/\n/g, '\r'));
    this.composed = '';
  }

  /** Turn what was sent of the composition into `text`. */
  private amend(text: string): void {
    const old = [...this.composed], next = [...text];
    let same = 0;
    while (same < old.length && old[same] === next[same]) same++;
    this.composed = text;
    // One at a time, as if typed: programs may take a longer chunk for a paste.
    for (let i = same; i < old.length; i++) this.type('\x7f');
    if (same < next.length) this.type(next.slice(same).join(''));
  }

  private showPreedit(text: string): void {
    const { preedit, renderer, textarea, options } = this;
    if (!preedit || !renderer || !textarea) return;
    preedit.textContent = text;
    preedit.style.display = text ? 'block' : 'none';
    preedit.style.left = textarea.style.left;
    preedit.style.top = textarea.style.top;
    preedit.style.font = `${options.fontSize}px/${renderer.cellHeight}px ${options.fontFamily}`;
    preedit.style.color = options.theme.foreground ?? '#ffffff';
    preedit.style.background = options.theme.background ?? '#000000';
    this.refresh();
  }

  /** Keys the terminal itself uses: scrolling, and copy where Ctrl+C is taken. */
  private shortcut(e: KeyboardEvent): boolean {
    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !this.core.mode('altScreen')) {
      if (e.key === 'PageUp') { this.scrollPages(-1); return true; }
      if (e.key === 'PageDown') { this.scrollPages(1); return true; }
    }
    if (isMac() && e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'a') { this.selectAll(); return true; }
    if (!isMac() && e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
      const text = this.getSelection();
      if (text) void navigator.clipboard?.writeText(text).catch(() => {});
      return true;
    }
    return false;
  }

  /** Ctrl+Shift+V: browsers then fire a paste event, unless the key press is cancelled. */
  private isPaste(e: KeyboardEvent): boolean {
    if (isMac() || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return false;
    // Layouts without Latin letters go by the physical key.
    return e.key.toLowerCase() === 'v' || (e.code === 'KeyV' && e.key > '\x7f');
  }

  // --- mouse and links ---

  private cell(e: MouseEvent): { x: number; y: number; right: boolean } {
    const box = this.renderer!.canvas.getBoundingClientRect();
    const x = (e.clientX - box.left) / this.renderer!.cellWidth, y = (e.clientY - box.top) / this.renderer!.cellHeight;
    const column = Math.min(this.cols - 1, Math.max(0, Math.floor(x)));
    return { x: column, y: Math.min(this.rows - 1, Math.max(0, Math.floor(y))), right: x - column >= 0.5 };
  }

  private report(e: MouseEvent, button: number, release = false): void {
    if (this.options.disableStdin) return;
    const { x, y } = this.cell(e);
    const code = button + (e.shiftKey ? 4 : 0) + (e.altKey ? 8 : 0) + (e.ctrlKey ? 16 : 0);
    if (this.core.mode('sgrMouse')) this.dataEmitter.fire(`\x1b[<${code};${x + 1};${y + 1}${release ? 'm' : 'M'}`);
    else if (x < 223 && y < 223) this.binaryEmitter.fire('\x1b[M' + String.fromCharCode((release ? 3 + (code & ~3) : code) + 32, x + 33, y + 33));
  }

  private bindMouse(root: HTMLElement): void {
    const doc = root.ownerDocument;
    // Shift always selects, even when the program tracks the mouse.
    const tracked = (e: MouseEvent) => !e.shiftKey && this.modes.mouseTrackingMode !== 'none';
    let pressed = -1, selecting = false, scrollTimer: ReturnType<typeof setInterval> | undefined, last: MouseEvent;
    const stopScroll = () => { clearInterval(scrollTimer); scrollTimer = undefined; };
    this.cleanup.push(stopScroll);
    const extend = () => { const c = this.cell(last); this.core.selectUpdate(c.x, c.y, c.right); this.selectionChanged(); };

    this.listen(root, 'mousedown', e => {
      e.preventDefault();
      this.focus();
      const uri = e.button === 0 && (isMac() ? e.metaKey : e.ctrlKey) && this.hover?.uri;
      if (uri) { this.linkHandler(e, uri); return; }
      if (tracked(e)) { pressed = e.button; this.lastMouseCell = ''; this.report(e, pressed); return; }
      if (e.button !== 0) return;
      const c = this.cell(e);
      last = e;
      selecting = true;
      if (e.shiftKey && this.hasSelection()) this.core.selectUpdate(c.x, c.y, c.right);
      else this.core.selectStart(c.x, c.y, c.right, e.altKey ? 3 : Math.min(e.detail, 3) - 1);
      this.selectionChanged();
    });
    this.listen(doc, 'mousemove', e => {
      if (selecting) {
        last = e;
        extend();
        const box = this.renderer!.canvas.getBoundingClientRect();
        const outside = e.clientY < box.top || e.clientY > box.bottom;
        if (!outside) stopScroll();
        else scrollTimer ??= setInterval(() => { this.scrollLines(last.clientY < box.top ? -1 : 1); extend(); }, 50);
        return;
      }
      const inside = root.contains(e.target as Node);
      if (inside) this.updateHover(e);
      const mode = this.modes.mouseTrackingMode;
      if (e.shiftKey || !(pressed >= 0 && (mode === 'drag' || mode === 'any') || inside && mode === 'any')) return;
      const { x, y } = this.cell(e);
      if (this.lastMouseCell === `${x},${y}`) return;
      this.lastMouseCell = `${x},${y}`;
      this.report(e, 32 + (pressed >= 0 ? pressed : 3));
    });
    this.listen(doc, 'mouseup', e => {
      stopScroll();
      selecting = false;
      if (pressed >= 0 && this.modes.mouseTrackingMode !== 'none') this.report(e, pressed, true);
      pressed = -1;
    });
    this.listen(root, 'mouseleave', () => this.setHover(undefined));
    this.listen(root, 'wheel', e => {
      if (e.ctrlKey) return;
      const lines = e.deltaMode === 1 ? e.deltaY : e.deltaMode === 2 ? e.deltaY * this.rows : e.deltaY / this.renderer!.cellHeight;
      if (Math.sign(lines) !== Math.sign(this.wheelRemainder)) this.wheelRemainder = 0;
      this.wheelRemainder += lines;
      const whole = Math.trunc(this.wheelRemainder);
      const alt = this.core.mode('altScreen');
      // At either end of the scrollback, let the page scroll.
      if (tracked(e) || alt || this.canScroll(e.deltaY)) e.preventDefault();
      if (!whole) return;
      this.wheelRemainder -= whole;
      const count = Math.min(Math.abs(whole), this.rows);
      if (tracked(e)) for (let i = 0; i < count; i++) this.report(e, whole < 0 ? 64 : 65);
      else if (alt) {
        if (!this.core.mode('alternateScroll') || this.options.disableStdin) return;
        this.dataEmitter.fire(((this.core.mode('appCursor') ? '\x1bO' : '\x1b[') + (whole < 0 ? 'A' : 'B')).repeat(count));
      } else this.scrollLines(whole);
    }, { passive: false });
  }

  private canScroll(delta: number): boolean {
    const { displayOffset, history } = this.core.info();
    return delta < 0 ? displayOffset < history : displayOffset > 0;
  }

  private updateHover(e: MouseEvent): void {
    const { x, y } = this.cell(e);
    const uri = this.core.cellLink(x, y);
    if (uri && /^(https?|mailto):/i.test(uri)) {
      let from = x, to = x + 1;
      while (from > 0 && this.core.cellLink(from - 1, y) === uri) from--;
      while (to < this.cols && this.core.cellLink(to, y) === uri) to++;
      this.setHover({ uri, rows: [{ y, from, to }] });
      return;
    }
    this.setHover(this.urlAt(x, y));
  }

  /** The plain-text URL at a cell. It may continue on wrapped rows, also out of view. */
  private urlAt(x: number, y: number): Link | undefined {
    const { core } = this, top = this.buffer.active.viewportY, row = top + y;
    // URLs hold no spaces, so a row with one ends the search.
    const open = (index: number) => !/\s/.test(core.rowText(index, false) ?? ' ');
    let first = row, last = row;
    while (first > 0 && core.rowWraps(first - 1) && (first === row || open(first))) first--;
    while (core.rowWraps(last) && (last === row || open(last))) last++;
    const text = new SearchText(core, first, last - first + 1);
    for (const [start, end] of text.matches(URL_PATTERN)) {
      const uri = text.slice(start, end).replace(/[.,;:!?)\]]+$/, '');
      const cells = text.cells([start, start + uri.length]);
      if (!cells.some(c => c.row === row && x >= c.from && x <= c.to)) continue;
      return { uri, rows: cells.map(c => ({ y: c.row - top, from: c.from, to: c.to + 1 })) };
    }
    return undefined;
  }

  private setHover(hover: Link | undefined): void {
    const old = this.hover, first = old?.rows[0], next = hover?.rows[0];
    if (old?.uri === hover?.uri && first?.y === next?.y && first?.from === next?.from) return;
    for (const { y } of [...old?.rows ?? [], ...hover?.rows ?? []]) this.touched.add(y);
    this.hover = hover;
    if (this.element) {
      this.element.style.cursor = hover ? 'pointer' : 'text';
      this.element.title = hover ? `${hover.uri}\n${isMac() ? '⌘' : 'Ctrl'}+click to open` : '';
    }
    this.refresh();
  }

  override dispose(): void {
    if (this.disposed) return;
    super.dispose();
    this.images.clear();
    cancelAnimationFrame(this.frameRequest);
    clearInterval(this.blinkTimer);
    for (const undo of this.cleanup) undo();
    this.element?.remove();
  }
}

/** Drop-in for `@xterm/addon-fit`. New code can call `terminal.fit()` directly. */
export class FitAddon implements Disposable {
  private terminal: Terminal | undefined;
  activate(terminal: Terminal): void { this.terminal = terminal; }
  proposeDimensions() { return this.terminal?.proposeDimensions(); }
  fit(): void { this.terminal?.fit(); }
  dispose(): void { this.terminal = undefined; }
}
