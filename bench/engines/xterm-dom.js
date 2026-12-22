import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
export async function create(element, options) {
  const term = new Terminal(options);
  term.open(element);
  return data => new Promise(resolve => term.write(data, resolve));
}
