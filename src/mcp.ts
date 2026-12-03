import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { configDir } from './config';
import type { Tool } from './tools';

/**
 * MCP servers give zer0 more tools (GitHub, databases, browsers…). Configured like Claude Code:
 * `.mcp.json` in the project ({"mcpServers": {...}}), `mcpServers` in `.zer0/settings.json`, or in
 * zer0's own settings.json. A server is a program to start (command, args, env) or a URL (Streamable HTTP).
 */
export interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

const readServers = (file: string): Record<string, McpServer> => {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, McpServer> }).mcpServers ?? {};
  } catch {
    return {};
  }
};

/** Project servers win over personal ones with the same name. */
export function loadMcpConfig(cwd: string, dir = configDir()): Record<string, McpServer> {
  return { ...readServers(join(dir, 'settings.json')), ...readServers(join(cwd, '.zer0', 'settings.json')), ...readServers(join(cwd, '.mcp.json')) };
}

/** Tool names every provider accepts: mcp__server__tool, letters/digits/_/- only, 64 max. */
export const mcpToolName = (server: string, tool: string) => `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

export interface McpStatus {
  name: string;
  ok: boolean;
  tools: number;
  error?: string;
}

/** Connects every configured server (in parallel; a failing one doesn't stop the rest). */
export async function connectMcp(cwd: string, servers = loadMcpConfig(cwd)): Promise<{ tools: Tool[]; status: McpStatus[]; close: () => Promise<void> }> {
  const names = Object.keys(servers);
  if (!names.length) return { tools: [], status: [], close: async () => {} };
  const [{ Client: McpClient }, { StdioClientTransport }, { StreamableHTTPClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
  ]);
  const clients: Client[] = [];
  const results = await Promise.all(
    names.map(async (name): Promise<{ tools: Tool[]; status: McpStatus }> => {
      const s = servers[name]!;
      try {
        const transport = s.url
          ? new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: s.headers ?? {} } })
          : new StdioClientTransport({ command: s.command ?? '', args: s.args ?? [], env: { ...(process.env as Record<string, string>), ...s.env }, cwd, stderr: 'ignore' });
        const client = new McpClient({ name: 'zer0', version: '1' });
        await Promise.race([client.connect(transport), new Promise((_, reject) => setTimeout(() => reject(new Error('timed out connecting')), 20_000))]);
        clients.push(client);
        const { tools } = await client.listTools();
        return {
          status: { name, ok: true, tools: tools.length },
          tools: tools.map(
            (t): Tool => ({
              spec: {
                type: 'function',
                function: { name: mcpToolName(name, t.name), description: `[${name}] ${t.description ?? t.name}`.slice(0, 1024), parameters: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} } },
              },
              risk: () => 'change', // unknown side effects: ask, unless a permission rule allows it
              describe: (a) => `${name}: ${t.name}${Object.keys(a).length ? ` ${JSON.stringify(a).slice(0, 80)}` : ''}`,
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
            }),
          ),
        };
      } catch (err) {
        return { tools: [], status: { name, ok: false, tools: 0, error: err instanceof Error ? err.message : String(err) } };
      }
    }),
  );
  return {
    tools: results.flatMap((r) => r.tools),
    status: results.map((r) => r.status),
    close: async () => void (await Promise.all(clients.map((c) => c.close().catch(() => {})))),
  };
}
