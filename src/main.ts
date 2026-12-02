import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
/** Stamped in by build.mjs from package.json. */
declare const ZER0_VERSION: string;
const version = typeof ZER0_VERSION === 'string' ? ZER0_VERSION : 'dev';
import { listModels } from './api';
import { projectInstructions, runTurn, systemPrompt, type AgentIO, type Approval, type Session } from './agent';
import { findConnection, type Connection } from './config';
import { createTools } from './tools';

const color = process.stdout.isTTY && !process.env['NO_COLOR'];
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = paint('2');
const cyan = paint('36');
const red = paint('31');
const bold = paint('1');

const HELP = `${bold('zer0')} ${version}: a coding agent in your terminal, using any model connected in zer0bot.

Usage:
  zer0                          open the full-screen app in this folder
  zer0 "fix the failing test"   do one task and print the result
  git diff | zer0 "write a commit message"
  zer0 -m openai/gpt-5 …        pick a model (see --models)

Options:
  -m, --model <id>   model to use (provider/model)
  -y, --yes          don't ask before editing files or running commands
  -C, --cwd <dir>    work in another folder
      --models       list available models
      --status       show where zer0 connects
  -v, --version      print the version
  -h, --help         show this help

In the app: tab switches Build / Plan, @ attaches a file, ! runs a shell command, ctrl+p opens
commands, ctrl+x then m / l / n / u picks a model, opens sessions, starts a new one or undoes the
last change. Esc interrupts; ctrl+c twice quits.

Connection: zer0bot's Local API server (Settings → General → Local API server), or set
ZER0_BASE_URL (+ ZER0_API_KEY, ZER0_MODEL) for any OpenAI-compatible server.`;

interface Args {
  model?: string;
  yes: boolean;
  cwd: string;
  prompt: string;
  models: boolean;
  status: boolean;
  help: boolean;
  version: boolean;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { yes: false, cwd: process.cwd(), prompt: '', models: false, status: false, help: false, version: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    if (x === '-m' || x === '--model') a.model = argv[++i];
    else if (x === '-y' || x === '--yes') a.yes = true;
    else if (x === '-C' || x === '--cwd') a.cwd = resolve(argv[++i] ?? '.');
    else if (x === '--models') a.models = true;
    else if (x === '--status') a.status = true;
    else if (x === '-h' || x === '--help') a.help = true;
    else if (x === '-v' || x === '--version') a.version = true;
    else rest.push(x);
  }
  a.prompt = rest.join(' ').trim();
  return a;
}

const setupHint = (conn: Connection) =>
  conn.source === 'zer0bot'
    ? 'Is zer0bot running? zer0 reaches your models through it: open zer0bot, then try again.'
    : [
        'zer0 uses the models connected in zer0bot. To connect it:',
        '  1. Open zer0bot → Settings → General → Local API server',
        '  2. Turn on "Run the local API server"',
        '  3. Run zer0 again',
        '(Or set ZER0_BASE_URL to any OpenAI-compatible server.)',
      ].join('\n');

/** Ollama is only a fallback; when it isn't there either, say what's missing, not its URL. */
const unreachable = (conn: Connection, err: unknown) =>
  conn.source === 'Ollama' ? "zer0 isn't connected to zer0bot yet." : `Couldn't reach ${conn.baseUrl}: ${(err as Error).message}`;

async function pickModel(conn: Connection, wanted?: string): Promise<string> {
  if (wanted) return wanted;
  if (conn.model) return conn.model;
  const ids = await listModels(conn, AbortSignal.timeout(10_000));
  const chat = ids.filter((id) => !/embed/i.test(id));
  if (!chat.length) throw new Error('No models are available. Connect a provider or download a local model in zer0bot.');
  return chat[0]!;
}

/** Plain output for one-shot and piped use (scripts, CI, `git diff | zer0 …`). */
async function runOnce(conn: Connection, session: Session, cwd: string, task: string) {
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  let lineStart = true;
  const write = (t: string) => {
    process.stdout.write(t);
    if (t) lineStart = t.endsWith('\n');
  };
  const io: AgentIO = {
    text: write,
    reasoning: (t) => write(dim(t)),
    toolStart: (_n, d) => write(`${lineStart ? '' : '\n'}${cyan('●')} ${d}`),
    toolEnd: (_n, r) => write(`${r.isError ? red(` ✗ ${r.content.split('\n')[0]!.slice(0, 160)}`) : dim(r.summary ? `  ${r.summary}` : '')}\n`),
    async approve(_n, d): Promise<Approval> {
      if (!rl) return 'no'; // piped and no --yes: never change anything unasked
      const a = (await rl.question(`${lineStart ? '' : '\n'}${cyan('?')} ${d}\n  ${bold('Allow?')} [y]es / [a]lways / [n]o › `)).trim().toLowerCase();
      lineStart = true;
      return a.startsWith('a') ? 'always' : a.startsWith('y') || a === '' ? 'yes' : 'no';
    },
  };
  const ctrl = new AbortController();
  process.on('SIGINT', () => (ctrl.signal.aborted ? process.exit(130) : ctrl.abort()));
  try {
    await runTurn(conn, session, createTools(cwd), task, io, ctrl.signal);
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return void console.log(HELP);
  if (args.version) return void console.log(version);
  const conn = findConnection();
  if (args.status) return void console.log(`Connects to ${conn.baseUrl} (${conn.source})${conn.model ? `, default model ${conn.model}` : ''}.`);
  if (args.models) {
    try {
      for (const id of await listModels(conn, AbortSignal.timeout(10_000))) console.log(id);
    } catch (err) {
      console.error(red(`Couldn't list models from ${conn.baseUrl}: ${(err as Error).message}`), `\n${setupHint(conn)}`);
      process.exitCode = 1;
    }
    return;
  }

  let model: string;
  try {
    model = await pickModel(conn, args.model);
  } catch (err) {
    console.error(red(unreachable(conn, err)), `\n${setupHint(conn)}`);
    process.exitCode = 1;
    return;
  }

  const piped = !process.stdin.isTTY
    ? (await new Promise<string>((r) => {
        let s = '';
        process.stdin.on('data', (d) => (s += d));
        process.stdin.on('end', () => r(s));
      })).trim()
    : '';
  if (args.prompt || piped || !process.stdout.isTTY) {
    if (!args.prompt && !piped) return void console.error('Nothing to do: pass a task, e.g. zer0 "add a README".');
    const session: Session = { messages: [{ role: 'system', content: systemPrompt(args.cwd) }], model, trusted: new Set(), autoApprove: args.yes, usage: { input: 0, output: 0 } };
    return runOnce(conn, session, args.cwd, [args.prompt, piped].filter(Boolean).join('\n\n'));
  }

  const { startTui } = await import('./tui');
  await startTui({ conn, tools: createTools(args.cwd), cwd: args.cwd, version: version, model, autoApprove: args.yes, project: projectInstructions(args.cwd)?.file ?? null });
}

void main();
