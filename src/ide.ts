import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { configDir } from './config';

/**
 * zer0's link to an editor (the VS Code companion, in vscode/): the editor writes ide/<port>.json in
 * zer0's settings folder (port, token, its folders); zer0 picks the one whose folders contain the
 * project and asks it what's open. Local only (127.0.0.1), and only with the editor's token.
 */
export interface IdeLink {
  port: number;
  token: string;
  pid: number;
  ide: string;
  folders: string[];
}

export interface IdeContext {
  ide: string;
  file: string | null;
  language: string | null;
  selection: { text: string; startLine: number; endLine: number } | null;
  diagnostics: { line: number; severity: 'error' | 'warning'; message: string }[];
  openFiles: string[];
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const inside = (dir: string, p: string) => {
  const r = relative(resolve(dir), resolve(p));
  return r === '' || (!r.startsWith('..') && !/^[a-zA-Z]:/.test(r));
};

/** The editor window that has this project open (most recently started first), if any. */
export function findIde(cwd: string, dir = configDir()): IdeLink | null {
  const folder = join(dir, 'ide');
  let files: string[];
  try {
    files = readdirSync(folder).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }
  const links = files
    .map((f) => {
      const path = join(folder, f);
      try {
        const link = JSON.parse(readFileSync(path, 'utf8')) as IdeLink;
        if (!alive(link.pid)) {
          rmSync(path, { force: true }); // an editor that closed without tidying up
          return null;
        }
        return { link, at: statSync(path).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { link: IdeLink; at: number } => !!x && x.link.folders.some((f) => inside(f, cwd) || inside(cwd, f)))
    .sort((a, b) => b.at - a.at);
  return links[0]?.link ?? null;
}

/** What the editor shows right now; null when it doesn't answer quickly (closed, busy). */
export async function ideContext(link: IdeLink, timeoutMs = 600): Promise<IdeContext | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${link.port}/context`, { headers: { 'x-zer0-token': link.token }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return { ide: link.ide, ...((await res.json()) as Omit<IdeContext, 'ide'>) };
  } catch {
    return null;
  }
}

/** A note for the model with what the user is looking at, sent with their message (null: nothing worth saying). */
export function ideNote(ctx: IdeContext, cwd: string): string | null {
  if (!ctx.file) return null;
  const rel = relative(cwd, ctx.file).split('\\').join('/') || ctx.file;
  const lines: string[] = [];
  if (ctx.selection?.text.trim()) {
    const { startLine: a, endLine: b, text } = ctx.selection;
    lines.push(`(In ${ctx.ide}, the user has ${a === b ? `line ${a}` : `lines ${a}-${b}`} of ${rel} selected. "This" or "it" likely means that code:\n\`\`\`${ctx.language ?? ''}\n${text}\n\`\`\`)`);
  } else lines.push(`(The user has ${rel} open in ${ctx.ide}.)`);
  const errors = ctx.diagnostics.filter((d) => d.severity === 'error');
  if (errors.length) lines.push(`(${ctx.ide} shows ${errors.length} error${errors.length === 1 ? '' : 's'} in it: ${errors.slice(0, 8).map((d) => `line ${d.line}: ${d.message}`).join('; ')})`);
  return lines.join('\n');
}

/** The status bar's short version: "VS Code · app.ts (5 lines selected)". */
export function ideStatus(ctx: IdeContext): string {
  const name = ctx.file ? ctx.file.split(/[\\/]/).pop()! : 'connected';
  const sel = ctx.selection ? ctx.selection.endLine - ctx.selection.startLine + 1 : 0;
  return `${ctx.ide} · ${name}${sel ? ` (${sel} line${sel === 1 ? '' : 's'} selected)` : ''}`;
}

/** VS Code's command-line launcher (`code`), if VS Code is installed. */
export function vscodeCli(): string | null {
  const candidates =
    process.platform === 'win32'
      ? [join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'), join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Microsoft VS Code', 'bin', 'code.cmd')]
      : process.platform === 'darwin'
        ? ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', '/usr/local/bin/code']
        : ['/usr/bin/code', '/usr/local/bin/code', '/snap/bin/code'];
  return candidates.find((p) => existsSync(p)) ?? null;
}

/** `zer0 vscode`: installs the companion extension from zer0's latest release. Returns the exit code. */
export async function installVscodeExtension(log: (s: string) => void = console.log): Promise<number> {
  const code = vscodeCli();
  if (!code) return log("VS Code isn't installed (or isn't where it usually is). Get it from https://code.visualstudio.com, then run zer0 vscode again."), 1;
  log('Downloading the zer0 extension…');
  const res = await fetch('https://github.com/Trancezzzz/zer0cli/releases/latest/download/zer0-vscode.vsix', { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) return log(`Couldn't download it (HTTP ${res.status}).`), 1;
  const file = join(tmpdir(), 'zer0-vscode.vsix');
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  // code.cmd is a batch file: Windows runs it through cmd, so paths with spaces ("Microsoft VS Code") need quotes.
  const win = process.platform === 'win32';
  const r = win
    ? spawnSync(`"${code}"`, ['--install-extension', `"${file}"`, '--force'], { encoding: 'utf8', shell: true, windowsHide: true })
    : spawnSync(code, ['--install-extension', file, '--force'], { encoding: 'utf8' });
  rmSync(file, { force: true });
  if (r.status !== 0) return log(`VS Code couldn't install it: ${(r.stderr || r.stdout).trim().split('\n').at(-1)}`), 1;
  log('Installed. In VS Code, open your project folder: zer0 then sees your open file and selection, and Ctrl+Esc opens zer0 there.');
  return 0;
}
