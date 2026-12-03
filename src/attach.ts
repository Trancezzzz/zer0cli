import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { Part } from './api';

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_TEXT = 100_000;

/**
 * A message with its @mentions attached: text files go in as <file> blocks, images as real images
 * (for models that can see). Returns plain text when nothing is an image.
 */
export function withAttachments(text: string, cwd: string, suffix = ''): string | Part[] {
  const mentions = [...new Set([...text.matchAll(/(?:^|\s)@([^\s@]+)/g)].map((m) => m[1]!))];
  const files: string[] = [];
  const images: Part[] = [];
  const notes: string[] = [];
  for (const p of mentions) {
    const full = resolve(cwd, p);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const type = IMAGE_TYPES[extname(full).toLowerCase()];
    if (type) {
      if (statSync(full).size > MAX_IMAGE) notes.push(`(${p} is larger than 5 MB, so it wasn't attached.)`);
      else images.push({ type: 'image_url', image_url: { url: `data:${type};base64,${readFileSync(full).toString('base64')}` } });
      continue;
    }
    try {
      files.push(`<file path="${p}">\n${readFileSync(full, 'utf8').slice(0, MAX_TEXT)}\n</file>`);
    } catch {
      /* unreadable: leave the mention as plain text */
    }
  }
  const body = [text, ...files, ...notes].join('\n\n') + suffix;
  return images.length ? [{ type: 'text', text: body }, ...images] : body;
}

/** The text of a message (images dropped), for models and places that only take text. */
export const textOf = (content: string | Part[] | null): string =>
  typeof content === 'string' || content === null ? (content ?? '') : content.map((p) => (p.type === 'text' ? p.text : '[image attached]')).join('\n');
