import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
// Web search and readable page text (also used by zer0bot; kept in step by hand).

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
interface UserPlace {
  name: string;
  latitude: number;
  longitude: number;
  timezone: string;
}
export interface ToolContext {
  signal: AbortSignal;
  fetch?: typeof fetch;
  user?: UserPlace | null;
  /** Text of a downloaded document (PDF and other files read_url can't parse itself). */
  extract?: (name: string, data: Uint8Array) => Promise<string>;
}
interface ToolResult {
  content: string;
  isError?: boolean;
  citations?: { url: string; title?: string }[];
}
interface Tool<A = Record<string, unknown>> extends ToolDef {
  risk: 'none' | 'external' | 'execute';
  title: string;
  run(args: A, ctx: ToolContext): Promise<ToolResult>;
}

const MAX_CHARS = 20_000;
const UA = 'zer0 (coding agent; +https://github.com/Trancezzzz/zer0cli)';

/** True for loopback, private, link-local, CGNAT and unspecified addresses (v4 and v6). */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::') return true;
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return /^(fc|fd|fe8|fe9|fea|feb)/.test(v);
  }
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Only public http(s) hosts: stops a model from using read_url to probe your local network. */
async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http and https URLs can be read.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) throw new Error('Local addresses are blocked.');
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addrs.some(isPrivateAddress)) throw new Error('Private-network addresses are blocked.');
  return url;
}

