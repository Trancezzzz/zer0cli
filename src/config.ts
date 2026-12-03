import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { llamaPackageDir, localModels } from './llama';
import { zer0botExe } from './local-worker';

/** Where requests for one provider go. */
export interface Connection {
  baseUrl: string;
  apiKey: string;
  /** Extra headers some providers need (e.g. Anthropic's version header). */
  headers?: Record<string, string>;
}

export interface Provider extends Connection {
  id: string;
  name: string;
  /** How it got connected: a saved key, an environment variable, zer0bot, or a local server. */
  source: 'saved' | 'env' | 'zer0bot' | 'local' | 'custom';
  /** gguf: zer0bot's downloaded models, run by zer0 itself (no HTTP server). */
  kind?: 'gguf';
}

interface Preset {
  id: string;
  name: string;
  baseUrl: string;
  env: string[];
  /** Where to create a key (shown when connecting). */
  keyUrl?: string;
  headers?: (key: string) => Record<string, string>;
  /** Runs on this computer: no key, listed only when it answers. */
  local?: boolean;
}

/** Providers zer0 can talk to directly, all through their OpenAI-compatible APIs. */
export const PRESETS: Preset[] = [
  { id: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', env: ['ANTHROPIC_API_KEY'], keyUrl: 'https://console.anthropic.com/settings/keys', headers: (k) => ({ 'x-api-key': k, 'anthropic-version': '2023-06-01' }) },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', env: ['OPENAI_API_KEY'], keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', env: ['OPENROUTER_API_KEY'], keyUrl: 'https://openrouter.ai/keys' },
  { id: 'gemini', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], keyUrl: 'https://aistudio.google.com/apikey' },
  { id: 'xai', name: 'xAI', baseUrl: 'https://api.x.ai/v1', env: ['XAI_API_KEY'], keyUrl: 'https://console.x.ai' },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', env: ['GROQ_API_KEY'], keyUrl: 'https://console.groq.com/keys' },
  { id: 'mistral', name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', env: ['MISTRAL_API_KEY'], keyUrl: 'https://console.mistral.ai/api-keys' },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', env: ['DEEPSEEK_API_KEY'], keyUrl: 'https://platform.deepseek.com/api_keys' },
  { id: 'together', name: 'Together AI', baseUrl: 'https://api.together.xyz/v1', env: ['TOGETHER_API_KEY'], keyUrl: 'https://api.together.ai/settings/api-keys' },
  { id: 'fireworks', name: 'Fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', env: ['FIREWORKS_API_KEY'], keyUrl: 'https://fireworks.ai/account/api-keys' },
  { id: 'ollama', name: 'Ollama (this computer)', baseUrl: 'http://127.0.0.1:11434/v1', env: [], local: true },
  { id: 'lmstudio', name: 'LM Studio (this computer)', baseUrl: 'http://127.0.0.1:1234/v1', env: [], local: true },
  { id: 'llamacpp', name: 'llama.cpp server / LocalAI (this computer)', baseUrl: 'http://127.0.0.1:8080/v1', env: [], local: true },
  { id: 'jan', name: 'Jan (this computer)', baseUrl: 'http://127.0.0.1:1337/v1', env: [], local: true },
  { id: 'koboldcpp', name: 'KoboldCpp (this computer)', baseUrl: 'http://127.0.0.1:5001/v1', env: [], local: true },
  { id: 'vllm', name: 'vLLM (this computer)', baseUrl: 'http://127.0.0.1:8000/v1', env: [], local: true },
];

/** zer0's own settings folder (keys, sessions, last model). */
export function configDir(): string {
  const p = platform();
  if (p === 'win32') return join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'zer0');
  if (p === 'darwin') return join(homedir(), 'Library', 'Application Support', 'zer0');
  return join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'zer0');
}

/** zer0bot's data folder (Electron's userData for productName "zer0bot"), for its optional cli.json. */
export function appDataDir(): string {
  const p = platform();
  if (p === 'win32') return join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'zer0bot');
  if (p === 'darwin') return join(homedir(), 'Library', 'Application Support', 'zer0bot');
  return join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'zer0bot');
}

type Keys = Record<string, string>;
const readJson = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
};

