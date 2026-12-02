import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import type { Entry } from './sessions';

/** 24-bit colour helpers (the TUI prints these strings as-is; Ink measures them correctly). */
const fg = (r: number, g: number, b: number) => (s: string) => `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
const bg = (r: number, g: number, b: number) => (s: string) => `\x1b[48;2;${r};${g};${b}m${s}\x1b[49m`;
const sgr = (open: number, close: number) => (s: string) => `\x1b[${open}m${s}\x1b[${close}m`;

/** zer0's terminal theme: brand cyan accent, soft panels, muted chrome. */
export const theme = {
  accent: '#00E5FF',
  muted: '#7C7C88',
  border: '#3A3A42',
  panel: '#1C1C21',
  selected: '#0D3B44',
};
export const style = {
  bold: sgr(1, 22),
  dim: sgr(2, 22),
  italic: sgr(3, 23),
  inverse: sgr(7, 27),
  accent: fg(0, 229, 255),
  gray: fg(124, 124, 136),
  text: fg(229, 231, 235),
  green: fg(74, 222, 128),
  red: fg(248, 113, 113),
  yellow: fg(251, 191, 36),
  panel: bg(28, 28, 33),
  code: bg(22, 22, 26),
  added: bg(18, 52, 33),
  removed: bg(66, 24, 30),
};

/** Pads a styled line to `width` visible columns (so a background colour fills the row). */
export const pad = (s: string, width: number) => s + ' '.repeat(Math.max(0, width - stringWidth(s)));

const inline = (s: string) =>
  s
    .replace(/`([^`]+)`/g, (_m, c: string) => style.accent(c))
    .replace(/\*\*([^*]+)\*\*/g, (_m, b: string) => style.bold(b))
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, (_m, pre: string, i: string) => `${pre}${style.italic(i)}`);

const wrap = (s: string, width: number) => wrapAnsi(s, Math.max(10, width), { hard: true, trim: false }).split('\n');

/** Markdown for the terminal: headings, bullets, quotes, code blocks on a panel, bold/italic/code. */
export function markdownLines(text: string, width: number): string[] {
  const out: string[] = [];
  let code: { lang: string; lines: string[] } | null = null;
  const flush = () => {
    if (!code) return;
    const rows = [code.lang ? style.gray(code.lang) : '', ...code.lines.flatMap((l) => wrap(l, width - 4))];
    out.push(...rows.map((l) => style.code(pad(`  ${l}`, width))));
    code = null;
  };
  for (const line of text.replace(/\s+$/, '').split('\n')) {
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      if (code) flush();
      else code = { lang: fence[1] ?? '', lines: [] };
      continue;
    }
    if (code) {
      code.lines.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      out.push(...wrap(style.bold(heading[2]!), width));
      continue;
    }
    const bullet = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      const mark = /\d/.test(bullet[2]!) ? bullet[2]! : '•';
      const indent = bullet[1]!.length + mark.length + 1;
      const body = wrap(inline(bullet[3]!), width - indent);
      out.push(`${bullet[1]}${style.gray(mark)} ${body[0] ?? ''}`, ...body.slice(1).map((l) => ' '.repeat(indent) + l));
      continue;
    }
    if (/^>\s?/.test(line)) {
      out.push(...wrap(inline(line.replace(/^>\s?/, '')), width - 2).map((l) => `${style.gray('│')} ${style.italic(l)}`));
      continue;
    }
    out.push(...(line.trim() ? wrap(inline(line), width) : ['']));
  }
  flush(); // a code block still streaming
  return out;
}

/** "edit_file" + "edit src/a.ts" → "Update" + "src/a.ts", the way Claude Code names steps. */
const VERBS: Record<string, string> = { read_file: 'Read', write_file: 'Write', edit_file: 'Update', list_files: 'List', search: 'Search', run_command: 'Bash' };
export function stepTitle(name: string | undefined, description: string): string {
  const target = description.replace(/^(read|write|edit|list|search|run:)\s*/i, '').replace(/ \(\d+ lines\)$/, '');
  return name && VERBS[name] ? `${style.bold(VERBS[name])}${style.gray('(')}${target}${style.gray(')')}` : description;
}

/** Changed lines on green / red bands, like a code review. */
export function diffLines(diff: string[], width: number, max = 14): string[] {
  const rows = diff.slice(0, max).map((d) => {
    const body = d.slice(1).slice(0, Math.max(10, width - 3)); // cut before styling, never inside a colour code
    if (d[0] === '+') return style.added(pad(`${style.green('+')} ${body}`, width));
    if (d[0] === '-') return style.removed(pad(`${style.red('-')} ${body}`, width));
    return style.gray(`  ${body}`);
  });
  return diff.length > max ? [...rows, style.gray(`  … ${diff.length - max} more lines`)] : rows;
}

/** One transcript entry as screen lines. */
export function entryLines(e: Entry, width: number): string[] {
  switch (e.kind) {
    case 'user': {
      // A soft panel with an accent bar, like opencode.
      const body = wrap(e.text, width - 4).map((l) => style.panel(pad(`${style.accent('▌')} ${style.text(l)}`, width)));
      const edge = style.panel(pad(style.accent('▌'), width));
      return ['', edge, ...body, edge];
    }
    case 'assistant': {
      const md = markdownLines(e.text, width - 2);
      return ['', ...md.map((l, i) => (i === 0 ? `${style.text('●')} ${l}` : `  ${l}`))];
    }
    case 'tool': {
      const head = `${e.ok ? style.green('●') : style.red('●')} ${stepTitle(e.name, e.description)}`;
      const sub = `  ${style.gray('⎿')}  ${e.ok ? style.gray(e.summary || 'Done') : style.red(e.summary || 'Failed')}`;
      return ['', ...wrap(head, width), ...wrap(sub, width), ...(e.diff?.length ? diffLines(e.diff, width - 5).map((l) => `     ${l}`) : [])];
    }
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
      return wrap(`  ${style.gray('⎿')}  ${style.gray(e.text)}`, width);
    case 'error':
      return ['', ...wrap(`${style.red('●')} ${style.red(e.text)}`, width)];
  }
}

export const transcriptLines = (entries: Entry[], width: number) => entries.flatMap((e) => entryLines(e, width));

/** The first screen, in the spirit of Claude Code's welcome box. */
export function welcomeLines(version: string, model: string, cwd: string, project: string | null, width: number): string[] {
  const w = Math.min(width, 72);
  const box = (s: string) => `${style.accent('│')} ${pad(s, w - 4)} ${style.accent('│')}`;
  const home = cwd.replace(process.env['USERPROFILE'] ?? process.env['HOME'] ?? '\0', '~');
  return [
    '',
    style.accent(`╭${'─'.repeat(w - 2)}╮`),
    box(`${style.accent('✻')} Welcome to ${style.bold('zer')}${style.bold(style.accent('0'))}${style.gray(`  v${version}`)}`),
    box(''),
    box(style.gray('/help for help · /models to switch · /connect a provider')),
    box(''),
    box(`${style.gray('cwd:')}   ${home}${project ? style.gray(`  (${project})`) : ''}`),
    box(`${style.gray('model:')} ${model || style.yellow('none yet, pick one with /models')}`),
    style.accent(`╰${'─'.repeat(w - 2)}╯`),
    '',
    ` ${style.gray('Tips for getting started:')}`,
    '',
    ` ${style.gray('1.')} Ask zer0 to explain how this project is organised`,
    ` ${style.gray('2.')} Ask it to find and fix a bug, or build a feature`,
    ` ${style.gray('3.')} Use ${style.accent('@')} to attach a file and ${style.accent('!')} to run a shell command`,
    ` ${style.gray('4.')} Press ${style.accent('tab')} for plan mode: zer0 investigates and proposes before changing anything`,
  ];
}