/** Minimal robots.txt check for user-agent "*" (and "zer0bot"): longest matching rule wins. */
export function robotsAllows(robots: string, path: string): boolean {
  let applies = false;
  let inGroup = false;
  const rules: { allow: boolean; prefix: string }[] = [];
  for (const raw of robots.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const [, key = '', value = ''] = m;
    if (key.toLowerCase() === 'user-agent') {
      if (!inGroup) applies = false;
      inGroup = true;
      if (value === '*' || value.toLowerCase() === 'zer0bot') applies = true;
    } else {
      inGroup = false;
      if (applies && /^(dis)?allow$/i.test(key) && value) rules.push({ allow: key.toLowerCase() === 'allow', prefix: value.replace(/\*$/, '') });
    }
  }
  const match = rules.filter((r) => path.startsWith(r.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return match ? match.allow : true;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

/** The block most likely to hold the page's content: the longest <article>/<main>/role=main/content container. */
function mainBlock(html: string): string {
  const candidates = [
    ...html.matchAll(/<(article|main)\b[^>]*>[\s\S]*?<\/\1>/gi),
    ...html.matchAll(/<(div|section)\b[^>]*(?:role=["']main["']|id=["'](?:content|main|article)["']|class=["'][^"']*\b(?:post-content|entry-content|article-body|markdown-body|mw-parser-output)\b[^"']*["'])[^>]*>[\s\S]*?<\/\1>/gi),
  ].map((m) => m[0]);
  const textLen = (h: string) => h.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').length;
  const best = candidates.sort((a, b) => textLen(b) - textLen(a))[0];
  // Only trust a candidate that holds a decent share of the page's text.
  return best && textLen(best) > 0.25 * textLen(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')) ? best : html;
}

const entity = (m: string, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? m);
const decodeEntities = (s: string) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, entity);

/**
 * Readable Markdown-ish text from HTML: drops chrome (scripts, nav, footers, forms, cookie banners),
 * keeps headings, paragraphs, lists, code blocks and simple tables.
 */
export function htmlToText(html: string): { title: string; text: string; description: string } {
  const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? '');
  const description = decodeEntities(
    /<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1] ??
      /<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["'](?:description|og:description)["']/i.exec(html)?.[1] ??
      '',
  ).trim();
  const codeBlocks: string[] = [];
  const text = mainBlock(html)
    .replace(/<(script|style|noscript|svg|nav|footer|header|aside|form|iframe|template|button|dialog)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Keep code verbatim: park it, then restore after the tag stripping below.
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, code: string) => {
      codeBlocks.push(decodeEntities(code.replace(/<[^>]+>/g, '')).replace(/^\n+|\s+$/g, ''));
      return `\n@@ZCODE${codeBlocks.length - 1}@@\n`;
    })
    .replace(/<\/t[dh]>\s*<t[dh][^>]*>/gi, ' | ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/blockquote|\/table)\s*\/?>/gi, '\n')
    .replace(/<h([1-6])[^>]*>/gi, (_, n: string) => `\n${'#'.repeat(Number(n))} `)
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, entity)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/@@ZCODE(\d+)@@/g, (_, i: string) => `\`\`\`\n${codeBlocks[Number(i)]}\n\`\`\``)
    .trim();
  return { title, text, description };
}

const TEXT_TYPES = /^(text\/|application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml|ld\+json|javascript))/i;
/** Recently read pages, so an agent re-reading a page in the same turn doesn't refetch it. */
const cache = new Map<string, { at: number; page: { url: string; title: string; text: string } }>();
const CACHE_MS = 10 * 60_000;
/** robots.txt per site, so reading several pages of one site fetches it once. */
const robotsCache = new Map<string, { at: number; text: string }>();
const MAX_DOC_BYTES = 15 * 1024 * 1024;

async function robotsFor(origin: string, f: typeof fetch, signal: AbortSignal): Promise<string> {
  const hit = robotsCache.get(origin);
  if (hit && Date.now() - hit.at < CACHE_MS * 3) return hit.text;
  const text = await f(`${origin}/robots.txt`, { headers: { 'user-agent': UA }, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
    .then((r) => (r.ok ? r.text() : ''))
    .catch(() => '');
  robotsCache.set(origin, { at: Date.now(), text });
  if (robotsCache.size > 100) robotsCache.delete(robotsCache.keys().next().value!);
  return text;
}

/**
 * A page as readable text, cut at `maxChars` (callers that pick the relevant parts themselves, like
 * zer0's web_fetch, ask for more).
 */
export async function fetchReadable(raw: string, ctx: ToolContext, maxChars = MAX_CHARS): Promise<{ url: string; title: string; text: string }> {
  const f = ctx.fetch ?? fetch;
  let url = await assertPublicUrl(raw.trim());
  const hit = cache.get(`${maxChars} ${url}`);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.page;
  const robots = await robotsFor(url.origin, f, ctx.signal);
  if (!robotsAllows(robots, url.pathname + url.search)) throw new Error(`${url.hostname} asks bots not to read this page (robots.txt).`);
  // Follow redirects by hand so every hop is re-checked against the private-network block.
  let res: Response | null = null;
  for (let hop = 0; hop < 5; hop++) {
    res = await f(url, {
      redirect: 'manual',
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,application/pdf;q=0.8,*/*;q=0.5', 'accept-language': 'en;q=0.8,*;q=0.5' },
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]),
    });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) break;
    url = await assertPublicUrl(new URL(loc, url).toString());
  }
  if (!res?.ok) throw new Error(`Couldn't read ${url.hostname}: HTTP ${res?.status}${res?.status === 403 || res?.status === 429 ? ' (the site blocks automated readers)' : ''}`);
  const type = res.headers.get('content-type') ?? '';
  const isPdf = /pdf/i.test(type) || (!type && /\.pdf$/i.test(url.pathname));
  if (isPdf && ctx.extract) {
    if (Number(res.headers.get('content-length') ?? 0) > MAX_DOC_BYTES) throw new Error('That PDF is larger than 15 MB. Download it and attach it to the chat instead.');
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length > MAX_DOC_BYTES) throw new Error('That PDF is larger than 15 MB. Download it and attach it to the chat instead.');
    const text = (await ctx.extract(url.pathname.split('/').pop() || 'document.pdf', data)).trim();
    if (!text) throw new Error('That PDF has no text layer (it may be scanned images).');
    return remember({ url: url.toString(), title: decodeURIComponent(url.pathname.split('/').pop() || url.hostname), text: clip(text, maxChars) }, maxChars);
  }
  if (type && !TEXT_TYPES.test(type)) {
    throw new Error(isPdf ? 'That link is a PDF. Download it and attach it to the chat to read it.' : `That link is a ${type.split(';')[0]} file, not a readable page.`);
  }
  // Decode with the page's declared charset (many older sites aren't UTF-8).
  const bytes = new Uint8Array(await res.arrayBuffer());
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
  let body: string;
  try {
    body = new TextDecoder(charset).decode(bytes);
  } catch {
    body = new TextDecoder('utf-8').decode(bytes);
  }
  const isHtml = type.includes('html') || (!type && /<html|<!doctype html/i.test(head));
  const parsed = isHtml ? htmlToText(body) : { title: url.pathname.split('/').pop() || url.hostname, text: body, description: '' };
  // JavaScript-heavy pages often have little server-rendered text: fall back to the description.
  const text = parsed.text.length < 200 && parsed.description ? `${parsed.description}\n\n${parsed.text}`.trim() : parsed.text;
  if (!text) throw new Error(`${url.hostname} returned no readable text (it may need JavaScript to show content).`);
  return remember({ url: url.toString(), title: parsed.title || url.hostname, text: clip(text, maxChars) }, maxChars);
}

const clip = (text: string, max: number) => text.slice(0, max) + (text.length > max ? '\n\n[truncated]' : '');
function remember(page: { url: string; title: string; text: string }, maxChars: number) {
  cache.set(`${maxChars} ${page.url}`, { at: Date.now(), page });
  if (cache.size > 30) cache.delete(cache.keys().next().value!);
  return page;
}

export const readUrl: Tool<{ url: string }> = {
  name: 'read_url',
  title: 'Read a web page',
  risk: 'external',
  description: 'Read a public web page, PDF, or text/JSON file and return its main text. Use it to open a search result or a URL the user gives.',
  parameters: { type: 'object', properties: { url: { type: 'string', description: 'Full http(s) URL, e.g. https://example.com/page' } }, required: ['url'] },
  async run({ url }, ctx) {
    try {
      const page = await fetchReadable(String(url), ctx);
      return { content: `# ${page.title}\n${page.url}\n\n${page.text}`, citations: [{ url: page.url, title: page.title }] };
    } catch (err) {
      return { content: err instanceof Error ? err.message : String(err), isError: true };
    }
  },
};

export type SearchConfig =
  | { kind: 'free'; lang?: string }
  | { kind: 'tavily'; apiKey: string }
  | { kind: 'brave'; apiKey: string }
  /** `ensure` starts a local engine first (zer0bot's built-in SearXNG) and resolves when it answers. */
  | { kind: 'searxng'; baseUrl: string; ensure?: (restart?: boolean) => Promise<void>; label?: string };

export type Recency = 'day' | 'week' | 'month' | 'year';

interface Hit {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

const RESULTS = 8;
const BRAVE_FRESHNESS: Record<Recency, string> = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
const TAVILY_DAYS: Record<Recency, number> = { day: 1, week: 7, month: 31, year: 365 };

/** Same page (ignoring scheme, www., trailing slash and #fragment) counts once. */
const urlKey = (u: string) => u.replace(/^https?:\/\/(www\.)?/i, '').replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
const dedupe = (hits: Hit[]) => {
  const seen = new Set<string>();
  return hits.filter((h) => h.url && !seen.has(urlKey(h.url)) && seen.add(urlKey(h.url)));
};
const day = (d: unknown) => (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : undefined);

async function search(cfg: SearchConfig, query: string, recency: Recency | undefined, ctx: ToolContext): Promise<Hit[]> {
  const f = ctx.fetch ?? fetch;
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(25_000)]);
  if (cfg.kind === 'free') return freeSearch(query, cfg.lang ?? 'en', f, signal);
  if (cfg.kind === 'tavily') {
    const res = await f('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ query, max_results: RESULTS, ...(recency && { days: TAVILY_DAYS[recency], topic: recency === 'day' || recency === 'week' ? 'news' : 'general' }) }),
      signal,
    });
    if (!res.ok) throw new Error(`Tavily search failed: HTTP ${res.status}`);
    const j = (await res.json()) as { results: { title: string; url: string; content: string; published_date?: string }[] };
    return j.results.map((r) => ({ title: r.title, url: r.url, snippet: r.content, date: day(r.published_date) }));
  }
  if (cfg.kind === 'brave') {
    const res = await f(`https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(RESULTS), ...(recency && { freshness: BRAVE_FRESHNESS[recency] }) })}`, {
      headers: { accept: 'application/json', 'x-subscription-token': cfg.apiKey },
      signal,
    });
    if (!res.ok) throw new Error(`Brave search failed: HTTP ${res.status}`);
    const j = (await res.json()) as { web?: { results: { title: string; url: string; description: string; page_age?: string }[] } };
    return (j.web?.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: htmlToText(r.description).text, date: day(r.page_age) }));
  }
  await cfg.ensure?.();
  const params = new URLSearchParams({ q: query, format: 'json', ...(recency && { time_range: recency }) });
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, '')}/search?${params}`;
  // No health check before each search: if the engine stopped (e.g. WSL idled it), restart it once and retry.
  const res = await f(endpoint, { signal }).catch(async (err: unknown) => {
    if (!cfg.ensure || signal.aborted) throw err;
    await cfg.ensure(true);
    return f(endpoint, { signal });
  });
  if (!res.ok) throw new Error(`SearXNG search failed: HTTP ${res.status} (is the JSON format enabled?)`);
  const j = (await res.json()) as {
    results: { title: string; url: string; content?: string; publishedDate?: string | null }[];
    answers?: (string | { answer?: string; url?: string })[];
    infoboxes?: { infobox?: string; content?: string; urls?: { url: string }[]; id?: string }[];
  };
  // Direct answers and knowledge panels first: often the fact the user asked for.
  const direct: Hit[] = [
    ...(j.answers ?? []).flatMap((a) => {
      const text = typeof a === 'string' ? a : a.answer;
      return text ? [{ title: `Answer: ${query}`, url: (typeof a === 'object' && a.url) || '', snippet: text }] : [];
    }),
    ...(j.infoboxes ?? []).flatMap((b) => (b.content && (b.id ?? b.urls?.[0]?.url) ? [{ title: b.infobox ?? query, url: (b.id ?? b.urls?.[0]?.url)!, snippet: b.content.slice(0, 600) }] : [])),
  ].filter((h) => h.url);
  return [...direct, ...j.results.map((r) => ({ title: r.title, url: r.url, snippet: r.content ?? '', date: day(r.publishedDate) }))];
}

const SOURCE: Record<SearchConfig['kind'], string> = { free: 'Wikipedia + DuckDuckGo answers', tavily: 'Tavily', brave: 'Brave Search', searxng: 'SearXNG' };

/**
 * web_search over a chain of backends: the first that returns results wins, so search keeps
 * working while the local engine installs or a key runs out.
 */
export function webSearch(cfg: SearchConfig | SearchConfig[]): Tool<{ query: string; recency?: Recency }> {
  const chain = Array.isArray(cfg) ? cfg : [cfg];
  const onlyFree = chain.every((c) => c.kind === 'free');
  return {
    name: 'web_search',
    title: 'Search the web',
    risk: 'external',
    description: onlyFree
      ? 'Look up facts, people, places and concepts (Wikipedia and DuckDuckGo answers). Returns titles, URLs and snippets; use read_url to read one in full. Not for breaking news.'
      : 'Search the web for current information. Returns titles, URLs, dates and snippets; use read_url to read the best results in full before answering. Set recency for news and recent events.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search terms, like you would type into a search engine' },
        recency: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only results from this period (for news and recent events)' },
      },
      required: ['query'],
    },
    async run({ query, recency }, ctx) {
      const errors: string[] = [];
      for (const c of chain) {
        try {
          const hits = dedupe(await search(c, String(query), recency, ctx)).slice(0, RESULTS);
          if (!hits.length) {
            errors.push(`${c.kind === 'searxng' ? (c.label ?? SOURCE.searxng) : SOURCE[c.kind]}: no results`);
            continue;
          }
          const note = errors.length ? `(Searched with ${c.kind === 'searxng' ? (c.label ?? SOURCE.searxng) : SOURCE[c.kind]}; ${errors.join('; ')}.)\n\n` : '';
          return {
            content: note + hits.map((h, i) => `[${i + 1}] ${h.title}${h.date ? ` (${h.date})` : ''}\n${h.url}\n${h.snippet}`).join('\n\n'),
            citations: hits.map((h) => ({ url: h.url, title: h.title })),
          };
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          errors.push(`${c.kind === 'searxng' ? (c.label ?? SOURCE.searxng) : SOURCE[c.kind]}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { content: errors.length ? `Search failed. ${errors.join('; ')}` : 'No results.', isError: errors.some((e) => !e.endsWith('no results')) };
    },
  };
}

