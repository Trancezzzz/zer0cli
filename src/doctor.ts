import { spawnSync } from 'node:child_process';
import { listModels } from './api';
import { projectInstructions } from './agent';
import { route, type Provider } from './config';
import { localModels } from './llama';
import { canRunLocal } from './local-worker';
import { shell } from './tools';
import { searchChain } from './web';
import { findIde, ideContext, ideStatus } from './ide';

export interface Check {
  label: string;
  ok: boolean | null; // null: not a problem, just information
  detail: string;
}

const has = (cmd: string, args: string[]) => {
  try {
    return spawnSync(cmd, args, { encoding: 'utf8', timeout: 4000, windowsHide: true }).status === 0;
  } catch {
    return false;
  }
};

/** /doctor: is zer0 set up to work here? Each check says what's wrong and what to do. */
export async function runDoctor(providers: Provider[], model: string, cwd: string, mcp: { name: string; state: string; error?: string }[]): Promise<Check[]> {
  const checks: Check[] = [];
  const node = Number(process.versions.node.split('.')[0]);
  checks.push({ label: 'Node.js', ok: node >= 20, detail: node >= 20 ? `v${process.versions.node}` : `v${process.versions.node}: zer0 needs 20 or newer (winget install OpenJS.NodeJS.LTS)` });

  const cloud = providers.filter((p) => p.source !== 'local' && p.kind !== 'gguf');
  checks.push({ label: 'Providers', ok: providers.length > 0, detail: providers.length ? providers.map((p) => p.name).join(', ') : 'none connected: /connect' });

  const target = model ? route(providers, model) : null;
  if (!model) checks.push({ label: 'Model', ok: false, detail: 'none chosen: /models' });
  else if (!target) checks.push({ label: 'Model', ok: false, detail: `${model}: its provider isn't connected (/connect or /models)` });
  else if (target.provider.kind === 'gguf') {
    const found = localModels().some((m) => m.id === target.model);
    checks.push({ label: 'Model', ok: found && canRunLocal(), detail: !found ? `${model} isn't downloaded anymore (/models)` : canRunLocal() ? `${model} (runs on this computer)` : `${model} needs zer0bot installed to run` });
  } else {
    try {
      const ids = await listModels(target.provider, AbortSignal.timeout(8000));
      const ok = ids.includes(target.model);
      checks.push({ label: 'Model', ok: ok || null, detail: ok ? `${model} answers` : `${target.provider.name} is reachable but doesn't list ${target.model} (it may still work)` });
    } catch (err) {
      checks.push({ label: 'Model', ok: false, detail: `${target.provider.name}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  const sh = shell();
  const ps = sh.name.includes('PowerShell');
  checks.push({ label: 'Shell', ok: ps ? null : true, detail: `${sh.name}${ps ? ' (Git Bash works better: winget install Git.Git)' : ''}` });
  const rg = has('rg', ['--version']);
  checks.push({ label: 'ripgrep', ok: rg || null, detail: rg ? 'installed: fast search' : 'not installed (optional, faster search): winget install BurntSushi.ripgrep.MSVC' });
  const git = has('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree']);
  checks.push({ label: 'Git', ok: null, detail: git ? 'this folder is a git repository' : 'not a git repository (/review and /commit need one)' });

  const chain = searchChain();
  const keyed = chain.find((c) => c.kind !== 'free' && !(c.kind === 'searxng' && c.label === 'zer0bot search'));
  let engine = false;
  try {
    engine = (await fetch('http://127.0.0.1:47719/', { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    /* not running */
  }
  checks.push({
    label: 'Web search',
    ok: keyed || engine ? true : null,
    detail: keyed ? `uses ${keyed.kind === 'searxng' ? keyed.label : keyed.kind}` : engine ? "uses zer0bot's search engine" : 'free fallback only (Wikipedia + DuckDuckGo answers); for full web results set BRAVE_API_KEY or TAVILY_API_KEY',
  });

  for (const s of mcp) checks.push({ label: `MCP ${s.name}`, ok: s.state === 'connected' ? true : s.state === 'disabled' ? null : false, detail: s.state === 'failed' ? `failed: ${s.error ?? ''}`.slice(0, 120) : s.state });
  const link = findIde(cwd);
  const editor = link ? await ideContext(link) : null;
  checks.push({
    label: 'VS Code',
    ok: editor ? true : null,
    detail: editor ? `connected (${ideStatus(editor)})` : link ? "found, but it isn't answering" : 'not connected: install the zer0 extension (zer0-vscode.vsix from the latest release) and open this folder',
  });
  const project = projectInstructions(cwd);
  checks.push({ label: 'Instructions', ok: null, detail: project ? `${project.file} (${Math.round(project.text.length / 100) / 10}k characters)` : 'none: /init writes a ZER0.md for this project' });
  if (!cloud.length && !providers.some((p) => p.kind === 'gguf')) checks.push({ label: 'Tip', ok: null, detail: 'No cloud provider: /connect, or start Ollama / LM Studio' });
  return checks;
}
