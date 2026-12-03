import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTurn, type Session } from './agent';
import { loadHooks, runHooks } from './hooks';
import { createTools } from './tools';

const signal = () => new AbortController().signal;
const FAIL = 'node -e "console.log(\'lint error in\', process.argv[1]); process.exit(1)" $FILE';
const TOUCH = 'node -e "require(\'fs\').writeFileSync(\'stopped.txt\', \'x\')"';

describe('hooks', () => {
  it('reads only well-formed hook lists from settings.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zer0-hooks-'));
    expect(loadHooks(dir)).toEqual({ afterEdit: [], stop: [] });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks: { afterEdit: ['fmt $FILE', 3, ' '], stop: 'not a list' } }));
    expect(loadHooks(dir)).toEqual({ afterEdit: ['fmt $FILE'], stop: [] });
  });

  it('fills $FILE and reports only failures', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-hooks-'));
    expect(await runHooks(['node -e "process.exit(0)"'], cwd, signal(), 'a.ts')).toBe('');
    const failed = await runHooks([FAIL], cwd, signal(), join(cwd, 'src', 'a.ts'));
    expect(failed).toContain('failed (exit 1)');
    expect(failed).toContain('lint error in src/a.ts');
  }, 30_000);

  it('runs afterEdit after a file change (failures reach the model) and stop after the turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'zer0-hooks-'));
    const requests: { messages: { role: string; content: string }[] }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        requests.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        if (requests.length === 1) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"hello.txt","content":"hi"}' } }] }, finish_reason: 'tool_calls' }] });
        else send({ choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const providers = [{ id: 't', name: 'T', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: '', source: 'custom' as const }];
    const session: Session = {
      messages: [{ role: 'system', content: 'sys' }], model: 't/m', trusted: new Set(), autoApprove: true, usage: { input: 0, output: 0 },
      hooks: { afterEdit: [FAIL], stop: [TOUCH], cwd: root },
    };
    await runTurn(providers, session, createTools(root), 'go', { text: () => {}, toolStart: () => {}, toolEnd: () => {}, approve: async () => 'yes' }, signal());
    server.close();
    expect(requests[1]!.messages.at(-1)!.content).toContain('lint error in hello.txt');
    expect(existsSync(join(root, 'stopped.txt'))).toBe(true);
  }, 30_000);
});
