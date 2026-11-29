import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchName, uniqueName, type NamePart } from './batchNaming.ts';

const date = new Date(2026, 10, 28);
const at = (parts: NamePart[], serial = 1, name = 'Beach Photo', ext = 'jpg') => batchName(parts, { name, serial, date, ext });

test('file naming joins up to six parts: name cases, serials, letters, dates, extension and text', () => {
  assert.equal(at([{ t: 'name' }, { t: 'ext' }]), 'Beach Photo.jpg');
  assert.equal(at([{ t: 'lname' }, { text: '_' }, { t: 'serial3' }, { t: 'EXT' }], 7), 'beach photo_007.JPG');
  assert.equal(at([{ t: 'NAME' }, { t: 'serial1' }, { t: 'ext' }], 12), 'BEACH PHOTO12.jpg');
  assert.equal(at([{ t: 'letter' }], 1) + at([{ t: 'letter' }], 26) + at([{ t: 'LETTER' }], 27), 'azAA');
  assert.equal(at([{ t: 'mmddyy' }, { text: '-' }, { t: 'yyyymmdd' }, { text: '-' }, { t: 'ddmm' }]), '112826-20261128-2811');
  assert.equal(at([{ t: 'yymmdd' }, { t: 'yyddmm' }, { t: 'ddmmyy' }, { t: 'mmdd' }]), '261128262811281126' + '1128');
  assert.equal(at([{ t: 'name' }, { t: 'serial2' }, { t: 'serial4' }, { t: 'ext' }, { text: 'x' }, { text: 'y' }, { text: 'dropped' }], 3), 'Beach Photo030003.jpgxy');
  // Characters a file name cannot hold become underscores; an empty name falls back to the document name.
  assert.equal(at([{ text: 'a/b:c' }, { t: 'ext' }]), 'a_b_c.jpg');
  assert.equal(at([{ t: 'ext' }]), 'Beach Photo.jpg');
});

test('same-named outputs get a numbered suffix instead of overwriting', () => {
  const used = new Set<string>();
  assert.deepEqual(['a.png', 'a.png', 'A.PNG', 'b', 'b'].map(n => uniqueName(n, used)), ['a.png', 'a (2).png', 'A (3).PNG', 'b', 'b (2)']);
});
