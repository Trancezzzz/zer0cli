/**
 * Sites whose web pages don't work for a reader (drawn by JavaScript, or refusing automated readers),
 * read through their official APIs instead: GitHub (files, folders, issues, pull requests, releases,
 * commits, gists, repos), npm and PyPI. Returns null for any other URL (normal page reading applies).
 */
export interface SitePage {
  url: string;
  title: string;
  text: string;
}

const UA = 'zer0 (coding agent; +https://github.com/Trancezzzz/zer0cli)';
const MAX = 400_000;

type Fetch = typeof fetch;

/** GitHub's API, with GITHUB_TOKEN / GH_TOKEN when set (sent only to api.github.com): higher limits, private repos. */
async function gh(f: Fetch, path: string, signal: AbortSignal, raw = false): Promise<unknown> {
  const token = process.env['GITHUB_TOKEN'] || process.env['GH_TOKEN'];
  const res = await f(`https://api.github.com${path}`, {
    headers: {
      'user-agent': UA,
      accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(token && { authorization: `Bearer ${token}` }),
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  if (res.status === 404) throw new Error(`GitHub: not found (${path}). If it's a private repository, set GITHUB_TOKEN, or use the gh command if it's signed in.`);
  if (res.status === 403 || res.status === 429)
    throw new Error(`GitHub's rate limit was reached${token ? '' : ' (60 requests an hour without a token; set GITHUB_TOKEN for 5,000, or use the gh command)'}.`);
  if (!res.ok) throw new Error(`GitHub API: HTTP ${res.status}`);
  return raw ? res.text() : res.json();
}

interface Issue {
  title: string;
  state: string;
  user?: { login: string };
  body?: string | null;
  labels?: { name: string }[];
  comments: number;
  created_at: string;
  pull_request?: unknown;
}
interface Comment {
  user?: { login: string };
  body?: string | null;
  created_at: string;
}

const date = (s: string) => s.slice(0, 10);
const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');

async function github(u: URL, f: Fetch, signal: AbortSignal): Promise<SitePage | null> {
  if (u.hostname === 'gist.github.com') {
    const id = u.pathname.split('/').filter(Boolean).at(-1);
    if (!id) return null;
    const g = (await gh(f, `/gists/${id}`, signal)) as { description?: string; files: Record<string, { filename: string; content?: string }> };
    const files = Object.values(g.files);
    return { url: u.toString(), title: g.description || files[0]?.filename || 'Gist', text: files.map((x) => `## ${x.filename}\n\`\`\`\n${x.content ?? ''}\n\`\`\``).join('\n\n') };
  }
  if (u.hostname === 'raw.githubusercontent.com') return null; // plain text already
  if (u.hostname !== 'github.com' && u.hostname !== 'www.github.com') return null;
  const [owner, repo, kind, ...rest] = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (!owner || !repo) return null;
  const r = `/repos/${owner}/${repo.replace(/\.git$/, '')}`;
  const name = `${owner}/${repo}`;

  // A file: its contents.
  if (kind === 'blob' && rest.length >= 2) {
    const [ref, ...path] = rest;
    const text = (await gh(f, `${r}/contents/${enc(path.join('/'))}?ref=${encodeURIComponent(ref!)}`, signal, true)) as string;
    return { url: u.toString(), title: `${path.join('/')} (${name}@${ref})`, text: `\`\`\`\n${text}\n\`\`\`` };
  }
  // A folder (or the repo's root at a branch): what's in it.
  if (kind === 'tree') {
    const [ref, ...path] = rest;
    const items = (await gh(f, `${r}/contents/${enc(path.join('/'))}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`, signal)) as { name: string; type: string; size: number }[];
    const list = items.map((i) => `${i.type === 'dir' ? `${i.name}/` : `${i.name} (${i.size} bytes)`}`).join('\n');
    return { url: u.toString(), title: `${path.join('/') || '/'} in ${name}${ref ? `@${ref}` : ''}`, text: list };
  }
  // An issue or a pull request: the conversation (and a PR's changed files).
  if ((kind === 'issues' || kind === 'pull') && /^\d+$/.test(rest[0] ?? '')) {
    const n = rest[0]!;
    const [issue, comments] = await Promise.all([
      gh(f, `${r}/issues/${n}`, signal) as Promise<Issue>,
      gh(f, `${r}/issues/${n}/comments?per_page=50`, signal) as Promise<Comment[]>,
    ]);
    const files = issue.pull_request ? ((await gh(f, `${r}/pulls/${n}/files?per_page=100`, signal)) as { filename: string; status: string; additions: number; deletions: number }[]) : [];
    const text = [
      `${issue.pull_request ? 'Pull request' : 'Issue'} #${n} · ${issue.state} · by ${issue.user?.login ?? '?'} on ${date(issue.created_at)}${issue.labels?.length ? ` · labels: ${issue.labels.map((l) => l.name).join(', ')}` : ''}`,
      '',
      issue.body?.trim() || '(no description)',
      ...(files.length ? ['', `## Changed files (${files.length})`, ...files.map((x) => `- ${x.filename} (${x.status}, +${x.additions} -${x.deletions})`)] : []),
      ...(comments.length ? ['', `## Comments (${issue.comments})`, ...comments.map((c) => `### ${c.user?.login ?? '?'} on ${date(c.created_at)}\n${c.body?.trim() ?? ''}`)] : []),
    ].join('\n');
    return { url: u.toString(), title: `${issue.title} (${name}#${n})`, text };
  }
  // Releases: the latest ones, or one tag.
  if (kind === 'releases') {
    const tag = rest[0] === 'tag' ? rest[1] : undefined;
    const list = tag ? [await gh(f, `${r}/releases/tags/${encodeURIComponent(tag)}`, signal)] : ((await gh(f, `${r}/releases?per_page=5`, signal)) as unknown[]);
    const text = (list as { name?: string; tag_name: string; published_at?: string; body?: string }[])
      .map((x) => `## ${x.name || x.tag_name} (${x.tag_name}${x.published_at ? `, ${date(x.published_at)}` : ''})\n${x.body?.trim() ?? ''}`)
      .join('\n\n');
    return { url: u.toString(), title: `Releases of ${name}`, text: text || 'No releases.' };
  }
  // Commit history.
  if (kind === 'commits') {
    const ref = rest[0];
    const list = (await gh(f, `${r}/commits?per_page=30${ref ? `&sha=${encodeURIComponent(ref)}` : ''}`, signal)) as { sha: string; commit: { message: string; author?: { name?: string; date?: string } } }[];
    return { url: u.toString(), title: `Recent commits in ${name}`, text: list.map((c) => `${c.sha.slice(0, 7)} ${date(c.commit.author?.date ?? '')} ${c.commit.author?.name ?? ''}: ${c.commit.message.split('\n')[0]}`).join('\n') };
  }
  // The repository itself: what it is, and its README.
  if (!kind) {
    const info = (await gh(f, r, signal)) as { full_name: string; description?: string; language?: string; stargazers_count: number; default_branch: string; license?: { spdx_id?: string }; homepage?: string; topics?: string[] };
    const readme = (await gh(f, `${r}/readme`, signal, true).catch(() => '')) as string;
    const head = `${info.description ?? ''}\n${[info.language, `${info.stargazers_count} stars`, `default branch ${info.default_branch}`, info.license?.spdx_id, info.homepage].filter(Boolean).join(' · ')}${info.topics?.length ? `\nTopics: ${info.topics.join(', ')}` : ''}`;
    return { url: u.toString(), title: info.full_name, text: `${head.trim()}\n\n${readme || '(no README)'}` };
  }
  return null; // other GitHub pages (actions, wiki…): normal reading
}

async function npm(u: URL, f: Fetch, signal: AbortSignal): Promise<SitePage | null> {
  if (!/^(www\.)?npmjs\.com$/.test(u.hostname)) return null;
  const m = /^\/package\/((?:@[^/]+\/)?[^/]+)/.exec(u.pathname);
  if (!m) return null;
  const pkg = decodeURIComponent(m[1]!);
  const res = await f(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}`, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
  if (!res.ok) throw new Error(`npm: ${res.status === 404 ? `no package called ${pkg}` : `HTTP ${res.status}`}`);
  const d = (await res.json()) as { name: string; description?: string; 'dist-tags'?: Record<string, string>; time?: Record<string, string>; homepage?: string; repository?: { url?: string } | string; license?: string; readme?: string; versions?: Record<string, { dependencies?: Record<string, string> }> };
  const latest = d['dist-tags']?.['latest'] ?? '';
  const deps = Object.keys(d.versions?.[latest]?.dependencies ?? {});
  const repo = typeof d.repository === 'string' ? d.repository : d.repository?.url;
  const text = [
    d.description ?? '',
    `Latest: ${latest}${d.time?.[latest] ? ` (${date(d.time[latest]!)})` : ''} · tags: ${Object.entries(d['dist-tags'] ?? {}).map(([k, v]) => `${k} ${v}`).join(', ')}`,
    [d.license && `License: ${d.license}`, d.homepage && `Homepage: ${d.homepage}`, repo && `Repository: ${repo}`].filter(Boolean).join(' · '),
    deps.length ? `Dependencies: ${deps.join(', ')}` : 'No dependencies.',
    '',
    d.readme?.trim() || '(no README)',
  ].join('\n');
  return { url: u.toString(), title: `${d.name} (npm)`, text };
}

async function pypi(u: URL, f: Fetch, signal: AbortSignal): Promise<SitePage | null> {
  if (u.hostname !== 'pypi.org') return null;
  const m = /^\/project\/([^/]+)(?:\/([^/]+))?/.exec(u.pathname);
  if (!m) return null;
  const res = await f(`https://pypi.org/pypi/${m[1]}${m[2] ? `/${m[2]}` : ''}/json`, { headers: { 'user-agent': UA }, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
  if (!res.ok) throw new Error(`PyPI: ${res.status === 404 ? `no project called ${m[1]}` : `HTTP ${res.status}`}`);
  const d = (await res.json()) as { info: { name: string; version: string; summary?: string; requires_python?: string; license?: string; home_page?: string; project_urls?: Record<string, string>; requires_dist?: string[]; description?: string } };
  const i = d.info;
  const text = [
    i.summary ?? '',
    `Version: ${i.version}${i.requires_python ? ` · Python ${i.requires_python}` : ''}${i.license ? ` · License: ${i.license.slice(0, 60)}` : ''}`,
    Object.entries(i.project_urls ?? {}).map(([k, v]) => `${k}: ${v}`).join(' · '),
    i.requires_dist?.length ? `Requires: ${i.requires_dist.join(', ')}` : '',
    '',
    i.description?.trim() || '(no description)',
  ].filter((l, n) => l || n === 4).join('\n');
  return { url: u.toString(), title: `${i.name} ${i.version} (PyPI)`, text };
}

/** The page through its site's API, if it's one of those sites; otherwise null. */
export async function sitePage(raw: string, signal: AbortSignal, f: Fetch = fetch): Promise<SitePage | null> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  for (const site of [github, npm, pypi]) {
    const page = await site(u, f, signal);
    if (page) return { ...page, text: page.text.slice(0, MAX) };
  }
  return null;
}
