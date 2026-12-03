import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChatHistoryItem, GbnfJsonSchema, LlamaContext, LlamaContextSequence, LlamaModel } from 'node-llama-cpp';
import type { Message, ToolSpec, Turn } from './api';
import { textOf } from './attach';
import { appDataDir } from './config';

/**
 * Models downloaded in zer0bot ("On this computer"), run by zer0 itself with node-llama-cpp from the
 * zer0bot install: no server, no zer0bot window, works offline. Loaded only when such a model is used.
 */
export interface LocalModel {
  id: string;
  name: string;
  path: string;
}

/** zer0bot's downloaded chat models (embedding models are for search, not chat). */
export function localModels(dir = appDataDir()): LocalModel[] {
  try {
    const list = JSON.parse(readFileSync(join(dir, 'models', 'models.json'), 'utf8')) as { id: string; name: string; path: string; catalogId?: string }[];
    return list.filter((m) => existsSync(m.path) && !/embed/i.test(m.catalogId ?? m.id)).map(({ id, name, path }) => ({ id, name, path }));
  } catch {
    return [];
  }
}

/**
 * node-llama-cpp: ZER0_LLAMA_PATH, else the copy inside zer0bot. Its helper packages are packed in
 * zer0bot's app.asar, which only zer0bot's own runtime can read, so this needs zer0 to run on it
 * (the `zer0` launcher does that when zer0bot is installed).
 */
export function llamaPackageDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [env['ZER0_LLAMA_PATH'], process.versions.electron && resources ? join(resources, 'app.asar', 'node_modules', 'node-llama-cpp') : null];
  return candidates.find((d): d is string => !!d && existsSync(join(d, 'package.json'))) ?? null;
}

/** OpenAI-style tool parameters → node-llama-cpp's grammar schema (optional fields may be null). */
export function toGbnfSchema(schema: unknown, optional = false): GbnfJsonSchema {
  const s = (schema ?? {}) as Record<string, unknown>;
  const description = typeof s['description'] === 'string' ? { description: s['description'] } : {};
  if (Array.isArray(s['enum']) && s['enum'].every((v) => ['string', 'number', 'boolean'].includes(typeof v) || v === null)) {
    return { enum: [...(s['enum'] as (string | number | boolean | null)[]), ...(optional ? [null] : [])], ...description };
  }
  const type = s['type'];
  if (type === 'object') {
    const props = (s['properties'] ?? {}) as Record<string, unknown>;
    const required = new Set(Array.isArray(s['required']) ? (s['required'] as string[]) : []);
    return { type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, toGbnfSchema(v, !required.has(k))])), ...description };
  }
  if (type === 'array') return { type: 'array', items: toGbnfSchema(s['items']), ...description };
  if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean') return { type: optional ? [type, 'null'] : type, ...description } as GbnfJsonSchema;
  return { type: optional ? ['string', 'null'] : 'string', ...description };
}

/** Null-valued keys are the grammar's stand-in for "not given": drop them. */
const dropNulls = (v: unknown): unknown =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)])) : v;

/** OpenAI-style messages → node-llama-cpp history: tool calls and their results go inside the model turn. */
export function toHistory(messages: Message[]): ChatHistoryItem[] {
  const out: ChatHistoryItem[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === 'system') out.push({ type: 'system', text: m.content });
    else if (m.role === 'user') out.push({ type: 'user', text: textOf(m.content).replace(/\[image attached\]/g, "[an image was attached, but this local model can't see images]") });
    else if (m.role === 'assistant') {
      const results = new Map<string, string>();
      for (let j = i + 1; j < messages.length && messages[j]!.role === 'tool'; j++) {
        const t = messages[j] as Extract<Message, { role: 'tool' }>;
        results.set(t.tool_call_id, t.content);
      }
      out.push({
        type: 'model',
        response: [
          ...(m.content ? [m.content] : []),
          ...(m.tool_calls ?? []).map((c) => ({ type: 'functionCall' as const, name: c.function.name, params: safeJson(c.function.arguments), result: results.get(c.id) ?? '(no result)' })),
        ],
      });
    }
  }
  return out;
}

const safeJson = (s: string): unknown => {
  try {
    return JSON.parse(s || '{}');
  } catch {
    return {};
  }
};

/** Context to ask for at most (tokens): more fits more history, but costs memory and speed. ZER0_LOCAL_CONTEXT overrides. */
const MAX_CONTEXT = 32_768;
const OOM = /OutOf(Device|Host)Memory|out of (device |video |gpu )?memory|failed to allocate|cudaMalloc/i;

