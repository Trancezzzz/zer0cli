import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import type { Entry } from './sessions';

/** 24-bit colour helpers (the TUI prints these strings as-is; Ink measures them correctly). */
const fg = (r: number, g: number, b: number) => (s: string) => `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
const bg = (r: number, g: number, b: number) => (s: string) => `\x1b[48;2;${r};${g};${b}m${s}\x1b[49m`;
const sgr = (open: number, close: number) => (s: string) => `\x1b[${open}m${s}\x1b[${close}m`;

/**
 * zer0's terminal theme: obsidian. Near-black volcanic glass with a violet sheen for surfaces and
 * chrome, lavender for what matters, and the brand's electric cyan kept for small accents only
 * (the 0, the spinner, inline code).
 */
export const theme = {
  accent: '#00E5FF',
  muted: '#807A9E',
  border: '#3B3452',
  panel: '#18151F',
  selected: '#2A2342',
  violet: '#A78BFA',
  // Panels (model picker, connect, /mcp…): obsidian, near-black volcanic glass with a violet sheen.
  obsidian: '#14121B',
  obsidianEdge: '#4A4166',
  obsidianRow: '#2A2342',
};
export const style = {
  bold: sgr(1, 22),
  dim: sgr(2, 22),
  italic: sgr(3, 23),
  strike: sgr(9, 29),
  inverse: sgr(7, 27),
  accent: fg(0, 229, 255),
  gray: fg(128, 120, 158),
  text: fg(230, 226, 242),
  green: fg(74, 222, 128),
  red: fg(248, 113, 113),
  yellow: fg(251, 191, 36),
  purple: fg(192, 160, 255),
  string: fg(152, 214, 170),
  number: fg(244, 154, 194),
  panel: bg(24, 21, 31),
  // Obsidian panel inks: lavender for what's selected or important, dusk tones for the rest.
  lavender: fg(196, 181, 253),
  violet: fg(167, 139, 250),
  dusk: fg(139, 132, 170),
  ash: fg(110, 104, 138),
  bright: fg(245, 243, 255),
  underline: sgr(4, 24),
  chip: bg(38, 32, 56),
  code: bg(17, 15, 24),
  added: bg(18, 52, 33),
  removed: bg(66, 24, 30),
};

/** Pads a styled line to `width` visible columns (so a background colour fills the row). */
export const pad = (s: string, width: number) => s + ' '.repeat(Math.max(0, width - stringWidth(s)));

const inline = (s: string) =>
  s
    // Inline code: lavender on a small dark chip (cyan text was loud next to prose).
    .replace(/`([^`]+)`/g, (_m, c: string) => style.chip(style.lavender(c)))
    .replace(/\*\*([^*]+)\*\*/g, (_m, b: string) => style.bold(style.bright(b)))
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, (_m, pre: string, i: string) => `${pre}${style.italic(i)}`)
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, (_m, t: string, u: string) => `${style.underline(style.lavender(t))} ${style.ash(`(${u})`)}`);

const wrap = (s: string, width: number) => wrapAnsi(s, Math.max(10, width), { hard: true, trim: false }).split('\n');

const KEYWORDS = new Set(
  'const let var function return if else for while do switch case break continue class extends new import from export default async await try catch finally throw typeof instanceof in of def lambda pass None True False self elif with as yield fn pub impl struct enum mut use match interface type public private protected static void null undefined true false this package func go defer select'.split(' '),
);

/** Lightweight syntax colouring for one code line: comments, strings, numbers and keywords. */
export function highlight(line: string, lang: string): string {
  const hashComment = /^(py|python|sh|bash|zsh|shell|rb|ruby|yaml|yml|toml|r|ps1|powershell|dockerfile|make)$/i.test(lang);
  const tokens = /(\/\/.*$|#.*$|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b\d+(?:\.\d+)?\b|[A-Za-z_$][\w$]*)/g;
  return line.replace(tokens, (t) => {
    if (t.startsWith('//') || (t.startsWith('#') && hashComment)) return style.gray(style.italic(t));
    if (t.startsWith('#')) return t;
    if (/^["'`]/.test(t)) return style.string(t);
    if (/^\d/.test(t)) return style.number(t);
    return KEYWORDS.has(t) ? style.purple(t) : t;
  });
}

/** A Markdown table as aligned columns (header bold, a rule under it). Falls back to raw text if too wide. */
function tableLines(rows: string[], width: number): string[] | null {
  const cells = rows.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r)).map((r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim())));
  const cols = Math.max(...cells.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, i) => Math.max(...cells.map((r) => stringWidth(r[i] ?? ''))));
  if (widths.reduce((a, b) => a + b + 3, 0) > width) return null;
  const line = (r: string[], head = false) => r.map((c, i) => pad(head ? style.bold(c) : c, widths[i]!)).join(style.dusk(' │ '));
  return [line(cells[0] ?? [], true), style.dusk(widths.map((w) => '─'.repeat(w)).join('─┼─')), ...cells.slice(1).map((r) => line(r))];
}

/** Markdown for the terminal: headings, bullets, quotes, tables, highlighted code blocks on a panel. */
export function markdownLines(text: string, width: number): string[] {
  const out: string[] = [];
  let code: { lang: string; lines: string[] } | null = null;
  let table: string[] = [];
  const flushCode = () => {
    if (!code) return;
    const c = code;
    const rows = [c.lang ? style.gray(c.lang) : '', ...c.lines.flatMap((l) => wrap(highlight(l, c.lang), width - 4))];
    out.push(...rows.map((l) => style.code(pad(`  ${l}`, width))));
    code = null;
  };
  const flushTable = () => {
    if (!table.length) return;
    out.push(...(tableLines(table, width) ?? table.flatMap((t) => wrap(t, width))));
    table = [];
  };
  for (const line of text.replace(/\s+$/, '').split('\n')) {
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      flushTable();
      if (code) flushCode();
      else code = { lang: fence[1] ?? '', lines: [] };
      continue;
    }
    if (code) {
      code.lines.push(line);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      table.push(line);
      continue;
    }
    flushTable();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const h = heading[1]!.length <= 2 ? style.bold(style.lavender(inline(heading[2]!))) : style.bold(style.bright(inline(heading[2]!)));
      out.push(...wrap(h, width));
      continue;
    }
    const bullet = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      const mark = /\d/.test(bullet[2]!) ? bullet[2]! : '•';
      const indent = bullet[1]!.length + mark.length + 1;
      const body = wrap(inline(bullet[3]!), width - indent);
      out.push(`${bullet[1]}${style.violet(mark)} ${body[0] ?? ''}`, ...body.slice(1).map((l) => ' '.repeat(indent) + l));
      continue;
    }
    if (/^>\s?/.test(line)) {
      out.push(...wrap(inline(line.replace(/^>\s?/, '')), width - 2).map((l) => `${style.violet('│')} ${style.italic(l)}`));
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push(style.gray('─'.repeat(Math.min(width, 40))));
      continue;
    }
    out.push(...(line.trim() ? wrap(inline(line), width) : ['']));
  }
  flushTable();
  flushCode(); // a code block still streaming
  return out;
}

