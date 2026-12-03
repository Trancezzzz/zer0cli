import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCommands } from './commands';
import { setDisabled } from './config';
import { loadPlugins, loadSkills, pluginCommandDirs, skillTool } from './extensions';
import { runMcpCommand } from './mcp-cli';
import { loadMcpConfig } from './mcp';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const put = (file: string, text: string) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
};

describe('plugins and skills', () => {
  const cwd = tmp('zer0-ext-');
  const dir = tmp('zer0-extu-');
  put(join(cwd, '.zer0', 'skills', 'release', 'SKILL.md'), '---\nname: release\ndescription: How to cut a release here\n---\nBump, tag, push.');
  put(join(cwd, '.zer0', 'skills', 'release', 'checklist.md'), '- [ ] changelog');
  put(join(dir, 'skills', 'notes', 'SKILL.md'), 'Write notes in plain words.');
  put(join(dir, 'plugins', 'kit', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kit', description: 'A kit', version: '1.2.0' }));
  put(join(dir, 'plugins', 'kit', 'skills', 'release', 'SKILL.md'), '---\ndescription: shadowed by the project\n---\nignored');
  put(join(dir, 'plugins', 'kit', 'skills', 'deploy', 'SKILL.md'), '---\ndescription: Deploy it\n---\nRun deploy.');
  put(join(dir, 'plugins', 'kit', 'commands', 'ship.md'), 'Ship it.');

  it('loads plugins, their skills and commands, and switches them off', () => {
    expect(loadPlugins(dir)).toMatchObject([{ name: 'kit', description: 'A kit', version: '1.2.0', enabled: true }]);
    expect(loadSkills(cwd, dir).map((k) => `${k.name}:${k.source}:${k.description}`)).toEqual([
      'release:project:How to cut a release here',
      'notes:yours:Write notes in plain words.',
      'deploy:plugin kit:Deploy it',
    ]);
    expect(loadCommands(cwd, dir, pluginCommandDirs(loadPlugins(dir))).map((c) => c.name)).toEqual(['/ship']);

    setDisabled('pluginsDisabled', 'kit', true, dir);
    expect(loadSkills(cwd, dir).map((k) => k.name)).toEqual(['release', 'notes']);
    expect(pluginCommandDirs(loadPlugins(dir))).toEqual([]);
    setDisabled('pluginsDisabled', 'kit', false, dir);
  });

  it('offers only enabled skills to the model and returns one with its extra files', async () => {
    setDisabled('skillsDisabled', 'notes', true, dir);
    const tool = skillTool(loadSkills(cwd, dir))!;
    expect(tool.spec.function.description).toContain('- release: How to cut a release here');
    expect(tool.spec.function.description).not.toContain('notes');
    const r = await tool.run({ name: 'release' }, new AbortController().signal);
    expect(r.content).toContain('Bump, tag, push.');
    expect(r.content).toContain('checklist.md');
    expect((await tool.run({ name: 'notes' }, new AbortController().signal)).isError).toBe(true);
    expect(skillTool([])).toBeNull();
  });
});

describe('zer0 mcp', () => {
  it('adds, disables and removes servers from the command line', async () => {
    const cwd = tmp('zer0-mcpcli-');
    const dir = tmp('zer0-mcpcliu-');
    const logs: string[] = [];
    const out = { log: (s: string) => logs.push(s), error: (s: string) => logs.push(`ERR ${s}`) };
    expect(await runMcpCommand(['add', '-e', 'TOKEN=a=b', 'gh', 'npx', '-y', '@org/gh-mcp'], cwd, out, dir)).toBe(0);
    expect(await runMcpCommand(['add', '--project', '-H', 'Authorization: Bearer x', 'docs', 'https://d/mcp'], cwd, out, dir)).toBe(0);
    expect(await runMcpCommand(['add', 'bad name'], cwd, out, dir)).toBe(1);
    expect(loadMcpConfig(cwd, dir)).toEqual({
      gh: { command: 'npx', args: ['-y', '@org/gh-mcp'], env: { TOKEN: 'a=b' } },
      docs: { url: 'https://d/mcp', headers: { Authorization: 'Bearer x' } },
    });
    expect(await runMcpCommand(['disable', 'gh'], cwd, out, dir)).toBe(0);
    expect(await runMcpCommand(['disable', 'nope'], cwd, out, dir)).toBe(1);
    expect(await runMcpCommand(['remove', 'docs'], cwd, out, dir)).toBe(0);
    expect(await runMcpCommand(['remove', 'docs'], cwd, out, dir)).toBe(1);
    expect(Object.keys(loadMcpConfig(cwd, dir))).toEqual(['gh']);
    expect(logs.at(-1)).toMatch(/^ERR No server called docs/);
  });
});
