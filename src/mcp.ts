import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { configDir, loadState, setDisabled } from './config';
import { loadPlugins, pluginMcpFiles } from './extensions';
import type { Tool } from './tools';

/**
 * MCP servers give zer0 more tools (GitHub, databases, browsers…). Configured like Claude Code:
 * `.mcp.json` in the project ({"mcpServers": {...}}), `mcpServers` in `.zer0/settings.json`, zer0's own
 * settings.json, or an enabled plugin. A server is a program to start (command, args, env) or a URL
 * (Streamable HTTP). Servers can be switched off ("disabled": true, or /mcp) without removing them.
 */
export interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface McpEntry {
  name: string;
  server: McpServer;
  /** Where it's configured: "project", "yours" or "plugin <name>". */
  source: string;
}

const readServers = (file: string): Record<string, McpServer> => {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, McpServer> }).mcpServers ?? {};
  } catch {
    return {};
  }
};

/** Every configured server with its source. Later places win: plugins < yours < the project. */
export function loadMcpServers(cwd: string, dir = configDir()): McpEntry[] {
  const all = new Map<string, McpEntry>();
  const add = (file: string, source: string) => {
    for (const [name, server] of Object.entries(readServers(file))) all.set(name, { name, server, source });
  };
  for (const p of pluginMcpFiles(loadPlugins(dir))) add(p.file, p.source);
  add(join(dir, 'settings.json'), 'yours');
  add(join(cwd, '.zer0', 'settings.json'), 'project');
  add(join(cwd, '.mcp.json'), 'project');
  return [...all.values()];
}

/** Project servers win over personal ones with the same name. */
export function loadMcpConfig(cwd: string, dir = configDir()): Record<string, McpServer> {
  return Object.fromEntries(loadMcpServers(cwd, dir).map((e) => [e.name, e.server]));
}

/** Adds or replaces a server in your settings.json, or in the project's .mcp.json. */
export function saveMcpServer(name: string, server: McpServer | null, scope: 'user' | 'project', cwd: string, dir = configDir()) {
  const file = scope === 'project' ? join(cwd, '.mcp.json') : join(dir, 'settings.json');
  let data: { mcpServers?: Record<string, McpServer> } & Record<string, unknown> = {};
  try {
    data = JSON.parse(readFileSync(file, 'utf8')) as typeof data;
  } catch {
    /* new file */
  }
  const servers = { ...(data.mcpServers ?? {}) };
  if (server) servers[name] = server;
  else if (name in servers) delete servers[name];
  else return false;
  if (scope === 'user') mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...data, mcpServers: servers }, null, 2)}\n`);
  return true;
}

/** Tool names every provider accepts: mcp__server__tool, letters/digits/_/- only, 64 max. */
export const mcpToolName = (server: string, tool: string) => `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

export type McpState = 'connected' | 'connecting' | 'failed' | 'disabled';
export interface McpStatus {
  name: string;
  source: string;
  transport: 'stdio' | 'http';
  state: McpState;
  /** Tool names as the server calls them. */
  tools: string[];
  error?: string;
}

const CONNECT_TIMEOUT_MS = 20_000;

/**
 * Live MCP connections: connect, disconnect, reconnect and switch servers on or off one at a time.
 * Switched-off names are remembered in zer0's state (all projects), like Claude Code's /mcp.
 */