// One model stays loaded between messages (loading takes seconds).
let runtime: Promise<{ getLlama: typeof import('node-llama-cpp').getLlama; LlamaChat: typeof import('node-llama-cpp').LlamaChat; llama: import('node-llama-cpp').Llama }> | null = null;
let loaded: { id: string; model: LlamaModel; context: LlamaContext; sequence: LlamaContextSequence } | null = null;

async function load(m: LocalModel, onStatus?: (s: string) => void) {
  if (loaded?.id === m.id) return loaded;
  const dir = llamaPackageDir();
  if (!dir) throw new Error('Running local models needs zer0bot installed (it provides the model engine). Or use Ollama / LM Studio.');
  runtime ??= import(pathToFileURL(join(dir, 'dist', 'index.js')).href).then(async (mod: typeof import('node-llama-cpp')) => ({
    getLlama: mod.getLlama,
    LlamaChat: mod.LlamaChat,
    llama: await mod.getLlama({ gpu: 'auto', logLevel: mod.LlamaLogLevel.error }),
  }));
  const { llama } = await runtime;
  if (loaded) {
    await loaded.context.dispose();
    await loaded.model.dispose();
    loaded = null;
  }
  onStatus?.(`Loading ${m.name}`);
  // GPU first, with as much context as the model was trained for (up to MAX_CONTEXT) and memory
  // allows; if it doesn't fit, shorter contexts, then the CPU.
  for (const gpuLayers of ['auto', 0] as const) {
    let model: LlamaModel | null = null;
    try {
      model = await llama.loadModel({ modelPath: m.path, gpuLayers });
      const most = Math.min(model.trainContextSize || 8192, Number(process.env['ZER0_LOCAL_CONTEXT']) || MAX_CONTEXT);
      const sizes = [...new Set([most, Math.min(most, 16384), Math.min(most, 8192), 4096])];
      for (const size of sizes) {
        try {
          const context = await model.createContext({ contextSize: { min: Math.min(2048, size), max: size } });
          // One sequence for the model's lifetime: reused every turn (it also keeps the shared prefix cached).
          loaded = { id: m.id, model, context, sequence: context.getSequence() };
          return loaded;
        } catch (err) {
          if (!OOM.test(String((err as Error)?.message ?? err)) || size === sizes.at(-1)) throw err;
        }
      }
    } catch (err) {
      await model?.dispose().catch(() => {});
      if (!OOM.test(String((err as Error)?.message ?? err)) || gpuLayers === 0) throw err;
    }
  }
  throw new Error(`${m.name} doesn't fit in memory.`);
}

/** One model turn with a downloaded model, streaming text; tool calls come back like an API's. */
export async function localChat(
  modelId: string,
  req: { messages: Message[]; tools?: ToolSpec[] },
  on: { text?: (t: string) => void; reasoning?: (t: string) => void; status?: (s: string) => void },
  signal: AbortSignal,
): Promise<Turn> {
  const m = localModels().find((x) => x.id === modelId);
  if (!m) throw new Error(`"${modelId}" isn't downloaded. Download models in zer0bot → Settings → Local models.`);
  const { sequence } = await load(m, on.status);
  const { LlamaChat } = await runtime!;
  const chat = new LlamaChat({ contextSequence: sequence, autoDisposeSequence: false });
  const before = { input: sequence.tokenMeter.usedInputTokens, output: sequence.tokenMeter.usedOutputTokens };
  try {
    let text = '';
    const res = await chat.generateResponse(toHistory(req.messages), {
      signal,
      stopOnAbortSignal: true,
      repeatPenalty: { lastTokens: 128, penalty: 1.12, frequencyPenalty: 0.1, presencePenalty: 0.05 },
      ...(req.tools?.length && {
        functions: Object.fromEntries(req.tools.map((t) => [t.function.name, { description: t.function.description, params: toGbnfSchema(t.function.parameters) }])),
      }),
      onResponseChunk: (chunk) => {
        if (!chunk.text) return;
        if (chunk.type === 'segment' && chunk.segmentType === 'thought') on.reasoning?.(chunk.text);
        else if (chunk.type !== 'segment') {
          text += chunk.text;
          on.text?.(chunk.text);
        }
      },
    });
    const calls = 'functionCalls' in res ? (res.functionCalls ?? []) : [];
    return {
      text,
      toolCalls: calls.map((c, i) => ({ id: `call_${Date.now().toString(36)}_${i}`, type: 'function', function: { name: c.functionName, arguments: JSON.stringify(dropNulls(c.params ?? {})) } })),
      usage: { prompt_tokens: sequence.tokenMeter.usedInputTokens - before.input, completion_tokens: sequence.tokenMeter.usedOutputTokens - before.output },
      finish: calls.length ? 'tool_calls' : res.metadata.stopReason,
      contextTokens: loaded!.context.contextSize,
    };
  } finally {
    chat.dispose({ disposeSequence: false });
  }
}
