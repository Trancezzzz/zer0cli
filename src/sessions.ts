import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from './api';
import { appDataDir } from './config';

/** What the transcript shows (the API messages hold what the model sees). */
export type Entry =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; name?: string; description: string; ok: boolean; summary: string; diff?: string[]; ms?: number; output?: string }
  | { kind: 'todos'; items: { content: string; status: 'pending' | 'in_progress' | 'done' }[] }
  | { kind: 'thought'; ms: number }
  | { kind: 'shell'; command: string; output: string; ok: boolean }
  | { kind: 'info'; text: string }
  | { kind: 'error'; text: string };

export type Agent = 'build' | 'plan';

export interface SavedSession {
  id: string;
  title: string;
  cwd: string;
  model: string;
  agent: Agent;
  createdAt: number;
  updatedAt: number;
  messages: Message[];
  entries: Entry[];
  usage: { input: number; output: number };
}

export const sessionsDir = (dir = appDataDir()) => join(dir, 'cli-sessions');

export function newSession(cwd: string, model: string, system: string): SavedSession {
  const now = Date.now();
  return { id: randomUUID(), title: 'New session', cwd, model, agent: 'build', createdAt: now, updatedAt: now, messages: [{ role: 'system', content: system }], entries: [], usage: { input: 0, output: 0 } };
}

/** First words of the first message, like a chat title. */
export const titleFrom = (text: string) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 60 ? `${t.slice(0, 57)}…` : t || 'New session';
};

export function saveSession(s: SavedSession, dir = sessionsDir()) {
  if (!s.entries.length) return; // nothing worth keeping yet
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${s.id}.json`), JSON.stringify({ ...s, updatedAt: Date.now() }));
}

/** Newest first; this folder's sessions unless `all`. Unreadable files are skipped. */
export function listSessions(cwd: string, all = false, dir = sessionsDir()): SavedSession[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  return files
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(dir, f), 'utf8')) as SavedSession];
      } catch {
        return [];
      }
    })
    .filter((s) => all || s.cwd === cwd)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export const deleteSession = (id: string, dir = sessionsDir()) => rmSync(join(dir, `${id}.json`), { force: true });

/**
 * A session for `zer0 --resume <query>`: an id (or its first characters), else words from the title.
 * This folder's sessions first, then any folder (the caller checks the folder matches).
 */
export function findSession(query: string, cwd: string, dir = sessionsDir()): SavedSession | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  for (const list of [listSessions(cwd, false, dir), listSessions(cwd, true, dir)]) {
    const hit = (q.length >= 4 && list.find((s) => s.id.toLowerCase().startsWith(q))) || list.find((s) => s.title.toLowerCase().includes(q));
    if (hit) return hit;
  }
  return undefined;
}
