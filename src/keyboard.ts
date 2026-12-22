const CURSOR: Record<string, string> = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D', Home: 'H', End: 'F' };
const TILDE: Record<string, number> = {
  Insert: 2, Delete: 3, PageUp: 5, PageDown: 6, F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24,
};
const FUNCTION: Record<string, string> = { F1: 'P', F2: 'Q', F3: 'R', F4: 'S' };

export interface Key {
  key: string; code: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean;
}

/** Control byte for Ctrl plus a printable key, or undefined if there is none. */
function control(key: string): string | undefined {
  if (key.length !== 1) return undefined;
  const code = key.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  // Ctrl+2..8 are the traditional aliases for control bytes without a letter.
  return ({ ' ': '\0', '2': '\0', '3': '\x1b', '4': '\x1c', '5': '\x1d', '6': '\x1e', '7': '\x1f', '/': '\x1f', '8': '\x7f', '?': '\x7f' } as Record<string, string>)[key];
}

/**
 * Translate a key press to PTY input. Returns undefined when the browser should
 * handle it: plain text arrives through the textarea, so that IMEs, dead keys
 * and mobile keyboards all take the same path.
 */
export function encodeKey(e: Key, appCursor: boolean, altIsMeta: boolean): string | undefined {
  if (e.metaKey) return undefined;
  const modifier = 1 + (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);
  const plain = modifier === 1;
  const alt = e.altKey ? '\x1b' : '';
  if (CURSOR[e.key]) return plain ? (appCursor ? '\x1bO' : '\x1b[') + CURSOR[e.key] : `\x1b[1;${modifier}${CURSOR[e.key]}`;
  if (FUNCTION[e.key]) return plain ? '\x1bO' + FUNCTION[e.key] : `\x1b[1;${modifier}${FUNCTION[e.key]}`;
  if (TILDE[e.key]) return plain ? `\x1b[${TILDE[e.key]}~` : `\x1b[${TILDE[e.key]};${modifier}~`;
  switch (e.key) {
    case 'Enter': return alt + '\r';
    case 'Escape': return alt + '\x1b';
    case 'Tab': return e.shiftKey ? '\x1b[Z' : alt + '\t';
    case 'Backspace': return alt + (e.ctrlKey ? '\b' : '\x7f');
  }
  // AltGr reports Ctrl+Alt on Windows and types a character there.
  if (e.ctrlKey && !(e.altKey && !altIsMeta)) {
    const byte = control(e.key);
    return byte === undefined ? undefined : alt + byte;
  }
  if (e.altKey && altIsMeta && !e.ctrlKey) {
    // With Option held, macOS reports the composed character, so use the physical key.
    const letter = /^Key([A-Z])$/.exec(e.code)?.[1];
    const digit = /^Digit(\d)$/.exec(e.code)?.[1];
    const text = letter ? (e.shiftKey ? letter : letter.toLowerCase()) : digit && !e.shiftKey ? digit : e.key;
    if (text.length === 1) return '\x1b' + text;
  }
  return undefined;
}

// --- kitty keyboard protocol: https://sw.kovidgoyal.net/kitty/keyboard-protocol/ ---

const Kitty = { Disambiguate: 1, Events: 2, Alternates: 4, AllKeys: 8, Text: 16 } as const;
/** Event types, as the protocol numbers them. */
export const KeyEvent = { Press: 1, Repeat: 2, Release: 3 } as const;

export interface KittyContext {
  /** Protocol flags that the program has turned on. */
  flags: number;
  type: (typeof KeyEvent)[keyof typeof KeyEvent];
  appCursor: boolean;
  altIsMeta: boolean;
  mac: boolean;
  /** AltGr is held; it types characters rather than acting as Ctrl+Alt. */
  altGraph: boolean;
  capsLock: boolean;
  numLock: boolean;
}

/** Only sent when the program asks for every key. The right-hand ones are 6 higher. */
const MODIFIER_KEYS: Record<string, number> = { Shift: 57441, Control: 57442, Alt: 57443, Meta: 57444 };
const LOCK_KEYS: Record<string, number> = { CapsLock: 57358, ScrollLock: 57359, NumLock: 57360, AltGraph: 57453 };
const SPECIAL_KEYS: Record<string, number> = { Escape: 27, Enter: 13, Tab: 9, Backspace: 127, PrintScreen: 57361, Pause: 57362, ContextMenu: 57363 };
const NUMPAD_KEYS: Record<string, number> = {
  Enter: 57414, ArrowLeft: 57417, ArrowRight: 57418, ArrowUp: 57419, ArrowDown: 57420, PageUp: 57421, PageDown: 57422,
  Home: 57423, End: 57424, Insert: 57425, Delete: 57426, Clear: 57427,
};
const NUMPAD_CODES: Record<string, number> = {
  NumpadDecimal: 57409, NumpadDivide: 57410, NumpadMultiply: 57411, NumpadSubtract: 57412, NumpadAdd: 57413, NumpadEqual: 57415, NumpadComma: 57416,
};
/** What physical keys type on a US keyboard, without and with Shift. */
const US: Record<string, string> = {
  Backquote: '`~', Minus: '-_', Equal: '=+', BracketLeft: '[{', BracketRight: ']}', Backslash: '\\|', Semicolon: ';:', Quote: '\'"',
  Comma: ',<', Period: '.>', Slash: '/?', Space: '  ',
};
'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').forEach(c => { US['Key' + c] = c.toLowerCase() + c; });
')!@#$%^&*('.split('').forEach((c, i) => { US['Digit' + i] = i + c; });

