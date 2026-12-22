import assert from 'node:assert/strict';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { chromium } from 'playwright';

let browser, page;
before(async () => { browser = await chromium.launch(); });
after(() => browser?.close());
beforeEach(async () => {
  await page?.close();
  page = await browser.newPage({ viewport: { width: 800, height: 500 } });
  page.on('pageerror', error => { throw error; });
  await page.setContent('<style>body{margin:0}#t{width:800px;height:400px}</style><div id="t"></div>');
  await page.addScriptTag({ path: path.join(import.meta.dirname, '../dist/termen.global.js') });
  await page.evaluate(() => {
    window.term = new Termen.Terminal({ autoFit: true, fontFamily: 'monospace', fontSize: 14 });
    window.sent = '';
    term.onData(data => { sent += data; });
    term.open(document.querySelector('#t'));
    term.focus();
  });
  await frame();
});
const sent = () => page.evaluate(() => { const s = sent; sent = ''; return s; });
const frame = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const at = (x, y) => page.evaluate(([x, y]) => {
  const box = document.querySelector('.termen canvas').getBoundingClientRect();
  return [(x + 0.3) * box.width / term.cols, (y + 0.5) * box.height / term.rows];
}, [x, y]);
/** Count distinct colours in a cell to tell whether anything is drawn there. */
const inked = (x, y) => page.evaluate(([x, y]) => {
  const c = document.querySelector('.termen canvas'), w = c.width / term.cols, h = c.height / term.rows;
  const d = c.getContext('2d').getImageData(x * w, y * h, w, h).data;
  return new Set(Array.from({ length: d.length / 4 }, (_, i) => d.slice(i * 4, i * 4 + 3).join())).size > 1;
}, [x, y]);

test('fits its parent and refits when that changes', async () => {
  const before = await page.evaluate(() => [term.cols, term.rows]);
  assert.ok(before[0] > 60 && before[1] > 15);
  await page.evaluate(() => { document.querySelector('#t').style.width = '400px'; });
  await frame();
  assert.ok(Math.abs(await page.evaluate(() => term.cols) - before[0] / 2) <= 1);
});

test('draws text, boxes and combined characters', async () => {
  await page.evaluate(() => term.write('A  ╭─\r\ne\u0301 你😀\x1b[?25l'));
  await frame();
  assert.deepEqual([await inked(0, 0), await inked(2, 0), await inked(3, 0), await inked(0, 1), await inked(2, 1)], [true, false, true, true, true]);
});

test('sends typed keys', async () => {
  await page.keyboard.type('hé你 A');
  assert.equal(await sent(), 'hé你 A');
  for (const key of ['Enter', 'Backspace', 'ArrowUp', 'Control+c', 'Shift+Tab', 'Control+ArrowLeft', 'F5', 'Escape']) await page.keyboard.press(key);
  assert.equal(await sent(), '\r\x7f\x1b[A\x03\x1b[Z\x1b[1;5D\x1b[15~\x1b');
  await page.evaluate(() => term.write('\x1b[?1h'));
  await page.keyboard.press('ArrowUp');
  assert.equal(await sent(), '\x1bOA');
});

test('handled keys do not reach page shortcuts', async () => {
  await page.evaluate(() => { window.leaked = []; document.addEventListener('keydown', e => leaked.push(e.key)); });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+k');
  assert.deepEqual(await page.evaluate(() => leaked), ['Meta', 'k']);
});

test('commits IME text once', async () => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  assert.equal(await sent(), '');
  await cdp.send('Input.insertText', { text: '你' });
  assert.equal(await sent(), '你');
});

test('a custom key handler can take over a key', async () => {
  await page.evaluate(() => term.attachCustomKeyEventHandler(e => !(e.key === 'Enter' && e.shiftKey)));
  await page.keyboard.press('Shift+Enter');
  assert.doesNotMatch(await sent(), /\r\r/);
  await page.keyboard.press('Enter');
  assert.match(await sent(), /\r$/);
});

test('selects by drag, word and line', async () => {
  await page.evaluate(() => term.write('hello brave world'));
  await page.mouse.move(...await at(0, 0)); await page.mouse.down();
  await page.mouse.move(...await at(5, 0)); await page.mouse.up();
  assert.equal(await page.evaluate(() => term.getSelection()), 'hello');
  await page.mouse.dblclick(...await at(8, 0));
  assert.equal(await page.evaluate(() => term.getSelection()), 'brave');
  await page.mouse.click(...await at(8, 0), { clickCount: 3 });
  assert.equal((await page.evaluate(() => term.getSelection())).trim(), 'hello brave world');
  await page.mouse.click(...await at(3, 3));
  assert.equal(await page.evaluate(() => term.hasSelection()), false);
});

