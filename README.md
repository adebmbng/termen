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
input, mouse reporting, selection, search, inline images and a scrollbar. In Node, use
`HeadlessTerminal`.

termen does not start processes. Pair it with a PTY such as `node-pty`.

### Search

```js
term.findNext('error');      // { index: 0, count: 12 }, or undefined if nothing matches
term.findPrevious('err(or|no)', { regex: true, caseSensitive: true, wholeWord: true });
term.clearSearch();          // remove the highlights
```

The current match is selected and the others are highlighted. Pass
`incremental: true` when searching as the user types. There is no built-in search
box; the [demo](https://github.com/adebmbng/termen/tree/main/demo) has a small one.

### Keyboard

`new Terminal({ kittyKeyboard: true })` lets programs turn on the
[kitty keyboard protocol](https://sw.kovidgoyal.net/kitty/keyboard-protocol/), so
that they can tell Shift+Enter from Enter, for example. It is off by default.
Cmd and Super shortcuts stay with the browser, and the unshifted form of symbol
keys assumes a US layout.

### Android keyboards

Android keyboards compose every word and commit it only at the next space.
There, termen sends the letters as they are typed, and backspaces when the
keyboard corrects a word. Chinese, Japanese and Korean text waits until it is
committed. `liveComposition` turns this on or off.

### Scrollbar

It lies over the last column while scrolled back, or when the mouse is near the
right edge. Turn it off with `scrollbar: false`. The theme colours are
`scrollbarSliderBackground` and, for search, `searchMatchBackground`.

### Images

Programs can show images as sixel, with the iTerm2 protocol (`imgcat`) or with
the kitty graphics protocol. PNG, JPEG, GIF (first frame only) and WebP files
work in the last two. Turn it off with `images: false`.

- Images belong to the cells they cover, so text written over one replaces that
  part, and kitty's z-index has no effect.
- Of the kitty protocol, animations, Unicode placeholders and reading from files
  or shared memory are missing. Programs that ask are told so.
- One image pixel is one device pixel, and programs that ask for the size of the
  text area get device pixels too.
- An image may have up to 16 million pixels. Beyond 128 MB of decoded images per
  terminal, the oldest disappear.
- `HeadlessTerminal` reserves the cells but does not decode images.

## Benchmarks

Main-thread time per frame (lower is better), text throughput (higher is
better) and bundle size with dependencies, CSS and wasm. Best in bold.

| | Full repaint | Scrolling logs | Small update | Throughput | Size (gzip) |
|---|---|---|---|---|---|
| **termen** 0.1.0-alpha.2 | **3.5 ms** | 2.5 ms | 0.9 ms | **173 MB/s** | 262 KB (102 KB) |
| xterm.js 6.0.0, DOM | 4.8 ms | 5.2 ms | 1.0 ms | 99 MB/s | 350 KB (90 KB) |
| xterm.js 6.0.0, WebGL addon | 4.6 ms | **2.2 ms** | **0.7 ms** | 102 MB/s | 476 KB (126 KB) |
| ghostty-web 0.4.0 | 6.1 ms | 5.4 ms | 2.4 ms | 86 MB/s | 636 KB (185 KB) |
| wterm 0.6.1, DOM | 4.9 ms | 4.7 ms | 1.1 ms | 63 MB/s | **238 KB (82 KB)** |
| wterm 0.6.1, WebGL | 3.6 ms | 2.5 ms | 1.4 ms | 62 MB/s | **238 KB (82 KB)** |

Median of 3 runs on an Apple M6 with Chrome 159, 160×40 cells at 2x scale,
measured on 22 December 2026. An empty page costs 0.1–0.3 ms per frame.
termen 0.1.0-alpha.3 adds features and is 274 KB (107 KB); 0.1.0-alpha.4 adds
inline images and is 318 KB (126 KB).

What to keep in mind:

- These come from termen's author, on one machine and one browser. Differences
  of a few tenths of a millisecond are close to the noise.
- Only main-thread time is counted, not work on the GPU or in other processes.
- termen needs a GPU to be fast. In an earlier test with software rendering, a
  full repaint took 6.2 ms, against 4.2 ms for xterm.js' DOM renderer.
- Speed is not everything: xterm.js is far more mature and has features termen
  lacks (see below).

Run it yourself with `npm run bench`, which needs Google Chrome. The code is in
[bench](https://github.com/adebmbng/termen/tree/main/bench).

## Not done yet

Screen reader output, and testing in Safari, Firefox and on
phones.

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
