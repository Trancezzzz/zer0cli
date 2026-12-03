import { describe, expect, it } from 'vitest';
import { filterResults, focusText, searchChain, webFetchTool } from './web';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const signal = () => new AbortController().signal;

describe('web_search', () => {
  it('keeps only allowed sites, drops blocked ones, and renumbers', () => {
    const results = [
      '(Searched with zer0bot search; your SearXNG: no results.)',
      '[1] Python docs\nhttps://docs.python.org/3/library/os.html\nos module',
      '[2] Blog\nhttps://www.example.com/post\nsomething',
      '[3] Sub\nhttps://sub.docs.python.org/x\nmore',
    ].join('\n\n');
    expect(filterResults(results, ['docs.python.org'], [])).toEqual({
      content: '(Searched with zer0bot search; your SearXNG: no results.)\n\n[1] Python docs\nhttps://docs.python.org/3/library/os.html\nos module\n\n[2] Sub\nhttps://sub.docs.python.org/x\nmore',
      count: 2,
    });
    expect(filterResults(results, [], ['example.com']).count).toBe(2);
    expect(filterResults('[1] A\nhttps://a.com\nx', ['b.com'], []).count).toBe(0);
  });

  it('searches your own engine or keys first, then zer0bot search, then the free fallback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zer0-web-'));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ search: { braveKey: 'b-key' } }));
    expect(searchChain({ ZER0_SEARXNG_URL: 'http://my:8080' }, dir).map((c) => c.kind)).toEqual(['searxng', 'brave', 'searxng', 'free']);
    expect(searchChain({}, mkdtempSync(join(tmpdir(), 'zer0-web-'))).map((c) => c.kind)).toEqual(['searxng', 'free']);
  });
});

describe('web_fetch', () => {
  const page = [
    '# Install',
    'Run npm install to get started.',
    '# Configuration',
    'Settings live in config.json.',
    '## The --watch flag',
    'Use --watch to rebuild on every change. It accepts a delay in milliseconds.',
    ...Array.from({ length: 200 }, (_, i) => `Unrelated paragraph ${i} about licensing and history of the project.`),
  ].join('\n\n');

  it('returns the parts of a long page that answer the prompt, with their heading', () => {
    const { text, focused } = focusText(page, 'what does the --watch flag accept?', 300);
    expect(focused).toBe(true);
    expect(text).toContain('## The --watch flag');
    expect(text).toContain('accepts a delay in milliseconds');
    expect(text).not.toContain('licensing');
    expect(focusText('short page', 'anything')).toEqual({ text: 'short page', focused: false });
  });

  it('upgrades to https, focuses on the prompt, notes redirects, and explains local URLs', async () => {
    const seen: string[] = [];
    const tool = webFetchTool(async (url) => {
      seen.push(url);
      if (url.includes('localhost')) throw new Error('localhost is on this computer or a private network.');
      return { url: url.includes('old.dev') ? 'https://new.dev/docs' : url, title: 'Docs', text: page };
    });
    const r = await tool.run({ url: 'http://docs.dev/cli', prompt: 'the --watch flag' }, signal());
    expect(seen[0]).toBe('https://docs.dev/cli');
    expect(r.content).toContain('Use --watch to rebuild');
    expect(r.content).toContain('[Showing the parts about "the --watch flag"');
    expect(r.summary).toBe('Docs (relevant parts)');
    expect((await tool.run({ url: 'https://old.dev/x' }, signal())).content).toContain('(Redirected to another site: https://new.dev/docs)');
    expect((await tool.run({ url: 'https://docs.dev/cli' }, signal())).content).toContain('Call again with a prompt');
    const local = await tool.run({ url: 'http://localhost:3000' }, signal());
    expect(local).toMatchObject({ isError: true, content: expect.stringContaining('use run_command with curl') });
    expect((await tool.run({ url: 'docs.dev' }, signal())).isError).toBe(true);
  });
});
