import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { afterEach, describe, expect, it } from 'vitest';
import { createTools } from './tools';
import { App } from './tui';
import type { SavedSession } from './sessions';

const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''); // eslint-disable-line no-control-regex

/** The real TUI in a fake 120x34 terminal: write keys to stdin, read the latest frame. */
function terminal(rows = 34) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  let frame = '';
  const stdout = Object.assign(
    new Writable({
      write(chunk, _enc, done) {
        frame = chunk.toString();
        done();
      },
    }),
    { columns: 120, rows, isTTY: true },
  );
  return {
    stdin,
    stdout,
    screen: () => strip(frame),
    type: async (keys: string) => {
      stdin.write(keys);
      await new Promise((r) => setTimeout(r, 30));
    },
    until: async (text: string | RegExp, ms = 5000) => {
      const end = Date.now() + ms;
      for (;;) {
        const s = strip(frame);
        if (typeof text === 'string' ? s.includes(text) : text.test(s)) return s;
        if (Date.now() > end) throw new Error(`Timed out waiting for ${text}. Screen:\n${s}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

let server: Server | null = null;
afterEach(() => void server?.close());

/** A model that asks to write hello.txt, then answers. */
async function fakeModel() {
  let n = 0;
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url?.endsWith('/models')) return void res.end(JSON.stringify({ data: [{ id: 'fast' }, { id: 'smart' }] }));
      n++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (n === 1) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"hello.txt","content":"hi there"}' } }] }, finish_reason: 'tool_calls' }] });
      else send({ choices: [{ delta: { content: 'Done: **hello.txt** now says hi.' }, finish_reason: 'stop' }] });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return [{ id: 'demo', name: 'Demo', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 't', source: 'custom' as const }];
}

describe('TUI', () => {
  it('starts by connecting a provider when nothing is connected, and never shows a pasted key', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const t = terminal();
    const app = render(<App providers={[]} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model={null} autoApprove={false} project={null} />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    const first = await t.until('Connect a provider');
    expect(first).toContain('Anthropic');
    expect(first).toContain('add an API key'); // not-yet-connected providers
    expect(first).toContain('CLOUD');
    await t.type('anthro');
    await t.type('\r');
    await t.until('Connect Anthropic');
    await t.type('sk-ant-secret');
    const typed = await t.until('•••••••••••••');
    expect(typed).not.toContain('sk-ant-secret');
    expect(typed).toContain('console.anthropic.com');
    await t.type('\x1b');
    const closed = await t.until('Try "find and fix');
    expect(closed).toContain('no model yet'); // the prompt and status bar come back once the panel closes
    app.unmount();
  }, 20_000);

  it('runs a task end to end: prompt, approval dialog, file written with a diff, answer', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const providers = await fakeModel();
    const t = terminal();
    const app = render(<App providers={providers} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model="demo/fast" autoApprove={false} project={null} />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    const welcome = await t.until('a coding agent in your terminal');
    expect(welcome).toContain('build');
    expect(welcome).not.toContain('/help · /models'); // no hint line under the box
    expect(welcome).toContain(cwd); // the full folder path

    await t.type('make hello.txt');
    await t.type('\r');
    const ask = await t.until('Do you want to write hello.txt?');
    expect(ask).toContain('+ hi there'); // preview of what will be written
    await t.type('a'); // "always"
    const done = await t.until('hello.txt now says hi');
    expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('hi there');
    expect(done).toContain('Write(hello.txt)');
    expect(done).toContain('+ hi there'); // the diff
    expect(done).toContain('make hello.txt'); // session title

    await t.type('\t');
    await t.until('plan mode on');
    await t.type('\x10'); // ctrl+p
    await t.until('Commands');
    await t.type('mod');
    await t.until('switch model');
    await t.type('\r');
    await t.until('smart');
    expect(t.screen()).toContain('DEMO'); // grouped by provider
    await t.type('\x1b'); // esc closes
    await t.until('Try "find and fix');
    await t.type('\t'); // back to build
    await t.type('/compact');
    await t.type('\r');
    await t.until(/Compacted: the conversation now continues from a \d+-word summary/);

    // Checkpoints: /rewind undoes the whole turn, file included, and puts the prompt back.
    await t.type('/rewind');
    await t.type('\r');
    await t.until('Rewind to before…'); // a picker of earlier prompts, newest first
    expect(t.screen()).toMatch(/make hello\.txt\s+last turn · 1 file/);
    await t.type('\r');
    await t.until('Rewound the last turn: restored hello.txt');
    expect(existsSync(join(cwd, 'hello.txt'))).toBe(false);
    await t.until('> make hello.txt'); // the prompt is back in the box
    app.unmount();
  }, 20_000);

  it('keeps a long panel inside a short terminal (taller would scroll and leave copies of the frame)', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    for (const rows of [18, 24]) {
      const t = terminal(rows);
      const app = render(<App providers={[]} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model={null} autoApprove={false} project={null} />, {
        stdout: t.stdout as unknown as NodeJS.WriteStream,
        stdin: t.stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      });
      const screen = (await t.until('Connect a provider')).split('\n');
      const title = screen.findIndex((l) => l.includes('Connect a provider'));
      const top = screen.slice(0, title).findLastIndex((l) => l.includes('╭'));
      expect(screen.length - top + 1).toBeLessThan(rows); // the redrawn part, with its top margin
      expect(screen.join('\n')).toMatch(/↓ \d+ more/); // the rest of the list scrolls
      app.unmount();
    }
  }, 20_000);

  it('full screen: fills the window with the prompt pinned at the bottom, and scrolls with pgup/pgdn', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const providers = await fakeModel();
    const t = terminal(24);
    const app = render(<App providers={providers} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model="demo/fast" autoApprove={true} project={null} fullscreen />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    const first = (await t.until('a coding agent in your terminal')).split('\n');
    expect(first).toHaveLength(23); // the window, one line short so the terminal never scrolls
    expect(first.at(-3)).toContain('Try "find and fix'); // the prompt is pinned at the bottom
    expect(first.at(-1)).toContain('demo/fast · build'); // the status bar is the last line
    // Fill the conversation past the window, then scroll back up to the start.
    for (let i = 0; i < 3; i++) {
      await t.until('Try "find and fix'); // idle: the prompt shows its hint again
      await t.type(`message ${i}`);
      await t.type('\r');
      await t.until(new RegExp(`message ${i}[\\s\\S]*now says hi[\\s\\S]*Try "find and fix`));
    }
    expect(t.screen()).not.toContain('a coding agent in your terminal'); // scrolled off the top
    for (let i = 0; i < 6; i++) await t.type('\x1b[5~'); // page up
    await t.until('a coding agent in your terminal');
    expect(t.screen()).toMatch(/↓ \d+ more lines below/);
    for (let i = 0; i < 6; i++) await t.type('\x1b[6~'); // page down
    await t.until(/message 2[\s\S]*now says hi/);
    expect(t.screen()).not.toMatch(/more lines below/);
    expect(t.screen().split('\n')).toHaveLength(23);
    app.unmount();
  }, 30_000);

  it('esc esc rewinds to before an earlier prompt, undoing every file change since', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const providers = await fakeModel(); // turn 1 writes hello.txt, turn 2 only answers
    const t = terminal();
    const app = render(<App providers={providers} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model="demo/fast" autoApprove={true} project={null} />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    try {
      await t.until('a coding agent in your terminal');
      for (const p of ['first ask', 'second ask']) {
        await t.until('Try "find and fix');
        await t.type(p);
        await t.type('\r');
        await t.until(new RegExp(`${p}[\\s\\S]*now says hi[\\s\\S]*Try "find and fix`));
      }
      expect(existsSync(join(cwd, 'hello.txt'))).toBe(true);
      await t.type('\x1b');
      await t.type('\x1b');
      await t.until('Rewind to before…');
      await t.type('\x1b[B'); // down: "first ask", 2 turns back
      await t.type('\r');
      await t.until('Rewound 2 turns: restored hello.txt');
      expect(existsSync(join(cwd, 'hello.txt'))).toBe(false);
      await t.until('> first ask');
    } finally {
      app.unmount();
    }
  }, 30_000);

  it('compacts by itself when the context is nearly full, and ctrl+r finds earlier prompts', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const providers = await fakeModel();
    process.env['ZER0_CONTEXT_CHARS'] = '400'; // a tiny context, so one turn fills it
    const t = terminal();
    const app = render(<App providers={providers} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model="demo/fast" autoApprove={true} project={null} />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    try {
      await t.until('a coding agent in your terminal');
      await t.type('make hello.txt please');
      await t.type('\r');
      await t.until(/Compacted: the conversation now continues/, 10_000);
      await t.type('\x12'); // ctrl+r
      await t.until('Search your prompts');
      await t.type('hello');
      await t.type('\r');
      await t.until('> make hello.txt please'); // back in the prompt
    } finally {
      delete process.env['ZER0_CONTEXT_CHARS'];
      app.unmount();
    }
  }, 30_000);

  it('ctrl+c clears typed text first, then quits leaving no prompt box behind', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const t = terminal();
    const app = render(<App providers={[]} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model="demo/fast" autoApprove={false} project={null} />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    await t.until('a coding agent in your terminal');
    await t.type('half a thought');
    await t.until('> half a thought');
    await t.type('\x03');
    await t.until('Try "find and fix'); // cleared, not quitting
    expect(t.screen()).not.toContain('Press ctrl+c again');
    await t.type('\x03');
    await t.until('Press ctrl+c again to quit');
    await t.type('\x03');
    await app.waitUntilExit();
    // The last frame redraws nothing under the conversation (already printed, it stays in the scrollback).
    const last = t.screen();
    expect(last).not.toContain('Try "find and fix'); // the prompt box is gone
    expect(last).not.toContain('Press ctrl+c again');
  }, 20_000);

  it('ctrl+c arriving as a console signal (Windows) quits the same way, counting one press once', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const t = terminal();
    const seen: SavedSession[] = [];
    const app = render(<App providers={[]} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model="demo/fast" autoApprove={false} project={null} onSession={(s) => seen.push(s)} />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    await t.until('a coding agent in your terminal');
    // One press, delivered both as a keypress and as SIGINT: still only the first of two.
    await t.type('\x03');
    process.emit('SIGINT', 'SIGINT');
    await t.until('Press ctrl+c again to quit');
    await new Promise((r) => setTimeout(r, 250));
    process.emit('SIGINT', 'SIGINT'); // the second press, as a signal only
    await app.waitUntilExit();
    expect(seen.length).toBeGreaterThan(0); // saved on the way out, for the resume hint
  }, 20_000);

  it('saves the session when quitting with ctrl+c twice, for the "resume with" hint', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const providers = await fakeModel();
    const t = terminal();
    const seen: SavedSession[] = [];
    const app = render(<App providers={providers} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model="demo/fast" autoApprove={true} project={null} onSession={(s) => seen.push(s)} />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    await t.until('a coding agent in your terminal');
    await t.type('hello');
    await t.type('\r');
    await t.until('now says hi'); // the turn finished
    seen.length = 0;
    await t.type('\x03');
    await t.until('Press ctrl+c again to quit');
    await t.type('\x03');
    await app.waitUntilExit();
    expect(seen.at(-1)?.entries.some((e) => e.kind === 'user' && e.text === 'hello')).toBe(true);
  }, 20_000);
});
