import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { textOf, withAttachments } from './attach';

const dir = mkdtempSync(join(tmpdir(), 'zer0-attach-'));
writeFileSync(join(dir, 'notes.txt'), 'hello file');
writeFileSync(join(dir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
writeFileSync(join(dir, 'big.jpg'), Buffer.alloc(5 * 1024 * 1024 + 1));

describe('withAttachments', () => {
  it('inlines text files and leaves unknown mentions alone', () => {
    const out = withAttachments('read @notes.txt and @missing.md', dir, ' [plan]');
    expect(out).toBe('read @notes.txt and @missing.md\n\n<file path="notes.txt">\nhello file\n</file> [plan]');
  });

  it('sends images as data URLs', () => {
    const out = withAttachments('what is @pic.png', dir);
    expect(out).toEqual([
      { type: 'text', text: 'what is @pic.png' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw==' } },
    ]);
    expect(textOf(out)).toBe('what is @pic.png\n[image attached]');
  });

  it('skips oversized images with a note', () => {
    expect(withAttachments('@big.jpg', dir)).toBe("@big.jpg\n\n(big.jpg is larger than 5 MB, so it wasn't attached.)");
  });
});
