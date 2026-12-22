import { Terminal } from '../../dist/termen.js';
export async function create(element, options) {
  const term = new Terminal(options);
  term.open(element);
  return data => new Promise(resolve => term.write(data, resolve));
}
