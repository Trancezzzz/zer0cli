import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ToolSpec } from './api';
import { applyEdit, changeWords, lineDiff } from './edit-match';
import { webFetchTool, webSearchTool } from './web';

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
  /** A command's output, for the preview under its step (first lines, ctrl+o for all). */
  output?: string;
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
/** Git Bash next to a git.exe on PATH (Git installed elsewhere, scoop…). Never WSL's System32\\bash.exe. */
function gitBashFromPath(): string[] {
  try {
    const r = spawnSync('where', ['git'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    return r.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((g) => {
        // …\Git\cmd\git.exe, …\Git\bin\git.exe or …\Git\mingw64\bin\git.exe → …\Git\bin\bash.exe
        const root = g.replace(/\\(cmd|bin|mingw64\\bin|ucrt64\\bin|usr\\bin)\\git\.exe$/i, '');
        return join(root, 'bin', 'bash.exe');
      });
  } catch {
    return [];
  }
}

/**
 * Stops a command and everything it started (npm → node → vite…). Killing just the shell leaves the
 * rest running, holding the output open, which is how a timed-out `npm run dev` used to hang zer0.
 */
export function killTree(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 });
    else process.kill(-child.pid, 'SIGTERM'); // the whole process group (started detached)
  } catch {
    child.kill();
  }
}

const startShell = (command: string, cwd: string) => {
  const sh = shell();
  // No input: a command that would wait for a prompt (npm init, git commit without -m) fails at once
  // instead of hanging. GIT_TERMINAL_PROMPT stops git asking for passwords.
  return spawn(sh.file, sh.args(command), {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', FORCE_COLOR: '0', NO_COLOR: '1' },
    windowsHide: true,
    detached: process.platform !== 'win32', // its own process group, so killTree reaches everything
    stdio: ['ignore', 'pipe', 'pipe'],
  });
};

export function shell() {
  if (shellCache) return shellCache;
  if (process.platform !== 'win32') return (shellCache = { name: 'sh', file: '/bin/sh', args: (c: string) => ['-c', c] });
  const bash = [
    process.env['ZER0_SHELL'],
    'C:\\Program Files\\Git\\bin\\bash.exe',
    join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Git', 'bin', 'bash.exe'),
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ...gitBashFromPath(),
  ].find((p): p is string => !!p && existsSync(p));
  return (shellCache = bash
    ? { name: 'bash (Git Bash on Windows)', file: bash, args: (c: string) => ['-c', c] }
    : { name: 'Windows PowerShell', file: 'powershell.exe', args: (c: string) => ['-NoProfile', '-NonInteractive', '-Command', c] });
}

/** Runs a command in `cwd` with the shell above; output is capped, and the command is killed on timeout or abort. */
export function runShell(command: string, cwd: string, signal: AbortSignal, timeoutMs = 120_000): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((done) => {
    const child = startShell(command, cwd);
    let out = '';
    const add = (d: Buffer) => {
      if (out.length < MAX_OUTPUT * 2) out += d.toString();
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    let timedOut = false;
    let finished = false;
    const finish = (code: number | null, extra = '') => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal.removeEventListener('abort', stop);
      done({ code, output: out + extra, timedOut });
    };
    const stop = () => {
      killTree(child);
      // Whatever still holds the output open (a grandchild that ignored the kill) can't hold zer0 too.
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(child.exitCode);
      }, 3000);
    };
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => ((timedOut = true), stop()), timeoutMs);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => finish(code));
  });
}

/**
 * Git Bash reads backslashes as escapes, so `cd C:\Users\bob\app` goes nowhere: Windows drive paths in a
 * command become forward-slash paths (C:/Users/bob/app), which bash and Windows programs both accept.
 */
