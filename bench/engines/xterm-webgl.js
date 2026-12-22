import { Terminal } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
export async function create(element, options) {
  const term = new Terminal(options);
  term.open(element);
  term.loadAddon(new WebglAddon());
  return data => new Promise(resolve => term.write(data, resolve));
}
