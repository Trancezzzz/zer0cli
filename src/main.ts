import { createInterface } from 'node:readline/promises';
import { parseArgs } from './args';
import { listAllModels, type Part } from './api';
import { withAttachments } from './attach';
import { projectInstructions, runTurn, systemPrompt, type AgentIO, type Approval, type Session } from './agent';
import { configDir, loadProviders, loadState, PRESETS, route, type Provider } from './config';
import { serveLocalWorker } from './local-worker';
import { findSession, listSessions } from './sessions';
import { connectMcp } from './mcp';
import { runMcpCommand } from './mcp-cli';
import { update } from './update';
import { installVscodeExtension } from './ide';
import { fileURLToPath } from 'node:url';
import { loadAgents, loadPlugins, loadSkills, pluginCommandDirs, skillTool } from './extensions';
import { loadCommands, runCustom } from './commands';
import { loadRules, saveRule, suggestRule } from './permissions';
import { loadHooks } from './hooks';
import { createTools } from './tools';

/** Stamped in by build.mjs from package.json. */
declare const ZER0_VERSION: string;
const version = typeof ZER0_VERSION === 'string' ? ZER0_VERSION : 'dev';

const color = process.stdout.isTTY && !process.env['NO_COLOR'];
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = paint('2');
const cyan = paint('36');
const red = paint('31');
const bold = paint('1');

const HELP = `${bold('zer0')} ${version}: an AI coding agent in your terminal.

Usage:
  zer0                          open the full-screen app in this folder
  zer0 "fix the failing test"   do one task and print the result
  git diff | zer0 "write a commit message"
  zer0 -m anthropic/claude-sonnet-5-5 …   pick a model (see --models)
  zer0 mcp …                    manage MCP servers (zer0 mcp help)
  zer0 update                   install the latest zer0
  zer0 vscode                   install the VS Code companion (zer0 sees your open file and selection)

Options:
  -m, --model <id>   model to use (provider/model)
  -y, --yes          don't ask before editing files or running commands
      --dangerously-skip-permissions
                     same as --yes, for every tool (MCP too), with a warning. Rules
                     that block an action still apply. Only use it somewhere disposable.
  -C, --cwd <dir>    work in another folder
      --models       list models from every connected provider
      --status       show connected providers
  -c, --continue     continue the last session in this folder
  -r, --resume [id]  pick a session to resume, or resume one by id or title words
      --inline       print into the terminal like Claude Code (scrollback stays after quitting)
      --fullscreen   fill the window like opencode (the default; change it with /fullscreen)
  -v, --version      print the version
  -h, --help         show this help

Providers: connect one in the app (/connect), or set a key in the environment:
${PRESETS.filter((p) => p.env.length).map((p) => `  ${p.env[0]!.padEnd(20)} ${p.name}`).join('\n')}
Ollama and LM Studio on this computer are used automatically when running. zer0bot's
Local API server works too, and ZER0_BASE_URL (+ ZER0_API_KEY) points at any OpenAI-compatible server.

In the app: tab switches Build / Plan, @ attaches a file, ! runs a shell command, ctrl+p opens
commands, ctrl+x then m / c / l / n / u picks a model, connects a provider, opens sessions, starts a
new one or undoes the last change. Esc interrupts; ctrl+c twice quits.`;


const CONNECT_HELP = [
  "zer0 isn't connected to any AI provider yet. Either:",
  '  • run zer0 and connect one with /connect (paste an API key), or',
  '  • set a key such as ANTHROPIC_API_KEY or OPENAI_API_KEY, or',
  '  • start Ollama or LM Studio on this computer.',
].join('\n');

/** The model to use: -m, then ZER0_MODEL, then the last one used, then the first one available. */
async function pickModel(providers: Provider[], wanted?: string): Promise<string | null> {
  const chosen = wanted ?? process.env['ZER0_MODEL'] ?? loadState().model;
  if (chosen && route(providers, chosen)) return chosen;
  const { models } = await listAllModels(providers);
  return models[0] ?? null;
}

