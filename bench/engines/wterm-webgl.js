import { WTerm } from '@wterm/dom';
import '@wterm/dom/css';
export async function create(element, options) {
  element.style.setProperty('--term-font-family', options.fontFamily);
  element.style.setProperty('--term-font-size', options.fontSize + 'px');
  element.style.setProperty('--term-row-height', '14px');
  const term = new WTerm(element, { cols: options.cols, rows: options.rows, scrollbackLines: options.scrollback, autoResize: false, renderer: 'webgl' });
  await term.init();
  return async data => { term.write(data); };
}
