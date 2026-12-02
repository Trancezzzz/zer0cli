import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ToolSpec } from './api';

/** none: runs freely (reads inside the project); change: edits files or runs commands, so it asks. */
export type Risk = 'none' | 'change';

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** One line for the terminal, e.g. "src/app.ts (+3 -1)". */
  summary?: string;
  /** Changed lines for the transcript: "+added", "-removed", " context". */
  diff?: string[];
  /** A file this call changed and its content before (null = it didn't exist), for undo. */
  changed?: { path: string; before: string | null };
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

/** Files under dir (absolute paths), skipping dependencies and build output. */
async function walk(dir: string, out: string[], limit: number): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= limit) return;
    if (SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, out, limit);
    else if (e.isFile()) out.push(p);
  }
}

/** Project files as forward-slash relative paths (for @ mentions). */
export async function projectFiles(root: string, limit = 5000): Promise<string[]> {
  const out: string[] = [];
  await walk(root, out, limit);
  return out.map((f) => relative(root, f).split(sep).join('/')).sort();
}

/** Tools that never change anything (Plan mode). */
export const READ_ONLY = new Set(['read_file', 'list_files', 'search']);

export function createTools(root: string): Tool[] {
  const abs = (p: unknown) => resolve(root, String(p ?? '.'));
  const inside = (p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
  const rel = (p: string) => relative(root, p).split(sep).join('/') || '.';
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
      return { content: clip(body + more), summary: `${rel(p)} (${slice.length} lines)` };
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
      const content = String(a['content'] ?? '');
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, content);
      const lines = content.split('\n');
      return {
        content: `${before !== null ? 'Overwrote' : 'Created'} ${rel(p)}.`,
        summary: `${before !== null ? 'overwrote' : 'created'} ${rel(p)} (${lines.length} lines)`,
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
        description: 'Replace exact text in a file. old_string must match the file exactly (including indentation) and be unique unless replace_all is true. Read the file first.',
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
      const count = text.split(oldS).length - 1;
      if (count === 0) return { content: `old_string was not found in ${rel(p)}. Read the file again and copy the text exactly.`, isError: true };
      if (count > 1 && !a['replace_all']) return { content: `old_string appears ${count} times in ${rel(p)}. Add surrounding lines to make it unique, or set replace_all.`, isError: true };
      await writeFile(p, a['replace_all'] ? text.split(oldS).join(newS) : text.replace(oldS, () => newS));
      const added = newS.split('\n').length * (a['replace_all'] ? count : 1);
      const removed = oldS.split('\n').length * (a['replace_all'] ? count : 1);
      return {
        content: `Edited ${rel(p)} (${count > 1 ? `${count} places` : '1 place'}).`,
        summary: `${rel(p)} (+${added} -${removed})`,
        diff: [...oldS.split('\n').map((l) => `-${l}`), ...newS.split('\n').map((l) => `+${l}`)],
        changed: { path: p, before: text },
      };
    },
  };

  const listFilesTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List files under a folder (dependencies and build output skipped). Optional glob pattern like "**/*.ts" or "*.md".',
        parameters: { type: 'object', properties: { path: { type: 'string', description: 'Folder (default: project root)' }, pattern: { type: 'string' } } },
      },
    },
    risk: outsideIsChange('path'),
    describe: (a) => `list ${String(a['path'] ?? '.')}${a['pattern'] ? ` ${String(a['pattern'])}` : ''}`,
    async run(a) {
      const dir = abs(a['path']);
      const files: string[] = [];
      await walk(dir, files, 20_000);
      const re = a['pattern'] ? globToRegex(String(a['pattern'])) : null;
      const matches = files.map((f) => relative(dir, f).split(sep).join('/')).filter((f) => !re || re.test(f)).sort();
      const shown = matches.slice(0, 1000);
      return { content: shown.join('\n') + (matches.length > shown.length ? `\n… ${matches.length - shown.length} more` : '') || '(no files)', summary: `${matches.length} files` };
    },
  };

  const searchTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'search',
        description: 'Search file contents with a regular expression (case-insensitive). Returns path:line: text. Optional glob to limit files.',
        parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' } }, required: ['pattern'] },
      },
    },
    risk: outsideIsChange('path'),
    describe: (a) => `search "${String(a['pattern'])}"`,
    async run(a) {
      let re: RegExp;
      try {
        re = new RegExp(String(a['pattern']), 'i');
      } catch (err) {
        return { content: `Invalid regular expression: ${(err as Error).message}`, isError: true };
      }
      const dir = abs(a['path']);
      const files: string[] = [];
      await walk(dir, files, 20_000);
      const only = a['glob'] ? globToRegex(String(a['glob'])) : null;
      const hits: string[] = [];
      for (const f of files) {
        const r = relative(root, f).split(sep).join('/');
        if (only && !only.test(relative(dir, f).split(sep).join('/'))) continue;
        const s = await stat(f).catch(() => null);
        if (!s || s.size > 2_000_000) continue;
        const buf = await readFile(f).catch(() => null);
        if (!buf || buf.subarray(0, 8000).includes(0)) continue; // binary
        buf.toString('utf8').split(/\r?\n/).forEach((line, i) => {
          if (hits.length < 300 && re.test(line)) hits.push(`${r}:${i + 1}: ${line.trim().slice(0, 300)}`);
        });
        if (hits.length >= 300) break;
      }
      return { content: hits.join('\n') || 'No matches.', summary: `${hits.length}${hits.length >= 300 ? '+' : ''} matches` };
    },
  };

  const runTool: Tool = {
    spec: {
      type: 'function',
      function: {
        name: 'run_command',
        description: `Run a shell command in the project folder (${process.platform === 'win32' ? 'Windows cmd.exe' : 'sh'}). Use it to build, test, run scripts, use git and install packages. Returns exit code and output.`,
        parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_seconds: { type: 'number', description: 'Default 120, max 1800' } }, required: ['command'] },
      },
    },
    risk: () => 'change',
    describe: (a) => `run: ${String(a['command'])}`,
    run(a, signal) {
      const timeoutMs = Math.min(1800, Math.max(1, Number(a['timeout_seconds']) || 120)) * 1000;
      return new Promise((done) => {
        const child = spawn(String(a['command']), { cwd: root, shell: true, env: process.env, signal, windowsHide: true });
        let out = '';
        const add = (d: Buffer) => {
          if (out.length < MAX_OUTPUT * 2) out += d.toString();
        };
        child.stdout.on('data', add);
        child.stderr.on('data', add);
        const timer = setTimeout(() => child.kill(), timeoutMs);
        const finish = (code: number | null, note = '') => {
          clearTimeout(timer);
          done({ content: clip(`${note}exit code ${code ?? 'killed'}\n${out.trimEnd() || '(no output)'}`), isError: code !== 0, summary: `exit ${code ?? 'killed'}` });
        };
        child.on('error', (err) => finish(null, `${err.message}\n`));
        child.on('close', (code) => finish(code, code === null && !signal.aborted ? `Timed out after ${timeoutMs / 1000}s.\n` : ''));
      });
    },
  };

  return [readFileTool, listFilesTool, searchTool, editFileTool, writeFileTool, runTool];
}