/**
 * Free search with no key and no account, using official public APIs only:
 * DuckDuckGo's Instant Answer API (direct answers, abstracts, related topics) and Wikipedia's
 * search API. Good for facts and explanations; for news or the open web, use SearXNG or a key.
 */
async function freeSearch(query: string, lang: string, f: typeof fetch, signal: AbortSignal): Promise<Hit[]> {
  const wikiHost = `https://${/^[a-z]{2,3}$/.test(lang) ? lang : 'en'}.wikipedia.org`;
  const [ddg, wiki] = await Promise.all([
    f(`https://api.duckduckgo.com/?${new URLSearchParams({ q: query, format: 'json', no_html: '1', skip_disambig: '1', t: 'zer0bot' })}`, { headers: { 'user-agent': UA }, signal })
      .then((r) => (r.ok ? (r.json() as Promise<DdgAnswer>) : null))
      .catch(() => null),
    f(`${wikiHost}/w/rest.php/v1/search/page?${new URLSearchParams({ q: query, limit: '5' })}`, { headers: { 'user-agent': UA, 'api-user-agent': UA }, signal })
      .then((r) => (r.ok ? (r.json() as Promise<{ pages?: { key: string; title: string; excerpt?: string; description?: string }[] }>) : null))
      .catch(() => null),
  ]);
  if (!ddg && !wiki) throw new Error('Free search is unreachable right now (are you offline?).');
  const hits: Hit[] = [];
  if (ddg?.Answer) hits.push({ title: `Answer: ${query}`, url: `https://duckduckgo.com/?q=${encodeURIComponent(query)}`, snippet: String(ddg.Answer) });
  if (ddg?.AbstractText && ddg.AbstractURL) hits.push({ title: ddg.Heading || ddg.AbstractSource || query, url: ddg.AbstractURL, snippet: ddg.AbstractText });
  if (ddg?.Definition && ddg.DefinitionURL) hits.push({ title: `Definition (${ddg.DefinitionSource ?? 'dictionary'})`, url: ddg.DefinitionURL, snippet: ddg.Definition });
  for (const p of wiki?.pages ?? []) {
    const url = `${wikiHost}/wiki/${encodeURIComponent(p.key)}`;
    if (hits.some((h) => h.url === url)) continue;
    hits.push({ title: p.title, url, snippet: [p.description, htmlToText(p.excerpt ?? '').text].filter(Boolean).join(' · ') });
  }
  for (const t of (ddg?.RelatedTopics ?? []).flatMap((r) => ('Topics' in r ? r.Topics : [r]))) {
    if (hits.length >= 8) break;
    if (t.FirstURL && t.Text) hits.push({ title: t.Text.split(' - ')[0]!.slice(0, 80), url: t.FirstURL, snippet: t.Text });
  }
  return hits.slice(0, 8);
}

