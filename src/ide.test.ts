import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findIde, ideContext, ideNote, ideStatus, type IdeContext } from './ide';

describe('the VS Code link', () => {
  it("finds the editor that has this project open, ignores others, and tidies up closed ones", () => {
    const dir = mkdtempSync(join(tmpdir(), 'zer0-ide-'));
    mkdirSync(join(dir, 'ide'));
    const project = join(tmpdir(), 'proj');
    writeFileSync(join(dir, 'ide', '1.json'), JSON.stringify({ port: 1, token: 't', pid: process.pid, ide: 'VS Code', folders: [join(tmpdir(), 'other')] }));
    writeFileSync(join(dir, 'ide', '2.json'), JSON.stringify({ port: 2, token: 't', pid: process.pid, ide: 'VS Code', folders: [project] }));
    writeFileSync(join(dir, 'ide', '3.json'), JSON.stringify({ port: 3, token: 't', pid: 999_999_999, ide: 'VS Code', folders: [project] })); // closed
    expect(findIde(join(project, 'src'), dir)?.port).toBe(2); // a subfolder of the open folder counts
    expect(existsSync(join(dir, 'ide', '3.json'))).toBe(false);
    expect(findIde(join(tmpdir(), 'elsewhere'), dir)).toBeNull();
  });

  it("asks the editor with its token, and tells the model what's selected and what's wrong", async () => {
    const shown = { file: join(tmpdir(), 'proj', 'src', 'app.ts'), language: 'typescript', selection: { text: 'const x = y;', startLine: 4, endLine: 5 }, diagnostics: [{ line: 4, severity: 'error', message: "Cannot find name 'y'." }, { line: 9, severity: 'warning', message: 'unused' }], openFiles: [] };
    const server = createServer((req, res) => (req.headers['x-zer0-token'] === 'secret' ? res.end(JSON.stringify(shown)) : res.writeHead(403).end()));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
      const ctx = (await ideContext({ port, token: 'secret', pid: process.pid, ide: 'VS Code', folders: [] }))!;
      expect(ideStatus(ctx)).toBe('VS Code · app.ts (2 lines selected)');
      const note = ideNote(ctx, join(tmpdir(), 'proj'))!;
      expect(note).toContain('the user has lines 4-5 of src/app.ts selected');
      expect(note).toContain('```typescript\nconst x = y;\n```');
      expect(note).toContain("VS Code shows 1 error in it: line 4: Cannot find name 'y'.");
      expect(await ideContext({ port, token: 'wrong', pid: process.pid, ide: 'VS Code', folders: [] })).toBeNull();
    } finally {
      server.close();
    }
    const open: IdeContext = { ide: 'VS Code', file: join(tmpdir(), 'proj', 'a.ts'), language: 'typescript', selection: null, diagnostics: [], openFiles: [] };
    expect(ideNote(open, join(tmpdir(), 'proj'))).toBe('(The user has a.ts open in VS Code.)');
    expect(ideNote({ ...open, file: null }, tmpdir())).toBeNull();
  });
});