/** Plain output for one-shot and piped use (scripts, CI, `git diff | zer0 …`). */
async function runOnce(providers: Provider[], session: Session, cwd: string, task: string | Part[]) {
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  let lineStart = true;
  const write = (t: string) => {
    process.stdout.write(t);
    if (t) lineStart = t.endsWith('\n');
  };
  const io: AgentIO = {
    text: write,
    reasoning: (t) => write(dim(t)),
    notice: (s) => process.stderr.write(`${s}\n`),
    toolStart: (_n, d) => write(`${lineStart ? '' : '\n'}${cyan('●')} ${d}`),
    toolEnd: (_n, r) => write(`${r.isError ? red(` ✗ ${r.content.split('\n')[0]!.slice(0, 160)}`) : dim(r.summary ? `  ${r.summary}` : '')}\n`),
    async approve(name, d, args): Promise<Approval> {
      if (!rl) return 'no'; // piped and no --yes: never change anything unasked
      const rule = suggestRule(name, args);
      const a = (await rl.question(`${lineStart ? '' : '\n'}${cyan('?')} ${d}\n  ${bold('Allow?')} [y]es / [a]lways this run / [p]roject: always allow ${rule} / [n]o, or type what to do instead › `)).trim();
      lineStart = true;
      const k = a.toLowerCase();
      if (k === '' || k === 'y' || k === 'yes') return 'yes';
      if (k === 'a' || k === 'always') return 'always';
      if (k === 'p' || k === 'project') {
        saveRule('allow', rule, 'project', cwd);
        session.rules = { allow: [...(session.rules?.allow ?? []), rule], deny: session.rules?.deny ?? [] };
        return 'yes';
      }
      return k === 'n' || k === 'no' ? 'no' : { no: a };
    },
  };
  const ctrl = new AbortController();
  process.on('SIGINT', () => (ctrl.signal.aborted ? process.exit(130) : ctrl.abort()));
  try {
    const mcp = await connectMcp(cwd);
    for (const s of mcp.status) if (s.state === 'failed') console.error(dim(`MCP ${s.name} failed: ${s.error}`));
    try {
      const skill = skillTool(loadSkills(cwd));
      await runTurn(providers, session, [...createTools(cwd), ...(skill ? [skill] : []), ...mcp.tools], task, io, ctrl.signal);
    } finally {
      await mcp.close();
    }
  } catch (err) {
    if (!ctrl.signal.aborted) {
      console.error(red(`${lineStart ? '' : '\n'}Error: ${(err as Error).message}`));
      process.exitCode = 1;
    }
  } finally {
    if (!lineStart) process.stdout.write('\n');
    rl?.close();
  }
}

/**
 * Text piped in (`git diff | zer0 "…"`). With a task given, stdin may be an empty pipe that never
 * closes (IDEs, CI, some shells): if nothing arrives within `firstMs`, carry on without it.
 */
function readPiped(firstMs: number): Promise<string> {
  return new Promise((resolve) => {
    let s = '';
    const done = () => {
      clearTimeout(timer);
      process.stdin.pause();
      resolve(s);
    };
    const timer = Number.isFinite(firstMs) ? setTimeout(() => !s && done(), firstMs) : undefined;
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', done);
  });
}

