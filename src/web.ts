import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchReadable, webSearch, type SearchConfig } from './web-core';
import { configDir } from './config';
import { sitePage } from './sites';
import type { Tool } from './tools';

/**
 * zer0's web tools, shaped like Claude Code's WebSearch and WebFetch: search returns titles, links
 * and snippets (optionally only from, or never from, given sites); fetch reads one page and returns
 * the parts that answer what you're looking for. Both work with every model, local ones included.
 * They send data to the internet, so they ask first (permission rules can allow them).
 */

/** zer0bot's private SearXNG (started by the app); used when it's running. */
const ZER0BOT_SEARCH = 'http://127.0.0.1:47719';

/**
 * Where web_search looks, best first; each falls through to the next when it fails: a SearXNG you
 * run (settings.json "search": {"searxng": url} or ZER0_SEARXNG_URL), a Brave or Tavily key
 * (BRAVE_API_KEY / TAVILY_API_KEY, or "braveKey" / "tavilyKey" in settings), zer0bot's own search
 * engine if it's running, then the free fallback (DuckDuckGo answers + Wikipedia, official APIs).
 */
export function searchChain(env: NodeJS.ProcessEnv = process.env, dir = configDir()): SearchConfig[] {
  let s: { searxng?: string; braveKey?: string; tavilyKey?: string } = {};
  try {
    s = (JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { search?: typeof s }).search ?? {};
  } catch {
    /* no settings */
  }
  const searxng = env['ZER0_SEARXNG_URL'] || s.searxng;
  const brave = env['BRAVE_API_KEY'] || s.braveKey;
  const tavily = env['TAVILY_API_KEY'] || s.tavilyKey;
  return [
    ...(searxng ? [{ kind: 'searxng' as const, baseUrl: searxng, label: 'your SearXNG' }] : []),
    ...(brave ? [{ kind: 'brave' as const, apiKey: brave }] : []),
    ...(tavily ? [{ kind: 'tavily' as const, apiKey: tavily }] : []),
    { kind: 'searxng', baseUrl: ZER0BOT_SEARCH, label: 'zer0bot search' },
    { kind: 'free', lang: Intl.DateTimeFormat().resolvedOptions().locale.split('-')[0] },
  ];
}

const host = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
};
/** example.com matches example.com and any subdomain (docs.example.com). */
const onDomain = (h: string, d: string) => {
  const want = d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  return !!want && (h === want || h.endsWith(`.${want}`));
};
const list = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean) : typeof v === 'string' && v ? v.split(/[\s,]+/) : []);

