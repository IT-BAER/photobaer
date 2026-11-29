import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docNameOr, peekUntitled, resetUntitled, takeUntitled } from './untitled.ts';

test('untitled documents are numbered per session, peeking does not use a number', () => {
  resetUntitled();
  assert.equal(peekUntitled('Unbenannt'), 'Unbenannt-1');
  assert.equal(peekUntitled('Unbenannt'), 'Unbenannt-1');
  assert.equal(takeUntitled('Unbenannt'), 'Unbenannt-1');
  assert.equal(takeUntitled('Unbenannt'), 'Unbenannt-2');
  assert.equal(peekUntitled('Unbenannt'), 'Unbenannt-3');
});

test('a typed name keeps its number free, a blank one takes the next', () => {
  resetUntitled();
  assert.equal(docNameOr('  Poster ', 'Untitled'), 'Poster');
  assert.equal(docNameOr('', 'Untitled'), 'Untitled-1');
  assert.equal(docNameOr(undefined, 'Untitled'), 'Untitled-2');
  assert.equal(docNameOr('Untitled-3', 'Untitled'), 'Untitled-3');
  assert.equal(peekUntitled('Untitled'), 'Untitled-4');
});