/** "edit_file" + "edit src/a.ts" → "Update" + "src/a.ts", the way Claude Code names steps. */
const VERBS: Record<string, string> = { read_file: 'Read', write_file: 'Write', edit_file: 'Update', multi_edit: 'Update', list_files: 'List', search: 'Search', run_command: 'Bash', web_fetch: 'Fetch', web_search: 'Web Search', todo_write: 'Todos', task: 'Task', verify: 'Check', kill_shell: 'KillShell' };
export function stepTitle(name: string | undefined, description: string): string {
  const target = description.replace(/^(read|write|edit|list|search|run:|fetch|task:|check the changed files)\s*/i, '').replace(/ \(\d+ lines\)$/, '');
  return name && VERBS[name] ? `${style.bold(style.bright(VERBS[name]))}${target ? `${style.ash('(')}${style.text(target)}${style.ash(')')}` : ''}` : description;
}

/** Changed lines on green / red bands, like a code review. */
export function diffLines(diff: string[], width: number, max = 14): string[] {
  const nums = diff.map((d) => /^[+\- ](\d+)\t/.exec(d)?.[1]);
  const w = Math.max(0, ...nums.map((n) => n?.length ?? 0));
  const rows = diff.slice(0, max).map((d, i) => {
    const n = nums[i];
    const text = n ? d.slice(2 + n.length) : d.slice(1);
    const gutter = w ? `${style.ash((n ?? '').padStart(w))} ` : '';
    const body = text.slice(0, Math.max(10, width - 3 - (w ? w + 1 : 0))); // cut before styling, never inside a colour code
    if (d[0] === '+') return style.added(pad(`${gutter}${style.green('+')} ${body}`, width));
    if (d[0] === '-') return style.removed(pad(`${gutter}${style.red('-')} ${body}`, width));
    return `${gutter}${style.gray(`  ${body}`)}`;
  });
  return diff.length > max ? [...rows, style.gray(`  … ${diff.length - max} more lines`)] : rows;
}

