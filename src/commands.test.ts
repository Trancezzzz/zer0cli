import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expandCommand, loadCommands, runCustom } from './commands';

// Throwaway files in a temp folder; zer0 ships no custom commands of its own.
describe('custom commands', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'zer0-cmd-'));
  const user = mkdtempSync(join(tmpdir(), 'zer0-cmd-user-'));
  mkdirSync(join(cwd, '.zer0', 'commands'), { recursive: true });
  mkdirSync(join(cwd, '.claude', 'commands'), { recursive: true });
  mkdirSync(join(user, 'commands'));
  writeFileSync(join(cwd, '.zer0', 'commands', 'sample.md'), '---\r\ndescription: "A sample"\r\n---\r\nUse $ARGUMENTS here.\r\n');
  writeFileSync(join(cwd, '.claude', 'commands', 'Sample.md'), 'shadowed by the project one');
  writeFileSync(join(user, 'commands', 'empty.md'), '   ');
  const commands = loadCommands(cwd, user);

  it('reads the command folders; the project wins and empty files are skipped', () => {
    expect(commands.map((c) => [c.name, c.hint])).toEqual([['/sample', 'A sample']]);
  });

  it('fills $ARGUMENTS or appends arguments, and ignores unknown commands', () => {
    expect(runCustom(commands, '/SAMPLE 42')).toBe('Use 42 here.');
    expect(expandCommand({ name: '/t', hint: '', body: 'Do this.' }, 'src/a.ts')).toBe('Do this.\n\nsrc/a.ts');
    expect(runCustom(commands, '/nope 1')).toBeNull();
    expect(runCustom(commands, 'hello')).toBeNull();
  });
});
