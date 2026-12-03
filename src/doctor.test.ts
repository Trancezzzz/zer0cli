import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runDoctor } from './doctor';

describe('/doctor', () => {
  it('reports the model, providers, MCP and instructions, flagging what is broken', async () => {
    const server = createServer((_req, res) => res.end(JSON.stringify({ data: [{ id: 'fast' }] })));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const providers = [{ id: 'demo', name: 'Demo', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 'k', source: 'custom' as const }];
    const cwd = mkdtempSync(join(tmpdir(), 'zer0-doc-'));
    writeFileSync(join(cwd, 'ZER0.md'), 'rules');
    try {
      const ok = await runDoctor(providers, 'demo/fast', cwd, [{ name: 'gh', state: 'failed', error: 'no token' }]);
      const by = (label: string) => ok.find((c) => c.label === label)!;
      expect(by('Model')).toMatchObject({ ok: true, detail: 'demo/fast answers' });
      expect(by('Providers').detail).toBe('Demo');
      expect(by('MCP gh')).toMatchObject({ ok: false, detail: 'failed: no token' });
      expect(by('Instructions').detail).toMatch(/^ZER0\.md/);
      expect((await runDoctor(providers, 'other/x', cwd, [])).find((c) => c.label === 'Model')).toMatchObject({ ok: false });
      expect((await runDoctor([], '', cwd, [])).find((c) => c.label === 'Model')).toMatchObject({ ok: false, detail: 'none chosen: /models' });
    } finally {
      server.close();
    }
  }, 30_000);
});
