import wrapAnsi from 'wrap-ansi';
import type { Entry } from './sessions';

/** ANSI styling (the TUI prints these strings as-is; Ink measures them correctly). */
const esc = (open: number, close: number) => (s: string) => `\x1b[${open}m${s}\x1b[${close}m`;
export const style = {
  bold: esc(1, 22),
  dim: esc(2, 22),
  italic: esc(3, 23),
  accent: esc(36, 39),
  green: esc(32, 39),
  red: esc(31, 39),
  yellow: esc(33, 39),
  gray: esc(90, 39),
  inverse: esc(7, 27),
};

const inline = (s: string) =>
  s
    .replace(/`([^`]+)`/g, (_m, c: string) => style.accent(c))
    .replace(/\*\*([^*]+)\*\*/g, (_m, b: string) => style.bold(b))
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, (_m, pre: string, i: string) => `${pre}${style.italic(i)}`);

const wrap = (s: string, width: number) => wrapAnsi(s, Math.max(10, width), { hard: true, trim: false }).split('\n');

/** Markdown to terminal lines: headings, bullets, quotes, fenced code (in a gutter), bold/italic/code. */
export function markdownLines(text: string, width: number): string[] {
  const out: string[] = [];
  let inCode = false;
  for (const line of text.replace(/\s+$/, '').split('\n')) {
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      inCode = !inCode;
      if (inCode && fence[1]) out.push(style.gray(`  ${fence[1]}`));
      continue;
    }
    if (inCode) {
      out.push(...wrap(line, width - 4).map((l) => `${style.gray('│ ')} ${l}`));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      out.push(...wrap(style.bold(style.accent(heading[2]!)), width));
      continue;
    }
    const bullet = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      const mark = /\d/.test(bullet[2]!) ? bullet[2]! : '•';
      const indent = bullet[1]!.length + mark.length + 1;
      const body = wrap(inline(bullet[3]!), width - indent);
      out.push(`${bullet[1]}${style.accent(mark)} ${body[0] ?? ''}`, ...body.slice(1).map((l) => ' '.repeat(indent) + l));
      continue;
    }
    if (/^>\s?/.test(line)) {
      out.push(...wrap(inline(line.replace(/^>\s?/, '')), width - 2).map((l) => `${style.gray('▎')} ${style.dim(l)}`));
      continue;
    }
    out.push(...(line.trim() ? wrap(inline(line), width) : ['']));
  }
  return out;
}

const MAX_DIFF = 14;

/** One transcript entry as screen lines (with a blank line before each turn). */
export function entryLines(e: Entry, width: number): string[] {
  switch (e.kind) {
    case 'user':
      return ['', ...wrap(e.text, width - 2).map((l, i) => `${style.accent(i ? '│' : '┃')} ${style.bold(l)}`)];
    case 'assistant':
      return ['', ...markdownLines(e.text, width)];
    case 'tool': {
      const head = `${e.ok ? style.green('◆') : style.red('◆')} ${e.description}${e.summary ? style.gray(`  ${e.summary}`) : ''}`;
      const diff = (e.diff ?? []).slice(0, MAX_DIFF).map((d) => {
        const body = d.slice(1).slice(0, Math.max(10, width - 6));
        return d[0] === '+' ? style.green(`   + ${body}`) : d[0] === '-' ? style.red(`   - ${body}`) : style.gray(`     ${body}`);
      });
      const more = (e.diff?.length ?? 0) > MAX_DIFF ? [style.gray(`     … ${e.diff!.length - MAX_DIFF} more changed lines`)] : [];
      return [...wrap(head, width), ...diff, ...more];
    }
    case 'shell': {
      const out = e.output.trimEnd().split('\n');
      const shown = out.slice(-20);
      return [
        '',
        `${style.yellow('$')} ${style.bold(e.command)}`,
        ...(out.length > shown.length ? [style.gray(`  … ${out.length - shown.length} earlier lines`)] : []),
        ...shown.flatMap((l) => wrap(l, width - 2).map((w) => `  ${e.ok ? style.dim(w) : style.red(w)}`)),
      ];
    }
    case 'info':
      return wrap(style.gray(e.text), width);
    case 'error':
      return wrap(style.red(e.text), width);
  }
}

export const transcriptLines = (entries: Entry[], width: number) => entries.flatMap((e) => entryLines(e, width));
