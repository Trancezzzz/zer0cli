import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Message, ToolSpec, Turn } from './api';
import { configDir } from './config';
import { llamaPackageDir, localChat } from './llama';

/**
 * Local models need zer0bot's runtime (the model engine's helpers live in its app.asar), but that
 * runtime is a windowed app with no console keyboard, so the interactive app can't run on it.
 * Instead zer0 (on Node) talks to a helper running on zer0bot's runtime, one JSON message per line.
 * The helper outlives zer0 (like Ollama's keep-alive): it keeps the model loaded, so the next session
 * starts at once, and quits by itself after ZER0_KEEP_ALIVE minutes (default 15) without use. It
 * listens on 127.0.0.1 only and answers only clients that know its random token (in zer0's settings).
 */

type Out = { id: number } & ({ type: 'text' | 'reasoning' | 'status'; t: string } | { type: 'done'; turn: Turn } | { type: 'error'; message: string });
type In = { id: number; type: 'chat'; model: string; messages: Message[]; tools?: ToolSpec[] } | { id: number; type: 'abort' };
type Chat = typeof localChat;
interface HelperInfo {
  port: number;
  token: string;
  pid: number;
}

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

const helperFile = () => process.env['ZER0_HELPER_FILE'] || join(configDir(), 'local-helper.json');
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
function readHelper(file = helperFile()): HelperInfo | null {
  try {
    const info = JSON.parse(readFileSync(file, 'utf8')) as HelperInfo;
    if (info.port && info.token && alive(info.pid)) return info;
  } catch {
    return null;
  }
  rmSync(file, { force: true }); // left by a helper that crashed
  return null;
}

// --- zer0's side ----------------------------------------------------------------------------------

interface Conn {
  socket: Socket;
  handlers: Map<number, (m: Out) => void>;
}
let conn: Promise<Conn> | null = null;
let nextId = 1;

function open(info: HelperInfo): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const socket = connect(info.port, '127.0.0.1');
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      socket.write(`${JSON.stringify({ token: info.token })}\n`);
      const handlers = new Map<number, (m: Out) => void>();
      createInterface({ input: socket }).on('line', (line) => {
        try {
          const m = JSON.parse(line) as Out;
          handlers.get(m.id)?.(m);
        } catch {
          /* not one of ours */
        }
      });
      const fail = () => {
        for (const [id, h] of handlers) h({ id, type: 'error', message: 'The local model helper stopped. Try again (it restarts by itself).' });
        conn = null;
      };
      socket.on('close', fail);
      socket.on('error', () => {}); // 'close' follows and reports it
      socket.unref(); // idle: never keeps zer0 from exiting
      resolve({ socket, handlers });
    });
  });
}

/** A connection to the helper: the running one, or a new one started in the background. */
async function connectHelper(): Promise<Conn> {
  const running = readHelper();
  if (running) {
    try {
      return await open(running);
    } catch {
      rmSync(helperFile(), { force: true });
    }
  }
  const exe = zer0botExe();
  if (!exe) throw new Error('Running downloaded models needs zer0bot installed (it provides the model engine). Or use Ollama / LM Studio.');
  // Detached: it keeps the model loaded after this zer0 exits.
  spawn(exe, [fileURLToPath(import.meta.url), '--local-worker'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ZER0_HELPER_FILE: helperFile() },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const info = readHelper();
    if (info) return open(info);
  }
  throw new Error("The local model helper didn't start within a minute.");
}

/** One model turn with a downloaded model: in-process if possible, else through the helper. */
export async function runLocal(
  model: string,
  req: { messages: Message[]; tools?: ToolSpec[] },
  on: { text?: (t: string) => void; reasoning?: (t: string) => void; status?: (s: string) => void },
  signal: AbortSignal,
): Promise<Turn> {
  if (llamaPackageDir()) return localChat(model, req, on, signal);
  conn ??= connectHelper().catch((err: unknown) => {
    conn = null;
    throw err;
  });
  const c = await conn;
  const id = nextId++;
  const send = (m: In) => c.socket.write(`${JSON.stringify(m)}\n`);
  return new Promise<Turn>((resolve, reject) => {
    const onAbort = () => send({ id, type: 'abort' });
    signal.addEventListener('abort', onAbort, { once: true });
    c.handlers.set(id, (m) => {
      if (m.type === 'text') on.text?.(m.t);
      else if (m.type === 'reasoning') on.reasoning?.(m.t);
      else if (m.type === 'status') on.status?.(m.t);
      else if (m.type === 'done' || m.type === 'error') {
        c.handlers.delete(id);
        if (!c.handlers.size) c.socket.unref();
        signal.removeEventListener('abort', onAbort);
        if (m.type === 'done') resolve(m.turn);
        else reject(new Error(m.message));
      }
    });
    c.socket.ref(); // answering: keep zer0 alive until it's done
    send({ id, type: 'chat', model, messages: req.messages, tools: req.tools });
  });
}

// --- The helper's side (`zer0 --local-worker`, on zer0bot's runtime) -------------------------------

/** Serves chat requests on 127.0.0.1 until it has been idle for `keepMs` (0: until its last client leaves). */
export function serveHelper(file: string, keepMs: number, chat: Chat = localChat): Promise<{ port: number; close: () => void }> {
  const token = randomBytes(24).toString('hex');
  const want = Buffer.from(token);
  let busy = 0;
  let clients = 0;
  let idle: NodeJS.Timeout | undefined;
  let queue = Promise.resolve(); // one model, one request at a time
  const quit = () => {
    try {
      if ((JSON.parse(readFileSync(file, 'utf8')) as HelperInfo).pid === process.pid) rmSync(file, { force: true });
    } catch {
      /* already gone */
    }
    server.close();
    if (!process.env['VITEST']) process.exit(0);
  };
  const touch = () => {
    clearTimeout(idle);
    if (busy) return;
    if (keepMs === 0) {
      if (!clients) quit();
    } else idle = setTimeout(quit, keepMs);
  };
  const server = createServer((socket) => {
    let authed = false;
    clients++;
    const running = new Map<number, AbortController>();
    const out = (m: Out) => socket.writable && socket.write(`${JSON.stringify(m)}\n`);
    socket.on('error', () => {});
    socket.on('close', () => {
      clients--;
      for (const c of running.values()) c.abort(); // its zer0 went away
      touch();
    });
    createInterface({ input: socket }).on('line', (line) => {
      let m: In | { token?: string };
      try {
        m = JSON.parse(line) as In | { token?: string };
      } catch {
        return;
      }
      if (!authed) {
        const got = Buffer.from(String((m as { token?: string }).token ?? ''));
        if (got.length !== want.length || !timingSafeEqual(got, want)) return void socket.destroy();
        authed = true;
        return;
      }
      const req = m as In;
      if (req.type === 'abort') return void running.get(req.id)?.abort();
      const ctrl = new AbortController();
      running.set(req.id, ctrl);
      busy++;
      clearTimeout(idle);
      queue = queue.then(async () => {
        try {
          const turn = await chat(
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
          busy--;
          touch();
        }
      });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      writeFileSync(file, JSON.stringify({ port, token, pid: process.pid } satisfies HelperInfo), { mode: 0o600 });
      touch();
      resolve({ port, close: quit });
    }),
  );
}

/** `zer0 --local-worker`: the helper. */
export function serveLocalWorker() {
  const minutes = Number(process.env['ZER0_KEEP_ALIVE'] ?? 15);
  void serveHelper(helperFile(), Math.max(0, Number.isFinite(minutes) ? minutes : 15) * 60_000);
}
