import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTurn, type Session } from './agent';
import { createTools } from './tools';

describe('accept-edits mode (shift+tab)', () => {
  it('lets file edits inside the project through without asking; commands and outside files still ask', async () => {
    const root = mkdtempSync(join(tmpdir(), 'zer0-modes-'));
    const calls = [
      ['write_file', { path: 'notes.txt', content: 'hi' }],
      ['write_file', { path: '../outside.txt', content: 'no' }],
      ['run_command', { command: 'node -e "1"' }],
    ] as const;
    let n = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const c = calls[n++];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = c ? { tool_calls: [{ index: 0, id: `c${n}`, function: { name: c[0], arguments: JSON.stringify(c[1]) } }] } : { content: 'Done.' };
        res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: c ? 'tool_calls' : 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const providers = [{ id: 't', name: 'T', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: '', source: 'custom' as const }];
    const session: Session = { messages: [{ role: 'system', content: 'sys' }], model: 't/m', trusted: new Set(), autoApprove: false, acceptEdits: true, usage: { input: 0, output: 0 }, cwd: root };
    const asked: string[] = [];
    process.env['ZER0_NO_VERIFY'] = '1';
    try {
      await runTurn(providers, session, createTools(root), 'go', { text: () => {}, toolStart: () => {}, toolEnd: () => {}, approve: async (name, d) => (asked.push(`${name}: ${d}`), 'no') }, new AbortController().signal);
    } finally {
      delete process.env['ZER0_NO_VERIFY'];
      server.close();
    }
    expect(asked).toEqual(['write_file: write ../outside.txt (1 lines)', 'run_command: run: node -e "1"']);
  }, 30_000);
});
