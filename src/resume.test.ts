import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from './args';
import { findSession, newSession, saveSession } from './sessions';

describe('resume and permissions flags', () => {
  it('parses -r with and without a session, and --dangerously-skip-permissions', () => {
    expect(parseArgs(['-r'])).toMatchObject({ resume: true, prompt: '' });
    expect(parseArgs(['--resume', '-m', 'x/y'])).toMatchObject({ resume: true, model: 'x/y' });
    expect(parseArgs(['-r', 'a1b2c3d4', 'keep going'])).toMatchObject({ resume: 'a1b2c3d4', prompt: 'keep going' });
    expect(parseArgs(['--dangerously-skip-permissions'])).toMatchObject({ yes: true, dangerous: true });
    expect(parseArgs(['-y'])).toMatchObject({ yes: true, dangerous: false });
  });

  it('finds a session by id prefix or title words, this folder first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zer0-sessions-'));
    const here = newSession('/proj', 'a/b', 'sys');
    here.title = 'Fix the login bug';
    here.entries.push({ kind: 'user', text: 'fix it' }); // empty sessions aren't saved
    const elsewhere = newSession('/other', 'a/b', 'sys');
    elsewhere.title = 'Fix the login page';
    elsewhere.entries.push({ kind: 'user', text: 'fix it' });
    saveSession(here, dir);
    saveSession(elsewhere, dir);
    expect(findSession(here.id.slice(0, 8), '/proj', dir)?.id).toBe(here.id);
    expect(findSession('LOGIN', '/proj', dir)?.id).toBe(here.id); // this folder wins over a newer one elsewhere
    expect(findSession('login page', '/proj', dir)?.id).toBe(elsewhere.id); // other folders as a fallback
    expect(findSession('abc', '/proj', dir)).toBeUndefined(); // ids need 4+ characters; no title matches
    expect(findSession('  ', '/proj', dir)).toBeUndefined();
  });
});
