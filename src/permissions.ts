import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './config';

/**
 * Permission rules, like Claude Code's: `.zer0/settings.json` in the project (shared with the team)
 * and `settings.json` in zer0's settings folder (yours). A rule is a tool name, optionally with a
 * pattern for its main argument: "edit_file(src/**)", "run_command(npm test*)", "fetch_url(https://docs.*)".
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
const MAIN_ARG: Record<string, string> = { read_file: 'path', write_file: 'path', edit_file: 'path', list_files: 'path', search: 'pattern', run_command: 'command', fetch_url: 'url' };

/** Pattern with * as "anything" (also across / and spaces); ** works too. */
const toRegex = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*+/g, '.*')}$`, 'i');

function matches(rule: string, tool: string, args: Record<string, unknown>): boolean {
  const m = /^([\w-]+)(?:\((.*)\))?$/.exec(rule.trim());
  if (!m || m[1] !== tool) return false;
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