/** Keeps search results ([n] title / url / snippet blocks) whose site is allowed and not blocked; renumbers them. */
export function filterResults(content: string, allowed: string[], blocked: string[]): { content: string; count: number } {
  const [note, ...rest] = /^\(Searched with/.test(content) ? content.split(/\n\n(?=\[\d+\] )/) : ['', ...content.split(/\n\n(?=\[\d+\] )/)];
  const kept = rest.filter((b) => {
    const h = host(b.split('\n')[1] ?? '');
    return h && (!allowed.length || allowed.some((d) => onDomain(h, d))) && !blocked.some((d) => onDomain(h, d));
  });
  const body = kept.map((b, i) => b.replace(/^\[\d+\]/, `[${i + 1}]`)).join('\n\n');
  return { content: [note, body].filter(Boolean).join('\n\n'), count: kept.length };
}

export function webSearchTool(chain = searchChain()): Tool {
  const search = webSearch(chain);
  return {
    spec: {
      type: 'function',
      function: {
        name: 'web_search',
        description:
          'Search the web. Use it for anything current or outside this project: documentation, error messages, library versions, news, facts. Returns titles, links and snippets; read the best ones with web_fetch. Keep queries short and specific (names, versions, the exact error).',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to search for, like you would type into a search engine' },
            allowed_domains: { type: 'array', items: { type: 'string' }, description: 'Only results from these sites, e.g. ["docs.python.org"]' },
            blocked_domains: { type: 'array', items: { type: 'string' }, description: 'Never results from these sites' },
            recency: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only recent results (news, releases)' },
          },
          required: ['query'],
        },
      },
    },
    risk: () => 'change', // the query goes to a search service: ask first
    describe: (a) => `search the web for "${String(a['query'] ?? '')}"${list(a['allowed_domains']).length ? ` on ${list(a['allowed_domains']).join(', ')}` : ''}`,
    async run(a, signal) {
      const allowed = list(a['allowed_domains']);
      const blocked = list(a['blocked_domains']);
      const q = String(a['query'] ?? '').trim();
      if (!q) return { content: 'Give a query to search for.', isError: true };
      // One allowed site: ask the engine for it directly (site: works on SearXNG, Brave and Tavily).
      const query = allowed.length === 1 ? `${q} site:${allowed[0]}` : q;
      const r = await search.run({ query, ...(a['recency'] ? { recency: a['recency'] as 'day' } : {}) }, { signal });
      if (r.isError) return { content: r.content, isError: true, summary: r.content.split('\n')[0]!.slice(0, 120) };
      const { content, count } = allowed.length || blocked.length ? filterResults(r.content, allowed, blocked) : { content: r.content, count: r.citations?.length ?? 0 };
      if (!count) return { content: `No results${allowed.length ? ` from ${allowed.join(', ')}` : ''}. Try other words${allowed.length ? ' or without the site limit' : ''}.`, summary: 'no results' };
      return { content, summary: `${count} result${count === 1 ? '' : 's'}` };
    },
  };
}

/** Parts of a page sent to the model: small enough for local models' context. */
const FOCUSED = 5000;
/** web_fetch reads whole pages (big docs put the answer far below the table of contents), then picks. */
const PAGE_LIMIT = 800_000;
const WHOLE = 8000;
const STOP = new Set('the a an and or of to in on for with is are was were be how what why when where which who does do can i you it this that from by at as about into use using vs'.split(' '));

/**
 * The parts of a page that answer `prompt`, like Claude Code's WebFetch minus the second model. The page
 * is read as headings with their paragraphs; each paragraph is scored together with its heading (a
 * docs entry's name is usually only in the heading), rare words counting more than common ones and
 * paragraphs matching more of the question winning. The best are kept, in page order, with their
 * headings, up to `budget` characters.
 */
