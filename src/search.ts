import type { Core } from './core';

export interface SearchOptions {
  /** Treat the query as a JavaScript regular expression with the `u` flag. */
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  /** Stay on the current match while it still fits. Use it when searching as the user types. */
  incremental?: boolean;
}
/** Position of the current match, counted from 0 at the oldest line, and the number of matches. */
export interface SearchResult { index: number; count: number }

/** Undefined if there is nothing to search for, or if a regular expression is invalid. */
export function searchPattern(query: string, options: SearchOptions): RegExp | undefined {
  if (!query) return undefined;
  let source = options.regex ? query : query.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  const flags = options.caseSensitive ? 'gu' : 'giu';
  try {
    // Checked alone first, so that a stray ")" cannot pair up with the wrapper.
    const pattern = new RegExp(source, flags);
    if (!options.wholeWord) return pattern;
    source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
    return new RegExp(source, flags);
  } catch { return undefined; }
}

/** Text of a range of rows, with a way back from text offsets to cells. */
export class SearchText {
  private readonly text: string;
  /** Offset of each row in the text, and the end of the last one. */
  private readonly starts: number[] = [0];

  constructor(private readonly core: Core, private readonly first: number, count: number) {
    const { text, lengths } = core.scan(first, count);
    this.text = text;
    for (const length of lengths) this.starts.push(this.starts.at(-1)! + length);
  }

  /** Start and end offsets of each match. Matches may cross wrapped rows, but not line ends. */
  matches(pattern: RegExp): [number, number][] {
    const found: [number, number][] = [];
    for (let at = 0; at < this.text.length;) {
      const end = this.text.indexOf('\n', at), stop = end < 0 ? this.text.length : end;
      for (const match of this.text.slice(at, stop).matchAll(pattern)) {
        if (match[0]) found.push([at + match.index, at + match.index + match[0].length]);
      }
      at = stop + 1;
    }
    return found;
  }

  slice(start: number, end: number): string { return this.text.slice(start, end); }

  private rowAt(offset: number): number {
    let low = 0, high = this.starts.length - 2;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.starts[middle] <= offset) low = middle; else high = middle - 1;
    }
    return low;
  }

  /** Offset of a cell, or of the end of its row when there is no text that far right. */
  offset(row: number, x: number): number {
    const index = row - this.first;
    if (index >= this.starts.length - 1) return this.text.length;
    const unit = this.core.rowColumns(row).findIndex(column => column >>> 16 >= x);
    return Math.min(this.starts[index] + (unit < 0 ? Infinity : unit), this.starts[index + 1]);
  }

  /** The cells a match covers, row by row. `to` is the last column. */
  cells([start, end]: [number, number]): { row: number; from: number; to: number }[] {
    const out = [];
    for (let i = this.rowAt(start), last = this.rowAt(end - 1); i <= last; i++) {
      const row = this.first + i, columns = this.core.rowColumns(row);
      const from = Math.max(start, this.starts[i]) - this.starts[i], to = Math.min(end, this.starts[i + 1]) - this.starts[i] - 1;
      out.push({ row, from: columns[from] & 0xffff, to: columns[to] >>> 16 });
    }
    return out;
  }
}
