import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTurn, type Session } from './agent';
import { loadAgents } from './extensions';
import { createTools } from './tools';

describe('custom sub-agents', () => {
  it('reads Claude Code-style agent files, project first', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-agents-'));
    const dir = mkdtempSync(join(tmpdir(), 'zer0-agentsu-'));
    mkdirSync(join(cwd, '.claude', 'agents'), { recursive: true });
    mkdirSync(join(dir, 'agents'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'agents', 'docs-writer.md'), '---\nname: docs-writer\ndescription: Writes docs for a module\ntools: Read, Write\nmodel: inherit\n---\nWrite clear docs.');
    writeFileSync(join(dir, 'agents', 'docs-writer.md'), '---\ndescription: shadowed\n---\nx');
    writeFileSync(join(dir, 'agents', 'reviewer.md'), 'Review code carefully.');
    expect(loadAgents(cwd, dir)).toEqual([
      { name: 'docs-writer', description: 'Writes docs for a module', tools: ['Read', 'Write'], model: null, prompt: 'Write clear docs.', source: 'project' },
      { name: 'reviewer', description: 'Review code carefully.', tools: null, model: null, prompt: 'Review code carefully.', source: 'yours' },
    ]);
  });

  it('hands a job to a named agent with only its tools, asking before it changes anything', async () => {
    const root = mkdtempSync(join(tmpdir(), 'zer0-agents-'));
    const requests: { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] }[] = [];
    const replies = [
      { tool: ['task', { description: 'write docs', prompt: 'Document the app in DOCS.md', subagent_type: 'docs-writer' }] }, // main
      { tool: ['write_file', { path: 'DOCS.md', content: '# Docs' }] }, // helper
      { text: 'Wrote DOCS.md.' }, // helper's report
      { text: 'The docs are in DOCS.md.' }, // main answers
    ];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        requests.push(JSON.parse(body));
        const r = replies[requests.length - 1] ?? { text: 'out of script' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = 'tool' in r ? { tool_calls: [{ index: 0, id: `c${requests.length}`, function: { name: r.tool![0], arguments: JSON.stringify(r.tool![1]) } }] } : { content: r.text };
        res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: 'tool' in r ? 'tool_calls' : 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const providers = [{ id: 't', name: 'T', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: '', source: 'custom' as const }];
    const session: Session = {
      messages: [{ role: 'system', content: 'sys' }], model: 't/m', trusted: new Set(), autoApprove: false, usage: { input: 0, output: 0 }, cwd: root,
      agents: [{ name: 'docs-writer', description: 'Writes docs', tools: ['Read', 'Write'], model: null, prompt: 'Write clear docs.', source: 'project' }],
    };
    const asked: string[] = [];
    process.env['ZER0_NO_VERIFY'] = '1';
    try {
      await runTurn(providers, session, createTools(root), 'write docs', { text: () => {}, toolStart: () => {}, toolEnd: () => {}, approve: async (n, d) => (asked.push(`${n}: ${d}`), 'yes') }, new AbortController().signal);
    } finally {
      delete process.env['ZER0_NO_VERIFY'];
      server.close();
    }
    const helperReq = requests[1]!;
    expect(helperReq.tools!.map((t) => t.function.name).sort()).toEqual(['read_file', 'write_file']); // only its tools (Claude Code names mapped)
    expect(helperReq.messages[0]!.content).toContain('You are now the "docs-writer" helper for zer0. Write clear docs.');
    expect(asked).toEqual(['write_file: write DOCS.md (1 lines)']); // the helper's change was asked about
    expect(existsSync(join(root, 'DOCS.md'))).toBe(true);
  }, 30_000);
});
