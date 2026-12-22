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
