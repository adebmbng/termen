import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: [path.join(import.meta.dirname, '../src/keyboard.ts')], bundle: true, format: 'esm', write: false });
const { encodeKittyKey } = await import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));

/** `keys` is like "ctrl+shift+A"; the code is derived for letters and otherwise given. */
const encode = (flags, keys, { code, ...context } = {}) => {
  const parts = keys.split('+'), key = parts.pop();
  const has = name => parts.includes(name);
  const event = { key, code: code ?? (/^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : key), shiftKey: has('shift'), altKey: has('alt'), ctrlKey: has('ctrl'), metaKey: has('meta') };
  return encodeKittyKey(event, { flags, type: 1, appCursor: false, altIsMeta: true, mac: false, altGraph: false, capsLock: false, numLock: false, ...context })?.replace('\x1b', '^');
};
const check = (flags, cases) => { for (const [keys, expected, context] of cases) assert.equal(encode(flags, keys, context), expected, `${flags}: ${keys} ${JSON.stringify(context ?? '')}`); };

test('kitty: disambiguate', () => check(1, [
  ['a', undefined], ['shift+A', undefined], ['Enter', '\r'], ['Tab', '\t'], ['Backspace', '\x7f'],
  ['shift+Enter', '^[13;2u'], ['ctrl+Enter', '^[13;5u'], ['shift+Tab', '^[9;2u'], ['Escape', '^[27u'],
  ['ctrl+i', '^[105;5u'], ['ctrl+shift+I', '^[105;6u'], ['alt+a', '^[97;3u'], ['ctrl+ ', '^[32;5u', { code: 'Space' }],
  ['ctrl+shift+@', '^[50;6u', { code: 'Digit2' }],
  ['ArrowUp', '^[A', { appCursor: true }], ['ctrl+ArrowUp', '^[1;5A'], ['F1', '^[P'], ['F3', '^[13~'], ['shift+F5', '^[15;2~'], ['F13', '^[57376u'], ['Delete', '^[3~'],
  ['Enter', '^[57414u', { code: 'NumpadEnter' }], ['5', undefined, { code: 'Numpad5' }],
  ['Shift', undefined], ['CapsLock', undefined], ['a', undefined, { type: 3 }], ['meta+c', undefined],
  // Lock keys show on keys that type no text, but must not break Enter.
  ['ArrowUp', '^[1;129A', { numLock: true }], ['Enter', '\r', { capsLock: true }], ['ctrl+a', '^[97;5u', { capsLock: true }],
  // AltGr types; Option on macOS types unless it is Meta.
  ['ctrl+alt+@', undefined, { code: 'KeyQ', altGraph: true }],
  ['alt+å', undefined, { code: 'KeyA', mac: true, altIsMeta: false }], ['alt+å', '^[97;3u', { code: 'KeyA', mac: true }], ['alt+Dead', '^[101;3u', { code: 'KeyE', mac: true }],
]));

test('kitty: event types', () => {
  check(1 | 2, [
    ['a', '^[97;1:3u', { type: 3 }], ['a', undefined, { type: 2 }], ['ArrowUp', '^[1;1:2A', { type: 2 }], ['ArrowUp', '^[1;1:3A', { type: 3 }],
    ['ctrl+a', '^[97;5:3u', { type: 3 }], ['Enter', undefined, { type: 3 }], ['Enter', '\r', { type: 2 }],
  ]);
  check(2, [['ctrl+a', '\x01'], ['Escape', '^'], ['Escape', '^[27;1:3u', { type: 3 }]]);
});

test('kitty: every key, alternates and text', () => {
  check(8, [['a', '^[97u'], ['Enter', '^[13u'], ['shift+Shift', '^[57441;2u', { code: 'ShiftLeft' }], ['ctrl+Control', '^[57448;5u', { code: 'ControlRight' }], ['A', '^[97;65u', { capsLock: true }], ['5', '^[57404u', { code: 'Numpad5' }]]);
  check(8 | 2, [['Enter', '^[13;1:3u', { type: 3 }]]);
  check(8 | 4, [['shift+A', '^[97:65;2u'], ['с', '^[1089::99u', { code: 'KeyC' }], ['shift+С', '^[1089:1057:99;2u', { code: 'KeyC' }]]);
  check(8 | 16, [['a', '^[97;;97u'], ['shift+A', '^[97;2;65u'], ['ctrl+a', '^[97;5u'], ['Enter', '^[13u'], ['alt+å', '^[97;3;229u', { code: 'KeyA', mac: true, altIsMeta: false }]]);
});

test('kitty: alternates or text alone change nothing', () => check(4, [['ctrl+a', '^[97;5u']].map(([k]) => [k, '\x01'])));
