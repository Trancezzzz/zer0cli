import { describe, expect, it } from 'vitest';
import { sitePage } from './sites';

const signal = () => new AbortController().signal;
/** A fake GitHub / npm / PyPI: answers by URL, and records what was asked. */
function fake(routes: Record<string, unknown>) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    const hit = Object.entries(routes).find(([k]) => String(url) === k || String(url).startsWith(`${k}?`) || String(url).startsWith(`${k}&`));
    if (!hit) return new Response('not found', { status: 404 });
    return typeof hit[1] === 'string' ? new Response(hit[1]) : Response.json(hit[1]);
  }) as typeof fetch;
  return { f, seen };
}

describe('reading GitHub, npm and PyPI through their APIs', () => {
  it('reads an issue with its comments, and a pull request with its changed files', async () => {
    const { f } = fake({
      'https://api.github.com/repos/o/r/issues/7/comments': [{ user: { login: 'bea' }, body: 'Same here.', created_at: '2026-01-02T00:00:00Z' }],
      'https://api.github.com/repos/o/r/issues/7': { title: 'Crash on start', state: 'open', user: { login: 'al' }, body: 'It crashes.', labels: [{ name: 'bug' }], comments: 1, created_at: '2026-01-01T00:00:00Z' },
      'https://api.github.com/repos/o/r/issues/8/comments': [],
      'https://api.github.com/repos/o/r/issues/8': { title: 'Fix crash', state: 'closed', user: { login: 'al' }, body: null, comments: 0, created_at: '2026-01-03T00:00:00Z', pull_request: {} },
      'https://api.github.com/repos/o/r/pulls/8/files': [{ filename: 'src/a.ts', status: 'modified', additions: 3, deletions: 1 }],
    });
    const issue = (await sitePage('https://github.com/o/r/issues/7', signal(), f))!;
    expect(issue.title).toBe('Crash on start (o/r#7)');
    expect(issue.text).toContain('Issue #7 · open · by al on 2026-01-01 · labels: bug');
    expect(issue.text).toContain('### bea on 2026-01-02\nSame here.');
    const pr = (await sitePage('https://github.com/o/r/pull/8', signal(), f))!;
    expect(pr.text).toContain('Pull request #8 · closed');
    expect(pr.text).toContain('- src/a.ts (modified, +3 -1)');
  });

  it('reads files raw, folders as lists, and repos with their README; sends GITHUB_TOKEN only to GitHub', async () => {
    const { f, seen } = fake({
      'https://api.github.com/repos/o/r/contents/src/a.ts': 'export const a = 1;\n',
      'https://api.github.com/repos/o/r/contents/src': [{ name: 'lib', type: 'dir', size: 0 }, { name: 'a.ts', type: 'file', size: 20 }],
      'https://api.github.com/repos/o/r/readme': '# R\nHello',
      'https://api.github.com/repos/o/r': { full_name: 'o/r', description: 'A thing', language: 'TypeScript', stargazers_count: 5, default_branch: 'main' },
    });
    process.env['GITHUB_TOKEN'] = 'ghp_test';
    try {
      expect((await sitePage('https://github.com/o/r/blob/main/src/a.ts', signal(), f))!.text).toBe('```\nexport const a = 1;\n\n```');
      expect((await sitePage('https://github.com/o/r/tree/dev/src', signal(), f))!.text).toBe('lib/\na.ts (20 bytes)');
      expect((await sitePage('https://github.com/o/r', signal(), f))!.text).toBe('A thing\nTypeScript · 5 stars · default branch main\n\n# R\nHello');
    } finally {
      delete process.env['GITHUB_TOKEN'];
    }
    expect(seen.every((s) => s.headers['authorization'] === 'Bearer ghp_test' && s.url.startsWith('https://api.github.com/'))).toBe(true);
    expect(seen[0]!.headers['accept']).toBe('application/vnd.github.raw');
  });

  it('explains private or missing repos, reads npm and PyPI packages, and leaves other sites alone', async () => {
    const { f } = fake({
      'https://registry.npmjs.org/@scope%2Fpkg': { name: '@scope/pkg', description: 'Does it', 'dist-tags': { latest: '2.0.0' }, time: { '2.0.0': '2026-02-02T00:00:00Z' }, license: 'MIT', readme: '# pkg', versions: { '2.0.0': { dependencies: { left: '1' } } } },
      'https://pypi.org/pypi/requests/json': { info: { name: 'requests', version: '2.0', summary: 'HTTP', requires_python: '>=3.9', description: 'Long text' } },
    });
    await expect(sitePage('https://github.com/o/private/issues/1', signal(), f)).rejects.toThrow(/private repository, set GITHUB_TOKEN, or use the gh command/);
    const npm = (await sitePage('https://www.npmjs.com/package/@scope/pkg', signal(), f))!;
    expect(npm.text).toContain('Latest: 2.0.0 (2026-02-02)');
    expect(npm.text).toContain('Dependencies: left');
    expect((await sitePage('https://pypi.org/project/requests/', signal(), f))!.text).toContain('Version: 2.0 · Python >=3.9');
    expect(await sitePage('https://example.com/docs', signal(), f)).toBeNull();
    expect(await sitePage('https://github.com/o/r/actions', signal(), f)).toBeNull(); // other GitHub pages: normal reading
  });
});
