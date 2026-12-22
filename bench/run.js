// Compare terminals in real Chrome: npm run bench [-- --screenshots dir]
// Each sample uses a fresh page, and the engine order changes every round.
import { build } from 'esbuild';
import { readdirSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright';

const ROUNDS = 3, FRAMES = 60, MEGABYTES = 20;
const options = { cols: 160, rows: 40, scrollback: 1000, fontFamily: 'Menlo, Consolas, monospace', fontSize: 12 };
const shots = process.argv.includes('--screenshots') && process.argv[process.argv.indexOf('--screenshots') + 1];
const dir = path.join(import.meta.dirname, 'engines');
const names = readdirSync(dir).map(file => file.replace('.js', ''));

const engines = {};
for (const name of names) {
  const { outputFiles } = await build({
    entryPoints: [path.join(dir, name + '.js')], bundle: true, minify: true, write: false, outdir: '/',
    format: 'iife', globalName: 'engine', logLevel: 'error', external: ['node:*', 'fs', 'path'],
  });
  const pick = extension => outputFiles.find(file => file.path.endsWith(extension))?.text ?? '';
  const js = pick('.js'), css = pick('.css');
  engines[name] = { js, css, size: js.length + css.length, gzip: gzipSync(js).length + gzipSync(css).length };
}

/** Runs in the page. */
async function measure({ load, frames, megabytes, options }) {
  const write = await engine.create(document.querySelector('#t'), options);
  const frame = () => new Promise(requestAnimationFrame);
  const settle = () => new Promise(resolve => setTimeout(resolve, 150));
  const screens = {
    repaint(k) {
      let out = '';
      for (let y = 0; y < 40; y++) {
        out += `\x1b[${y + 1};1H`;
        for (let x = 0; x < 19; x++) out += `\x1b[38;5;${(x + y + k) % 200 + 20}m${String.fromCharCode(97 + (x * y + k) % 26).repeat(7)} `;
      }
      return out;
    },
    scroll(k) {
      let out = '';
      for (let i = 0; i < 20; i++) out += `\x1b[32m${k}\x1b[0m  src/module-${i}/file.ts: some ordinary log output with \x1b[1mbold\x1b[0m words\r\n`;
      return out;
    },
    spinner: k => `\x1b[20;1H\x1b[35m${'⠋⠙⠹⠸⠼⠴⠦⠧'[k % 8]}\x1b[0m Working… (${k}s)`,
  };
  await settle();
  if (load === 'throughput') {
    let chunk = '';
    while (chunk.length < 65536) chunk += screens.scroll(chunk.length);
    const count = Math.ceil(megabytes * 1e6 / chunk.length);
    const start = performance.now();
    // Queue everything and wait only for the last write. Waiting for each one
    // would time how callbacks are scheduled: some run once per frame.
    for (let i = 1; i < count; i++) void write(chunk);
    await write(chunk + '\x1b[2J\x1b[Hdone');
    await frame(); await frame();
    return count * chunk.length / 1e6 / ((performance.now() - start) / 1000);
  }
  await beginMeasure();
  for (let k = 0; k < frames; k++) { void write(screens[load](k)); await frame(); }
  await endMeasure();
}

// Scale the whole browser: Playwright's emulated scale factor breaks the canvas
// size of xterm.js' WebGL renderer.
const browser = await chromium.launch({ channel: 'chrome', args: ['--force-device-scale-factor=2', '--window-size=1400,800'] });
const results = {};
let gpu;
async function sample(name, load, round) {
  const page = await browser.newPage({ viewport: null });
  page.on('pageerror', error => { throw new Error(`${name}: ${error.message}`); });
  await page.setContent('<!doctype html><div id="t" style="width:1300px;height:640px"></div>');
  await page.addStyleTag({ content: engines[name].css || ' ' });
  await page.addScriptTag({ content: engines[name].js });
  if (await page.evaluate(() => devicePixelRatio) !== 2) throw new Error('expected a device pixel ratio of 2');
  gpu ??= await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    return gl?.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const busy = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value;
  let from, to;
  await page.exposeFunction('beginMeasure', async () => { from = await busy(); });
  await page.exposeFunction('endMeasure', async () => { to = await busy(); });
  const rate = await page.evaluate(measure, { load, frames: FRAMES, megabytes: MEGABYTES, options });
  if (shots && round === 0) await page.screenshot({ path: path.join(shots, `${name}-${load}.png`) });
  await page.close();
  ((results[name] ??= {})[load] ??= []).push(rate ?? (to - from) / FRAMES * 1000);
}
const loads = ['repaint', 'scroll', 'spinner', 'throughput'];
for (let round = 0; round < ROUNDS; round++)
  for (const load of loads)
    for (let i = 0; i < names.length; i++) {
      const name = names[(i + round * 2) % names.length];
      if (name !== 'none' || load !== 'throughput') await sample(name, load, round);
    }

const middle = values => [...values].sort((a, b) => a - b)[values.length >> 1];
const show = (values, digits) => values ? `${middle(values).toFixed(digits)} (${Math.min(...values).toFixed(digits)}–${Math.max(...values).toFixed(digits)})` : '-';
console.log(`${cpus()[0].model}, Chrome ${browser.version()}, ${gpu}`);
console.log(`Median (range) of ${ROUNDS} runs. "none" is the cost of the empty page.\n`);
console.log('| engine | repaint ms | scroll ms | spinner ms | throughput MB/s | min KB | gzip KB |\n|---|---|---|---|---|---|---|');
for (const name of names) {
  const r = results[name], e = engines[name];
  console.log(`| ${name} | ${show(r.repaint, 2)} | ${show(r.scroll, 2)} | ${show(r.spinner, 2)} | ${show(r.throughput, 0)} | ${(e.size / 1000).toFixed(0)} | ${(e.gzip / 1000).toFixed(0)} |`);
}
await browser.close();
