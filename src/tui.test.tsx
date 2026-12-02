import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { afterEach, describe, expect, it } from 'vitest';
import { createTools } from './tools';
import { App } from './tui';

const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''); // eslint-disable-line no-control-regex

/** The real TUI in a fake 120x34 terminal: write keys to stdin, read the latest frame. */
function terminal() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  let frame = '';
  const stdout = Object.assign(
    new Writable({
      write(chunk, _enc, done) {
        frame = chunk.toString();
        done();
      },
    }),
    { columns: 120, rows: 34, isTTY: true },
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
      if (req.url?.endsWith('/models')) return void res.end(JSON.stringify({ data: [{ id: 'demo/fast' }, { id: 'demo/smart' }] }));
      n++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (n === 1) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"hello.txt","content":"hi there"}' } }] }, finish_reason: 'tool_calls' }] });
      else send({ choices: [{ delta: { content: 'Done: **hello.txt** now says hi.' }, finish_reason: 'stop' }] });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 't', model: 'demo/fast', source: 'test' };
}

describe('full-screen TUI', () => {
  it('runs a task end to end: prompt, approval dialog, file written with a diff, answer', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-tui-'));
    const conn = await fakeModel();
    const t = terminal();
    const app = render(<App conn={conn} tools={createTools(cwd)} cwd={cwd} version="9.9.9" model="demo/fast" autoApprove={false} project={null} />, {
      stdout: t.stdout as unknown as NodeJS.WriteStream,
      stdin: t.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    const welcome = await t.until('a coding agent in your terminal');
    expect(welcome).toContain('BUILD');
    expect(welcome).toContain('Changed files'); // sidebar on a wide terminal

    await t.type('make hello.txt');
    await t.type('\r');
    await t.until('Allow zer0 to write hello.txt (1 lines)?');
    await t.type('a'); // "always"
    const done = await t.until('hello.txt now says hi');
    expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('hi there');
    expect(done).toContain('◆ write hello.txt');
    expect(done).toContain('+ hi there'); // the diff
    expect(done).toMatch(/Always allowed[\s│]+write_file/); // sidebar
    expect(done).toContain('make hello.txt'); // session title

    await t.type('\t');
    await t.until('PLAN');
    await t.type('\x10'); // ctrl+p
    await t.until('Commands');
    await t.type('mod');
    await t.until('switch model');
    await t.type('\r');
    await t.until('demo/smart');
    await t.type('\x1b'); // esc closes
    await t.until('Ask zer0 anything');
    app.unmount();
  }, 20_000);
});
