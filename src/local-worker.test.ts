import { mkdtempSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runLocal, serveHelper } from './local-worker';

describe('the local model helper', () => {
  it('serves zer0 over a local socket, streaming text and reporting the real context size', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'zer0-helper-')), 'local-helper.json');
    let calls = 0;
    const helper = await serveHelper(file, 60_000, async (model, req, on) => {
      calls++;
      on.text?.('Hel');
      on.text?.('lo');
      return { text: `Hello from ${model} (${req.messages.length} messages)`, toolCalls: [], finish: 'stop', contextTokens: 32768 };
    });
    process.env['ZER0_HELPER_FILE'] = file;
    try {
      let streamed = '';
      const turn = await runLocal('qwen', { messages: [{ role: 'user', content: 'hi' }] }, { text: (t) => (streamed += t) }, new AbortController().signal);
      expect(streamed).toBe('Hello');
      expect(turn).toMatchObject({ text: 'Hello from qwen (1 messages)', contextTokens: 32768 });
      // A second message reuses the same helper (the model stays loaded).
      await runLocal('qwen', { messages: [{ role: 'user', content: 'again' }] }, {}, new AbortController().signal);
      expect(calls).toBe(2);
    } finally {
      delete process.env['ZER0_HELPER_FILE'];
    }

    // Without the token from zer0's settings, the helper hangs up.
    const { port } = JSON.parse(readFileSync(file, 'utf8')) as { port: number };
    const closed = await new Promise<boolean>((resolve) => {
      const s = connect(port, '127.0.0.1', () => s.write(`${JSON.stringify({ token: 'wrong' })}\n${JSON.stringify({ id: 1, type: 'chat', model: 'x', messages: [] })}\n`));
      s.on('data', () => resolve(false));
      s.on('close', () => resolve(true));
    });
    expect(closed).toBe(true);
    expect(calls).toBe(2);
    helper.close();
  }, 30_000);
});
