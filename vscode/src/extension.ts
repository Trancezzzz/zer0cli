import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';

/**
 * zer0's VS Code companion: zer0 (in a terminal) asks it what you're looking at. It serves that on
 * 127.0.0.1 only, to clients that know a random token, which it writes, with the port and this
 * window's folders, to zer0's settings folder (ide/<port>.json). Nothing leaves this computer.
 */

/** zer0's settings folder (the same place zer0 itself uses). */
function configDir(): string {
  if (process.platform === 'win32') return join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'zer0');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'zer0');
  return join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'zer0');
}

let server: Server | undefined;
let lockFile: string | undefined;

/** What zer0 gets: the open file, the selection (1-based lines), VS Code's problems in that file, and open tabs. */
function snapshot() {
  const editor = vscode.window.activeTextEditor;
  const doc = editor?.document;
  const file = doc && doc.uri.scheme === 'file' ? doc.uri.fsPath : null;
  const s = editor?.selection;
  const selection =
    doc && s && !s.isEmpty
      ? {
          text: doc.getText(s).slice(0, 20_000),
          startLine: s.start.line + 1,
          // A selection ending at the start of a line doesn't include that line.
          endLine: s.end.character === 0 && s.end.line > s.start.line ? s.end.line : s.end.line + 1,
        }
      : null;
  const diagnostics = doc
    ? vscode.languages
        .getDiagnostics(doc.uri)
        .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
        .slice(0, 20)
        .map((d) => ({ line: d.range.start.line + 1, severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning', message: d.message }))
    : [];
  const openFiles = vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .map((t) => (t.input as { uri?: vscode.Uri } | undefined)?.uri)
    .filter((u): u is vscode.Uri => u?.scheme === 'file')
    .map((u) => u.fsPath)
    .slice(0, 30);
  return { file, language: doc?.languageId ?? null, selection, diagnostics, openFiles };
}

function writeLock(port: number, token: string) {
  const dir = join(configDir(), 'ide');
  mkdirSync(dir, { recursive: true });
  lockFile = join(dir, `${port}.json`);
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  writeFileSync(lockFile, JSON.stringify({ port, token, pid: process.pid, ide: 'VS Code', folders }), { mode: 0o600 });
}

/** Ctrl+Esc: zer0 in a terminal beside the editor, in this window's folder (like Claude Code). */
function openZer0() {
  if (!vscode.workspace.isTrusted) return void vscode.window.showWarningMessage('zer0 runs commands in this folder: trust it first (Manage Workspace Trust).');
  const existing = vscode.window.terminals.find((t) => t.name === 'zer0');
  if (existing) return existing.show();
  const folder = vscode.window.activeTextEditor
    ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri)
    : vscode.workspace.workspaceFolders?.[0];
  const terminal = vscode.window.createTerminal({ name: 'zer0', cwd: folder?.uri, location: { viewColumn: vscode.ViewColumn.Beside } });
  terminal.show();
  terminal.sendText('zer0');
}

export function activate(context: vscode.ExtensionContext) {
  const token = randomBytes(24).toString('hex');
  server = createServer((req, res) => {
    if (req.headers['x-zer0-token'] !== token) return void res.writeHead(403).end();
    if (req.method !== 'GET' || req.url !== '/context') return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(snapshot()));
  });
  server.listen(0, '127.0.0.1', () => {
    const port = (server!.address() as { port: number }).port;
    writeLock(port, token);
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => writeLock(port, token)));
  });
  context.subscriptions.push(vscode.commands.registerCommand('zer0.open', openZer0));
}

export function deactivate() {
  if (lockFile) rmSync(lockFile, { force: true });
  server?.close();
}
