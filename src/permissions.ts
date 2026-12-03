import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from './config';

/**
 * Permission rules, like Claude Code's: `.zer0/settings.json` in the project (shared with the team)
 * and `settings.json` in zer0's settings folder (yours). A rule is a tool name, optionally with a
 * pattern for its main argument: "edit_file(src/**)", "run_command(npm test*)", "web_fetch(https://docs.*)".
 * deny always wins; allow skips the question.
 */
export interface Rules {
  allow: string[];
  deny: string[];
}

const read = (file: string): Partial<Rules> => {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { permissions?: Partial<Rules> }).permissions ?? {};
  } catch {
    return {};
  }
};

export function loadRules(cwd: string, dir = configDir()): Rules {
  const project = read(join(cwd, '.zer0', 'settings.json'));
  const user = read(join(dir, 'settings.json'));
  return { allow: [...(project.allow ?? []), ...(user.allow ?? [])], deny: [...(project.deny ?? []), ...(user.deny ?? [])] };
}

/** The argument a rule's pattern is matched against. */
const MAIN_ARG: Record<string, string> = { read_file: 'path', write_file: 'path', edit_file: 'path', multi_edit: 'path', list_files: 'path', search: 'pattern', run_command: 'command', web_fetch: 'url', web_search: 'query' };

/** Pattern with * as "anything" (also across / and spaces); ** works too. */
const toRegex = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*+/g, '.*')}$`, 'i');

/** Rules written for a tool's old name still apply. */
const RENAMED: Record<string, string> = { fetch_url: 'web_fetch' };

function matches(rule: string, tool: string, args: Record<string, unknown>): boolean {
  const m = /^([\w-]+)(?:\((.*)\))?$/.exec(rule.trim());
  if (!m || (RENAMED[m[1]!] ?? m[1]) !== tool) return false;
  if (m[2] === undefined) return true;
  const value = String(args[MAIN_ARG[tool] ?? ''] ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  return toRegex(m[2].replace(/\\/g, '/').trim()).test(value);
}

/** What the rules say about this call: deny, allow, or nothing (ask as usual). */
export function ruleFor(rules: Rules, tool: string, args: Record<string, unknown>): 'allow' | 'deny' | null {
  if (rules.deny.some((r) => matches(r, tool, args))) return 'deny';
  if (rules.allow.some((r) => matches(r, tool, args))) return 'allow';
  return null;
}

/**
 * A sensible "always allow" rule for a call the user just approved: the command's first two words
 * (`npm test*`), the file's folder (`src/**`), or the tool itself.
 */
export function suggestRule(tool: string, args: Record<string, unknown>): string {
  if (tool === 'run_command') {
    const words = String(args['command'] ?? '').trim().split(/\s+/).slice(0, 2).join(' ');
    return words ? `run_command(${words}*)` : tool;
  }
  if (tool === 'web_fetch') {
    const m = /^https?:\/\/([^/?#]+)/i.exec(String(args['url'] ?? ''));
    return m ? `web_fetch(https://${m[1]!.toLowerCase()}/*)` : tool; // that site, like Claude Code's per-domain rules
  }
  if (tool === 'edit_file' || tool === 'multi_edit' || tool === 'write_file') {
    const path = String(args['path'] ?? '').replace(/\\/g, '/');
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    return dir && !dir.startsWith('..') ? `${tool}(${dir}/**)` : `${tool}(${path || '*'})`;
  }
  return tool;
}

const settingsFile = (scope: 'project' | 'user', cwd: string, dir: string) => (scope === 'project' ? join(cwd, '.zer0', 'settings.json') : join(dir, 'settings.json'));

/** Adds (or with remove: true, deletes) a rule in the project's .zer0/settings.json or your settings.json. */
export function saveRule(kind: 'allow' | 'deny', rule: string, scope: 'project' | 'user', cwd: string, dir = configDir(), remove = false): boolean {
  const file = settingsFile(scope, cwd, dir);
  let data: { permissions?: Partial<Rules> } & Record<string, unknown> = {};
  try {
    data = JSON.parse(readFileSync(file, 'utf8')) as typeof data;
  } catch {
    /* new file */
  }
  const list = data.permissions?.[kind] ?? [];
  if (remove ? !list.includes(rule) : list.includes(rule)) return false;
  const next = remove ? list.filter((r) => r !== rule) : [...list, rule];
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...data, permissions: { ...data.permissions, [kind]: next } }, null, 2)}\n`);
  return true;
}

/** Every rule with where it lives, for /permissions. */
export function listRules(cwd: string, dir = configDir()): { kind: 'allow' | 'deny'; rule: string; scope: 'project' | 'user' }[] {
  return (['project', 'user'] as const).flatMap((scope) => {
    const r = read(settingsFile(scope, cwd, dir));
    return [...(r.deny ?? []).map((rule) => ({ kind: 'deny' as const, rule, scope })), ...(r.allow ?? []).map((rule) => ({ kind: 'allow' as const, rule, scope }))];
  });
}
