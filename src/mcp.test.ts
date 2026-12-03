import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadState } from './config';
import { connectMcp, createMcp, loadMcpConfig, loadMcpServers, mcpToolName, saveMcpServer } from './mcp';

const fixture = resolve(import.meta.dirname, '../test-fixtures/echo-mcp.mjs');
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

describe('MCP', () => {
  it('reads plugins, the user file, .zer0/settings.json and .mcp.json (project wins), with sources', () => {
    const cwd = tmp('zer0-mcp-');
    const user = tmp('zer0-mcpu-');
    writeFileSync(join(user, 'settings.json'), JSON.stringify({ mcpServers: { db: { command: 'user-db' }, web: { url: 'https://x/mcp' } } }));
    mkdirSync(join(user, 'plugins', 'kit'), { recursive: true });
    writeFileSync(join(user, 'plugins', 'kit', '.mcp.json'), JSON.stringify({ mcpServers: { kitsrv: { command: 'kit' }, web: { command: 'shadowed' } } }));
    mkdirSync(join(cwd, '.zer0'));
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'project-db' } } }));
    expect(loadMcpConfig(cwd, user)).toEqual({ kitsrv: { command: 'kit' }, web: { url: 'https://x/mcp' }, db: { command: 'project-db' } });
    expect(loadMcpServers(cwd, user).map((e) => `${e.name}:${e.source}`)).toEqual(['kitsrv:plugin kit', 'web:yours', 'db:project']);
    expect(mcpToolName('my server', 'get.thing')).toBe('mcp__my_server__get_thing');
  });

  it('adds and removes servers in your settings or the project, keeping other settings', () => {
    const cwd = tmp('zer0-mcp-');
    const user = tmp('zer0-mcpu-');
    writeFileSync(join(user, 'settings.json'), JSON.stringify({ permissions: { allow: ['x'] } }));
    saveMcpServer('gh', { command: 'npx', args: ['gh-mcp'] }, 'user', cwd, user);
    saveMcpServer('docs', { url: 'https://d/mcp' }, 'project', cwd, user);
    expect(JSON.parse(readFileSync(join(user, 'settings.json'), 'utf8'))).toEqual({ permissions: { allow: ['x'] }, mcpServers: { gh: { command: 'npx', args: ['gh-mcp'] } } });
    expect(loadMcpConfig(cwd, user)).toEqual({ gh: { command: 'npx', args: ['gh-mcp'] }, docs: { url: 'https://d/mcp' } });
    expect(saveMcpServer('gh', null, 'user', cwd, user)).toBe(true);
    expect(saveMcpServer('gh', null, 'user', cwd, user)).toBe(false);
  });

  it('connects a real stdio server, calls its tool, and reports a broken server without failing', async () => {
    const mcp = await connectMcp(tmpdir(), { echo: { command: process.execPath, args: [fixture] }, broken: { command: 'definitely-not-a-command-zer0' } }, tmp('zer0-mcpu-'));
    try {
      expect(mcp.status.find((s) => s.name === 'echo')).toMatchObject({ state: 'connected', tools: ['echo'], transport: 'stdio' });
      expect(mcp.status.find((s) => s.name === 'broken')?.state).toBe('failed');
      const echo = mcp.tools.find((t) => t.spec.function.name === 'mcp__echo__echo')!;
      expect(echo.risk({ text: 'x' })).toBe('change'); // MCP tools ask first
      expect((await echo.run({ text: 'hi' }, new AbortController().signal)).content).toBe('echo: hi');
    } finally {
      await mcp.close();
    }
  }, 30_000);

  it('switches servers off and on (remembered), reconnects, and skips ones disabled in config', async () => {
    const dir = tmp('zer0-mcpu-');
    let changes = 0;
    const mcp = createMcp(tmpdir(), {
      dir,
      entries: [
        { name: 'echo', server: { command: process.execPath, args: [fixture] }, source: 'yours' },
        { name: 'parked', server: { command: process.execPath, args: [fixture], disabled: true }, source: 'yours' },
      ],
      onChange: () => changes++,
    });
    try {
      await mcp.start();
      expect(mcp.list().map((s) => `${s.name}:${s.state}`)).toEqual(['echo:connected', 'parked:disabled']);
      await mcp.setEnabled('echo', false);
      expect(mcp.list()[0]!.state).toBe('disabled');
      expect(mcp.tools()).toEqual([]);
      expect(loadState(dir).mcpDisabled).toEqual(['echo']);
      await mcp.setEnabled('echo', true);
      await mcp.reconnect('echo');
      expect(mcp.list()[0]).toMatchObject({ state: 'connected', tools: ['echo'] });
      expect(mcp.tools()).toHaveLength(1);
      expect(loadState(dir).mcpDisabled).toEqual([]);
      expect(changes).toBeGreaterThan(3);
    } finally {
      await mcp.close();
    }
  }, 60_000);
});
