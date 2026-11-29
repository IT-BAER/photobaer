import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAR_PRESETS, addCustomAspect, aspectChoice, deleteCustomAspect, parseCustomAspects } from './pixelAspect.ts';

test('the presets are the video pixel aspect ratios, square first', () => {
  assert.deepEqual(PAR_PRESETS.map(p => p[0]), [1, 0.91, 1.09, 1.21, 1.33, 1.46, 2, 1.5]);
});

test('aspectChoice checks a custom entry first, then the preset a file ratio rounds to', () => {
  const custom = [{ name: 'Mine', ratio: 1.25 }, { name: 'Near PAL', ratio: 1.09 }];
  assert.deepEqual(aspectChoice(1.25, custom), { custom: 'Mine' });
  assert.deepEqual(aspectChoice(1.09, custom), { custom: 'Near PAL' });
  assert.deepEqual(aspectChoice(1, []), { preset: 1 });
  // Exact video values in files land on their rounded preset.
  assert.deepEqual(aspectChoice(10 / 11, []), { preset: 0.91 });
  assert.deepEqual(aspectChoice(1.4587, []), { preset: 1.46 });
  assert.equal(aspectChoice(3.7, []), null);
});

test('custom entries keep valid unique names and factors from 0.1 to 10', () => {
  assert.deepEqual(parseCustomAspects(JSON.stringify([
    { name: 'A', ratio: 1.2 }, { name: 'A', ratio: 1.3 }, { name: '', ratio: 1 }, { name: 'B', ratio: 11 }, { name: 'C', ratio: 0.1 }, 'x', { name: 'D' },
  ])), [{ name: 'A', ratio: 1.2 }, { name: 'C', ratio: 0.1 }]);
  assert.deepEqual(parseCustomAspects('not json'), []);
  assert.deepEqual(parseCustomAspects(null), []);
  const list = addCustomAspect([{ name: 'A', ratio: 1.2 }], ' A ', 1.4);
  assert.deepEqual(list, [{ name: 'A', ratio: 1.4 }], 'the same name replaces the entry');
  assert.deepEqual(addCustomAspect(list, 'B', 2), [{ name: 'A', ratio: 1.4 }, { name: 'B', ratio: 2 }]);
  assert.throws(() => addCustomAspect(list, 'C', 12));
  assert.throws(() => addCustomAspect(list, '  ', 2));
  assert.deepEqual(deleteCustomAspect(list, 'A'), []);
});
