/**
 * Finds old_string in a file and replaces it, forgiving what models usually get wrong on Windows:
 * CRLF line endings, and trailing spaces at line ends. Each fallback must still match exactly one
 * place (or all places with replaceAll), so an edit never lands somewhere unexpected.
 */
export type EditResult = { text: string; count: number } | { error: 'not-found' | 'ambiguous'; count: number };

export function applyEdit(text: string, oldS: string, newS: string, replaceAll = false): EditResult {
  const exact = replace(text, oldS, newS, replaceAll);
  if (exact) return exact;
  // The model's text uses \n; the file uses \r\n.
  if (text.includes('\r\n') && !oldS.includes('\r\n')) {
    const crlf = replace(text, oldS.replace(/\n/g, '\r\n'), newS.replace(/\n/g, '\r\n'), replaceAll);
    if (crlf) return crlf;
  }
  // Same lines, ignoring trailing whitespace.
  const loose = byLines(text, oldS, newS, replaceAll);
  if (!('error' in loose) || loose.error === 'ambiguous') return loose;
  // Copied from read_file with its line numbers ("   12  code"): drop them from both sides.
  const numbered = /^ *\d+ {2}/;
  const lines = oldS.split(/\r?\n/);
  if (lines.every((l) => numbered.test(l) || !l.trim())) {
    const strip = (s: string) => s.split(/\r?\n/).map((l) => l.replace(numbered, '')).join('\n');
    return applyEdit(text, strip(oldS), newS.split(/\r?\n/).every((l) => numbered.test(l) || !l.trim()) ? strip(newS) : newS, replaceAll);
  }
  return loose;
}

function replace(text: string, oldS: string, newS: string, all: boolean): EditResult | null {
  const count = text.split(oldS).length - 1;
  if (count === 0) return null;
  if (count > 1 && !all) return { error: 'ambiguous', count };
  return { text: all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS), count };
}

function byLines(text: string, oldS: string, newS: string, all: boolean): EditResult {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const want = oldS.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').map((l) => l.trimEnd());
  const starts: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++) {
    if (want.every((w, j) => lines[i + j]!.trimEnd() === w)) starts.push(i);
  }
  if (!starts.length) return { error: 'not-found', count: 0 };
  if (starts.length > 1 && !all) return { error: 'ambiguous', count: starts.length };
  const replacement = newS.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  for (const s of [...starts].reverse()) lines.splice(s, want.length, ...replacement);
  return { text: lines.join(eol), count: starts.length };
}

/**
 * shortcut: one hunk from the first to the last changed line, so far-apart changes in one multi_edit
 * also count the unchanged lines between them; a real line diff (LCS) if that ever matters.
 * The lines an edit really changed (unchanged lines at the start and end don't count), as diff rows
 * "-12\told" / "+12\tnew" with line numbers, plus one line of context on each side, like Claude Code.
 */
export function lineDiff(before: string, after: string): { rows: string[]; added: number; removed: number } {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const removed = a.slice(start, endA);
  const added = b.slice(start, endB);
  const rows = [
    ...(start > 0 ? [` ${start}\t${a[start - 1]}`] : []),
    ...removed.map((l, i) => `-${start + i + 1}\t${l}`),
    ...added.map((l, i) => `+${start + i + 1}\t${l}`),
    ...(endA < a.length ? [` ${endB + 1}\t${a[endA]}`] : []),
  ];
  return { rows, added: added.length, removed: removed.length };
}

/** "2 additions and 1 removal", the way Claude Code describes an edit. */
export const changeWords = (added: number, removed: number) =>
  [added ? `${added} addition${added === 1 ? '' : 's'}` : '', removed ? `${removed} removal${removed === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ') || 'no changes';