interface DdgTopic {
  Text?: string;
  FirstURL?: string;
}
interface DdgAnswer {
  Heading?: string;
  Answer?: string | number;
  AbstractText?: string;
  AbstractURL?: string;
  AbstractSource?: string;
  Definition?: string;
  DefinitionURL?: string;
  DefinitionSource?: string;
  RelatedTopics?: (DdgTopic | { Name: string; Topics: DdgTopic[] })[];
}

/**
 * Does this message ask about something that changes over time (news, prices, versions, who holds
 * a role, recent years)? Then a model's training data is likely stale, so search before answering.
 * shortcut: English keywords only; extend per language if non-English users miss out.
 */
export function wantsFreshInfo(text: string, now = new Date()): boolean {
  const t = text.trim();
  if (!t || t.length > 600 || /```/.test(t)) return false; // code and long pastes are tasks, not look-ups
  const year = now.getFullYear();
  const recentYear = [...t.matchAll(/\b(20\d\d)\b/g)].some((m) => Number(m[1]) >= year - 1);
  return (
    recentYear ||
    /\b(latest|newest|current(ly)?|today|tonight|yesterday|tomorrow|this (week|month|year|season)|right now|at the moment|recent(ly)?|news|headlines?|just (released|announced|happened)|upcoming|price|prices|cost|stock|shares|exchange rate|release date|released|new version|latest version|score|won|winner|standings|election|polls?|who is (the )?(current )?(ceo|president|prime minister|leader|owner|head)|still (alive|open|available|in)|anymore|is .* dead)\b/i.test(t)
  );
}

/** A model's reply turned into one search query: no reasoning, quotes, labels or extra lines. */
export function cleanSearchQuery(raw: string): string {
  const line = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) ?? '';
  return line.replace(/^(search( query)?|query)\s*:\s*/i, '').replace(/^["'`]+|["'`.]+$/g, '').trim().slice(0, 200);
}
