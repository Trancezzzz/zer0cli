import { describe, expect, it } from 'vitest';
import type { Message } from './api';
import { contextBudget, fitContext } from './context';

const turn = (n: number, toolOut: string): Message[] => [
  { role: 'user', content: `task ${n}` },
  { role: 'assistant', content: null, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: `c${n}`, content: toolOut },
  { role: 'assistant', content: `done ${n}` },
];

describe('fitContext', () => {
  const sys: Message = { role: 'system', content: 'sys' };

  it('leaves requests that fit untouched', () => {
    const ms = [sys, ...turn(1, 'short')];
    expect(fitContext(ms, 10_000)).toBe(ms);
  });

  it('first trims old tool outputs to a preview, keeping recent ones whole', () => {
    const big = 'x'.repeat(5000);
    const ms = [sys, ...turn(1, big), ...turn(2, big), ...turn(3, 'recent')];
    const out = fitContext(ms, 9000);
    expect((out[3] as { content: string }).content).toMatch(/^x{600}\n… \[4400 characters trimmed/);
    expect(out).toHaveLength(ms.length);
    expect(out.at(-2)).toEqual({ role: 'tool', tool_call_id: 'c3', content: 'recent' });
  });

  it('then drops whole early turns, never splitting a tool call from its result, and says so', () => {
    const ms = [sys, ...turn(1, 'a'.repeat(1000)), ...turn(2, 'b'.repeat(1000)), ...turn(3, 'c'.repeat(1000))];
    const out = fitContext(ms, 1500);
    expect(out[0]).toBe(sys);
    expect(out[1]).toMatchObject({ role: 'user' });
    expect((out[1] as { content: string }).content).toMatch(/^\(Earlier parts of this conversation were trimmed[\s\S]*task 3$/);
    expect(out.slice(2).map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant']); // the last turn, whole
  });

  it('gives local models a small budget and honours ZER0_CONTEXT_CHARS', () => {
    expect(contextBudget('gguf', {})).toBeLessThan(contextBudget(undefined, {}));
    expect(contextBudget(undefined, { ZER0_CONTEXT_CHARS: '5000' })).toBe(5000);
  });
});
