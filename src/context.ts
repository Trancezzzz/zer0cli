import type { Message } from './api';

/**
 * Keeps a request inside the model's context window. The saved session keeps everything; only what
 * is sent shrinks: first old tool outputs are cut to a preview (the model can rerun the tool), then
 * whole early turns are dropped. The system prompt and the latest turn always stay.
 * shortcut: sizes are estimated as characters (about 3-4 per token), not counted with a tokenizer.
 */
// An image counts as a couple of thousand characters' worth of context.
const size = (m: Message) => (typeof m.content === 'string' ? m.content.length : Array.isArray(m.content) ? m.content.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 2000), 0) : 0) + ('tool_calls' in m && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
const total = (ms: Message[]) => ms.reduce((n, m) => n + size(m), 0);

const KEEP_RECENT = 8; // the last few messages are never trimmed
const PREVIEW = 600;

export function fitContext(messages: Message[], maxChars: number): Message[] {
  if (total(messages) <= maxChars) return messages;
  // 1. Shrink older tool results.
  let out = messages.map((m, i): Message =>
    m.role === 'tool' && i < messages.length - KEEP_RECENT && m.content.length > PREVIEW * 2
      ? { ...m, content: `${m.content.slice(0, PREVIEW)}\n… [${m.content.length - PREVIEW} characters trimmed to save context; run the tool again if you need them]` }
      : m,
  );
  if (total(out) <= maxChars) return out;
  // 2. Drop whole early turns (a turn starts at a user message), keeping the system prompt and the last turn.
  const system = out[0]?.role === 'system' ? [out[0]] : [];
  const all = out.slice(system.length);
  const turnStarts = all.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  let from = 0;
  for (const s of turnStarts.slice(1)) {
    if (total([...system, ...all.slice(from)]) <= maxChars) break;
    from = s; // never past the start of the last turn
  }
  let rest = all.slice(from);
  if (from > 0 && rest[0]?.role === 'user') {
    const note = "(Earlier parts of this conversation were trimmed to fit the model's memory.)\n\n";
    const first = rest[0];
    rest = [{ ...first, content: typeof first.content === 'string' ? note + first.content : [{ type: 'text', text: note }, ...first.content] }, ...rest.slice(1)];
  }
  out = [...system, ...rest];
  return out;
}

/** Local models' real context sizes (tokens), learned when they load. */
const learned = new Map<string, number>();
export const learnContext = (model: string, tokens: number) => void learned.set(model, tokens);

/**
 * Context budget in characters for a model. A local model's real size once known (minus room for the
 * reply, ~3.5 characters a token); before that, a safe guess. Cloud models have far more room.
 */
export function contextBudget(kind: 'gguf' | undefined, env: NodeJS.ProcessEnv = process.env, model?: string): number {
  const set = Number(env['ZER0_CONTEXT_CHARS']);
  if (set > 0) return set;
  const tokens = model ? learned.get(model) : undefined;
  if (kind === 'gguf' && tokens) return Math.max(8_000, Math.floor((tokens - Math.min(2048, tokens / 4)) * 3.5));
  return kind === 'gguf' ? 16_000 : 400_000; // ~8K-token local context (minus room for the reply) vs ~128K+ for cloud models
}