const secs = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`);

/** One transcript entry as screen lines. */
/** Lines of a command's output shown under its step before "… +N lines". */
const PREVIEW_LINES = 4;

export function entryLines(e: Entry, width: number): string[] {
  switch (e.kind) {
    case 'user':
      // A soft panel with an accent bar: compact, one row per line of the message.
      return ['', ...wrap(e.text, width - 3).map((l) => style.panel(pad(`${style.violet('▌')} ${style.text(l)}`, width)))];
    case 'assistant': {
      const md = markdownLines(e.text, width - 2);
      return ['', ...md.map((l, i) => (i === 0 ? `${style.violet('●')} ${l}` : `  ${l}`))];
    }
    case 'tool': {
      const took = e.ms !== undefined && e.ms >= 300 ? style.ash(` · ${secs(e.ms)}`) : '';
      const head = `${e.ok ? style.green('●') : style.red('✗')} ${stepTitle(e.name, e.description)}${took}`;
      const out = e.output?.split(/\r?\n/).filter((l) => l.trim()) ?? [];
      if (out.length) {
        // A command: its first lines (red when it failed), then how many more, like Claude Code.
        const shown = out.slice(0, PREVIEW_LINES);
        const ink = e.ok ? style.dusk : style.red;
        const lines = shown.flatMap((l, i) => wrap(`  ${style.ash(i === 0 ? '⎿' : ' ')}  ${ink(l.slice(0, 400))}`, width));
        const more = out.length > shown.length ? [`     ${style.ash(`… +${out.length - shown.length} lines (ctrl+o to expand)`)}`] : [];
        const status = e.ok ? [] : [`     ${style.red(e.summary || 'Failed')}`];
        return ['', ...wrap(head, width), ...lines, ...more, ...status];
      }
      const sub = `  ${style.ash('⎿')}  ${e.ok ? style.dusk(e.summary || 'Done') : style.red(e.summary || 'Failed')}`;
      return ['', ...wrap(head, width), ...wrap(sub, width), ...(e.diff?.length ? diffLines(e.diff, width - 5).map((l) => `     ${l}`) : [])];
    }
    case 'todos': {
      const mark = (s: string) => (s === 'done' ? style.green('☒') : s === 'in_progress' ? style.violet('◐') : style.gray('☐'));
      const text = (t: { content: string; status: string }) => (t.status === 'done' ? style.gray(style.strike(t.content)) : t.status === 'in_progress' ? style.bold(t.content) : t.content);
      return ['', `${style.violet('●')} ${style.bold('Todos')}`, ...e.items.flatMap((t, i) => wrap(`  ${style.gray(i === 0 ? '⎿' : ' ')}  ${mark(t.status)} ${text(t)}`, width))];
    }
    case 'thought':
      return ['', style.dusk(style.italic(`✻ Thought for ${secs(e.ms)}`))];
    case 'shell': {
      const out = e.output.trimEnd().split('\n');
      const shown = out.slice(-20);
      return [
        '',
        `${style.yellow('●')} ${style.bold('Shell')}${style.gray('(')}${e.command}${style.gray(')')}`,
        ...(out.length > shown.length ? [`  ${style.gray('⎿')}  ${style.gray(`… ${out.length - shown.length} earlier lines`)}`] : []),
        ...shown.flatMap((l, i) => wrap(l, width - 5).map((w, j) => `  ${i === 0 && j === 0 && out.length <= shown.length ? style.gray('⎿') : ' '}  ${e.ok ? style.gray(w) : style.red(w)}`)),
      ];
    }
    case 'info':
      return wrap(`  ${style.ash('⎿')}  ${style.dusk(e.text)}`, width);
    case 'error':
      return ['', ...wrap(`${style.red('✗')} ${style.red(e.text)}`, width)];
  }
}

export const transcriptLines = (entries: Entry[], width: number) => entries.flatMap((e) => entryLines(e, width));

/** The first screen: one compact box, then the essentials. */
export function welcomeLines(version: string, model: string, cwd: string, project: string | null, width: number): string[] {
  // The full folder path; the box grows to fit it, and only a path wider than the window is shortened (from the left).
  const room = Math.max(20, width - 13);
  const folder = cwd.length > room ? `…${cwd.slice(-(room - 1))}` : cwd;
  const w = Math.min(width, Math.max(64, folder.length + (project ? project.length + 5 : 0) + 13));
  const box = (s: string) => `${style.violet('│')} ${pad(s, w - 4)} ${style.violet('│')}`;
  return [
    style.violet(`╭${'─'.repeat(w - 2)}╮`),
    box(`${style.violet('◆')} ${style.bold(style.lavender('zer'))}${style.bold(style.accent('0'))} ${style.gray(`v${version} · a coding agent in your terminal`)}`),
    box(''),
    box(`${style.gray('model')}  ${model || style.yellow('none yet: /models')}`),
    box(`${style.gray('folder')} ${folder}${project && folder.length + project.length + 5 <= w - 11 ? style.gray(`  ·  ${project}`) : ''}`),
    style.violet(`╰${'─'.repeat(w - 2)}╯`),
  ];
}
