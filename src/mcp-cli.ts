import { configDir, setDisabled } from './config';
import { createMcp, loadMcpServers, saveMcpServer, type McpServer } from './mcp';

export const MCP_HELP = `Manage MCP servers (they give zer0 more tools):
  zer0 mcp list                                show servers, whether they connect, and their tools
  zer0 mcp add <name> <command> [args…]        a program to start, e.g. zer0 mcp add gh npx -y @org/gh-mcp
  zer0 mcp add <name> <https://…/mcp>          a remote server (Streamable HTTP)
      --project       save in this folder's .mcp.json (shared) instead of your settings
      -e KEY=value    environment variable for the program (repeatable)
      -H "Name: value" header for a remote server (repeatable)
  zer0 mcp remove <name> [--project]           delete it
  zer0 mcp disable <name> / enable <name>      switch it off or on without deleting it

Options come before the name; everything after the name is the server's own command line.
In the app, /mcp does the same and can reconnect servers.`;

type Out = { log: (s: string) => void; error: (s: string) => void };

/** `zer0 mcp …`. Returns the exit code. */
export async function runMcpCommand(argv: string[], cwd: string, out: Out = { log: console.log, error: console.error }, dir = configDir()): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === 'help' || sub === '-h' || sub === '--help') return out.log(MCP_HELP), 0;

  if (sub === 'list') {
    const entries = loadMcpServers(cwd, dir);
    if (!entries.length) return out.log('No MCP servers yet. Add one: zer0 mcp add <name> <command> [args…]'), 0;
    const mcp = createMcp(cwd, { dir, entries });
    await mcp.start();
    for (const s of mcp.list()) {
      const what = s.state === 'connected' ? `${s.tools.length} tools: ${s.tools.slice(0, 6).join(', ')}${s.tools.length > 6 ? ', …' : ''}` : s.state === 'failed' ? `failed: ${s.error}` : 'off';
      out.log(`${s.state === 'connected' ? '✓' : s.state === 'failed' ? '✗' : '○'} ${s.name.padEnd(16)} ${`(${s.source})`.padEnd(16)} ${what}`);
    }
    await mcp.close();
    return 0;
  }

  if (sub === 'add') {
    let project = false;
    const env: Record<string, string> = {};
    const headers: Record<string, string> = {};
    let i = 0;
    for (; i < rest.length; i++) {
      const x = rest[i]!;
      if (x === '--project') project = true;
      else if ((x === '-e' || x === '--env') && rest[i + 1]?.includes('=')) {
        const [k, ...v] = rest[++i]!.split('=');
        env[k!] = v.join('=');
      } else if ((x === '-H' || x === '--header') && rest[i + 1]?.includes(':')) {
        const [k, ...v] = rest[++i]!.split(':');
        headers[k!.trim()] = v.join(':').trim();
      } else if (x === '--') continue;
      else break;
    }
    const positional = rest.slice(i);
    if (positional[1] === '--') positional.splice(1, 1); // "zer0 mcp add name -- npx …" works too
    const [name, target, ...args] = positional;
    if (!name || !target || !/^[\w.-]+$/.test(name)) return out.error('Usage: zer0 mcp add <name> <command> [args…]  (name: letters, digits, - _ .)'), 1;
    const remote = /^https?:\/\//.test(target);
    const server: McpServer = remote
      ? { url: target, ...(Object.keys(headers).length && { headers }) }
      : { command: target, ...(args.length && { args }), ...(Object.keys(env).length && { env }) };
    saveMcpServer(name, server, project ? 'project' : 'user', cwd, dir);
    out.log(`Added ${name} to ${project ? '.mcp.json in this folder' : 'your settings'}. Check it with: zer0 mcp list`);
    return 0;
  }

  if (sub === 'remove' || sub === 'rm') {
    const name = rest.find((x) => !x.startsWith('-'));
    if (!name) return out.error('Usage: zer0 mcp remove <name> [--project]'), 1;
    const scopes: ('user' | 'project')[] = rest.includes('--project') ? ['project'] : ['user', 'project'];
    const where = scopes.find((s) => saveMcpServer(name, null, s, cwd, dir));
    if (!where) return out.error(`No server called ${name}${loadMcpServers(cwd, dir).some((e) => e.name === name) ? ' that can be removed here (it comes from a plugin; disable it instead)' : ''}.`), 1;
    setDisabled('mcpDisabled', name, false, dir);
    return out.log(`Removed ${name} from ${where === 'project' ? ".mcp.json in this folder" : 'your settings'}.`), 0;
  }

  if (sub === 'enable' || sub === 'disable') {
    const name = rest[0];
    if (!name) return out.error(`Usage: zer0 mcp ${sub} <name>`), 1;
    if (!loadMcpServers(cwd, dir).some((e) => e.name === name)) return out.error(`No server called ${name}. See zer0 mcp list.`), 1;
    setDisabled('mcpDisabled', name, sub === 'disable', dir);
    return out.log(`${name} is ${sub === 'disable' ? 'off' : 'on'}.`), 0;
  }

  out.error(`Unknown mcp command "${sub}".\n\n${MCP_HELP}`);
  return 1;
}