export function focusText(text: string, prompt: string, budget = FOCUSED): { text: string; focused: boolean } {
  if (text.length <= budget) return { text, focused: false };
  const words = [...new Set(prompt.toLowerCase().match(/[a-z0-9_.$-]{3,}/g) ?? [])].filter((w) => !STOP.has(w));
  if (!words.length) return { text: `${text.slice(0, budget)}\n…`, focused: false };
  // Paragraphs, each knowing its heading.
  const parts: { s: string; head: number }[] = [];
  let head = -1;
  for (const s of text.split(/\n(?=#{1,6} )|\n{2,}/)) {
    if (!s.trim()) continue;
    if (/^#{1,6} /.test(s)) {
      const firstLine = s.split('\n')[0]!;
      head = parts.length;
      parts.push({ s: firstLine, head });
      const rest = s.slice(firstLine.length).trim();
      if (rest) parts.push({ s: rest, head });
    } else parts.push({ s, head });
  }
  const lows = parts.map((p) => p.s.toLowerCase());
  const seen = (i: number) => (parts[i]!.head >= 0 && parts[i]!.head !== i ? `${lows[parts[i]!.head]} ${lows[i]}` : lows[i]!);
  const weight = new Map(words.map((w) => [w, Math.log((parts.length + 1) / (1 + lows.filter((l) => l.includes(w)).length))]));
  const scored = parts.map((p, i) => {
    if (p.head === i) return { i, score: 0 }; // headings come along with their paragraphs
    const own = words.filter((w) => lows[i]!.includes(w));
    const fromHead = words.filter((w) => !own.includes(w) && seen(i).includes(w));
    // A paragraph must mention the question itself, unless it's the first one under a matching heading
    // (a docs entry's description); heading words help, but count less than the paragraph's own.
    if (!own.length && !(fromHead.length && p.head === i - 1)) return { i, score: 0 };
    const present = [...own, ...fromHead];
    const base = (own.reduce((n, w) => n + weight.get(w)!, 0) + fromHead.reduce((n, w) => n + weight.get(w)! * 0.4, 0)) * (1 + (present.length - 1) * 0.75);
    const short = Math.min(1, p.s.length / 160); // one-liners (contents lists, link lists) rarely hold the answer
    return { i, score: base * short };
  });
  const picked = new Set<number>();
  let used = 0;
  for (const c of scored.filter((c) => c.score > 0).sort((x, y) => y.score - x.score || x.i - y.i)) {
    const h = parts[c.i]!.head;
    const cost = parts[c.i]!.s.length + 2 + (h >= 0 && !picked.has(h) ? parts[h]!.s.length + 2 : 0);
    if (used + cost > budget) continue;
    picked.add(c.i);
    if (h >= 0) picked.add(h);
    used += cost;
  }
  if (!picked.size) return { text: `${text.slice(0, budget)}\n…`, focused: false };
  const out: string[] = [];
  let last = -1;
  for (const i of [...picked].sort((a, b) => a - b)) {
    if (last >= 0 && i > last + 1) out.push('…');
    out.push(parts[i]!.s);
    last = i;
  }
  return { text: out.join('\n\n'), focused: true };
}

export function webFetchTool(read: typeof fetchReadable = fetchReadable, site: typeof sitePage = sitePage): Tool {
  return {
    spec: {
      type: 'function',
      function: {
        name: 'web_fetch',
        description:
          'Read a web page (documentation, an issue, an article, an API reference) as clean text. Say what you are looking for in prompt: long pages then return only the parts about it. GitHub links (repos, files, folders, issues, pull requests, releases, commits, gists), npm and PyPI package pages are read through their APIs, so they work fully. http is upgraded to https. Public sites only; for a local server use run_command (curl).',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'The full URL' },
            prompt: { type: 'string', description: 'What you want from the page, e.g. "the options of the --watch flag"' },
          },
          required: ['url'],
        },
      },
    },
    risk: () => 'change', // it goes online: ask first
    describe: (a) => `fetch ${String(a['url'] ?? '')}`,
    async run(a, signal) {
      let url = String(a['url'] ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return { content: 'Give a full http(s) URL.', isError: true };
      url = url.replace(/^http:\/\//i, 'https://');
      const prompt = String(a['prompt'] ?? '').trim();
      try {
        // GitHub, npm and PyPI through their APIs (their pages are drawn by JavaScript or refuse readers).
        const page = (await site(url, signal)) ?? (await read(url, { signal }, PAGE_LIMIT));
        const moved = host(page.url) !== host(url) ? `(Redirected to another site: ${page.url})\n` : '';
        const { text, focused } = prompt ? focusText(page.text, prompt) : { text: page.text.length > WHOLE ? `${page.text.slice(0, WHOLE)}\n…` : page.text, focused: false };
        const more = page.text.length > text.length
          ? `\n\n[${focused ? `Showing the parts about "${prompt}"` : 'Showing the start'} of ${Math.round(page.text.length / 1000)}k characters.${focused ? '' : ' Call again with a prompt saying what you need to get those parts.'}]`
          : '';
        return { content: `# ${page.title}\n${page.url}\n${moved}\n${text}${more}`, summary: `${page.title.slice(0, 60)}${focused ? ' (relevant parts)' : ''}` };
      } catch (err) {
        if (signal.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        return { content: /private|local network|localhost/i.test(msg) ? `${msg} To read a local server, use run_command with curl.` : msg, isError: true, summary: msg.slice(0, 100) };
      }
    },
  };
}
