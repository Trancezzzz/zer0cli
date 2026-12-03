import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ToolSpec } from './api';
import { applyEdit } from './edit-match';

/** none: runs freely (reads inside the project); change: edits files, runs commands or goes online, so it asks. */
export type Risk = 'none' | 'change';

export interface Todo {
  content: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** One line for the terminal, e.g. "src/app.ts (+3 -1)". */
  summary?: string;
  /** Changed lines for the transcript: "+added", "-removed", " context". */
  diff?: string[];
  /** A file this call changed and its content before (null = it didn't exist), for undo. */
  changed?: { path: string; before: string | null };
  /** The agent's current task list (todo_write), shown as a checklist. */
  todos?: Todo[];
}

export interface Tool {
  spec: ToolSpec;
  risk: (args: Record<string, unknown>) => Risk;
  /** What the approval prompt shows. */
  describe: (args: Record<string, unknown>) => string;
  run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>;
}

const SKIP = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt', '.venv', 'venv', '__pycache__', 'target', '.turbo', '.cache', 'coverage']);
const MAX_OUTPUT = 30_000;
const clip = (s: string, n = MAX_OUTPUT) => (s.length > n ? `${s.slice(0, n)}\n… [${s.length - n} more characters]` : s);
const slash = (p: string) => p.split(sep).join('/');

/** Glob ("src/**\/*.ts", "*.md") as a regex over forward-slash relative paths. */
export function globToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  // A bare name or extension pattern ("*.ts") matches at any depth.
  return new RegExp(`^${glob.includes('/') ? '' : '(?:.*/)?'}${re}$`);
}

/**
 * The project's .gitignore as a matcher over relative paths.
 * shortcut: root .gitignore only, no "!" re-includes; enough to skip what projects don't want searched.
 */
