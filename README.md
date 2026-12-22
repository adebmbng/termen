# termen

A terminal emulator for the browser and Node. The terminal core is Rust
([Alacritty](https://github.com/alacritty/alacritty)'s, compiled to WebAssembly);
a small TypeScript layer handles canvas drawing and input. The name is from
Indonesian *temen*, "friend".

> Alpha: usable, but the API may change between releases.

```sh
npm install @adebmbng/termen
```

```js
import { Terminal } from '@adebmbng/termen';

const term = new Terminal({ autoFit: true, fontSize: 13 });
term.open(document.querySelector('#terminal'));
term.onData(data => socket.send(data));
socket.onmessage = event => term.write(event.data);
```

The API follows the commonly used parts of xterm.js, including a `FitAddon`.
Other xterm.js addons do not work. Built in: fitting, Cmd/Ctrl+click links, IME
input, mouse reporting and selection. In Node, use `HeadlessTerminal`.

termen does not start processes. Pair it with a PTY such as `node-pty`.

## Not done yet

Search, screen reader output, a scrollbar, the kitty keyboard protocol, inline
images, and testing in Safari, Firefox and on phones.

## Development

Needs Node, `wasm-opt` (binaryen) and Rust with the `wasm32-unknown-unknown` target.

```sh
npm install
npx playwright install --only-shell chromium
npm run build
npm test
npm run demo             # your shell, next to xterm.js
npm run demo -- claude   # or any other program
```

## License

MIT, with Apache-2.0 parts from Alacritty. See [NOTICE](NOTICE).
Licenses of the bundled Rust crates are in
[THIRD-PARTY-LICENSES](THIRD-PARTY-LICENSES).
