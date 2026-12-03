import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Message, ToolSpec, Turn } from './api';
import { llamaPackageDir, localChat } from './llama';

/**
 * Local models need zer0bot's runtime (the model engine's helpers live in its app.asar), but that
 * runtime is a windowed app with no console keyboard, so the interactive app can't run on it.
 * Instead zer0 (on Node) starts a background helper on zer0bot's runtime and talks to it over a
 * pipe, one JSON message per line. The helper keeps the model loaded between messages.
 */

type Out = { id: number } & ({ type: 'text' | 'reasoning' | 'status'; t: string } | { type: 'done'; turn: Turn } | { type: 'error'; message: string });
type In = { id: number; type: 'chat'; model: string; messages: Message[]; tools?: ToolSpec[] } | { id: number; type: 'abort' };

/** zer0bot's executable (its runtime can run the model engine). */
export function zer0botExe(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  const candidates = [
    env['ZER0BOT_EXE'],
    platform === 'win32' && env['LOCALAPPDATA'] ? join(env['LOCALAPPDATA'], 'Programs', 'zer0bot', 'zer0bot.exe') : null,
    platform === 'darwin' ? '/Applications/zer0bot.app/Contents/MacOS/zer0bot' : null,
    platform === 'linux' ? '/opt/zer0bot/zer0bot' : null,
  ];
  return candidates.find((p): p is string => !!p && existsSync(p)) ?? null;
}

/** Can this zer0 run downloaded models: in-process (already on zer0bot's runtime) or through the helper? */
export const canRunLocal = () => !!llamaPackageDir() || !!zer0botExe();

let worker: { child: ChildProcessWithoutNullStreams; handlers: Map<number, (m: Out) => void> } | null = null;
let nextId = 1;

function startWorker() {
  const exe = zer0botExe();
  if (!exe) throw new Error('Running downloaded models needs zer0bot installed (it provides the model engine). Or use Ollama / LM Studio.');
  const child = spawn(exe, [fileURLToPath(import.meta.url), '--local-worker'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true });
  const handlers = new Map<number, (m: Out) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const m = JSON.parse(line) as Out;
      handlers.get(m.id)?.(m);
    } catch {
      /* not one of ours (a library printing to stdout) */
    }
  });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
  const killOnQuit = () => child.kill();
  process.on('exit', killOnQuit);
  child.on('exit', (code) => {
    for (const [id, h] of handlers) h({ id, type: 'error', message: `The local model helper stopped (exit ${code}). ${stderr.trim().split('\n').at(-1) ?? ''}`.trim() });
    worker = null;
    process.off('exit', killOnQuit); // a restarted helper adds its own
  });
  worker = { child, handlers };
  hold(false);
  return worker;
}

/** The helper keeps zer0 running only while it is answering; idle, it must not stop zer0 from exiting. */
function hold(busy: boolean) {
  if (!worker) return;
  const { child } = worker;
  const handles = [child, child.stdin, child.stdout, child.stderr] as unknown as { ref(): void; unref(): void }[];
  for (const h of handles) {
    if (busy) h.ref();
    else h.unref();
  }
}

/** One model turn with a downloaded model: in-process if possible, else through the helper. */
export async function runLocal(
  model: string,
  req: { messages: Message[]; tools?: ToolSpec[] },
  on: { text?: (t: string) => void; reasoning?: (t: string) => void; status?: (s: string) => void },
  signal: AbortSignal,
): Promise<Turn> {
  if (llamaPackageDir()) return localChat(model, req, on, signal);
  const w = worker ?? startWorker();
  const id = nextId++;
  const send = (m: In) => w.child.stdin.write(`${JSON.stringify(m)}\n`);
  return new Promise<Turn>((resolve, reject) => {
    const onAbort = () => send({ id, type: 'abort' });
    signal.addEventListener('abort', onAbort, { once: true });
    w.handlers.set(id, (m) => {
      if (m.type === 'text') on.text?.(m.t);
      else if (m.type === 'reasoning') on.reasoning?.(m.t);
      else if (m.type === 'status') on.status?.(m.t);
      else if (m.type === 'done' || m.type === 'error') {
        w.handlers.delete(id);
        if (!w.handlers.size) hold(false);
        signal.removeEventListener('abort', onAbort);
        if (m.type === 'done') resolve(m.turn);
        else reject(new Error(m.message));
      }
    });
    hold(true);
    send({ id, type: 'chat', model, messages: req.messages, tools: req.tools });
  });
}

/** The helper's side (`zer0 --local-worker`, run on zer0bot's runtime): answers chat requests from stdin. */
export function serveLocalWorker() {
  const out = (m: Out) => process.stdout.write(`${JSON.stringify(m)}\n`);
  const running = new Map<number, AbortController>();
  let queue = Promise.resolve(); // one model, one request at a time
  createInterface({ input: process.stdin }).on('line', (line) => {
    let m: In;
    try {
      m = JSON.parse(line) as In;
    } catch {
      return;
    }
    if (m.type === 'abort') return void running.get(m.id)?.abort();
    const req = m;
    const ctrl = new AbortController();
    running.set(req.id, ctrl);
    queue = queue.then(async () => {
      try {
        const turn = await localChat(
          req.model,
          { messages: req.messages, tools: req.tools },
          { text: (t) => out({ id: req.id, type: 'text', t }), reasoning: (t) => out({ id: req.id, type: 'reasoning', t }), status: (t) => out({ id: req.id, type: 'status', t }) },
          ctrl.signal,
        );
        out({ id: req.id, type: 'done', turn });
      } catch (err) {
        out({ id: req.id, type: 'error', message: err instanceof Error ? err.message : String(err) });
      } finally {
        running.delete(req.id);
      }
    });
  });
  process.stdin.on('end', () => process.exit(0)); // zer0 quit
}
