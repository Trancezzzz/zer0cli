import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listRules, loadRules, ruleFor, saveRule, suggestRule } from './permissions';
import { bar, contextUsage, rememberNote, sessionMarkdown } from './session-tools';

describe('session tools', () => {
  it('exports a conversation as Markdown', () => {
    const md = sessionMarkdown('Fix login', 'anthropic/claude-sonnet-5-5', [
      { kind: 'user', text: 'fix the login' },
      { kind: 'tool', description: 'edit src/auth.ts', ok: true, summary: '+1 -1' },
      { kind: 'shell', command: 'npm test', output: 'ok\n', ok: true },
      { kind: 'assistant', text: 'Fixed it.' },
      { kind: 'info', text: 'not exported' },
    ], new Date('2026-12-03T10:00:00Z'));
    expect(md).toBe('# Fix login\n\nzer0 · anthropic/claude-sonnet-5-5 · 2026-12-03 10:00\n\n## You\n\nfix the login\n\n- ✓ edit src/auth.ts: +1 -1\n```sh\n$ npm test\nok\n```\n\n## zer0\n\nFixed it.\n');
  });

  it('measures what fills the context', () => {
    expect(contextUsage([
      { role: 'system', content: 'sys!' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: '1', content: '123' },
    ])).toMatchObject({ system: 4, tools: 3 });
    expect(bar(0.5, 4)).toBe('██░░');
    expect(bar(2, 2)).toBe('██');
  });
});

describe('permission choices', () => {
  it('suggests a rule from an approved call', () => {
    expect(suggestRule('run_command', { command: 'npm test -- --watch' })).toBe('run_command(npm test*)');
    expect(suggestRule('edit_file', { path: 'src\\app\\main.ts' })).toBe('edit_file(src/app/**)');
    expect(suggestRule('write_file', { path: 'README.md' })).toBe('write_file(README.md)');
    expect(suggestRule('web_fetch', { url: 'https://Docs.Python.org/3/x?y' })).toBe('web_fetch(https://docs.python.org/*)');
    expect(suggestRule('web_search', { query: 'x' })).toBe('web_search');
  });

  it('saves, lists and removes rules, keeping other settings', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-perm-'));
    const user = mkdtempSync(join(tmpdir(), 'zer0-permu-'));
    expect(saveRule('allow', 'run_command(npm test*)', 'project', cwd, user)).toBe(true);
    expect(saveRule('allow', 'run_command(npm test*)', 'project', cwd, user)).toBe(false); // no duplicates
    saveRule('deny', 'edit_file(.env*)', 'user', cwd, user);
    expect(listRules(cwd, user)).toEqual([
      { kind: 'allow', rule: 'run_command(npm test*)', scope: 'project' },
      { kind: 'deny', rule: 'edit_file(.env*)', scope: 'user' },
    ]);
    expect(ruleFor(loadRules(cwd, user), 'run_command', { command: 'npm test --silent' })).toBe('allow');
    expect(saveRule('allow', 'run_command(npm test*)', 'project', cwd, user, true)).toBe(true);
    expect(JSON.parse(readFileSync(join(cwd, '.zer0', 'settings.json'), 'utf8'))).toEqual({ permissions: { allow: [] } });
  });
});

describe('remembering notes', () => {
  it('adds to the existing instructions file, or starts a ZER0.md', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'zer0-note-'));
    expect(rememberNote(fresh, 'always use pnpm  ')).toBe('ZER0.md');
    expect(rememberNote(fresh, 'tabs, not spaces')).toBe('ZER0.md');
    expect(readFileSync(join(fresh, 'ZER0.md'), 'utf8')).toBe('# Notes for zer0\n- always use pnpm\n- tabs, not spaces\n');
    const claude = mkdtempSync(join(tmpdir(), 'zer0-note-'));
    writeFileSync(join(claude, 'CLAUDE.md'), '# Project\n\nRules.\n\n');
    expect(rememberNote(claude, 'run tests first')).toBe('CLAUDE.md');
    expect(readFileSync(join(claude, 'CLAUDE.md'), 'utf8')).toBe('# Project\n\nRules.\n- run tests first\n');
  });
});
