import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { configDir } from './config';

export interface CustomCommand {
  /** "/name", from the file name. */
  name: string;
  hint: string;
  body: string;
}

/**
 * Your own slash commands: each `name.md` file is a prompt run as `/name [arguments]`. Read from
 * `.zer0/commands` (the project), then `.claude/commands` (works with existing ones), then
 * `commands` in zer0's settings folder (just you), then enabled plugins; the first one with a name wins.
 * An optional front matter `description:` becomes the hint; `$ARGUMENTS` is replaced by what you
 * type after the command.
 */
export function loadCommands(cwd: string, dir = configDir(), pluginDirs: string[] = []): CustomCommand[] {
  const seen = new Map<string, CustomCommand>();
  for (const folder of [join(cwd, '.zer0', 'commands'), join(cwd, '.claude', 'commands'), join(dir, 'commands'), ...pluginDirs]) {
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder).filter((f) => f.endsWith('.md')).sort()) {
      const name = `/${basename(file, '.md').toLowerCase().replace(/\s+/g, '-')}`;
      if (seen.has(name)) continue;
      try {
        const raw = readFileSync(join(folder, file), 'utf8').replace(/\r\n/g, '\n');
        const fm = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
        const body = (fm ? raw.slice(fm[0].length) : raw).trim();
        const description = fm && /^description:\s*(.+)$/m.exec(fm[1]!)?.[1]?.trim().replace(/^["']|["']$/g, '');
        if (body) seen.set(name, { name, hint: description || body.split('\n')[0]!.slice(0, 60), body });
      } catch {
        /* unreadable file: skip it */
      }
    }
  }
  return [...seen.values()];
}

/** The prompt for a command run with `args`: fills $ARGUMENTS, or appends the arguments when there's no placeholder. */
export function expandCommand(c: CustomCommand, args: string): string {
  if (c.body.includes('$ARGUMENTS')) return c.body.replaceAll('$ARGUMENTS', args);
  return args ? `${c.body}\n\n${args}` : c.body;
}

/** If `text` is "/name args" for one of `commands`, the prompt to send; otherwise null. */
export function runCustom(commands: CustomCommand[], text: string): string | null {
  const m = /^(\/\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const c = m && commands.find((x) => x.name === m[1]!.toLowerCase());
  return c ? expandCommand(c, (m[2] ?? '').trim()) : null;
}
