import { describe, expect, it } from 'vitest';
import { backspace, cleanPaste, del, deleteWordLeft, end, home, insert, killToEnd, killToStart, vertical, wordLeft, wordRight } from './editor';

const at = (value: string, cursor = value.length) => ({ value, cursor });

describe('prompt editing', () => {
  it('backspace deletes left, delete deletes right', () => {
    expect(backspace(at('abc', 2))).toEqual(at('ac', 1));
    expect(del(at('abc', 1))).toEqual(at('ac', 1));
    expect(backspace(at('abc', 0))).toEqual(at('abc', 0));
    expect(del(at('abc'))).toEqual(at('abc'));
  });

  it('inserts at the cursor, including pasted multi-line text', () => {
    expect(insert(at('ad', 1), 'bc')).toEqual(at('abcd', 3));
    expect(cleanPaste('one\r\ntwo\rthree\tx')).toBe('one\ntwo\nthree  x');
  });

  it('moves and deletes by word', () => {
    const e = at('fix the login-bug now', 17); // just after "bug"
    expect(wordLeft(e).cursor).toBe(14); // start of "bug"
    expect(wordRight(at('fix the login', 3)).cursor).toBe(7); // end of "the"
    expect(deleteWordLeft(e)).toEqual(at('fix the login- now', 14));
  });

  it('home/end and kill work on the current line of a multi-line message', () => {
    const e = at('first line\nsecond line', 15); // inside "second"
    expect(home(e).cursor).toBe(11);
    expect(end(e).cursor).toBe(22);
    expect(killToStart(e)).toEqual(at('first line\nnd line', 11));
    expect(killToEnd(e)).toEqual(at('first line\nseco', 15));
  });

  it('up/down move between lines and hand over to history at the edges', () => {
    const e = at('short\na longer line', 15); // column 9 of line 2
    expect(vertical(e, -1)).toEqual(at('short\na longer line', 5)); // clamped to the end of "short"
    expect(vertical(at('short\na longer line', 2), 1)).toEqual(at('short\na longer line', 8));
    expect(vertical(at('one line', 3), -1)).toBeNull();
    expect(vertical(e, 1)).toBeNull();
  });
});
