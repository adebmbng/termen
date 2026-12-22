const NEAR = 16, MIN_HEIGHT = 24;

/** A thumb over the right edge. It takes no columns and only catches the mouse while visible. */
export class Scrollbar {
  readonly element: HTMLElement;
  private enabled = true;
  private near = false;
  /** Distance from the top of the thumb to the pointer that drags it. */
  private grab: number | undefined;
  private history = 0;
  private line = 0;
  /** How far the thumb can move, in pixels. */
  private travel = 0;

  /** `scrollTo` gets the buffer line to show at the top. */
  constructor(root: HTMLElement, scrollTo: (line: number) => void) {
    const thumb = this.element = root.ownerDocument.createElement('div');
    thumb.setAttribute('aria-hidden', 'true');
    thumb.className = 'termen-scrollbar';
    thumb.style.cssText = 'position:absolute;top:0;right:2px;width:8px;border-radius:4px;z-index:2;cursor:default;touch-action:none;transition:opacity .15s;opacity:0;pointer-events:none';
    const top = () => root.getBoundingClientRect().top;
    thumb.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      this.grab = e.clientY - thumb.getBoundingClientRect().top;
      thumb.setPointerCapture(e.pointerId);
    });
    thumb.addEventListener('pointermove', e => {
      if (this.grab === undefined || !this.travel) return;
      const at = Math.min(1, Math.max(0, (e.clientY - top() - this.grab) / this.travel));
      scrollTo(Math.round(at * this.history));
    });
    const drop = () => { this.grab = undefined; this.show(); };
    thumb.addEventListener('pointerup', drop);
    thumb.addEventListener('pointercancel', drop);
    // Keep the focus, and keep drags from selecting text or reaching the program.
    thumb.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
    thumb.addEventListener('mousemove', e => { if (this.grab !== undefined) e.stopPropagation(); });
    root.addEventListener('mousemove', e => {
      // A held button means a selection or a drag in the program, not a reach for the scrollbar.
      this.setNear(!e.buttons && root.getBoundingClientRect().right - e.clientX < NEAR);
    });
    root.addEventListener('mouseleave', () => this.setNear(false));
  }

  setStyle(enabled: boolean, color: string): void {
    this.enabled = enabled;
    this.element.style.background = color;
    this.show();
  }

  /** `line` is the buffer line at the top of the view, and `height` the view in pixels. */
  update(history: number, line: number, rows: number, height: number): void {
    const size = Math.min(height, Math.max(MIN_HEIGHT, height * rows / (history + rows)));
    this.travel = height - size;
    this.history = history;
    this.line = line;
    const { style } = this.element;
    style.height = `${size}px`;
    style.transform = `translateY(${history ? this.travel * line / history : 0}px)`;
    this.show();
  }

  private setNear(near: boolean): void {
    if (near === this.near) return;
    this.near = near;
    this.show();
  }

  private show(): void {
    const on = this.enabled && this.history > 0 && (this.near || this.grab !== undefined || this.line < this.history);
    this.element.style.opacity = on ? '1' : '0';
    this.element.style.pointerEvents = on ? 'auto' : 'none';
  }
}
