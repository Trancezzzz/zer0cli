import { existsSync, readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

export interface Connection {
  baseUrl: string;
  apiKey: string;
  model: string | null;
  /** Where the settings came from, for `zer0 --status` and error messages. */
  source: string;
}

/** zer0bot's data folder (Electron's userData for productName "zer0bot"). */
export function appDataDir(): string {
  const p = platform();
  if (p === 'win32') return join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'zer0bot');
  if (p === 'darwin') return join(homedir(), 'Library', 'Application Support', 'zer0bot');
  return join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'zer0bot');
}

/**
 * Where to send requests, first match wins:
 * 1. ZER0_BASE_URL (+ ZER0_API_KEY, ZER0_MODEL): any OpenAI-compatible server.
 * 2. zer0bot's Local API server (Settings → General → Local API server), which writes cli.json.
 * 3. OPENAI_API_KEY → api.openai.com.
 * 4. Ollama on this computer.
 */
export function findConnection(env: NodeJS.ProcessEnv = process.env, dir = appDataDir()): Connection {
  const model = env['ZER0_MODEL'] ?? null;
  if (env['ZER0_BASE_URL']) return { baseUrl: trim(env['ZER0_BASE_URL']), apiKey: env['ZER0_API_KEY'] ?? '', model, source: 'ZER0_BASE_URL' };
  const file = join(dir, 'cli.json');
  if (existsSync(file)) {
    try {
      const c = JSON.parse(readFileSync(file, 'utf8')) as { baseUrl?: string; token?: string; defaultModel?: string | null };
      if (c.baseUrl && c.token) return { baseUrl: trim(c.baseUrl), apiKey: c.token, model: model ?? c.defaultModel ?? null, source: 'zer0bot' };
    } catch {
      /* unreadable: fall through */
    }
  }
  if (env['OPENAI_API_KEY']) return { baseUrl: 'https://api.openai.com/v1', apiKey: env['OPENAI_API_KEY'], model: model ?? 'gpt-5-mini', source: 'OPENAI_API_KEY' };
  return { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model, source: 'Ollama' };
}

const trim = (u: string) => u.replace(/\/+$/, '');
