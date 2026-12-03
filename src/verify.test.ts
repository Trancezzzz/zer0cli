import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { projectFacts, runTurn, type Session } from './agent';
import { createTools } from './tools';
import { findTsc, quickChecks, resolvesImport, typeCheck } from './verify';

const signal = () => new AbortController().signal;
// Inside this repo, so the project's TypeScript (node_modules/typescript) is found like a real project's.
const fixtures = join(import.meta.dirname, '..', 'test-fixtures', 'verify-tmp');
afterAll(() => rmSync(fixtures, { recursive: true, force: true }));
const project = (files: Record<string, string>) => {
  mkdirSync(fixtures, { recursive: true });
  const root = mkdtempSync(join(fixtures, 'p-'));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
};

describe('checking changed files', () => {
  it('finds curly quotes used as code quotes and imports of files that do not exist', () => {
    const root = project({
      'vite.config.ts': "import { defineConfig } from ’vite’;\nexport default defineConfig({ base: ’/’ });\n",
      'src/eyeBlink.ts': "import { ACI } from './aci';\n// don’t count “quotes” in comments\nexport const s = 'it’s fine inside words';\n",
      'src/main.ts': "import { EyeBlink } from './eyeBlink.js';\nimport './style.css?inline';\nimport x from 'vite';\n",
      'src/style.css': 'body{}',
      'bad.json': '{ "a": 1, }',
    });
    const files = ['vite.config.ts', 'src/eyeBlink.ts', 'src/main.ts', 'bad.json'].map((f) => join(root, f));
    expect(quickChecks(root, files).map((p) => `${p.file}:${p.line ?? ''} ${p.message.split(' (')[0]}`)).toEqual([
      'vite.config.ts:1 uses curly quotes',
      `src/eyeBlink.ts:1 imports "./aci", which doesn't exist`,
      "bad.json: isn't valid JSON: Expected double-quoted property name in JSON at position 10",
    ]);
    expect(resolvesImport(join(root, 'src/main.ts'), './eyeBlink.js')).toBe(true); // .js → .ts, like TypeScript
  });

  it("type-checks with the project's own TypeScript", async () => {
    const root = project({ 'a.ts': 'export const n: number = "text";\n', 'b.ts': 'export const ok: string = "fine";\n' });
    expect(findTsc(root)).toBeTruthy();
    const errors = await typeCheck(root, [join(root, 'a.ts'), join(root, 'b.ts')], signal());
    expect(errors).toHaveLength(1);
    expect(errors![0]).toMatch(/a\.ts\(1,14\): error TS2322/);
    expect(await typeCheck(root, [join(root, 'b.ts')], signal())).toEqual([]);
    expect(await typeCheck(root, [join(root, 'notes.md')], signal())).toBeNull(); // nothing to type-check
  }, 60_000);

  it('describes the project to the model from its own files', () => {
    const root = project({
      'package.json': JSON.stringify({ type: 'module', scripts: { build: 'vite build', typecheck: 'tsc --noEmit' }, devDependencies: { typescript: '5', vite: '7' } }),
      'pnpm-lock.yaml': '',
    });
    const facts = projectFacts(root).join('\n');
    expect(facts).toContain('This project: TypeScript (ES modules), pnpm, uses vite.');
    expect(facts).toContain("Dependencies aren't installed yet (run pnpm install first)");
    expect(facts).toContain('build = vite build; typecheck = tsc --noEmit');
    expect(facts).toContain('TypeScript rules: every import must point at a file that exists');
    expect(projectFacts(project({ 'notes.txt': '' }))[0]).toMatch(/^No project files here yet/);
  });

  it("won't let the model finish while its changes are broken", async () => {
    const root = project({});
    const requests: { messages: { role: string; content: string }[] }[] = [];
    const replies = [
      { tool: ['write_file', { path: 'src/main.ts', content: "import { helper } from './helper';\nhelper();\n" }] },
      { text: 'Done! Created src/main.ts.' }, // too early: ./helper doesn't exist
      { tool: ['write_file', { path: 'src/helper.ts', content: 'export function helper(): void {}\n' }] },
      { text: 'Fixed: added src/helper.ts.' },
    ];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        requests.push(JSON.parse(body));
        const r = replies[requests.length - 1] ?? { text: 'out of script' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = 'tool' in r
          ? { tool_calls: [{ index: 0, id: `c${requests.length}`, function: { name: r.tool![0], arguments: JSON.stringify(r.tool![1]) } }] }
          : { content: r.text };
        res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: 'tool' in r ? 'tool_calls' : 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const providers = [{ id: 't', name: 'T', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: '', source: 'custom' as const }];
    const session: Session = { messages: [{ role: 'system', content: 'sys' }], model: 't/m', trusted: new Set(), autoApprove: true, usage: { input: 0, output: 0 }, cwd: root };
    const steps: string[] = [];
    let text = '';
    await runTurn(providers, session, createTools(root), 'make main.ts', { text: (t) => (text += t), toolStart: () => {}, toolEnd: (n, r) => steps.push(`${n}: ${r.summary}`), approve: async () => 'yes' }, signal());
    server.close();
    expect(steps.filter((s) => s.startsWith('verify'))).toEqual(['verify: 1 problem found · fixing', 'verify: no problems (types checked)']);
    expect(requests[2]!.messages.at(-1)!.content).toContain(`src/main.ts:1: imports "./helper", which doesn't exist`);
    expect(text).toContain('Fixed: added src/helper.ts.');
  }, 60_000);
});