export function gitignore(root: string): (rel: string, isDir: boolean) => boolean {
  let rules: { re: RegExp; dirOnly: boolean }[] = [];
  try {
    rules = readFileSync(join(root, '.gitignore'), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'))
      .map((l) => ({ dirOnly: l.endsWith('/'), re: globToRegex(l.replace(/^\//, '').replace(/\/$/, '')) }));
  } catch {
    /* no .gitignore */
  }
  return (rel, isDir) => rules.some((r) => (!r.dirOnly || isDir) && r.re.test(rel));
}

/** Files under dir (absolute paths), skipping dependencies, build output and .gitignored paths. */
async function walk(dir: string, out: string[], limit: number, root = dir, ignored = gitignore(root)): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const subdirs: string[] = [];
  for (const e of entries) {
    if (out.length >= limit) return;
    if (SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (ignored(slash(relative(root, p)), e.isDirectory())) continue;
    if (e.isDirectory()) subdirs.push(p);
    else if (e.isFile()) out.push(p);
  }
  for (const d of subdirs) await walk(d, out, limit, root, ignored);
}

/** Project files as forward-slash relative paths (for @ mentions). */
export async function projectFiles(root: string, limit = 5000): Promise<string[]> {
  const out: string[] = [];
  await walk(root, out, limit);
  return out.map((f) => slash(relative(root, f))).sort();
}

/** ripgrep, if installed: much faster in big projects and respects every .gitignore. */
let rg: string | null | undefined;
function ripgrep(): string | null {
  if (rg !== undefined) return rg;
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['rg'], { encoding: 'utf8', windowsHide: true });
  return (rg = r.status === 0 ? (r.stdout.split(/\r?\n/)[0]?.trim() ?? null) : null);
}
const runRg = (args: string[], cwd: string, signal: AbortSignal) =>
  new Promise<string>((done) => {
    const child = spawn(ripgrep()!, args, { cwd, signal, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d: Buffer) => {
      if (out.length < 400_000) out += d.toString();
    });
    child.on('error', () => done(out));
    child.on('close', () => done(out));
  });

/**
 * The shell run_command uses. On Windows: Git Bash when installed (models write bash far more
 * reliably than cmd), else PowerShell. ZER0_SHELL picks another bash.
 */
let shellCache: { name: string; file: string; args: (cmd: string) => string[] } | undefined;
export function shell() {
  if (shellCache) return shellCache;
  if (process.platform !== 'win32') return (shellCache = { name: 'sh', file: '/bin/sh', args: (c: string) => ['-c', c] });
  const bash = [process.env['ZER0_SHELL'], 'C:\\Program Files\\Git\\bin\\bash.exe', join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Git', 'bin', 'bash.exe')].find(
    (p): p is string => !!p && existsSync(p),
  );
  return (shellCache = bash
    ? { name: 'bash (Git Bash on Windows)', file: bash, args: (c: string) => ['-c', c] }
    : { name: 'Windows PowerShell', file: 'powershell.exe', args: (c: string) => ['-NoProfile', '-NonInteractive', '-Command', c] });
}

/** Runs a command in `cwd` with the shell above; output is capped, and the command is killed on timeout or abort. */
export function runShell(command: string, cwd: string, signal: AbortSignal, timeoutMs = 120_000): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  const sh = shell();
  return new Promise((done) => {
    // No input: a command that would wait for a prompt (npm init, git commit without -m) fails at once
    // instead of hanging until the timeout. GIT_TERMINAL_PROMPT stops git asking for passwords.
    const child = spawn(sh.file, sh.args(command), { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, signal, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const add = (d: Buffer) => {
      if (out.length < MAX_OUTPUT * 2) out += d.toString();
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    let timedOut = false;
    const timer = setTimeout(() => ((timedOut = true), child.kill()), timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      done({ code: null, output: `${out}${err.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, output: out, timedOut });
    });
  });
}

/** A web page as readable text: scripts, styles and tags removed, common entities decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** Tools that never change anything (Plan mode). */
export const READ_ONLY = new Set(['read_file', 'list_files', 'search', 'todo_write', 'fetch_url', 'skill']);

export function createTools(root: string): Tool[] {
  const abs = (p: unknown) => resolve(root, String(p ?? '.'));
  const inside = (p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
  const rel = (p: string) => slash(relative(root, p)) || '.';
  const outsideIsChange = (key: string) => (a: Record<string, unknown>): Risk => (inside(abs(a[key])) ? 'none' : 'change');

  const readFileTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a text file. Returns numbered lines. Use offset/limit for big files.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, offset: { type: 'number', description: 'First line (1-based)' }, limit: { type: 'number', description: 'Lines to read (default 2000)' } },
          required: ['path'],
        },
      },
    },
    risk: outsideIsChange('path'),
    describe: (a) => `read ${String(a['path'])}`,
    async run(a) {
      const p = abs(a['path']);
      const text = await readFile(p, 'utf8');
      const lines = text.split(/\r?\n/);
      const from = Math.max(1, Number(a['offset']) || 1);
      const count = Math.min(5000, Number(a['limit']) || 2000);
      const slice = lines.slice(from - 1, from - 1 + count);
      const body = slice.map((l, i) => `${String(from + i).padStart(5)}  ${l}`).join('\n');
      const more = from - 1 + count < lines.length ? `\n… ${lines.length - (from - 1 + count)} more lines (use offset)` : '';
      return { content: clip(body + more), summary: `${slice.length} lines` };
    },
  };

  const writeFileTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Create a file or replace its whole content. Prefer edit_file for changes to existing files.',
        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
      },
    },
    risk: () => 'change',
    describe: (a) => `write ${String(a['path'])} (${String(a['content'] ?? '').split('\n').length} lines)`,
    async run(a) {
      const p = abs(a['path']);
      const before = await readFile(p, 'utf8').catch(() => null);
      let content = String(a['content'] ?? '');
      // Keep a file's Windows line endings when rewriting it.
      if (before?.includes('\r\n') && !content.includes('\r\n')) content = content.replace(/\n/g, '\r\n');
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, content);
      const lines = content.split(/\r?\n/);
      return {
        content: `${before !== null ? 'Overwrote' : 'Created'} ${rel(p)}.`,
        summary: `${before !== null ? 'Overwrote' : 'Created'} with ${lines.length} lines`,
        diff: lines.slice(0, 12).map((l) => `+${l}`).concat(lines.length > 12 ? [` … ${lines.length - 12} more lines`] : []),
        changed: { path: p, before },
      };
    },
  };

  const editFileTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          'Replace text in a file. old_string should match the file (copy it from read_file without the line numbers, including indentation) and be unique unless replace_all is true. Line endings and trailing spaces are matched loosely.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } },
          required: ['path', 'old_string', 'new_string'],
        },
      },
    },
    risk: () => 'change',
    describe: (a) => `edit ${String(a['path'])}`,
    async run(a) {
      const p = abs(a['path']);
      const text = await readFile(p, 'utf8');
      const oldS = String(a['old_string'] ?? '');
      const newS = String(a['new_string'] ?? '');
      if (!oldS) return { content: 'old_string is empty. To create a file, use write_file.', isError: true };
      const r = applyEdit(text, oldS, newS, !!a['replace_all']);
      if ('error' in r) {
        return r.error === 'ambiguous'
          ? { content: `old_string appears ${r.count} times in ${rel(p)}. Add surrounding lines to make it unique, or set replace_all.`, isError: true }
          : { content: `old_string was not found in ${rel(p)}. Read the file again and copy the lines exactly (without the line numbers).`, isError: true };
      }
      await writeFile(p, r.text);
      const added = newS.split('\n').length * r.count;
      const removed = oldS.split('\n').length * r.count;
      return {
        content: `Edited ${rel(p)} (${r.count > 1 ? `${r.count} places` : '1 place'}).`,
        summary: `${added} ${added === 1 ? 'line' : 'lines'} added, ${removed} removed`,
        diff: [...oldS.split(/\r?\n/).map((l) => `-${l}`), ...newS.split(/\r?\n/).map((l) => `+${l}`)],
        changed: { path: p, before: text },
      };
    },
  };

  const listFilesTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List files under a folder (dependencies, build output and .gitignored files skipped). Optional glob pattern like "**/*.ts" or "*.md".',
        parameters: { type: 'object', properties: { path: { type: 'string', description: 'Folder (default: project root)' }, pattern: { type: 'string' } } },
      },
    },
    risk: outsideIsChange('path'),
    describe: (a) => `list ${String(a['path'] ?? '.')}${a['pattern'] ? ` ${String(a['pattern'])}` : ''}`,
    async run(a, signal) {
      const dir = abs(a['path']);
      const all = ripgrep()
        ? (await runRg(['--files', '--hidden', '-g', '!.git'], dir, signal)).split(/\r?\n/).filter(Boolean).map(slash)
        : await projectFiles(dir, 20_000);
      const re = a['pattern'] ? globToRegex(String(a['pattern'])) : null;
      const matches = all.filter((f) => !re || re.test(f)).sort();
      const shown = matches.slice(0, 1000);
      return { content: shown.join('\n') + (matches.length > shown.length ? `\n… ${matches.length - shown.length} more` : '') || '(no files)', summary: `${matches.length} files` };
    },
  };

  const searchTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'search',
        description: 'Search file contents with a regular expression (case-insensitive). Returns path:line: text. Optional glob to limit files, e.g. "*.ts".',
        parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' } }, required: ['pattern'] },
      },
    },
    risk: outsideIsChange('path'),
    describe: (a) => `search "${String(a['pattern'])}"`,
    async run(a, signal) {
      const pattern = String(a['pattern']);
      let re: RegExp;
      try {
        re = new RegExp(pattern, 'i');
      } catch (err) {
        return { content: `Invalid regular expression: ${(err as Error).message}`, isError: true };
      }
      const dir = abs(a['path']);
      let hits: string[];
      if (ripgrep()) {
        const out = await runRg(['-n', '-i', '--no-heading', '--color', 'never', '--max-columns', '300', '-e', pattern, ...(a['glob'] ? ['-g', String(a['glob'])] : []), '.'], dir, signal);
        hits = out
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => slash(relative(root, join(dir, l.replace(/^\.[\\/]/, '')))) )
          .slice(0, 300);
      } else {
        const files = (await projectFiles(dir, 20_000)).filter((f) => !a['glob'] || globToRegex(String(a['glob'])).test(f));
        hits = [];
        // Read in parallel batches: much faster than one file at a time.
        for (let i = 0; i < files.length && hits.length < 300; i += 24) {
          const batch = await Promise.all(
            files.slice(i, i + 24).map(async (f) => {
              const full = join(dir, f);
              const s = await stat(full).catch(() => null);
              if (!s || s.size > 2_000_000) return [];
              const buf = await readFile(full).catch(() => null);
              if (!buf || buf.subarray(0, 8000).includes(0)) return []; // binary
              const r = slash(relative(root, full));
              return buf
                .toString('utf8')
                .split(/\r?\n/)
                .flatMap((line, n) => (re.test(line) ? [`${r}:${n + 1}: ${line.trim().slice(0, 300)}`] : []));
            }),
          );
          for (const b of batch) hits.push(...b);
        }
        hits = hits.slice(0, 300);
      }
      return { content: hits.join('\n') || 'No matches.', summary: `${hits.length}${hits.length >= 300 ? '+' : ''} ${hits.length === 1 ? 'match' : 'matches'}` };
    },
  };

  const runTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'run_command',
        description: `Run a shell command with ${shell().name}. It already runs in the project folder, so use paths relative to it${shell().name.includes('bash') ? ' (and forward slashes, never C:\\ backslashes)' : ''}. Use it to build, test, run scripts, use git and install packages. Commands get no keyboard input: pass flags like -y or -m instead of expecting prompts, and don't start servers or watchers that never exit (they hit the timeout). Returns exit code and output.`,
        parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_seconds: { type: 'number', description: 'Default 120, max 1800' } }, required: ['command'] },
      },
    },
    risk: () => 'change',
    describe: (a) => `run: ${String(a['command'])}`,
    async run(a, signal) {
      const timeoutMs = Math.min(1800, Math.max(1, Number(a['timeout_seconds']) || 120)) * 1000;
      const r = await runShell(String(a['command']), root, signal, timeoutMs);
      const note = r.timedOut ? `Timed out after ${timeoutMs / 1000}s.\n` : '';
      const last = r.output.trimEnd().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 120);
      return {
        content: clip(`${note}exit code ${r.code ?? 'killed'}\n${r.output.trimEnd() || '(no output)'}`),
        isError: r.code !== 0,
        summary: r.code === 0 ? (last ?? 'Done') : `exit ${r.code ?? 'killed'}${last ? ` · ${last}` : ''}`,
      };
    },
  };

  const todoTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'todo_write',
        description:
          'Keep a short task list for multi-step work (3+ steps): write the whole list each time, with one item in_progress. The user sees it as a checklist. Skip it for simple one-step requests.',
        parameters: {
          type: 'object',
          properties: {
            todos: {
              type: 'array',
              items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'done'] } }, required: ['content', 'status'] },
            },
          },
          required: ['todos'],
        },
      },
    },
    risk: () => 'none',
    describe: () => 'update the task list',
    async run(a) {
      const todos = (Array.isArray(a['todos']) ? a['todos'] : [])
        .map((t: { content?: unknown; status?: unknown }) => ({ content: String(t.content ?? '').trim(), status: (['pending', 'in_progress', 'done'].includes(String(t.status)) ? t.status : 'pending') as Todo['status'] }))
        .filter((t) => t.content)
        .slice(0, 30);
      const done = todos.filter((t) => t.status === 'done').length;
      return { content: `Task list saved (${done}/${todos.length} done).`, summary: `${done}/${todos.length} done`, todos };
    },
  };

  const fetchTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'fetch_url',
        description: 'Read a web page (documentation, an issue, an API reference) as plain text. http(s) only.',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      },
    },
    risk: () => 'change', // it goes online: ask first
    describe: (a) => `fetch ${String(a['url'])}`,
    async run(a, signal) {
      const url = String(a['url'] ?? '');
      if (!/^https?:\/\//i.test(url)) return { content: 'Only http(s) URLs can be fetched.', isError: true };
      const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), headers: { 'user-agent': 'zer0 (coding agent)' } });
      const type = res.headers.get('content-type') ?? '';
      const body = await res.text();
      const text = /html/i.test(type) ? htmlToText(body) : body;
      if (!res.ok) return { content: `HTTP ${res.status} from ${url}\n${clip(text, 2000)}`, isError: true, summary: `HTTP ${res.status}` };
      return { content: clip(text), summary: `${Math.round(text.length / 1000)}k characters` };
    },
  };

  return [readFileTool, listFilesTool, searchTool, editFileTool, writeFileTool, runTool, todoTool, fetchTool];
}
