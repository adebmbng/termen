import { init, Terminal } from 'ghostty-web';
export async function create(element, options) {
  await init();
  const term = new Terminal(options);
  term.open(element);
  return data => new Promise(resolve => term.write(data, resolve));
}
