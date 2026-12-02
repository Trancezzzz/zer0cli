import type { Connection, Provider } from './config';
import { localModels } from './llama';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export type Message =
  | { role: 'system' | 'user'; content: string }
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
}

/** Splits an SSE byte stream into the JSON payloads of its `data:` lines. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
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
  const res = await fetch(`${conn.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders(conn) },
    body: JSON.stringify({ ...req, stream: true, stream_options: { include_usage: true }, ...(req.tools?.length && { tools: req.tools }) }),
    signal,
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    // Some local models can't use tools (Ollama says "does not support tools"): answer without them.
    if (res.status === 400 && req.tools?.length && /tool/i.test(body)) return chat(conn, { ...req, tools: undefined }, on, signal);
    throw new Error(`${res.status} ${res.statusText}: ${body.slice(0, 400)}`);
  }
  const turn: Turn = { text: '', toolCalls: [], finish: null };
  for await (const data of sseEvents(res.body)) {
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
        return p.source === 'local' ? { models: [] } : { models: [], error: { provider: p, message: (err as Error).message } };
      }
    }),
  );
  return { models: results.flatMap((r) => r.models), errors: results.flatMap((r) => ('error' in r && r.error ? [r.error] : [])) };
}
