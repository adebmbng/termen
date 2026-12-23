import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { HeadlessTerminal } from '../dist/termen.js';
import xterm from '@xterm/headless';

const lines = t => Array.from({ length: t.rows }, (_, i) => t.buffer.active.getLine(t.buffer.active.baseY + i).translateToString(true));

test('works through require()', () => {
  const t = new (createRequire(import.meta.url)('../dist/termen.cjs').HeadlessTerminal)();
  t.write('hi');
  assert.equal(t.buffer.active.getLine(0).translateToString(true), 'hi');
});

test('writes synchronously and then runs the callback', async () => {
  const t = new HeadlessTerminal({ cols: 10, rows: 2 });
  let called = false;
  const done = new Promise(resolve => t.write('a', () => { called = true; resolve(); }));
  assert.equal(called, false);
  assert.equal(lines(t)[0], 'a');
  await done;
});

test('joins characters split across writes', () => {
  const t = new HeadlessTerminal({ cols: 10, rows: 1 });
  t.write('\ud83d'); t.write('\ude00');
  const bytes = new TextEncoder().encode('é你');
  for (const byte of bytes) t.write(Uint8Array.of(byte));
  assert.equal(lines(t)[0], '😀é你');
});

test('reports titles, bells, clipboard requests and replies', () => {
  const t = new HeadlessTerminal();
  const seen = [];
  t.onTitleChange(v => seen.push(['title', v]));
  t.onBell(() => seen.push(['bell']));
  t.onClipboard(v => seen.push(['clipboard', v]));
  t.onData(v => seen.push(['data', v]));
  t.write('\x1b]0;héllo\x07\x07\x1b]52;c;aGk=\x07\x1b[6n');
  assert.deepEqual(seen, [['title', 'héllo'], ['bell'], ['clipboard', 'hi'], ['data', '\x1b[1;1R']]);
});

test('never answers clipboard reads', () => {
  const t = new HeadlessTerminal();
  t.onData(() => assert.fail('clipboard contents leaked'));
  t.write('\x1b]52;c;?\x07');
});

test('answers colour queries from the theme', () => {
  const t = new HeadlessTerminal({ theme: { background: '#161b22' } });
  let reply = '';
  t.onData(v => { reply = v; });
  t.write('\x1b]11;?\x07');
  assert.match(reply, /rgb:1616\/1b1b\/2222/);
});

test('paste cannot escape bracketed paste', () => {
  const t = new HeadlessTerminal();
  let sent = '';
  t.onData(v => { sent += v; });
  t.write('\x1b[?2004h');
  t.paste('a\r\nb\x1b[201~evil');
  assert.equal(sent, '\x1b[200~a\rb[201~evil\x1b[201~');
});

test('an unfinished synchronized update is flushed', async () => {
  const t = new HeadlessTerminal({ cols: 10, rows: 1 });
  t.write('\x1b[?2026hhidden');
  assert.equal(lines(t)[0], '');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(lines(t)[0], 'hidden');
});

test('reset works in the middle of an update or a sequence', () => {
  for (const partial of ['\x1b[?2026hstuck', '\x1b]0;title', '\x1b[3']) {
    const t = new HeadlessTerminal({ cols: 10, rows: 2 });
    for (let i = 0; i < 9; i++) t.writeln('old');
    t.write(partial);
    t.reset();
    t.write('new');
    assert.deepEqual([...lines(t), t.buffer.active.baseY], ['new', '', 0]);
  }
});

test('scrolls through history and stays put while output arrives', () => {
  const t = new HeadlessTerminal({ cols: 10, rows: 2, scrollback: 50 });
  for (let i = 0; i < 20; i++) t.writeln(String(i));
  t.scrollLines(-5);
  const at = t.buffer.active.viewportY;
  t.writeln('more');
  assert.equal(t.buffer.active.viewportY, at);
  t.scrollToBottom();
  assert.equal(t.buffer.active.viewportY, t.buffer.active.baseY);
});

test('modes and buffer type follow the program', () => {
  const t = new HeadlessTerminal();
  t.write('\x1b[?1049h\x1b[?1h\x1b[?1003h\x1b[?1006h');
  assert.equal(t.buffer.active.type, 'alternate');
  assert.equal(t.modes.applicationCursorKeysMode, true);
  assert.equal(t.modes.mouseTrackingMode, 'any');
});

test('survives random input and resizes', () => {
  let seed = 42;
  const random = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const parts = ['\x1bPq', '#1!99~-', '\x1b_Ga=T,i=1,s=1,v=1;AAAAAA==', '\x1b_Ga=d', '\x1b_Ga=p,i=1,C=1,c=9,r=9', '\x1b\\', '\x1b]1337;File=inline=1:R0lGODlhKAAUAA==\x07', '\x1b[', '\x1b]8;;http://x\x07', '\x1b]', '\x07', ';', '?', 'H', 'J', 'K', 'm', 'r', 'L', 'M', 'P', '@', 'S', 'T', 'h', 'l', '1049', '2026', '9999999', '38;2;1;2;3', '\r\n', '\t', '你', '👩‍👧', 'e\u0301', '\x1bM', '\x1bc', 'text'];
  const t = new HeadlessTerminal({ cols: 20, rows: 5, scrollback: 30 });
  for (let i = 0; i < 40000; i++) {
    t.write(random(9) ? parts[random(parts.length)] : Uint8Array.of(random(256), random(256)));
    if (!random(60)) t.resize(2 + random(60), 1 + random(30));
    if (!random(80)) t.scrollLines(random(40) - 20);
    if (!random(80)) { t.selectAll(); t.getSelection(); }
    if (!random(200)) t.clear();
  }
  t.write('\x1b[?2026l\x18\x1bcok');
  assert.equal(lines(t)[0], 'ok');
  t.dispose();
});