async function main() {
  // The background helper that runs downloaded models (started by zer0 itself on zer0bot's runtime).
  if (process.argv.includes('--local-worker')) return serveLocalWorker();
  if (process.argv[2] === 'vscode') return void (process.exitCode = await installVscodeExtension());
  if (process.argv[2] === 'update' || process.argv[2] === 'upgrade') {
    try {
      await update({ current: version, running: fileURLToPath(import.meta.url) });
    } catch (err) {
      console.error(red(err instanceof Error ? err.message : String(err)));
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'mcp') return void (process.exitCode = await runMcpCommand(process.argv.slice(3), process.cwd()));
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return void console.log(HELP);
  if (args.version) return void console.log(version);
  const providers = loadProviders();
  if (args.status) {
    const remote = providers.filter((p) => p.source !== 'local');
    console.log(remote.length ? remote.map((p) => `${p.id.padEnd(12)} ${p.name} (${p.source === 'env' ? 'environment key' : p.source === 'saved' ? 'saved key' : p.source})`).join('\n') : CONNECT_HELP);
    return void console.log(dim(`Local servers checked when running: Ollama, LM Studio. Settings: ${configDir()}`));
  }
  if (args.models) {
    const { models, errors } = await listAllModels(providers);
    for (const m of models) console.log(m);
    for (const e of errors) console.error(red(`${e.provider.name}: ${e.message}`));
    if (!models.length && !errors.length) console.error(CONNECT_HELP);
    return;
  }

  // -c: pick up where the last session in this folder left off (its model too, unless -m says otherwise).
  // -r <id or words>: that session. -r alone: the app opens a session picker.
  let last = args.continue ? listSessions(args.cwd)[0] : undefined;
  if (args.continue && !last) console.error(dim('No earlier session in this folder; starting a new one.'));
  if (typeof args.resume === 'string') {
    last = findSession(args.resume, args.cwd);
    if (!last) {
      console.error(red(`No session matches "${args.resume}".`) + dim(' Run zer0 -r to pick one.'));
      process.exitCode = 1;
      return;
    }
    if (last.cwd !== args.cwd) {
      console.error(red(`That session belongs to ${last.cwd}.`) + dim(` Resume it there: zer0 -C "${last.cwd}" -r ${last.id.slice(0, 8)}`));
      process.exitCode = 1;
      return;
    }
  }
  if (args.dangerous) console.error(red(bold('⚠ Permissions skipped: zer0 will edit files and run commands without asking.')));
  const model = await pickModel(providers, args.model ?? last?.model);
  const piped = !process.stdin.isTTY ? (await readPiped(args.prompt ? 300 : Infinity)).trim() : '';
  if (args.prompt || piped || !process.stdout.isTTY) {
    if (!args.prompt && !piped) return void console.error('Nothing to do: pass a task, e.g. zer0 "add a README".');
    if (args.resume === true) return void console.error('-r on its own opens a picker in the app. To resume in a one-off task, give the session: zer0 -r <id> "…"');
    if (!model) {
      console.error(red(CONNECT_HELP));
      process.exitCode = 1;
      return;
    }
    const session: Session = { messages: last?.messages ?? [{ role: 'system', content: systemPrompt(args.cwd) }], model, trusted: new Set(), autoApprove: args.yes, usage: { input: 0, output: 0 }, rules: loadRules(args.cwd), hooks: { ...loadHooks(), cwd: args.cwd }, cwd: args.cwd, agents: loadAgents(args.cwd) };
    // zer0 "/name args" runs one of your commands (.zer0/commands, plugins…).
    const prompt = args.prompt.startsWith('/') ? (runCustom(loadCommands(args.cwd, undefined, pluginCommandDirs(loadPlugins())), args.prompt) ?? args.prompt) : args.prompt;
    return runOnce(providers, session, args.cwd, withAttachments([prompt, piped].filter(Boolean).join('\n\n'), args.cwd));
  }

  // The app works with no model yet: it opens the connect / model dialog first.
  if (!process.stdin.isTTY) {
    console.error(red("zer0's interactive app needs keyboard input, which this runtime doesn't have."));
    console.error('Install Node.js (https://nodejs.org) and run zer0 again. One-off tasks work without it: zer0 "explain this project"');
    process.exitCode = 1;
    return;
  }
  const { startTui } = await import('./tui');
  await startTui({ providers, tools: createTools(args.cwd), cwd: args.cwd, version, model, autoApprove: args.yes, project: projectInstructions(args.cwd)?.file ?? null, resume: last, pickSession: args.resume === true, dangerous: args.dangerous, fullscreen: args.screen ? args.screen === 'full' : loadState().fullscreen !== false });
}

void main();
