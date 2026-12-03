import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, loadState } from './config';
import type { Tool } from './tools';

/** Front matter `key: value` lines (and the body after it) from a Markdown file. */
export function frontMatter(raw: string): { meta: Record<string, string>; body: string } {
  const text = raw.replace(/\r\n/g, '\n');
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const meta: Record<string, string> = {};
  for (const line of fm?.[1]?.split('\n') ?? []) {
    const m = /^([\w-]+):\s*(.*)$/.exec(line);
    if (m) meta[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: (fm ? text.slice(fm[0].length) : text).trim() };
}

const dirs = (folder: string) => {
  try {
    return readdirSync(folder).filter((n) => !n.startsWith('.') && statSync(join(folder, n)).isDirectory()).sort();
  } catch {
    return [];
  }
};

// --- Plugins -------------------------------------------------------------------------------------

/**
 * A plugin is a folder in zer0's settings `plugins/` folder that bundles any of `commands/*.md`,
 * `skills/<name>/SKILL.md` and `.mcp.json`, described by `plugin.json` or `.claude-plugin/plugin.json`
 * (the Claude Code layout, so existing plugins work). Hooks in plugins are not run.
 */
export interface Plugin {
  name: string;
  description: string;
  version?: string;
  path: string;
  enabled: boolean;
}

export function loadPlugins(dir = configDir()): Plugin[] {
  const off = new Set(loadState(dir).pluginsDisabled ?? []);
  const root = join(dir, 'plugins');
  return dirs(root).map((folder) => {
    const path = join(root, folder);
    let manifest: { name?: string; description?: string; version?: string } = {};
    for (const f of [join(path, 'plugin.json'), join(path, '.claude-plugin', 'plugin.json')]) {
      try {
        manifest = JSON.parse(readFileSync(f, 'utf8')) as typeof manifest;
        break;
      } catch {
        /* try the next place */
      }
    }
    const name = manifest.name || folder;
    return { name, description: manifest.description ?? '', version: manifest.version, path, enabled: !off.has(name) };
  });
}

// --- Skills --------------------------------------------------------------------------------------

/**
 * Skills: instructions the model loads only when a task needs them, so many can be installed without
 * filling the context. Each is `<name>/SKILL.md` (front matter `name` and `description`) in
 * `.zer0/skills` or `.claude/skills` (the project), `skills` in zer0's settings folder, or an enabled
 * plugin. The first one with a name wins.
 */
export interface Skill {
  name: string;
  description: string;
  path: string;
  source: string;
  enabled: boolean;
  body: string;
}

export function loadSkills(cwd: string, dir = configDir(), plugins = loadPlugins(dir)): Skill[] {
  const off = new Set(loadState(dir).skillsDisabled ?? []);
  const places: [string, string][] = [
    [join(cwd, '.zer0', 'skills'), 'project'],
    [join(cwd, '.claude', 'skills'), 'project'],
    [join(dir, 'skills'), 'yours'],
    ...plugins.filter((p) => p.enabled).map((p): [string, string] => [join(p.path, 'skills'), `plugin ${p.name}`]),
  ];
  const seen = new Map<string, Skill>();
  for (const [root, source] of places) {
    for (const folder of dirs(root)) {
      const file = join(root, folder, 'SKILL.md');
      if (!existsSync(file)) continue;
      try {
        const { meta, body } = frontMatter(readFileSync(file, 'utf8'));
        const name = (meta['name'] || folder).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
        if (!seen.has(name) && body) seen.set(name, { name, description: meta['description'] || body.split('\n')[0]!.slice(0, 120), path: join(root, folder), source, enabled: !off.has(name), body });
      } catch {
        /* unreadable: skip */
      }
    }
  }
  return [...seen.values()];
}

/** The `skill` tool: lists enabled skills in its description and returns one's full instructions. */
export function skillTool(skills: Skill[]): Tool | null {
  const on = skills.filter((s) => s.enabled);
  if (!on.length) return null;
  return {
    spec: {
      type: 'function',
      function: {
        name: 'skill',
        description: `Load a skill: detailed instructions for a kind of task. Use it before starting a task that matches one of these, then follow what it says.\n${on.map((s) => `- ${s.name}: ${s.description}`).join('\n')}`.slice(0, 4000),
        parameters: { type: 'object', properties: { name: { type: 'string', enum: on.map((s) => s.name) } }, required: ['name'] },
      },
    },
    risk: () => 'none', // reading your own instructions changes nothing
    describe: (a) => `skill ${String(a['name'])}`,
    async run(args) {
      const s = on.find((x) => x.name === String(args['name']));
      if (!s) return { content: `No skill named "${String(args['name'])}". Available: ${on.map((x) => x.name).join(', ')}`, isError: true };
      const files = (() => {
        try {
          return readdirSync(s.path).filter((f) => f !== 'SKILL.md');
        } catch {
          return [];
        }
      })();
      const extra = files.length ? `\n\nOther files in this skill's folder (${s.path}), read them if the instructions refer to them: ${files.join(', ')}` : '';
      return { content: `${s.body}${extra}`, summary: `loaded ${s.name}` };
    },
  };
}

/** Command folders from enabled plugins (for loadCommands). */
export const pluginCommandDirs = (plugins: Plugin[]) => plugins.filter((p) => p.enabled).map((p) => join(p.path, 'commands'));

/** MCP config files from enabled plugins, with the plugin's name as the source label. */
export const pluginMcpFiles = (plugins: Plugin[]) => plugins.filter((p) => p.enabled).map((p) => ({ file: join(p.path, '.mcp.json'), source: `plugin ${p.name}` }));

// --- Sub-agents ----------------------------------------------------------------------------------

/**
 * Custom sub-agents, like Claude Code's: `<name>.md` in `.zer0/agents` or `.claude/agents` (the
 * project), `agents` in zer0's settings folder, or an enabled plugin. Front matter: `name`,
 * `description` (when to use it), optional `tools` (comma-separated; default: read-only tools) and
 * `model` (a zer0 model id, or "inherit"). The body is the agent's instructions.
 */
export interface SubAgent {
  name: string;
  description: string;
  tools: string[] | null;
  model: string | null;
  prompt: string;
  source: string;
}

export function loadAgents(cwd: string, dir = configDir(), plugins = loadPlugins(dir)): SubAgent[] {
  const places: [string, string][] = [
    [join(cwd, '.zer0', 'agents'), 'project'],
    [join(cwd, '.claude', 'agents'), 'project'],
    [join(dir, 'agents'), 'yours'],
    ...plugins.filter((p) => p.enabled).map((p): [string, string] => [join(p.path, 'agents'), `plugin ${p.name}`]),
  ];
  const seen = new Map<string, SubAgent>();
  for (const [root, source] of places) {
    let files: string[];
    try {
      files = readdirSync(root).filter((f) => f.endsWith('.md')).sort();
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const { meta, body } = frontMatter(readFileSync(join(root, f), 'utf8'));
        const name = (meta['name'] || f.replace(/\.md$/, '')).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
        if (seen.has(name) || name === 'general' || !body) continue;
        const tools = meta['tools'] ? meta['tools'].split(/[\s,]+/).filter(Boolean) : null;
        const model = meta['model'] && meta['model'] !== 'inherit' ? meta['model'] : null;
        seen.set(name, { name, description: meta['description'] || body.split('\n')[0]!.slice(0, 120), tools, model, prompt: body, source });
      } catch {
        /* unreadable: skip */
      }
    }
  }
  return [...seen.values()];
}
