import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadState, saveState } from './config';

/**
 * Updating zer0 like Claude Code and opencode do: one user-owned copy of zer0 that `zer0 update`
 * replaces with the latest release (SHA-256 checked) and the zer0bot app only ever upgrades. The
 * `zer0` command runs that copy.
 */
const BASE = 'https://github.com/Trancezzzz/zer0bot/releases/latest/download';

/** The version stamped on a build's first lines ("// zer0 1.2.3"), or null for older builds. */
export const versionOf = (head: string) => /^\/\/ zer0 (\d+\.\d+\.\d+)/m.exec(head)?.[1] ?? null;

/** a is newer than b (an unknown b counts as oldest). */
export function isNewer(a: string | null, b: string | null): boolean {
  if (!a) return false;
  if (!b) return true;
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

/** Where the `zer0` command's copy lives (the same place install.ps1 / install.sh put it), and its launcher. */
export function userCopy(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const bin = join(env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'zer0bot', 'bin');
    return { script: join(bin, 'zer0.mjs'), launcher: join(bin, 'zer0.cmd') };
  }
  return { script: join(env['XDG_DATA_HOME'] || join(homedir(), '.local', 'share'), 'zer0', 'zer0.mjs'), launcher: join(homedir(), '.local', 'bin', 'zer0') };
}

/** The latest release's version: just the first bytes of its zer0.mjs. */
export async function latestVersion(f: typeof fetch = fetch, signal = AbortSignal.timeout(8000)): Promise<string | null> {
  const res = await f(`${BASE}/zer0.mjs`, { headers: { range: 'bytes=0-299' }, signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return versionOf((await res.text()).slice(0, 300));
}

export interface UpdateOptions {
  current: string;
  /** The zer0.mjs that's running now. */
  running: string;
  fetch?: typeof fetch;
  copy?: { script: string; launcher: string };
  log?: (s: string) => void;
}

/** `zer0 update`: install the latest release if it's newer. Returns the version now installed. */
export async function update(o: UpdateOptions): Promise<string> {
  const f = o.fetch ?? fetch;
  const { script, launcher } = o.copy ?? userCopy();
  const log = o.log ?? ((s: string) => console.log(s));
  log('Checking for a newer zer0…');
  const res = await f(`${BASE}/zer0.mjs`, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`Couldn't download zer0 (HTTP ${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const latest = versionOf(bytes.subarray(0, 300).toString('utf8'));
  if (!isNewer(latest, o.current)) {
    log(`zer0 ${o.current} is the latest version.`);
    return o.current;
  }
  const want = (await (await f(`${BASE}/zer0.mjs.sha256`, { signal: AbortSignal.timeout(30_000) })).text()).trim().split(/\s+/)[0]!.toLowerCase();
  const got = createHash('sha256').update(bytes).digest('hex');
  if (want !== got) throw new Error("The download didn't match its checksum; nothing was changed. Try again.");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(`${script}.download`, bytes);
  renameSync(`${script}.download`, script);
  // A launcher that still runs another copy (e.g. one written by an older zer0bot) now runs this one.
  if (o.running !== script && existsSync(launcher)) {
    const text = readFileSync(launcher, 'utf8');
    if (text.includes(o.running)) writeFileSync(launcher, text.split(o.running).join(script));
  }
  log(`Updated zer0 ${o.current} → ${latest}.`);
  return latest!;
}

/** Once a day, a line saying a newer zer0 is out (ZER0_NO_UPDATE_CHECK=1 turns it off). Never throws. */
export async function updateNotice(current: string, f: typeof fetch = fetch, now = Date.now()): Promise<string | null> {
  if (process.env['ZER0_NO_UPDATE_CHECK']) return null;
  const last = loadState().updateCheckedAt ?? 0;
  if (now - last < 24 * 3600_000) return null;
  try {
    const latest = await latestVersion(f);
    saveState({ updateCheckedAt: now });
    return isNewer(latest, current) ? `zer0 ${latest} is available (you have ${current}). Run: zer0 update` : null;
  } catch {
    return null; // offline: try again next start
  }
}
