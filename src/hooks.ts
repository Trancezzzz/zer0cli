import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { configDir } from './config';
import { runShell } from './tools';

/**
 * Hooks: your own shell commands zer0 runs at set moments, from `hooks` in zer0's settings.json:
 *   { "hooks": { "afterEdit": ["npx prettier --write $FILE"], "stop": ["…"] } }
 * afterEdit runs after zer0 edits or writes a file ($FILE is that file); if one fails, its output goes
 * back to the model so it can fix what the hook reported. stop runs when zer0 finishes a turn.
 * Only your own settings are read, never a project's: opening a cloned repo must not run its commands.
 */
export interface Hooks {
  afterEdit: string[];
  stop: string[];
}

export function loadHooks(dir = configDir()): Hooks {
  try {
    const h = (JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { hooks?: Partial<Record<keyof Hooks, unknown>> }).hooks ?? {};
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string' && c.trim() !== '') : []);
    return { afterEdit: list(h.afterEdit), stop: list(h.stop) };
  } catch {
    return { afterEdit: [], stop: [] };
  }
}

const HOOK_TIMEOUT_MS = 60_000;

/**
 * Runs hook commands in order. $FILE becomes the (quoted, project-relative) file. Returns what failed,
 * as text for the model or the screen, or '' when everything passed.
 */
export async function runHooks(commands: string[], cwd: string, signal: AbortSignal, file?: string): Promise<string> {
  const failures: string[] = [];
  for (const cmd of commands) {
    const rel = file ? (isAbsolute(file) ? relative(cwd, file) : file).replace(/\\/g, '/').replace(/"/g, '') : '';
    const command = cmd.replaceAll('$FILE', `"${rel}"`);
    const r = await runShell(command, cwd, signal, HOOK_TIMEOUT_MS);
    if (r.code !== 0) failures.push(`Hook \`${command}\` ${r.timedOut ? 'timed out' : `failed (exit ${r.code ?? 'killed'})`}:\n${r.output.trim().slice(-4000)}`);
  }
  return failures.join('\n\n');
}
