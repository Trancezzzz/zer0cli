import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRules, ruleFor } from './permissions';

describe('permission rules', () => {
  const rules = {
    allow: ['run_command(npm test*)', 'edit_file(src/**)', 'fetch_url(https://docs.*)'],
    deny: ['edit_file(.env*)', 'run_command(rm -rf*)', 'read_file(secrets/**)', 'edit_file(src/generated/**)'],
  };

  it('allows matching calls, denies blocked ones, and leaves the rest to ask', () => {
    expect(ruleFor(rules, 'run_command', { command: 'npm test -- --watch=false' })).toBe('allow');
    expect(ruleFor(rules, 'run_command', { command: 'npm install' })).toBeNull();
    expect(ruleFor(rules, 'run_command', { command: 'rm -rf /' })).toBe('deny');
    expect(ruleFor(rules, 'edit_file', { path: 'src\\app\\main.ts' })).toBe('allow'); // Windows paths too
    expect(ruleFor(rules, 'edit_file', { path: './.env.local' })).toBe('deny');
    expect(ruleFor(rules, 'read_file', { path: 'secrets/key.pem' })).toBe('deny');
    expect(ruleFor(rules, 'web_fetch', { url: 'https://docs.python.org/3/' })).toBe('allow'); // rules for the old fetch_url name still apply
  });

  it('lets deny win over allow, and a bare tool name match every call', () => {
    expect(ruleFor(rules, 'edit_file', { path: 'src/generated/api.ts' })).toBe('deny');
    expect(ruleFor({ allow: ['write_file'], deny: [] }, 'write_file', { path: 'anything.txt' })).toBe('allow');
  });

  it('merges the project file and the user file, ignoring broken JSON', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-rules-'));
    const user = mkdtempSync(join(tmpdir(), 'zer0-user-'));
    mkdirSync(join(cwd, '.zer0'));
    writeFileSync(join(cwd, '.zer0', 'settings.json'), JSON.stringify({ permissions: { allow: ['run_command(npm test*)'] } }));
    writeFileSync(join(user, 'settings.json'), JSON.stringify({ permissions: { deny: ['run_command(git push*)'] } }));
    expect(loadRules(cwd, user)).toEqual({ allow: ['run_command(npm test*)'], deny: ['run_command(git push*)'] });
    writeFileSync(join(user, 'settings.json'), '{ not json');
    expect(loadRules(cwd, user).deny).toEqual([]);
  });
});
