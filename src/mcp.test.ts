import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { connectMcp, loadMcpConfig, mcpToolName } from './mcp';

const fixture = resolve(import.meta.dirname, '../test-fixtures/echo-mcp.mjs');

describe('MCP', () => {
  it('reads .mcp.json, .zer0/settings.json and the user file (project wins)', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-mcp-'));
    const user = mkdtempSync(join(tmpdir(), 'zer0-mcpu-'));
    writeFileSync(join(user, 'settings.json'), JSON.stringify({ mcpServers: { db: { command: 'user-db' }, web: { url: 'https://x/mcp' } } }));
    mkdirSync(join(cwd, '.zer0'));
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'project-db' } } }));
    expect(loadMcpConfig(cwd, user)).toEqual({ db: { command: 'project-db' }, web: { url: 'https://x/mcp' } });
    expect(mcpToolName('my server', 'get.thing')).toBe('mcp__my_server__get_thing');
  });

  it('connects a real stdio server, calls its tool, and reports a broken server without failing', async () => {
    const mcp = await connectMcp(tmpdir(), { echo: { command: process.execPath, args: [fixture] }, broken: { command: 'definitely-not-a-command-zer0' } });
    try {
      expect(mcp.status.find((s) => s.name === 'echo')).toEqual({ name: 'echo', ok: true, tools: 1 });
      expect(mcp.status.find((s) => s.name === 'broken')?.ok).toBe(false);
      const echo = mcp.tools.find((t) => t.spec.function.name === 'mcp__echo__echo')!;
      expect(echo.risk({ text: 'x' })).toBe('change'); // MCP tools ask first
      expect((await echo.run({ text: 'hi' }, new AbortController().signal)).content).toBe('echo: hi');
    } finally {
      await mcp.close();
    }
  }, 30_000);
});
