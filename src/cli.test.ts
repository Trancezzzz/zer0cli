import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTurn, type AgentIO, type Session } from './agent';
import { chat, explainHttp, sseEvents, unreachable } from './api';
import { loadKeys, loadProviders, route, saveKey } from './config';
import { localModels, toHistory } from './llama';
import { bashPaths, createTools, errorLine, globToRegex } from './tools';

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
    const done = await edit.run({ path: 'a.ts', old_string: 'const y = 1;', new_string: 'const y = $1;' }, signal());
    expect(done.summary).toBe('Updated a.ts with 1 addition and 1 removal');
    expect(done.diff).toEqual([' 1\tconst x = 1;', '-2\tconst y = 1;', '+2\tconst y = $1;', ' 3\t']); // only the changed line, numbered, with context
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('const x = 1;\nconst y = $1;\n'); // "$1" kept literally
  });

  it('multi_edit makes several changes in one step, or none if any fails', async () => {
    const root = project();
    writeFileSync(join(root, 'b.ts'), 'let a = 1;\nlet b = 2;\nlet c = 3;\n');
    const multi = tool(root, 'multi_edit');
    const bad = await multi.run({ path: 'b.ts', edits: [{ old_string: 'let a', new_string: 'const a' }, { old_string: 'let zz', new_string: 'x' }] }, signal());
    expect(bad).toMatchObject({ isError: true, content: expect.stringContaining('Edit 2: old_string was not found') });
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toBe('let a = 1;\nlet b = 2;\nlet c = 3;\n'); // untouched
    const ok = await multi.run({ path: 'b.ts', edits: [{ old_string: 'let a', new_string: 'const a' }, { old_string: 'let c = 3;', new_string: 'const c = 3;\nconst d = 4;' }] }, signal());
    expect(ok.summary).toBe('Updated b.ts with 4 additions and 3 removals');
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toBe('const a = 1;\nlet b = 2;\nconst c = 3;\nconst d = 4;\n');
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

describe('providers', () => {
  it('uses saved keys over environment keys, plus zer0bot, custom servers and local servers', () => {
    const dir = project();
    const zb = project();
    expect(loadProviders({}, dir, zb).map((p) => p.id)).toEqual(['ollama', 'lmstudio', 'llamacpp', 'jan', 'koboldcpp', 'vllm']); // nothing connected: only local servers
    const env = { OPENAI_API_KEY: 'sk-env', ANTHROPIC_API_KEY: 'ak', ZER0_BASE_URL: 'http://x/v1/', ZER0_API_KEY: 'k' };
    saveKey('openai', 'sk-saved', dir);
    writeFileSync(join(zb, 'cli.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:4891/v1', token: 'zb-1' }));
    const ps = loadProviders(env, dir, zb);
    expect(ps.map((p) => `${p.id}:${p.source}`)).toEqual(['custom:custom', 'anthropic:env', 'openai:saved', 'zer0bot:zer0bot', 'ollama:local', 'lmstudio:local', 'llamacpp:local', 'jan:local', 'koboldcpp:local', 'vllm:local']);
    expect(ps.find((p) => p.id === 'openai')!.apiKey).toBe('sk-saved');
    expect(ps.find((p) => p.id === 'anthropic')!.headers).toEqual({ 'x-api-key': 'ak', 'anthropic-version': '2023-06-01' });
    expect(ps.find((p) => p.id === 'custom')!.baseUrl).toBe('http://x/v1');
  });

  it("offers zer0bot's downloaded models (chat only) when the local engine is available", async () => {
    const zb = project();
    const engine = project();
    writeFileSync(join(engine, 'package.json'), '{}');
    mkdirSync(join(zb, 'models'));
    const gguf = join(zb, 'models', 'qwen.gguf');
    writeFileSync(gguf, '');
    writeFileSync(
      join(zb, 'models', 'models.json'),
      JSON.stringify([
        { id: 'qwen3.5-4b', name: 'Qwen 3.5 4B', path: gguf, catalogId: 'qwen3.5-4b' },
        { id: 'nomic-embed', name: 'Nomic Embed', path: gguf, catalogId: 'nomic-embed-text-v1.5' },
        { id: 'gone', name: 'Deleted', path: join(zb, 'models', 'missing.gguf') },
      ]),
    );
    expect(localModels(zb).map((m) => m.id)).toEqual(['qwen3.5-4b']);
    expect(loadProviders({}, project(), zb).some((p) => p.kind === 'gguf')).toBe(false); // no engine: not offered
    const ps = loadProviders({ ZER0_LLAMA_PATH: engine }, project(), zb);
    expect(ps.find((p) => p.kind === 'gguf')).toMatchObject({ id: 'local', name: 'On this computer' });
  });

  it('turns the conversation into the local engine history, tool results inside the model turn', () => {
    const h = toHistory([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'fix it' },
      { role: 'assistant', content: 'Reading.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '1 x' },
      { role: 'assistant', content: 'Done.' },
    ]);
    expect(h).toEqual([
      { type: 'system', text: 'sys' },
      { type: 'user', text: 'fix it' },
      { type: 'model', response: ['Reading.', { type: 'functionCall', name: 'read_file', params: { path: 'a.ts' }, result: '1 x' }] },
      { type: 'model', response: ['Done.'] },
    ]);
  });

  it('routes provider/model ids (model names may contain slashes)', () => {
    const ps = loadProviders({ OPENROUTER_API_KEY: 'or' }, project(), project());
    expect(route(ps, 'openrouter/anthropic/claude-sonnet-5-5')).toMatchObject({ provider: { id: 'openrouter' }, model: 'anthropic/claude-sonnet-5-5' });
    expect(route(ps, 'openai/gpt-5')).toBeNull(); // not connected
    expect(route(ps, '')).toBeNull();
  });

  it('saves and forgets keys', () => {
    const dir = project();
    saveKey('groq', 'g1', dir);
    expect(loadKeys(dir)).toEqual({ groq: 'g1' });
    saveKey('groq', null, dir);
    expect(loadKeys(dir)).toEqual({});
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

describe('stalled streams', () => {
  it('gives up with a clear message when the provider goes quiet mid-reply', async () => {
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Starting' } }] })}\n\n`); // then nothing, forever
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    process.env['ZER0_STREAM_TIMEOUT'] = '0.3';
    let text = '';
    try {
      const conn = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: '' };
      await expect(chat(conn, { model: 'slow', messages: [{ role: 'user', content: 'hi' }] }, { text: (t) => (text += t) }, new AbortController().signal)).rejects.toThrow(/slow stopped responding \(nothing for 0\.3s\)/);
      expect(text).toBe('Starting'); // what arrived before the stall was still shown
    } finally {
      delete process.env['ZER0_STREAM_TIMEOUT'];
      server.closeAllConnections();
      server.close();
    }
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
    const providers = [{ id: 'test', name: 'Test', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 't', source: 'custom' as const }];
    const session: Session = { messages: [{ role: 'system', content: 'sys' }], model: 'test/m', trusted: new Set(), autoApprove: false, usage: { input: 0, output: 0 } };
    let text = '';
    const asked: string[] = [];
    const io: AgentIO = { text: (t) => (text += t), toolStart: () => {}, toolEnd: () => {}, approve: async (_n, d) => (asked.push(d), 'always') };
    await runTurn(providers, session, createTools(root), 'make hello.txt', io, signal());
    server.close();

    expect(asked).toEqual(['write hello.txt (1 lines)']);
    expect(session.trusted.has('write_file')).toBe(true);
    expect(readFileSync(join(root, 'hello.txt'), 'utf8')).toBe('hi');
    expect(text).toBe('Created hello.txt.');
    expect(requests[1]!.messages.at(-1)).toMatchObject({ role: 'tool', content: 'Created hello.txt.' });
    expect((requests[0] as unknown as { model: string }).model).toBe('m'); // the provider prefix is stripped
    expect(session.usage).toEqual({ input: 10, output: 3 });
  });
});

describe('tool upgrades', () => {
  it('skips .gitignored files when listing and searching', async () => {
    const root = project();
    writeFileSync(join(root, '.gitignore'), 'secrets/\n*.log\n');
    mkdirSync(join(root, 'secrets'));
    writeFileSync(join(root, 'secrets', 'key.txt'), 'needle');
    writeFileSync(join(root, 'debug.log'), 'needle');
    writeFileSync(join(root, 'app.ts'), 'const needle = 1;');
    expect((await tool(root, 'list_files').run({}, signal())).content.split('\n').sort()).toEqual(['.gitignore', 'app.ts']);
    expect((await tool(root, 'search').run({ pattern: 'needle' }, signal())).content).toBe('app.ts:1: const needle = 1;');
  });

  it('keeps a checklist', async () => {
    const r = await tool(project(), 'todo_write').run({ todos: [{ content: 'Read', status: 'done' }, { content: 'Fix', status: 'in_progress' }, { content: '', status: 'pending' }] }, signal());
    expect(r.todos).toEqual([{ content: 'Read', status: 'done' }, { content: 'Fix', status: 'in_progress' }]);
    expect(r.summary).toBe('1/2 done');
  });

  it('runs dev servers in the background (like Claude Code), with a stop tool', async () => {
    const root = project();
    // A stand-in for `npm run dev`: prints its address, keeps running, prints more later.
    writeFileSync(join(root, 'server.js'), "console.log('  Local:   http://localhost:5173/'); setTimeout(() => console.log('page reload src/main.ts'), 2500); setInterval(() => {}, 1000);\n");
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' } }));
    const started = Date.now();
    const r = await tool(root, 'run_command').run({ command: 'npm run dev' }, signal()); // detected as a server
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.summary).toMatch(/^running in the background \(id (\d+)\) · http:\/\/localhost:5173\//);
    const id = Number(/id (\d+)/.exec(r.summary!)![1]);
    expect((await tool(root, 'kill_shell').run({ id }, signal())).summary).toBe('stopped');
    expect((await tool(root, 'kill_shell').run({ id }, signal())).isError).toBe(true); // already gone
    // A command that finishes on its own still runs normally.
    expect((await tool(root, 'run_command').run({ command: 'node -e "console.log(42)"' }, signal())).summary).toBe('42');
  }, 30_000);

  it('a timeout stops everything the command started, so zer0 never hangs', async () => {
    const root = project();
    // The shell starts node, which would keep running (and keep the output open) forever.
    const started = Date.now();
    const r = await tool(root, 'run_command').run({ command: `node -e "require('fs').writeFileSync('pid.txt', String(process.pid)); setInterval(() => {}, 1000)"`, timeout_seconds: 2, run_in_background: false }, signal());
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(r.content).toMatch(/^Timed out after 2s/);
    const pid = Number(readFileSync(join(root, 'pid.txt'), 'utf8'));
    await new Promise((res) => setTimeout(res, 500));
    expect(() => process.kill(pid, 0)).toThrow(); // the grandchild is gone too
  }, 30_000);

  it('makes Windows paths work in Git Bash, and shows what actually went wrong when a command fails', async () => {
    expect(bashPaths('cd C:\\Users\\bob\\Zer0fowl && npm run build')).toBe('cd C:/Users/bob/Zer0fowl && npm run build');
    expect(bashPaths('cat "D:\\a b\\x.txt" | grep y')).toBe('cat "D:/a b\\x.txt" | grep y'); // stops at the quote's space; fine for bash
    expect(bashPaths('echo "\\n" && ls src')).toBe('echo "\\n" && ls src'); // no drive letter: untouched
    expect(errorLine(['> app@1.0.0 build', 'npm error code ENOENT', 'npm error enoent Could not read package.json', 'npm error A complete log of this run can be found in: C:\\x.log'])).toBe('npm error code ENOENT');
    expect(errorLine(['compiling…', 'src/a.ts(3,1): error TS2304: Cannot find name x'])).toBe('src/a.ts(3,1): error TS2304: Cannot find name x');
    expect(errorLine(['just', 'output'])).toBe('output');

    const root = project();
    const run = tool(root, 'run_command');
    const ok = await run.run({ command: `cd ${root} && node -e "console.log(require('fs').existsSync('package.json') ? 'has package.json' : 'no package.json')"` }, signal());
    expect(ok.isError).toBe(false); // the cd to a C:\ path worked (Git Bash on Windows, sh elsewhere)
    const bad = await run.run({ command: 'node -e "console.error(\'Error: Cannot find module x\'); process.exit(1)"' }, signal());
    expect(bad).toMatchObject({ isError: true, summary: 'exit 1 · Error: Cannot find module x' });
  });

  it('runs commands with a real shell, keeping CRLF files intact when rewriting', async () => {
    const root = project();
    const r = await tool(root, 'run_command').run({ command: 'echo hi && echo there' }, signal());
    expect(r.content).toMatch(/^exit code 0\nhi\s*\r?\nthere/);
    writeFileSync(join(root, 'w.txt'), 'a\r\nb\r\n');
    await tool(root, 'write_file').run({ path: 'w.txt', content: 'x\ny\n' }, signal());
    expect(readFileSync(join(root, 'w.txt'), 'utf8')).toBe('x\r\ny\r\n');
  });
});

describe('handling', () => {
  it('a command waiting for keyboard input fails at once instead of hanging', async () => {
    const started = Date.now();
    const r = await tool(project(), 'run_command').run({ command: 'node -e "process.stdin.once(\'data\', () => {}); process.stdin.on(\'end\', () => process.exit(4))"' }, signal());
    expect(r.content).toMatch(/^exit code 4/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('explains provider failures in plain words', () => {
    expect(explainHttp(401, '{"error":{"message":"invalid x-api-key"}}', 'm')).toMatch(/^The API key was rejected \(401\)\. Reconnect the provider with \/connect\. invalid x-api-key$/);
    expect(explainHttp(404, '', 'gpt-9')).toMatch(/The model "gpt-9" wasn't found/);
    expect(explainHttp(400, '{"error":{"message":"maximum context length is 8192 tokens"}}', 'm')).toMatch(/^The conversation is too long for this model\. Use \/compact/);
    expect(unreachable('http://127.0.0.1:11434/v1', { cause: { code: 'ECONNREFUSED' } })).toMatch(/\(ECONNREFUSED\)\. Is that server \(Ollama, LM Studio…\) running\?/);
    expect(unreachable('https://api.openai.com/v1', new Error('fetch failed'))).toMatch(/Check your internet connection/);
  });
});

describe('permission rules in the agent loop', () => {
  it('a denied call never runs and never asks', async () => {
    const root = project();
    let n = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        n++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        if (n === 1) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"notes.txt","content":"x"}' } }] }, finish_reason: 'tool_calls' }] });
        else send({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const providers = [{ id: 't', name: 'T', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: '', source: 'custom' as const }];
    const session: Session = { messages: [{ role: 'system', content: 's' }], model: 't/m', trusted: new Set(), autoApprove: false, usage: { input: 0, output: 0 }, rules: { allow: [], deny: ['write_file(*.txt)'] } };
    const asked: string[] = [];
    const ends: string[] = [];
    await runTurn(providers, session, createTools(root), 'go', { text: () => {}, toolStart: () => {}, toolEnd: (_n, r) => ends.push(r.summary ?? ''), approve: async (_n, d) => (asked.push(d), 'yes') }, signal());
    server.close();
    expect(asked).toEqual([]);
    expect(ends).toEqual(['blocked by a permission rule']);
    expect(existsSync(join(root, 'notes.txt'))).toBe(false);
  });
});

describe('sub-agents', () => {
  it('task runs a helper with a fresh context and read-only tools, and returns its report', async () => {
    const root = project();
    const requests: { messages: { role: string; content: string | null }[]; tools?: { function: { name: string } }[] }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const r = JSON.parse(body) as (typeof requests)[number];
        requests.push(r);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        const helper = r.messages[0]!.content!.includes('research helper');
        if (requests.length === 1) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'task', arguments: '{"description":"find auth","prompt":"Where is auth?"}' } }] }, finish_reason: 'tool_calls' }] });
        else if (helper) send({ choices: [{ delta: { content: 'Auth lives in src/auth.ts:12.' }, finish_reason: 'stop' }] });
        else send({ choices: [{ delta: { content: 'It is in src/auth.ts.' }, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const providers = [{ id: 't', name: 'T', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: '', source: 'custom' as const }];
    const session: Session = { messages: [{ role: 'system', content: 'sys' }], model: 't/m', trusted: new Set(), autoApprove: false, usage: { input: 0, output: 0 } };
    let text = '';
    const summaries: string[] = [];
    await runTurn(providers, session, createTools(root), 'where is auth?', { text: (t) => (text += t), toolStart: () => {}, toolEnd: (_n, r) => summaries.push(r.summary ?? ''), approve: async () => 'yes' }, signal());
    server.close();

    const helperReq = requests.find((r) => r.messages[0]!.content!.includes('research helper'))!;
    expect(helperReq.messages.map((m) => m.role)).toEqual(['system', 'user']); // fresh context
    expect(helperReq.tools!.map((t) => t.function.name).sort()).toEqual(['list_files', 'read_file', 'search', 'web_fetch', 'web_search']); // read-only, no nested task
    expect(requests[0]!.tools!.some((t) => t.function.name === 'task')).toBe(true);
    expect(session.messages.find((m) => m.role === 'tool')).toMatchObject({ content: 'Auth lives in src/auth.ts:12.' });
    expect(summaries[0]).toMatch(/^0 steps · Auth lives in src\/auth\.ts:12\.$/);
    expect(text).toBe('It is in src/auth.ts.');
  });
});