/** Saved API keys, readable only by this user (like opencode's auth.json). */
export const loadKeys = (dir = configDir()): Keys => readJson<Keys>(join(dir, 'auth.json'), {});
export function saveKey(id: string, key: string | null, dir = configDir()) {
  mkdirSync(dir, { recursive: true });
  const keys = loadKeys(dir);
  if (key) keys[id] = key;
  else delete keys[id];
  const file = join(dir, 'auth.json');
  writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  try {
    chmodSync(file, 0o600); // also when the file already existed with looser permissions
  } catch {
    /* not supported on this file system */
  }
}

/** Remembered choices: the last model, and a custom OpenAI-compatible server URL. */
export interface State {
  model?: string;
  /** Recently used models, newest first (shown first in the model picker). */
  recent?: string[];
  serverUrl?: string;
  /** zer0's screen: full (fills the window, like opencode) or inline (prints into the terminal, like Claude Code). */
  fullscreen?: boolean;
  /** Last check for a newer zer0 (once a day). */
  updateCheckedAt?: number;
  /** Names switched off in /mcp, /skills and /plugins (they stay configured). */
  mcpDisabled?: string[];
  skillsDisabled?: string[];
  pluginsDisabled?: string[];
}

/** Turns a name on or off in one of the state's disabled lists. */
export function setDisabled(key: 'mcpDisabled' | 'skillsDisabled' | 'pluginsDisabled', name: string, disabled: boolean, dir = configDir()) {
  const list = new Set(loadState(dir)[key] ?? []);
  if (disabled) list.add(name);
  else list.delete(name);
  saveState({ [key]: [...list].sort() }, dir);
}
export const loadState = (dir = configDir()) => readJson<State>(join(dir, 'state.json'), {});
export function saveState(state: State, dir = configDir()) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...loadState(dir), ...state }, null, 2));
}

const trim = (u: string) => u.replace(/\/+$/, '');

export function presetConnection(p: Preset, key: string): Connection {
  return { baseUrl: p.baseUrl, apiKey: key, ...(p.headers && key && { headers: p.headers(key) }) };
}

/**
 * Every provider zer0 can use right now: saved keys, then environment keys, then zer0bot's Local
 * API (if on), then local servers (Ollama, LM Studio: they only show models when running), plus
 * ZER0_BASE_URL for any OpenAI-compatible server.
 */
export function loadProviders(env: NodeJS.ProcessEnv = process.env, dir = configDir(), zer0botDir = appDataDir()): Provider[] {
  const keys = loadKeys(dir);
  const out: Provider[] = [];
  const server = env['ZER0_BASE_URL'] ?? loadState(dir).serverUrl;
  if (server) out.push({ id: 'custom', name: 'Custom server', baseUrl: trim(server), apiKey: env['ZER0_API_KEY'] ?? keys['custom'] ?? '', source: 'custom' });
  for (const p of PRESETS) {
    if (p.local) continue;
    const saved = keys[p.id];
    const fromEnv = p.env.map((e) => env[e]).find(Boolean);
    const key = saved ?? fromEnv;
    if (key) out.push({ id: p.id, name: p.name, ...presetConnection(p, key), source: saved ? 'saved' : 'env' });
  }
  const bridge = readJson<{ baseUrl?: string; token?: string } | null>(join(zer0botDir, 'cli.json'), null);
  if (existsSync(join(zer0botDir, 'cli.json')) && bridge?.baseUrl && bridge.token) out.push({ id: 'zer0bot', name: 'zer0bot', baseUrl: trim(bridge.baseUrl), apiKey: bridge.token, source: 'zer0bot' });
  // Models downloaded in zer0bot, run by zer0 itself (needs zer0bot installed for the engine).
  if (localModels(zer0botDir).length && (llamaPackageDir(env) || zer0botExe(env))) out.push({ id: 'local', name: 'On this computer', baseUrl: '', apiKey: '', source: 'local', kind: 'gguf' });
  for (const p of PRESETS) if (p.local) out.push({ id: p.id, name: p.name, baseUrl: p.baseUrl, apiKey: '', source: 'local' });
  return out;
}

/** "anthropic/claude-sonnet-5-5" → the Anthropic connection and model "claude-sonnet-5-5". */
export function route(providers: Provider[], model: string): { provider: Provider; model: string } | null {
  const i = model.indexOf('/');
  if (i < 0) return null;
  const provider = providers.find((p) => p.id === model.slice(0, i));
  return provider ? { provider, model: model.slice(i + 1) } : null;
}
