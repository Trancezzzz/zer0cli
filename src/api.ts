import type { Connection, Provider } from './config';
import { localModels } from './llama';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
/** Message content parts: text, or an image (a data: URL) for models that can see. */
export type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | Part[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface Turn {
  text: string;
  toolCalls: ToolCall[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  finish: string | null;
  /** A local model's real context size in tokens (it decides how much history fits). */
  contextTokens?: number;
}

/** Splits an SSE byte stream into the JSON payloads of its `data:` lines. */
export async function* sseEvents(body: ReadableStream<Uint8Array>, onBytes?: () => void): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    onBytes?.();
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const event = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (data && data !== '[DONE]') yield data;
    }
  }
}

/** Streaming chat completion: text deltas go to onText as they arrive; tool calls are assembled from their fragments. */
export async function chat(
  conn: Connection,
  req: { model: string; messages: Message[]; tools?: ToolSpec[] },
  on: { text?: (t: string) => void; reasoning?: (t: string) => void },
  signal: AbortSignal,
): Promise<Turn> {
  // A provider that goes quiet mid-reply (or never starts) would otherwise hang zer0 forever.
  const idleMs = (Number(process.env['ZER0_STREAM_TIMEOUT']) || 180) * 1000;
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(), idleMs);
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), idleMs);
  };
  try {
    return await chatOnce(conn, req, on, AbortSignal.any([signal, idle.signal]), alive);
  } catch (err) {
    if (idle.signal.aborted && !signal.aborted)
      throw new Error(`${req.model} stopped responding (nothing for ${idleMs / 1000}s). Try again; if it keeps happening, the server may be overloaded or the model too big for this computer (ZER0_STREAM_TIMEOUT sets the wait in seconds).`, { cause: err });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function chatOnce(
  conn: Connection,
  req: { model: string; messages: Message[]; tools?: ToolSpec[] },
  on: { text?: (t: string) => void; reasoning?: (t: string) => void },
  signal: AbortSignal,
  alive: () => void,
): Promise<Turn> {
  const res = await post(conn, JSON.stringify({ ...req, stream: true, stream_options: { include_usage: true }, ...(req.tools?.length && { tools: req.tools }) }), signal);
  alive();
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    // Some local models can't use tools (Ollama says "does not support tools"): answer without them.
    if (res.status === 400 && req.tools?.length && /tool/i.test(body) && !/context|too long|maximum/i.test(body)) return chatOnce(conn, { ...req, tools: undefined }, on, signal, alive);
    throw new Error(explainHttp(res.status, body, req.model));
  }
  const turn: Turn = { text: '', toolCalls: [], finish: null };
  for await (const data of sseEvents(res.body, alive)) {
    const j = JSON.parse(data) as {
      error?: { message?: string };
      usage?: Turn['usage'];
      choices?: { delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[];
    };
    if (j.error) throw new Error(j.error.message ?? 'The model returned an error.');
    if (j.usage) turn.usage = j.usage;
    const c = j.choices?.[0];
    if (!c) continue;
    if (c.delta?.content) {
      turn.text += c.delta.content;
      on.text?.(c.delta.content);
    }
    if (c.delta?.reasoning_content) on.reasoning?.(c.delta.reasoning_content);
    for (const t of c.delta?.tool_calls ?? []) {
      const call = (turn.toolCalls[t.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (t.id) call.id = t.id;
      if (t.function?.name) call.function.name += t.function.name;
      if (t.function?.arguments) call.function.arguments += t.function.arguments;
    }
    if (c.finish_reason) turn.finish = c.finish_reason;
  }
  turn.toolCalls = turn.toolCalls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
  return turn;
}

/** Rate limits, overload and server hiccups are worth retrying; anything else isn't. */
const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const onAbort = () => (clearTimeout(t), reject(signal.reason as Error));
    const t = setTimeout(() => (signal.removeEventListener('abort', onAbort), resolve()), ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

/** POST to chat/completions, retrying network failures and temporary errors (honouring retry-after). */
async function post(conn: Connection, body: string, signal: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${conn.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(conn) }, body, signal });
    } catch (err) {
      if (signal.aborted) throw err;
      if (attempt < 2) {
        await sleep(800 * 2 ** attempt, signal);
        continue;
      }
      throw new Error(unreachable(conn.baseUrl, err), { cause: err });
    }
    if (RETRYABLE.has(res.status) && attempt < 3) {
      const after = Number(res.headers.get('retry-after'));
      await res.body?.cancel().catch(() => {});
      await sleep(after > 0 ? Math.min(after * 1000, 30_000) : 1000 * 2 ** attempt, signal);
      continue;
    }
    return res;
  }
}

