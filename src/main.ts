import { createInterface, type Interface } from 'node:readline/promises';
import { resolve } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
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

const HELP = `${bold('zer0')} ${pkg.version}: a coding agent in your terminal, using any model connected in zer0bot.

Usage:
  zer0                      start an interactive session in this folder
  zer0 "fix the failing test"   do one task and exit
  zer0 -m openai/gpt-5 …    pick a model (see --models)

Options:
  -m, --model <id>   model to use (provider/model)
  -y, --yes          don't ask before editing files or running commands
  -C, --cwd <dir>    work in another folder
      --models       list available models
      --status       show where zer0 connects
  -v, --version      print the version
  -h, --help         show this help

In a session: /model <id>, /models, /clear, /status, /help, /exit. End a line with \\ to keep typing.
Ctrl+C stops the current step; press it again at the prompt to quit.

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
    ? 'Is zer0bot running with the Local API server on? (Settings → General → Local API server)'
    : 'Open zer0bot → Settings → General → turn on "Local API server", or set ZER0_BASE_URL.';

async function pickModel(conn: Connection, wanted?: string): Promise<string> {
  if (wanted) return wanted;
  if (conn.model) return conn.model;
  const ids = await listModels(conn, AbortSignal.timeout(10_000));
  const chat = ids.filter((id) => !/embed/i.test(id));
  if (!chat.length) throw new Error('No models are available. Connect a provider or download a local model in zer0bot.');
  return chat[0]!;
}

function makeIO(rl: Interface | null): AgentIO & { lineStart: boolean } {
  const io = {
    lineStart: true,
    text(t: string) {
      process.stdout.write(t);
      if (t) io.lineStart = t.endsWith('\n');
    },
    reasoning(t: string) {
      process.stdout.write(dim(t));
      if (t) io.lineStart = t.endsWith('\n');
    },
    toolStart(_name: string, description: string) {
      if (!io.lineStart) process.stdout.write('\n');
      process.stdout.write(`${cyan('●')} ${description}`);
      io.lineStart = false;
    },
    toolEnd(_name: string, r: { isError?: boolean; summary?: string; content: string }) {
      const note = r.isError ? red(` ✗ ${r.content.split('\n')[0]!.slice(0, 160)}`) : dim(r.summary ? `  ${r.summary}` : '');
      process.stdout.write(`${note}\n`);
      io.lineStart = true;
    },
    async approve(_name: string, description: string): Promise<Approval> {
      if (!rl) return 'no'; // not interactive and no --yes: never change anything unasked
      if (!io.lineStart) process.stdout.write('\n');
      io.lineStart = true;
      const answer = (await rl.question(`${cyan('?')} ${description}\n  ${bold('Allow?')} [y]es / [a]lways / [n]o › `)).trim().toLowerCase();
      return answer.startsWith('a') ? 'always' : answer.startsWith('y') || answer === '' ? 'yes' : 'no';
    },
  };
  return io;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return void console.log(HELP);
  if (args.version) return void console.log(pkg.version);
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
    console.error(red(`Couldn't reach ${conn.baseUrl}: ${(err as Error).message}`), `\n${setupHint(conn)}`);
    process.exitCode = 1;
    return;
  }
  const tools = createTools(args.cwd);
  const session: Session = { messages: [{ role: 'system', content: systemPrompt(args.cwd) }], model, trusted: new Set(), autoApprove: args.yes, usage: { input: 0, output: 0 } };
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout, terminal: true }) : null;
  const io = makeIO(rl);

  let current: AbortController | null = null;
  const ask = async (input: string) => {
    current = new AbortController();
    try {
      await runTurn(conn, session, tools, input, io, current.signal);
    } catch (err) {
      if (!current.signal.aborted) {
        if (!io.lineStart) process.stdout.write('\n');
        console.error(red(`Error: ${(err as Error).message}`));
        process.exitCode = 1;
      }
    } finally {
      if (current.signal.aborted) process.stdout.write(dim('\n(stopped)'));
      if (!io.lineStart || current.signal.aborted) process.stdout.write('\n');
      io.lineStart = true;
      current = null;
    }
  };

  // One-shot: `zer0 "task"` (or piped input) runs the task and exits.
  const piped = !process.stdin.isTTY ? (await new Promise<string>((r) => { let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => r(s)); })).trim() : '';
  if (args.prompt || piped) {
    process.on('SIGINT', () => (current ? current.abort() : process.exit(130)));
    await ask([args.prompt, piped].filter(Boolean).join('\n\n'));
    rl?.close();
    return;
  }
  if (!rl) return void console.error('Nothing to do: pass a task, e.g. zer0 "add a README".');

  const project = projectInstructions(args.cwd);
  console.log(`${bold(`zer${cyan('0')}`)} ${dim(pkg.version)}  ${dim(`model ${model} · ${args.cwd}${project ? ` · ${project.file}` : ''}`)}`);
  console.log(dim(`Ask for anything in this project. /help for commands${args.yes ? ' · auto-approve is on' : ''}.\n`));

  let lastInterrupt = 0;
  rl.on('SIGINT', () => {
    if (current) return current.abort();
    if (Date.now() - lastInterrupt < 1500) process.exit(0);
    lastInterrupt = Date.now();
    process.stdout.write(dim('\n(press Ctrl+C again to quit)\n'));
    rl.prompt();
  });

  for (;;) {
    let line: string;
    try {
      line = await rl.question(`${cyan('›')} `);
      while (line.endsWith('\\')) line = `${line.slice(0, -1)}\n${await rl.question('  ')}`;
    } catch {
      break; // input closed
    }
    const input = line.trim();
    if (!input) continue;
    if (input.startsWith('/')) {
      const [cmd, ...rest] = input.slice(1).split(/\s+/);
      if (cmd === 'exit' || cmd === 'quit') break;
      else if (cmd === 'help') console.log(HELP);
      else if (cmd === 'clear') {
        session.messages = session.messages.slice(0, 1);
        console.log(dim('Started a fresh conversation.'));
      } else if (cmd === 'model') {
        if (rest[0]) session.model = rest[0];
        console.log(dim(`Model: ${session.model}`));
      } else if (cmd === 'models') {
        try {
          console.log((await listModels(conn, AbortSignal.timeout(10_000))).join('\n'));
        } catch (err) {
          console.error(red((err as Error).message));
        }
      } else if (cmd === 'status') console.log(dim(`${conn.baseUrl} (${conn.source}) · model ${session.model} · ${session.usage.input} in / ${session.usage.output} out tokens · trusted: ${[...session.trusted].join(', ') || 'none'}`));
      else console.log(dim(`Unknown command /${cmd}. Try /help.`));
      continue;
    }
    await ask(input);
  }
  rl.close();
}

void main();