test('matches xterm.js on common programs\' output', async () => {
  const cases = {
    'cursor moves': 'abc\x1b[2;5Hx\x1b[1A\x1b[3Dy\x1b[10Gz\x1b[4d!',
    erase: 'aaaaaaaaaa\r\nbbbbbbbbbb\x1b[5G\x1b[1K\x1b[1;4H\x1b[K',
    'insert and delete': 'abcdef\x1b[1;3H\x1b[2@\x1b[1;8H\x1b[1P\r\nx\r\ny\x1b[2;1H\x1b[L\x1b[M',
    'scroll region': '1\r\n2\r\n3\r\n4\r\n5\x1b[2;4r\x1b[4;1H\n\n\x1b[2;1H\x1bM\x1b[r',
    tabs: 'a\tb\tc\x1b[3g\r\td',
    'wide text': '你好世界你好世界你好世界',
    wrapping: 'x'.repeat(45),
    'alternate screen': 'main\x1b[?1049halt\x1b[?1049l!',
    'line drawing': '\x1b(0lqqk\x1b(B ok',
    'saved cursor': 'ab\x1b7\r\n\r\ncd\x1b8ef',
    repeat: 'a\x1b[4b',
    'origin mode': '\x1b[2;4r\x1b[?6h\x1b[1;1Hq\x1b[?6l',
  };
  for (const [name, data] of Object.entries(cases)) {
    const ours = new HeadlessTerminal({ cols: 20, rows: 6 });
    const theirs = new xterm.Terminal({ cols: 20, rows: 6, allowProposedApi: true });
    ours.write(data);
    await new Promise(resolve => theirs.write(data, resolve));
    assert.deepEqual(lines(ours), lines(theirs).map(l => l.trimEnd()), name);
    assert.equal(ours.buffer.active.cursorY, theirs.buffer.active.cursorY, name);
  }
});

test('finds matches in both directions and wraps around', () => {
  const t = new HeadlessTerminal({ cols: 20, rows: 3 });
  for (let i = 0; i < 20; i++) t.write(`${i} ${i % 5 ? 'ok' : 'Error'}\r\n`);
  assert.deepEqual(t.findPrevious('error'), { index: 3, count: 4 });
  assert.equal(t.getSelection(), 'Error');
  const { viewportY } = t.buffer.active;
  assert.ok(viewportY <= 15 && viewportY + 3 > 15, 'scrolls to the match');
  assert.equal(t.findPrevious('error').index, 2);
  assert.equal(t.findNext('error').index, 3);
  assert.equal(t.findNext('error').index, 0);
  assert.equal(t.findPrevious('error').index, 3);
  assert.equal(t.findNext('nothing'), undefined);
  assert.equal(t.hasSelection(), false);
});

test('search options', () => {
  const t = new HeadlessTerminal({ cols: 40, rows: 3 });
  t.write('cat concat Cat a.c abc');
  const count = (query, options) => t.findNext(query, options)?.count;
  assert.equal(count('cat'), 3);
  assert.equal(count('cat', { caseSensitive: true }), 2);
  assert.equal(count('cat', { wholeWord: true }), 2);
  assert.equal(count('a.c'), 1);
  assert.equal(count('a.c', { regex: true }), 2);
  assert.equal(count('^cat', { regex: true }), 1);
  for (const query of ['(', ')', 'a)|(b', 'x*', '']) assert.equal(count(query, { regex: true, wholeWord: true }), undefined, query);
  t.clearSelection();
  assert.equal(t.findNext('c', { incremental: true }).index, 0);
  assert.equal(t.findNext('co', { incremental: true }).index, 0);
  assert.equal(t.getSelection(), 'co');
  assert.equal(t.findNext('con', { incremental: true }).index, 0);
  assert.equal(t.getSelection(), 'con');
});

test('search crosses wrapped rows and counts wide characters', () => {
  const t = new HeadlessTerminal({ cols: 8, rows: 4 });
  t.write('你好 e\u0301 needle\r\nneed\r\nle 😀x');
  assert.equal(t.findNext('needle').count, 1, 'wrapped rows join, separate lines do not');
  assert.equal(t.getSelection(), 'needle');
  for (const query of ['好', 'e\u0301', '😀', 'x']) {
    assert.ok(t.findNext(query), query);
    assert.equal(t.getSelection(), query);
  }
});

test('the kitty keyboard protocol is opt-in', () => {
  const ask = options => { const t = new HeadlessTerminal(options); let sent = ''; t.onData(v => { sent += v; }); t.write('\x1b[>5u\x1b[?u'); return sent; };
  assert.equal(ask({}), '');
  assert.equal(ask({ kittyKeyboard: true }), '\x1b[?5u');
});

test('pictures take up cells', () => {
  const t = new HeadlessTerminal({ cols: 20, rows: 6 });
  let sent = '';
  t.onData(v => { sent += v; });
  // Cells count as 10×20 pixels.
  t.write('a\x1bPq"1;1;30;40\x1b\\b\x1b[c');
  assert.deepEqual(lines(t).slice(0, 2), ['a', ' b']);
  assert.equal(sent, '\x1b[?62;4;22c');
});
