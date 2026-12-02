/** The prompt's text and cursor. Every edit returns a new state; nothing here touches the terminal. */
export interface Edit {
  value: string;
  cursor: number;
}

const lineStart = (v: string, c: number) => v.lastIndexOf('\n', c - 1) + 1;
const lineEnd = (v: string, c: number) => {
  const i = v.indexOf('\n', c);
  return i < 0 ? v.length : i;
};
const isWord = (ch: string | undefined) => !!ch && /[\p{L}\p{N}_]/u.test(ch);

export const insert = ({ value, cursor }: Edit, text: string): Edit => ({ value: value.slice(0, cursor) + text + value.slice(cursor), cursor: cursor + text.length });
export const backspace = ({ value, cursor }: Edit): Edit => (cursor ? { value: value.slice(0, cursor - 1) + value.slice(cursor), cursor: cursor - 1 } : { value, cursor });
export const del = ({ value, cursor }: Edit): Edit => ({ value: value.slice(0, cursor) + value.slice(cursor + 1), cursor });
export const left = ({ value, cursor }: Edit): Edit => ({ value, cursor: Math.max(0, cursor - 1) });
export const right = ({ value, cursor }: Edit): Edit => ({ value, cursor: Math.min(value.length, cursor + 1) });
export const home = ({ value, cursor }: Edit): Edit => ({ value, cursor: lineStart(value, cursor) });
export const end = ({ value, cursor }: Edit): Edit => ({ value, cursor: lineEnd(value, cursor) });

/** Start of the previous word (Ctrl+←, Alt+B). */
export function wordLeft({ value, cursor }: Edit): Edit {
  let c = cursor;
  while (c > 0 && !isWord(value[c - 1])) c--;
  while (c > 0 && isWord(value[c - 1])) c--;
  return { value, cursor: c };
}
/** End of the next word (Ctrl+→, Alt+F). */
export function wordRight({ value, cursor }: Edit): Edit {
  let c = cursor;
  while (c < value.length && !isWord(value[c])) c++;
  while (c < value.length && isWord(value[c])) c++;
  return { value, cursor: c };
}
/** Ctrl+W / Alt+Backspace: delete the word before the cursor. */
export function deleteWordLeft(e: Edit): Edit {
  const to = wordLeft(e).cursor;
  return { value: e.value.slice(0, to) + e.value.slice(e.cursor), cursor: to };
}
/** Ctrl+U: delete to the start of the line. */
export function killToStart(e: Edit): Edit {
  const s = lineStart(e.value, e.cursor);
  return { value: e.value.slice(0, s) + e.value.slice(e.cursor), cursor: s };
}
/** Ctrl+K: delete to the end of the line. */
export const killToEnd = (e: Edit): Edit => ({ value: e.value.slice(0, e.cursor) + e.value.slice(lineEnd(e.value, e.cursor)), cursor: e.cursor });

/** ↑/↓ inside a multi-line message: same column on the line above/below; null at the first/last line (history takes over). */
export function vertical(e: Edit, dir: -1 | 1): Edit | null {
  const s = lineStart(e.value, e.cursor);
  const col = e.cursor - s;
  if (dir < 0) {
    if (s === 0) return null;
    const prevStart = lineStart(e.value, s - 1);
    return { value: e.value, cursor: Math.min(prevStart + col, s - 1) };
  }
  const eol = lineEnd(e.value, e.cursor);
  if (eol >= e.value.length) return null;
  const nextStart = eol + 1;
  return { value: e.value, cursor: Math.min(nextStart + col, lineEnd(e.value, nextStart)) };
}

/** Pasted text: Windows line endings and tabs made terminal-friendly. */
export const cleanPaste = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