/** "fetch failed" → what to do about it. */
export function unreachable(baseUrl: string, err: unknown): string {
  const local = /\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(baseUrl);
  const cause = String((err as { cause?: { code?: string } })?.cause?.code ?? (err as Error)?.message ?? err);
  return local
    ? `Couldn't reach ${baseUrl} (${cause}). Is that server (Ollama, LM Studio…) running? Start it, or pick another model with /models.`
    : `Couldn't reach ${baseUrl} (${cause}). Check your internet connection, then try again.`;
}

/** Provider errors in plain words, with the provider's own message kept for detail. */
export function explainHttp(status: number, body: string, model: string): string {
  let detail = body.slice(0, 300);
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    detail = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? detail;
  } catch {
    /* not JSON */
  }
  if (status === 401 || status === 403) return `The API key was rejected (${status}). Reconnect the provider with /connect. ${detail}`.trim();
  if (status === 404) return `The model "${model}" wasn't found (${status}). Pick another with /models. ${detail}`.trim();
  if (/context|too long|maximum.*tokens|token limit/i.test(detail)) return `The conversation is too long for this model. Use /compact or /new, or a model with a bigger context. (${detail})`;
  if (RETRYABLE.has(status)) return `The provider is busy or having trouble (${status}) and kept failing after retries. Try again in a moment. ${detail}`.trim();
  return `${status}: ${detail}`;
}

const authHeaders = (conn: Connection): Record<string, string> => ({ ...(conn.apiKey && { authorization: `Bearer ${conn.apiKey}` }), ...conn.headers });

export async function listModels(conn: Connection, signal?: AbortSignal): Promise<string[]> {
  const res = await fetch(`${conn.baseUrl}/models`, { headers: authHeaders(conn), signal });
  if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? 'the key was rejected' : `${res.status} ${res.statusText}`);
  // Gemini lists "models/gemini-…"; the chat endpoint wants the bare name.
  return ((await res.json()) as { data?: { id: string }[] }).data?.map((m) => m.id.replace(/^models\//, '')) ?? [];
}

/** Models from every provider as "provider/model". Providers that are off or failing are skipped and reported. */
export async function listAllModels(providers: Provider[], timeoutMs = 8000): Promise<{ models: string[]; errors: { provider: Provider; message: string }[] }> {
  const results = await Promise.all(
    providers.map(async (p) => {
      if (p.kind === 'gguf') return { models: localModels().map((m) => `${p.id}/${m.id}`) };
      try {
        const ids = await listModels(p, AbortSignal.timeout(timeoutMs));
        return { models: ids.filter((id) => !/embed|whisper|tts|dall-e|moderation|image|audio|transcribe/i.test(id)).map((id) => `${p.id}/${id}`) };
      } catch (err) {
        // A local server that isn't running is normal, not an error worth showing.
        return p.source === 'local' || p.source === 'zer0bot' ? { models: [] } : { models: [], error: { provider: p, message: (err as Error).message } };
      }
    }),
  );
  return { models: results.flatMap((r) => r.models), errors: results.flatMap((r) => ('error' in r && r.error ? [r.error] : [])) };
}