export function createMcp(cwd: string, opts: { dir?: string; entries?: McpEntry[]; onChange?: () => void } = {}) {
  const dir = opts.dir ?? configDir();
  const entries = opts.entries ?? loadMcpServers(cwd, dir);
  const off = () => new Set(loadState(dir).mcpDisabled ?? []);
  const conns = new Map<string, { client: Client; tools: Tool[] }>();
  const status = new Map<string, McpStatus>();
  const changed = () => opts.onChange?.();
  const isOn = (e: McpEntry) => !e.server.disabled && !off().has(e.name);
  for (const e of entries) status.set(e.name, { name: e.name, source: e.source, transport: e.server.url ? 'http' : 'stdio', state: isOn(e) ? 'connecting' : 'disabled', tools: [] });

  async function connect(name: string): Promise<void> {
    const e = entries.find((x) => x.name === name);
    if (!e) return;
    await disconnect(name, false);
    const st = status.get(name)!;
    Object.assign(st, { state: 'connecting', error: undefined, tools: [] });
    changed();
    try {
      const [{ Client: McpClient }, { StdioClientTransport }, { StreamableHTTPClientTransport }] = await Promise.all([
        import('@modelcontextprotocol/sdk/client/index.js'),
        import('@modelcontextprotocol/sdk/client/stdio.js'),
        import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
      ]);
      const s = e.server;
      const transport = s.url
        ? new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: s.headers ?? {} } })
        : new StdioClientTransport({ command: s.command ?? '', args: s.args ?? [], env: { ...(process.env as Record<string, string>), ...s.env }, cwd, stderr: 'ignore' });
      const client = new McpClient({ name: 'zer0', version: '1' });
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([client.connect(transport), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timed out connecting')), CONNECT_TIMEOUT_MS)))]);
      } finally {
        clearTimeout(timer);
      }
      const { tools } = await client.listTools();
      conns.set(name, { client, tools: tools.map((t) => toTool(name, t, client)) });
      Object.assign(st, { state: 'connected', tools: tools.map((t) => t.name) });
    } catch (err) {
      Object.assign(st, { state: 'failed', error: err instanceof Error ? err.message : String(err) });
    }
    changed();
  }

  async function disconnect(name: string, notify = true): Promise<void> {
    const c = conns.get(name);
    conns.delete(name);
    await c?.client.close().catch(() => {});
    if (notify) {
      const st = status.get(name);
      if (st) Object.assign(st, { state: 'disabled' as McpState, tools: [] });
      changed();
    }
  }

  return {
    /** Connects every server that's switched on (in parallel; a failing one doesn't stop the rest). */
    start: () => Promise.all(entries.filter(isOn).map((e) => connect(e.name))).then(() => {}),
    reconnect: connect,
    /** Switches a server on (and connects) or off (and disconnects); remembered across sessions. */
    async setEnabled(name: string, on: boolean) {
      setDisabled('mcpDisabled', name, !on, dir);
      if (on) await connect(name);
      else await disconnect(name);
    },
    tools: (): Tool[] => [...conns.values()].flatMap((c) => c.tools),
    list: (): McpStatus[] => [...status.values()].map((s) => ({ ...s, tools: [...s.tools] })),
    close: () => Promise.all([...conns.keys()].map((n) => disconnect(n, false))).then(() => {}),
  };
}
export type Mcp = ReturnType<typeof createMcp>;

/** One-shot use: connect everything switched on, then hand back the tools. */
export async function connectMcp(cwd: string, servers?: Record<string, McpServer>, dir?: string): Promise<{ tools: Tool[]; status: McpStatus[]; close: () => Promise<void> }> {
  const mcp = createMcp(cwd, { dir, entries: servers ? Object.entries(servers).map(([name, server]) => ({ name, server, source: 'project' })) : undefined });
  await mcp.start();
  return { tools: mcp.tools(), status: mcp.list(), close: mcp.close };
}

function toTool(server: string, t: { name: string; description?: string; inputSchema?: unknown }, client: Client): Tool {
  return {
    spec: {
      type: 'function',
      function: { name: mcpToolName(server, t.name), description: `[${server}] ${t.description ?? t.name}`.slice(0, 1024), parameters: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} } },
    },
    risk: () => 'change', // unknown side effects: ask, unless a permission rule allows it
    describe: (a) => `${server}: ${t.name}${Object.keys(a).length ? ` ${JSON.stringify(a).slice(0, 80)}` : ''}`,
    async run(args, signal) {
      const res = await client.callTool({ name: t.name, arguments: args }, undefined, { signal, timeout: 120_000 });
      const parts = (res.content as { type: string; text?: string; resource?: { text?: string; uri?: string } }[] | undefined) ?? [];
      const text = parts
        .map((p) => (p.type === 'text' ? p.text : p.type === 'resource' ? (p.resource?.text ?? p.resource?.uri) : `[${p.type} content]`))
        .filter(Boolean)
        .join('\n');
      const content = (text || JSON.stringify(res.structuredContent ?? {})).slice(0, 50_000);
      return { content, isError: !!res.isError, summary: content.split('\n')[0]?.slice(0, 100) };
    },
  };
}
