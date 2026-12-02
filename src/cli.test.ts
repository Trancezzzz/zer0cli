import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTurn, type AgentIO, type Session } from './agent';
import { sseEvents } from './api';
import { findConnection } from './config';
import { createTools, globToRegex } from './tools';

const project = () => mkdtempSync(join(tmpdir(), 'zer0-cli-'));
const signal = () => new AbortController().signal;
const tool = (root: string, name: string) => createTools(root).find((t) => t.spec.function.name === name)!;

describe('tools', () => {
  it('edits exact, unique text and explains what went wrong otherwise', async () => {
    const root = project();
    writeFileSync(join(root, 'a.ts'), 'const x = 1;\nconst y = 1;\n');
    const edit = tool(root, 'edit_file');
    expect((await edit.run({ path: 'a.ts', old_string: '= 1', new_string: '= 2' }, signal())).content).toMatch(/appears 2 times/);
    expect((await edit.run({ path: 'a.ts', old_string: 'const z', new_string: '' }, signal())).content).toMatch(/not found/);
    expect((await edit.run({ path: 'a.ts', old_string: 'const y = 1;', new_string: 'const y = $1;' }, signal())).summary).toBe('a.ts (+1 -1)');
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('const x = 1;\nconst y = $1;\n'); // "$1" kept literally
  });

  it('reads freely inside the project, asks for anything outside it or any change', () => {
    const root = project();
    expect(tool(root, 'read_file').risk({ path: 'src/a.ts' })).toBe('none');
    expect(tool(root, 'read_file').risk({ path: '../secret.txt' })).toBe('change');
    expect(tool(root, 'write_file').risk({ path: 'a.ts' })).toBe('change');
    expect(tool(root, 'run_command').risk({ command: 'ls' })).toBe('change');
  });

  it('lists with globs, skips dependencies, and searches contents', async () => {
    const root = project();
    writeFileSync(join(root, 'README.md'), '# Hello\nTODO: write docs');
    writeFileSync(join(root, 'main.ts'), 'export const todo = 1;');
    expect(globToRegex('**/*.ts').test('src/deep/x.ts')).toBe(true);
    expect(globToRegex('*.md').test('docs/a.md')).toBe(true);
    expect(globToRegex('src/*.ts').test('src/deep/x.ts')).toBe(false);
    expect((await tool(root, 'list_files').run({ pattern: '*.md' }, signal())).content).toBe('README.md');
    expect((await tool(root, 'search').run({ pattern: 'todo' }, signal())).content.split('\n').sort()).toEqual(['README.md:2: TODO: write docs', 'main.ts:1: export const todo = 1;']);
  });

  it('runs commands in the project folder and reports the exit code', async () => {
    const r = await tool(project(), 'run_command').run({ command: 'node -e "console.log(6*7); process.exit(3)"' }, signal());
    expect(r.content).toMatch(/^exit code 3\n42/);
    expect(r.isError).toBe(true);
  });
});

describe('connection', () => {
  it('prefers ZER0_BASE_URL, then zer0bot, then OpenAI, then Ollama', () => {
    const dir = project();
    expect(findConnection({ ZER0_BASE_URL: 'http://x/v1/', ZER0_API_KEY: 'k' }, dir)).toMatchObject({ baseUrl: 'http://x/v1', apiKey: 'k', source: 'ZER0_BASE_URL' });
    expect(findConnection({}, dir).source).toBe('Ollama');
    expect(findConnection({ OPENAI_API_KEY: 'sk' }, dir).source).toBe('OPENAI_API_KEY');
    writeFileSync(join(dir, 'cli.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:4891/v1', token: 'zb-1', defaultModel: 'builtin/qwen3.5-4b' }));
    expect(findConnection({ OPENAI_API_KEY: 'sk' }, dir)).toMatchObject({ source: 'zer0bot', apiKey: 'zb-1', model: 'builtin/qwen3.5-4b' });
  });
});

describe('streaming', () => {
  it('splits server-sent events across chunk boundaries', async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const part of ['data: {"a"', ':1}\n\nda', 'ta: {"b":2}\r\n\r\ndata: [DONE]\n\n']) c.enqueue(enc.encode(part));
        c.close();
      },
    });
    const out: string[] = [];
    for await (const e of sseEvents(body)) out.push(e);
    expect(out).toEqual(['{"a":1}', '{"b":2}']);
  });
});

describe('agent loop', () => {
  it('streams a tool call in fragments, runs it after approval, and answers with the result', async () => {
    const root = project();
    const requests: { messages: { role: string; content: string | null }[] }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        requests.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        if (requests.length === 1) {
          send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"hello.txt",' } }] } }] });
          send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"content":"hi"}' } }] }, finish_reason: 'tool_calls' }] });
        } else {
          send({ choices: [{ delta: { content: 'Created hello.txt.' }, finish_reason: 'stop' }] });
          send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } });
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const conn = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 't', model: 'm', source: 'test' };
    const session: Session = { messages: [{ role: 'system', content: 'sys' }], model: 'm', trusted: new Set(), autoApprove: false, usage: { input: 0, output: 0 } };
    let text = '';
    const asked: string[] = [];
    const io: AgentIO = { text: (t) => (text += t), toolStart: () => {}, toolEnd: () => {}, approve: async (_n, d) => (asked.push(d), 'always') };
    await runTurn(conn, session, createTools(root), 'make hello.txt', io, signal());
    server.close();

    expect(asked).toEqual(['write hello.txt (1 lines)']);
    expect(session.trusted.has('write_file')).toBe(true);
    expect(readFileSync(join(root, 'hello.txt'), 'utf8')).toBe('hi');
    expect(text).toBe('Created hello.txt.');
    expect(requests[1]!.messages.at(-1)).toMatchObject({ role: 'tool', content: 'Created hello.txt.' });
    expect(session.usage).toEqual({ input: 10, output: 3 });
  });
});
