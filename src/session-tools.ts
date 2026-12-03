import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { Message } from './api';
import { textOf } from './attach';
import type { Entry } from './sessions';

/**
 * Copies text to the clipboard with the system's own tool (clip / pbcopy / wl-copy / xclip), and
 * falls back to the terminal's clipboard escape (OSC 52) where none is available (e.g. over SSH).
 */
export function copyToClipboard(text: string, write: (s: string) => void = (s) => process.stdout.write(s)): Promise<'system' | 'terminal'> {
  const cmds: [string, string[]][] =
    process.platform === 'win32' ? [['clip', []]] : process.platform === 'darwin' ? [['pbcopy', []]] : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']]];
  const tryNext = (i: number): Promise<'system' | 'terminal'> =>
    new Promise((done) => {
      const c = cmds[i];
      if (!c) {
        write(`\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`);
        return done('terminal');
      }
      const p = spawn(c[0], c[1], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      p.on('error', () => void tryNext(i + 1).then(done));
      p.on('close', (code) => (code === 0 ? done('system') : void tryNext(i + 1).then(done)));
      // clip.exe reads the console code page; UTF-16LE with a BOM keeps non-ASCII text intact.
      p.stdin.end(process.platform === 'win32' ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) : text);
    });
  return tryNext(0);
}

/** The conversation as Markdown: your messages, answers, and one line per step. */
export function sessionMarkdown(title: string, model: string, entries: Entry[], when = new Date()): string {
  const out = [`# ${title}`, '', `zer0 · ${model} · ${when.toISOString().slice(0, 16).replace('T', ' ')}`, ''];
  for (const e of entries) {
    if (e.kind === 'user') out.push('## You', '', e.text, '');
    else if (e.kind === 'assistant') out.push('## zer0', '', e.text, '');
    else if (e.kind === 'tool') out.push(`- ${e.ok ? '✓' : '✗'} ${e.description}${e.summary ? `: ${e.summary}` : ''}`);
    else if (e.kind === 'shell') out.push('```sh', `$ ${e.command}`, e.output.trimEnd(), '```', '');
    else if (e.kind === 'error') out.push(`> Error: ${e.text}`, '');
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

/** Where the context goes, in characters: instructions, the conversation, and tool results. */
export function contextUsage(messages: Message[]): { system: number; conversation: number; tools: number; total: number } {
  let system = 0;
  let conversation = 0;
  let tools = 0;
  for (const m of messages) {
    const size = textOf(m.content).length + ('tool_calls' in m && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
    if (m.role === 'system') system += size;
    else if (m.role === 'tool') tools += size;
    else conversation += size;
  }
  return { system, conversation, tools, total: system + conversation + tools };
}

/** A bar like ███████░░░░░ for a 0-1 fraction. */
export const bar = (fraction: number, width = 24) => {
  const n = Math.round(Math.max(0, Math.min(1, fraction)) * width);
  return `${'█'.repeat(n)}${'░'.repeat(width - n)}`;
};

/**
 * `# always use pnpm`: adds a line to the project's instructions (ZER0.md, AGENTS.md or CLAUDE.md,
 * whichever exists; else a new ZER0.md), so every future session follows it. Returns the file name.
 */
export function rememberNote(cwd: string, note: string): string {
  const file = ['ZER0.md', 'AGENTS.md', 'CLAUDE.md'].find((f) => existsSync(join(cwd, f))) ?? 'ZER0.md';
  const path = join(cwd, file);
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '# Notes for zer0\n';
  writeFileSync(path, `${before.replace(/\s*$/, '')}\n- ${note.trim()}\n`);
  return file;
}

/**
 * The image on the clipboard (a screenshot…), saved as a PNG; null when there's none. Terminals only
 * paste text, so this asks the system: PowerShell on Windows, osascript on macOS, wl-paste / xclip on Linux.
 */
export function clipboardImage(dir: string): Promise<string | null> {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `zer0-paste-${Date.now()}.png`);
  const q = (s: string) => s.replace(/'/g, "''");
  const [cmd, args] =
    process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $i = [Windows.Forms.Clipboard]::GetImage(); if ($i) { $i.Save('${q(file)}', [Drawing.Imaging.ImageFormat]::Png) }`]]
      : process.platform === 'darwin'
        ? ['osascript', ['-e', `set f to open for access POSIX file "${file}" with write permission`, '-e', 'try', '-e', 'write (the clipboard as «class PNGf») to f', '-e', 'end try', '-e', 'close access f']]
        : ['sh', ['-c', `(wl-paste --type image/png 2>/dev/null || xclip -selection clipboard -t image/png -o 2>/dev/null) > '${file.replace(/'/g, "'\\''")}'`]];
  return new Promise((done) => {
    const p = spawn(cmd as string, args as string[], { stdio: 'ignore', windowsHide: true });
    p.on('error', () => done(null));
    p.on('close', () => {
      try {
        if (statSync(file).size > 0) return done(file);
      } catch {
        /* nothing saved */
      }
      rmSync(file, { force: true });
      done(null);
    });
  });
}
