/**
 * Design snapshots (opt-in: ZER0_SNAPSHOT=<dir>): renders the real TUI in a fake terminal and
 * writes each screen as HTML (ANSI colours kept), for `node scripts/shot.mjs <dir>` to screenshot.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { describe, it } from 'vitest';
import { createTools } from './tools';
import { App } from './tui';

const OUT = process.env['ZER0_SNAPSHOT'];
const COLS = 120;
const ROWS = 36;

/** ANSI SGR → HTML spans (enough for what Ink and our styles emit). */
function ansiToHtml(s: string): string {
  const pal = ['#1e1e1e', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#dcdfe4'];
  const bright = ['#5c6370', '#ff7b86', '#b5e890', '#ffd68a', '#82c4ff', '#de9bf0', '#7fd8e3', '#ffffff'];
  let st: { fg?: string; bg?: string; b?: boolean; d?: boolean; i?: boolean; inv?: boolean } = {};
  let out = '';
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) { // eslint-disable-line no-control-regex
    const m = /^\x1b\[([0-9;]*)m$/.exec(part); // eslint-disable-line no-control-regex
    if (!m) {
      if (!part) continue;
      const fg = st.inv ? (st.bg ?? '#0c0c0e') : st.fg;
      const bg = st.inv ? (st.fg ?? '#dcdfe4') : st.bg;
      out += `<span style="${fg ? `color:${fg};` : ''}${bg ? `background:${bg};` : ''}${st.b ? 'font-weight:700;' : ''}${st.d ? 'opacity:.55;' : ''}${st.i ? 'font-style:italic;' : ''}">${esc(part)}</span>`;
      continue;
    }
    const codes = (m[1] || '0').split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!;
      if (c === 0) st = {};
      else if (c === 1) st.b = true;
      else if (c === 2) st.d = true;
      else if (c === 3) st.i = true;
      else if (c === 7) st.inv = true;
      else if (c === 22) st.b = st.d = false;
      else if (c === 23) st.i = false;
      else if (c === 27) st.inv = false;
      else if (c >= 30 && c <= 37) st.fg = pal[c - 30];
      else if (c >= 90 && c <= 97) st.fg = bright[c - 90];
      else if (c === 39) st.fg = undefined;
      else if (c >= 40 && c <= 47) st.bg = pal[c - 40];
      else if (c >= 100 && c <= 107) st.bg = bright[c - 100];
      else if (c === 49) st.bg = undefined;
      else if ((c === 38 || c === 48) && codes[i + 1] === 2) {
        const rgb = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
        if (c === 38) st.fg = rgb;
        else st.bg = rgb;
        i += 4;
      }
    }
  }
  return `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#0c0c0e"><pre style="margin:0;padding:12px;font:14px/1.3 'Cascadia Mono',Consolas,monospace;color:#dcdfe4;width:${COLS}ch">${out}</pre>`;
}

function terminal() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  let frame = '';
  const stdout = Object.assign(new Writable({ write: (c, _e, done) => ((frame = c.toString()), done()) }), { columns: COLS, rows: ROWS, isTTY: true });
  return {
    stdin,
    stdout,
    frame: () => frame,
    type: async (k: string, wait = 60) => {
      stdin.write(k);
      await new Promise((r) => setTimeout(r, wait));
    },
    until: async (text: string, ms = 5000) => {
      const end = Date.now() + ms;
      // eslint-disable-next-line no-control-regex
      while (!frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').includes(text)) {
        if (Date.now() > end) throw new Error(`no "${text}"`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

describe.runIf(OUT)('design snapshots', () => {
  it('captures welcome, a working session and dialogs', async () => {
    mkdirSync(OUT!, { recursive: true });
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-snap-'));
    writeFileSync(join(cwd, 'auth.ts'), 'export function isAdmin(user) {\n  if (user = null) return false;\n  return user.role === "admin";\n}\n');
    let n = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url?.endsWith('/models')) return void res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5' }] }));
        n++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        const call = (name: string, args: unknown) => send({ choices: [{ delta: { tool_calls: [{ index: 0, id: `c${n}`, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] });
        const todos = (done: number) =>
          call('todo_write', { todos: ['Find the admin check', 'Fix the comparison', 'Run the tests'].map((content, i) => ({ content, status: i < done ? 'done' : i === done ? 'in_progress' : 'pending' })) });
        if (n === 1) todos(0);
        else if (n === 2) call('search', { pattern: 'isAdmin' });
        else if (n === 3) call('read_file', { path: 'auth.ts' });
        else if (n === 4) call('edit_file', { path: 'auth.ts', old_string: '  if (user = null) return false;', new_string: '  if (user == null) return false;' });
        else if (n === 5) todos(2);
        else
          send({
            choices: [
              {
                delta: { content: "Fixed the bug in **auth.ts**: `user = null` *assigned* instead of comparing, so every user looked logged out.\n\n## What changed\n| File | Before | After |\n|---|---|---|\n| auth.ts | `user = null` | `user == null` |\n\n```ts\n// only null and undefined count as logged out\nif (user == null) return false;\nconst role = \"admin\"; // 1 check\n```\nRun `npm test` to confirm." },
                finish_reason: 'stop',
              },
            ],
          });
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const providers = [{ id: 'anthropic', name: 'Anthropic', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 't', source: 'saved' as const }];
    const t = terminal();
    const app = render(<App providers={providers} tools={createTools(cwd)} cwd={cwd} version="0.3.0" model="anthropic/claude-sonnet-5-5" autoApprove={false} project="AGENTS.md" />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    const save = (name: string) => writeFileSync(join(OUT!, `${name}.html`), ansiToHtml(t.frame()));
    await t.until('coding agent');
    save('1-welcome');
    await t.type('the admin check is broken, fix it');
    save('2-typing');
    await t.type('\r', 400);
    await t.until('Do you want');
    save('3-approval');
    await t.type('y', 600);
    await t.until('npm test');
    save('4-answer');
    await t.type('\x10', 120);
    save('5-palette');
    await t.type('\x1b', 80);
    await t.type('\x18', 30);
    await t.type('m', 400);
    save('6-models');
    await t.type('\x1b', 80);
    await t.type('\x18', 30);
    await t.type('c', 2500); // local servers are checked live (1.5s each, in parallel)
    save('7-connect');
    await t.type('\r', 200);
    await t.type('sk-ant-0123456789', 100);
    save('8-key');
    await t.type('\x1b', 120);
    await t.type('/mcp', 80);
    await t.type('\r', 400);
    save('9-mcp');
    await t.type('\x1b', 120);
    await t.type('/skills', 80);
    await t.type('\r', 300);
    save('10-skills');
    app.unmount();
    // Full screen: the same conversation drawn inside zer0, prompt pinned at the bottom.
    const f = terminal();
    const full = render(<App providers={providers} tools={createTools(cwd)} cwd={cwd} version="0.3.0" model="anthropic/claude-sonnet-5-5" autoApprove={false} project="AGENTS.md" fullscreen />, {
      stdout: f.stdout as unknown as NodeJS.WriteStream,
      stdin: f.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    await f.until('coding agent');
    await f.type('explain what changed', 60);
    await f.type('\r', 400);
    await f.until('npm test');
    writeFileSync(join(OUT!, '11-fullscreen.html'), ansiToHtml(f.frame()));
    full.unmount();
    server.close();
  }, 30_000);
});
