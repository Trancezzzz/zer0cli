import { describe, expect, it } from 'vitest';
import { applyEdit } from './edit-match';

describe('applyEdit', () => {
  it('replaces an exact, unique match', () => {
    expect(applyEdit('a = 1\nb = 2\n', 'b = 2', 'b = 3')).toEqual({ text: 'a = 1\nb = 3\n', count: 1 });
  });

  it('matches a \\n snippet in a CRLF file and keeps the CRLF endings', () => {
    const file = 'function f() {\r\n  return 1;\r\n}\r\n';
    expect(applyEdit(file, '  return 1;\n}', '  return 2;\n}')).toEqual({ text: 'function f() {\r\n  return 2;\r\n}\r\n', count: 1 });
  });

  it('ignores trailing spaces the model dropped', () => {
    const file = 'if (x) {   \n  go();\n}\n';
    expect(applyEdit(file, 'if (x) {\n  go();', 'if (y) {\n  go();')).toEqual({ text: 'if (y) {\n  go();\n}\n', count: 1 });
  });

  it('drops line numbers copied from read_file output', () => {
    const file = 'def add(a, b):\r\n    return a - b\r\n';
    expect(applyEdit(file, '    1  def add(a, b):\n    2      return a - b', '    1  def add(a, b):\n    2      return a + b')).toEqual({ text: 'def add(a, b):\r\n    return a + b\r\n', count: 1 });
  });

  it('refuses ambiguous edits unless replaceAll, and reports misses', () => {
    expect(applyEdit('x\nx\n', 'x', 'y')).toEqual({ error: 'ambiguous', count: 2 });
    expect(applyEdit('x\nx\n', 'x', 'y', true)).toEqual({ text: 'y\ny\n', count: 2 });
    expect(applyEdit('abc', 'zzz', 'y')).toEqual({ error: 'not-found', count: 0 });
  });
});
