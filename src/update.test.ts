import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isNewer, update, versionOf } from './update';

const build = (v: string) => `#!/usr/bin/env node\n// zer0 ${v}\nimport x from 'y';\n`;
const fakeFetch = (body: string, sha = createHash('sha256').update(body).digest('hex')): typeof fetch =>
  (async (url: string | URL) => new Response(String(url).endsWith('.sha256') ? `${sha}  zer0.mjs\n` : body)) as typeof fetch;

describe('zer0 update', () => {
  it('reads and compares versions', () => {
    expect(versionOf(build('0.19.2'))).toBe('0.19.2');
    expect(versionOf('#!/usr/bin/env node\nimport x')).toBeNull(); // builds before the stamp
    expect(isNewer('0.19.0', '0.18.9')).toBe(true);
    expect(isNewer('0.10.0', '0.9.0')).toBe(true); // numbers, not text
    expect(isNewer('0.18.0', '0.18.0')).toBe(false);
    expect(isNewer('0.1.0', null)).toBe(true);
    expect(isNewer(null, '0.1.0')).toBe(false);
  });

  it('installs a newer release into the user copy and repoints a launcher that ran another copy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zer0-up-'));
    const copy = { script: join(dir, 'bin', 'zer0.mjs'), launcher: join(dir, 'zer0.cmd') };
    const old = 'C:\\Program Files\\zer0bot\\resources\\cli\\zer0.mjs';
    writeFileSync(copy.launcher, `node "${old}" %*\r\n"exe" "${old}" %*\r\n`);
    const log: string[] = [];
    expect(await update({ current: '0.17.0', running: old, fetch: fakeFetch(build('0.19.0')), copy, log: (s) => log.push(s) })).toBe('0.19.0');
    expect(readFileSync(copy.script, 'utf8')).toBe(build('0.19.0'));
    expect(readFileSync(copy.launcher, 'utf8')).toBe(`node "${copy.script}" %*\r\n"exe" "${copy.script}" %*\r\n`);
    expect(log.at(-1)).toBe('Updated zer0 0.17.0 → 0.19.0.');
  });

  it('does nothing when already current, and refuses a download that fails its checksum', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zer0-up-'));
    const copy = { script: join(dir, 'zer0.mjs'), launcher: join(dir, 'zer0.cmd') };
    const log: string[] = [];
    expect(await update({ current: '0.19.0', running: copy.script, fetch: fakeFetch(build('0.19.0')), copy, log: (s) => log.push(s) })).toBe('0.19.0');
    expect(log.at(-1)).toBe('zer0 0.19.0 is the latest version.');
    await expect(update({ current: '0.18.0', running: copy.script, fetch: fakeFetch(build('0.19.0'), 'bad'), copy, log: () => {} })).rejects.toThrow(/checksum/);
    expect(() => readFileSync(copy.script)).toThrow(); // nothing written
  });
});
