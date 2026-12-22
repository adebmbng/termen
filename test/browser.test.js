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