const isCharacter = (key: string) => key.length === 1 || [...key].length === 1;

/** Number and final byte that identify a key which does not type text. */
function functional(e: Key, numpad: boolean, allKeys: boolean): [number, string] | undefined {
  if (numpad) {
    const code = NUMPAD_KEYS[e.key] ?? NUMPAD_CODES[e.code] ?? (/^\d$/.test(e.key) ? 57399 + Number(e.key) : undefined);
    if (code) return [code, 'u'];
  }
  if (MODIFIER_KEYS[e.key]) return allKeys ? [MODIFIER_KEYS[e.key] + (/Right$/.test(e.code) ? 6 : 0), 'u'] : undefined;
  if (LOCK_KEYS[e.key]) return allKeys ? [LOCK_KEYS[e.key], 'u'] : undefined;
  if (SPECIAL_KEYS[e.key]) return [SPECIAL_KEYS[e.key], 'u'];
  if (CURSOR[e.key]) return [1, CURSOR[e.key]];
  // CSI R is a cursor position report, so F3 has a number instead.
  if (e.key === 'F3') return [13, '~'];
  if (FUNCTION[e.key]) return [1, FUNCTION[e.key]];
  if (TILDE[e.key]) return [TILDE[e.key], '~'];
  const extra = Number(/^F(\d\d)$/.exec(e.key)?.[1]);
  return extra >= 13 && extra <= 35 ? [57376 + extra - 13, 'u'] : undefined;
}

/** The character a key types without Shift. Browsers only tell what it typed, so symbols assume a US layout. */
function unshifted(e: Key): string {
  const lower = e.key.toLowerCase();
  if (lower !== e.key && isCharacter(lower)) return lower;
  const us = US[e.code];
  return e.shiftKey && us && (us[1] === e.key || /^Digit/.test(e.code)) ? us[0] : e.key;
}

/**
 * Like `encodeKey`, for programs that turned on the kitty keyboard protocol.
 * Also undefined for events that the program did not ask for.
 */
export function encodeKittyKey(e: Key, c: KittyContext): string | undefined {
  const { flags } = c;
  const type = flags & Kitty.Events ? c.type : c.type === KeyEvent.Release ? undefined : KeyEvent.Press;
  if (!type) return undefined;
  const allKeys = (flags & Kitty.AllKeys) !== 0, release = type === KeyEvent.Release;
  const modifierKey = MODIFIER_KEYS[e.key] !== undefined;
  // Cmd and Super shortcuts belong to the browser.
  if (e.metaKey && !release && !modifierKey) return undefined;
  if (type === KeyEvent.Press && !(flags & (Kitty.Disambiguate | Kitty.AllKeys))) return encodeKey(e, c.appCursor, c.altIsMeta);

  const alt = e.altKey && !c.altGraph, ctrl = e.ctrlKey && !c.altGraph;
  const us = US[e.code] as string | undefined;
  // With Option held, macOS reports a composed character or a dead key instead of the key itself.
  const option = c.mac && alt && us !== undefined;
  const character = isCharacter(e.key) || (option && c.altIsMeta && e.key === 'Dead');
  const typesText = character && !ctrl && !(alt && c.altIsMeta);
  if (typesText && !allKeys && !release) return undefined;

  let modifiers = (e.shiftKey ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0) + (e.metaKey ? 8 : 0);
  const legacy = { Enter: '\r', Tab: '\t', Backspace: '\x7f' }[e.key];
  const numpad = /^Numpad/.test(e.code);
  if (legacy && !numpad && !allKeys) {
    // These keep working in a shell even if a program crashed and left the protocol on.
    if (release) return undefined;
    if (!modifiers) return legacy;
  } else if (allKeys || !character) modifiers += (c.capsLock ? 64 : 0) + (c.numLock ? 128 : 0);

  let key: string, final = 'u';
  const named = functional(e, numpad, allKeys);
  if (named) { key = String(named[0]); final = named[1]; }
  else {
    if (!character) return undefined;
    const base = option ? us[0] : unshifted(e), shifted = option ? us[1] : e.key;
    key = String(base.codePointAt(0));
    if (flags & Kitty.Alternates) {
      const other = us && us[0] !== base ? `:${us.codePointAt(0)}` : '';
      if (e.shiftKey && shifted !== base) key += `:${shifted.codePointAt(0)}${other}`;
      else if (other) key += `:${other}`;
    }
  }
  const state = modifiers || type > 1 ? `${modifiers + 1}${type > 1 ? `:${type}` : ''}` : '';
  const text = allKeys && flags & Kitty.Text && typesText && !release ? String(e.key.codePointAt(0)) : '';
  if (text) return `\x1b[${key};${state};${text}u`;
  if (state) return `\x1b[${key};${state}${final}`;
  return `\x1b[${key === '1' && final !== '~' ? '' : key}${final}`;
}