test('handles copy and paste events', async () => {
  const copied = await page.evaluate(() => {
    term.write('copy me'); term.selectAll();
    const data = new DataTransfer();
    term.textarea.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, cancelable: true }));
    const paste = new DataTransfer(); paste.setData('text/plain', 'x\ny');
    term.textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: paste, cancelable: true }));
    return data.getData('text/plain').trim();
  });
  assert.equal(copied, 'copy me');
  assert.equal(await sent(), 'x\ry');
});

test('reports the mouse to programs that track it', async () => {
  await page.evaluate(() => term.write('\x1b[?1002h\x1b[?1006h'));
  await page.mouse.move(...await at(2, 1)); await page.mouse.down();
  await page.mouse.move(...await at(4, 1)); await page.mouse.up();
  await page.mouse.wheel(0, -20);
  assert.match(await sent(), /^\x1b\[<0;3;2M\x1b\[<32;5;2M\x1b\[<0;5;2m\x1b\[<64;5;2M/);
});

test('the wheel scrolls history, or sends arrows on the alternate screen', async () => {
  await page.evaluate(() => { for (let i = 0; i < 100; i++) term.writeln(String(i)); });
  await page.mouse.move(100, 100); await page.mouse.wheel(0, -100);
  await frame();
  assert.ok(await page.evaluate(() => term.buffer.active.viewportY < term.buffer.active.baseY));
  await page.evaluate(() => { term.write('\x1b[?1049h'); document.querySelector('.termen').dispatchEvent(new WheelEvent('wheel', { deltaY: 1, deltaMode: 1, bubbles: true, cancelable: true })); });
  assert.equal(await sent(), '\x1b[B');
});

test('opens only the clicked link, without trailing punctuation', async () => {
  await page.evaluate(() => { term.setLinkHandler((_, uri) => { window.opened = uri; }); term.write('你 see https://example.com/a. ok'); });
  await page.mouse.move(...await at(12, 0));
  await page.keyboard.down('ControlOrMeta'); await page.mouse.down(); await page.mouse.up(); await page.keyboard.up('ControlOrMeta');
  assert.equal(await page.evaluate(() => window.opened), 'https://example.com/a');
});

test('font size changes apply at runtime, and dispose cleans up', async () => {
  const cols = await page.evaluate(() => term.cols);
  await page.evaluate(() => term.write('text'));
  await frame();
  await page.evaluate(() => { term.options.fontSize = 13; term.options.fontSize = 14; });
  assert.equal(await page.evaluate(() => term.cols), cols, 'painting must not affect measurements');
  await page.evaluate(() => { term.options.fontSize = 28; });
  assert.ok(await page.evaluate(() => term.cols) < cols);
  await page.evaluate(() => { term.write('x'); term.dispose(); });
  await frame();
  assert.equal(await page.locator('.termen').count(), 0);
});

test('kitty keyboard: tells keys apart and reports releases of keys it saw', async () => {
  await page.evaluate(() => { term.options.kittyKeyboard = true; });
  await page.keyboard.press('Shift+Enter');
  assert.equal(await sent(), '\r', 'nothing changes until a program asks');
  await page.evaluate(() => term.write('\x1b[>1u'));
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('hé');
  assert.equal(await sent(), '\x1b[13;2uhé');
  await page.evaluate(() => term.write('\x1b[=3u'));
  await page.keyboard.press('a');
  assert.equal(await sent(), 'a\x1b[97;1:3u');
  await page.keyboard.down('b');
  await page.evaluate(() => { term.blur(); term.focus(); sent = ''; });
  await page.keyboard.up('b');
  assert.equal(await sent(), '');
});

test('kitty keyboard: modifier keys keep the selection', async () => {
  await page.evaluate(() => { term.options.kittyKeyboard = true; term.write('text\x1b[>8u'); term.selectAll(); });
  await page.keyboard.press('Shift');
  assert.equal(await sent(), '\x1b[57441;2u');
  assert.equal(await page.evaluate(() => term.hasSelection()), true);
});

/** Background colour of a cell, read from its top left corner. */
const background = (x, y) => page.evaluate(([x, y]) => {
  const c = document.querySelector('.termen canvas');
  return c.getContext('2d').getImageData(x * c.width / term.cols + 1, y * c.height / term.rows, 1, 1).data.join();
}, [x, y]);

test('highlights matches, follows output, and clears', async () => {
  await page.evaluate(() => { term.write('foo bar foo\r\n'); term.findNext('foo'); });
  await frame();
  const plain = await background(5, 0), current = await background(0, 0), match = await background(8, 0);
  assert.equal(new Set([plain, current, match]).size, 3);
  await page.evaluate(() => term.write('a foo'));
  await frame();
  assert.deepEqual([await background(0, 1), await background(2, 1)], [plain, match]);
  await page.evaluate(() => term.write('\x1b[H\x1b[L'));
  await frame();
  assert.deepEqual([await background(8, 0), await background(8, 1)], [plain, match]);
  await page.evaluate(() => term.clearSearch());
  await frame();
  assert.deepEqual([await background(8, 1), await background(2, 2)], [plain, plain]);
});

test('the scrollbar shows when needed and drags', async () => {
  const thumb = page.locator('.termen-scrollbar');
  const shown = () => thumb.evaluate(e => e.style.opacity === '1');
  await page.mouse.move(795, 200);
  assert.equal(await shown(), false, 'nothing to scroll');
  await page.mouse.move(100, 200);
  await page.evaluate(() => { for (let i = 0; i < 300; i++) term.writeln(String(i)); });
  await frame();
  assert.equal(await shown(), false);
  await page.mouse.move(795, 200);
  assert.equal(await shown(), true);
  const box = await thumb.boundingBox();
  assert.ok(box.y > 300 && box.y + box.height <= 400);
  const x = box.x + 4, y = box.y + 5;
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 50, 100, { steps: 3 });
  await frame();
  const middle = await page.evaluate(() => term.buffer.active.viewportY / term.buffer.active.baseY);
  assert.ok(middle > 0.1 && middle < 0.5, String(middle));
  await page.mouse.move(x, -50); await page.mouse.up();
  await frame();
  assert.equal(await page.evaluate(() => term.buffer.active.viewportY), 0);
  assert.equal(await shown(), true, 'stays while scrolled back');
  assert.equal(await page.evaluate(() => term.hasSelection() || document.activeElement !== term.textarea), false);
  await page.evaluate(() => { term.options.scrollbar = false; });
  assert.equal(await shown(), false);
});

test('a link that wraps opens whole from any of its rows', async () => {
  const uri = await page.evaluate(() => {
    term.setLinkHandler((_, uri) => { (window.links ??= []).push(uri); });
    const uri = 'https://example.com/' + 'a'.repeat(term.cols * 2);
    term.write(`see ${uri}. ok\r\nnext`);
    return uri;
  });
  await page.keyboard.down('ControlOrMeta');
  for (const y of [0, 1, 2]) await page.mouse.click(...await at(5, y));
  await page.mouse.click(...await at(1, 3));
  await page.keyboard.up('ControlOrMeta');
  assert.deepEqual(await page.evaluate(() => window.links), [uri, uri, uri]);
  // Every row of the link is underlined, not only the one under the mouse.
  await page.mouse.move(...await at(5, 1));
  await frame();
  const ink = () => page.evaluate(() => [0, 1, 2].map(y => {
    const c = document.querySelector('.termen canvas'), h = c.height / term.rows;
    return c.getContext('2d').getImageData(0, y * h, c.width, h).data.reduce((a, b) => a + b, 0);
  }));
  const hovered = await ink();
  await page.mouse.move(...await at(5, 10));
  await frame();
  (await ink()).forEach((plain, y) => assert.ok(hovered[y] > plain, `row ${y}`));
});

test('Ctrl+Shift+V is left to the browser to paste, except on macOS', async () => {
  const press = (platform, flags) => page.evaluate(([platform, flags]) => {
    Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
    term.options.kittyKeyboard = true;
    term.write(`\x1b[=${flags}u`);
    const event = new KeyboardEvent('keydown', { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    term.textarea.dispatchEvent(event);
    return event.defaultPrevented;
  }, [platform, flags]);
  for (const flags of [0, 1]) {
    assert.equal(await press('Linux x86_64', flags), false);
    assert.equal(await sent(), '');
  }
  assert.equal(await press('MacIntel', 0), true);
  assert.equal(await sent(), '\x16');
});