export const bashPaths = (command: string) => command.replace(/\b([A-Za-z]):\\([^\s"'&|;<>()]*)/g, (_m, d: string, rest: string) => `${d}:/${rest.replace(/\\/g, '/')}`);

/** The line of a failed command's output that says what went wrong (not npm's "a complete log…" footer). */
export function errorLine(lines: string[]): string | undefined {
  const useful = lines.filter((l) => !/complete log of this run|^npm (error|ERR!)\s*$|^at |^\s*\^+\s*$/i.test(l));
  const hit = useful.find((l) => /\b(error|ENOENT|not found|no such file|cannot|can't|could not|failed|missing|denied|is not recognized|unknown)\b/i.test(l));
  return (hit ?? useful.at(-1))?.slice(0, 140);
}

/** Commands that keep running until stopped: dev servers, watchers. They run in the background. */
export const LONG_RUNNING =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|watch|preview)\b|\bnpx\s+(?:vite(?!\s+build)|serve|http-server|live-server)\b|^\s*vite(?:\s+(?:dev|serve|preview))?\s*$|\bnext\s+(?:dev|start)\b|\bnodemon\b|--watch\b|\bwebpack\s+serve\b|\bhttp-server\b|\bpython3?\s+-m\s+http\.server\b|\bflask\s+run\b|\buvicorn\b|\bmanage\.py\s+runserver\b|\bcargo\s+watch\b|\bdocker\s+compose\s+up\b(?!.*\s-d\b)/i;

interface Background {
  child: ChildProcess;
  command: string;
  out: string;
  code: number | null | undefined;
}
const background = new Map<number, Background>();
let nextBackground = 1;
process.on('exit', () => {
  for (const b of background.values()) killTree(b.child);
});

/** A server prints its address (or says it's ready) once it's up. */
const READY = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?|\b(?:ready|listening|started|compiled|watching for)\b/i;

/** Starts a command in the background; resolves once it looks up (or exits, or `waitMs` passes). */
export function runBackground(command: string, cwd: string, waitMs = 15_000): Promise<{ id: number; output: string; exited: boolean; code: number | null }> {
  const child = startShell(command, cwd);
  const id = nextBackground++;
  const b: Background = { child, command, out: '', code: undefined };
  background.set(id, b);
  const add = (d: Buffer) => {
    b.out = (b.out + d.toString()).slice(-50_000);
  };
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  child.on('close', (code) => (b.code = code));
  child.on('error', (err) => {
    b.out += err.message;
    b.code = null;
  });
  return new Promise((done) => {
    const started = Date.now();
    const tick = setInterval(() => {
      if (b.code !== undefined || READY.test(b.out) || Date.now() - started > waitMs) {
        clearInterval(tick);
        // A ready line usually comes with a few more; give them a moment.
        setTimeout(() => {
          done({ id, output: b.out, exited: b.code !== undefined, code: b.code ?? null });
        }, b.code === undefined && READY.test(b.out) ? 500 : 0);
      }
    }, 150);
  });
}

/** Tools that never change anything (Plan mode). */
export const READ_ONLY = new Set(['read_file', 'list_files', 'search', 'todo_write', 'web_search', 'web_fetch', 'skill']);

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
        summary: before !== null ? `Updated ${rel(p)} with ${changeWords(lineDiff(before, content).added, lineDiff(before, content).removed)}` : `Wrote ${lines.length} ${lines.length === 1 ? 'line' : 'lines'} to ${rel(p)}`,
        diff: before !== null ? lineDiff(before, content).rows : lines.map((l, i) => `+${i + 1}\t${l}`),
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
      const d = lineDiff(text, r.text);
      return {
        content: `Edited ${rel(p)} (${r.count > 1 ? `${r.count} places` : '1 place'}).`,
        summary: `Updated ${rel(p)} with ${changeWords(d.added, d.removed)}`,
        diff: d.rows,
        changed: { path: p, before: text },
      };
    },
  };

  // Several changes to one file in one step (Claude Code's MultiEdit): all apply, or none do.
  const multiEditTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'multi_edit',
        description:
          'Make several edits to one file in one step: each replaces old_string with new_string, in order, on the result of the edits before it. All apply or none do. Use it instead of several edit_file calls on the same file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            edits: {
              type: 'array',
              items: { type: 'object', properties: { old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['old_string', 'new_string'] },
            },
          },
          required: ['path', 'edits'],
        },
      },
    },
    risk: () => 'change',
    describe: (a) => `edit ${String(a['path'])} (${Array.isArray(a['edits']) ? a['edits'].length : 0} changes)`,
    async run(a) {
      const p = abs(a['path']);
      const edits = Array.isArray(a['edits']) ? (a['edits'] as { old_string?: unknown; new_string?: unknown; replace_all?: unknown }[]) : [];
      if (!edits.length) return { content: 'Give at least one edit.', isError: true };
      const text = await readFile(p, 'utf8');
      let next = text;
      for (const [i, e] of edits.entries()) {
        const oldS = String(e.old_string ?? '');
        if (!oldS) return { content: `Edit ${i + 1}: old_string is empty. Nothing was changed.`, isError: true };
        const r = applyEdit(next, oldS, String(e.new_string ?? ''), !!e.replace_all);
        if ('error' in r)
          return { content: `Edit ${i + 1}: old_string ${r.error === 'ambiguous' ? `appears ${r.count} times (add surrounding lines, or set replace_all)` : 'was not found (read the file again and copy it exactly)'}. Nothing was changed.`, isError: true };
        next = r.text;
      }
      await writeFile(p, next);
      const d = lineDiff(text, next);
      return { content: `Edited ${rel(p)} (${edits.length} changes).`, summary: `Updated ${rel(p)} with ${changeWords(d.added, d.removed)}`, diff: d.rows, changed: { path: p, before: text } };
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
        description: `Run a shell command with ${shell().name}. It already runs in the project folder, so use paths relative to it${shell().name.includes('bash') ? ' (and forward slashes, never C:\\ backslashes)' : ''}. Use it to build, test, run scripts, use git and install packages. Commands get no keyboard input: pass flags like -y or -m instead of expecting prompts. Dev servers and watchers (npm run dev, vite, next dev, --watch…) run in the background automatically: you get their first output (with the address) and an id; stop them with kill_shell. Returns exit code and output.`,
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            timeout_seconds: { type: 'number', description: 'Default 120, max 1800' },
            run_in_background: { type: 'boolean', description: 'Keep it running in the background (servers, watchers): returns once it is up, with its id. Dev servers and watchers run in the background automatically.' },
          },
          required: ['command'],
        },
      },
    },
    risk: () => 'change',
    describe: (a) => `run: ${String(a['command'])}`,
    async run(a, signal) {
      const timeoutMs = Math.min(1800, Math.max(1, Number(a['timeout_seconds']) || 120)) * 1000;
      const command = shell().name.includes('bash') ? bashPaths(String(a['command'])) : String(a['command']);
      if (a['run_in_background'] === true || (a['run_in_background'] !== false && LONG_RUNNING.test(command))) {
        const b = await runBackground(command, root);
        const out = b.output.trimEnd() || '(no output yet)';
        if (b.exited)
          return { content: clip(`It stopped right away (exit code ${b.code ?? 'killed'}):\n${out}`), isError: b.code !== 0, summary: `exit ${b.code ?? 'killed'}${errorLine(out.split(/\r?\n/)) ? ` · ${errorLine(out.split(/\r?\n/))}` : ''}` };
        const url = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?\S*/i.exec(out)?.[0];
        return {
          content: clip(`Running in the background (id ${b.id}). It keeps running: don't start it again. To check it, request its address (e.g. curl); stop it with kill_shell (id ${b.id}) when you're done.\nOutput so far:\n${out}`),
          summary: `running in the background (id ${b.id})${url ? ` · ${url}` : ''}`,
        };
      }
      const r = await runShell(command, root, signal, timeoutMs);
      const note = r.timedOut ? `Timed out after ${timeoutMs / 1000}s.\n` : '';
      const lines = r.output.trimEnd().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const last = lines.at(-1)?.slice(0, 120);
      return {
        content: clip(`${note}exit code ${r.code ?? 'killed'}\n${r.output.trimEnd() || '(no output)'}`),
        output: r.output.trimEnd().slice(-20_000),
        isError: r.code !== 0,
        summary: r.code === 0 ? (last ?? 'Done') : `exit ${r.code ?? 'killed'}${r.timedOut ? ' (timed out)' : ''}${errorLine(lines) ? ` · ${errorLine(lines)}` : ''}`,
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

  const stopTool: Tool = {
    spec: {
      type: 'function',
      function: { name: 'kill_shell', description: 'Stop a command running in the background (and everything it started).', parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } },
    },
    risk: () => 'none', // stopping something zer0 started changes nothing else
    describe: (a) => `${String(a['id'])}`,
    async run(a) {
      const b = background.get(Number(a['id']));
      if (!b) return { content: `No background command ${String(a['id'])}.`, isError: true };
      killTree(b.child);
      background.delete(Number(a['id']));
      return { content: `Stopped ${b.command}.`, summary: 'stopped' };
    },
  };

  return [readFileTool, listFilesTool, searchTool, editFileTool, writeFileTool, runTool, stopTool, multiEditTool, todoTool, webSearchTool(), webFetchTool()];
}
