import { test } from 'node:test';
import assert from 'node:assert/strict';
import { affEncoding, decodeDictionary, nextMisspelling, Speller, spellWords } from './spell.ts';

const AFF = `# tiny English
SET UTF-8
TRY esianrtolcdugmphbyfvkwz
KEEPCASE K
NOSUGGEST N
FORBIDDENWORD F
COMPOUNDFLAG C
COMPOUNDMIN 3
REP 1
REP f ph
PFX A Y 1
PFX A 0 re .
PFX U N 1
PFX U 0 un .
SFX S Y 3
SFX S y ies [^aeiou]y
SFX S 0 s [aeiou]y
SFX S 0 s [^y]
SFX D Y 2
SFX D 0 ed [^ey]
SFX D 0 d e
`;
const DIC = `12
work/ADS
try/S
play/S
create/AD
kind/UD
phone/S
OpenOffice/K
damn/N
teh/F
foot/C
ball/C
a\\/b
`;
const sp = new Speller(AFF, DIC);

test('affixes: suffixes with strip and conditions, prefixes, cross products', () => {
  for (const w of ['work', 'works', 'worked', 'rework', 'reworks', 'reworked', 'tries', 'plays', 'created', 'recreated', 'unkind', 'kinded', 'a/b'])
    assert.ok(sp.check(w), w);
  for (const w of ['trys', 'tryed', 'played', 'creates', 'unkinded', 'reworkeds', 'wor', 'ed'])
    assert.ok(!sp.check(w), w);
});

test('expand lists every form a dictionary word generates', () => {
  assert.deepEqual(sp.expand('work').sort(), ['rework', 'reworked', 'reworks', 'work', 'worked', 'works']);
  assert.deepEqual(sp.expand('try'), ['try', 'tries']);
  assert.deepEqual(sp.expand('kind').sort(), ['kind', 'kinded', 'unkind']);
  assert.deepEqual(sp.expand('nope'), []);
});

test('case: capitalized and all-caps words, KEEPCASE, FORBIDDENWORD, compounds', () => {
  for (const w of ['Work', 'WORKS', 'Reworked', 'OpenOffice', 'damn', 'football', 'footfoot', 'Football'])
    assert.ok(sp.check(w), w);
  for (const w of ['wOrk', 'openoffice', 'OPENOFFICE', 'teh', 'Teh', 'footwork', 'fooball'])
    assert.ok(!sp.check(w), w);
});

test('suggestions: TRY edits, REP, word splits, edit distance two, case and NOSUGGEST', () => {
  assert.equal(sp.suggest('wrok')[0], 'work');
  assert.ok(sp.suggest('reworkd').includes('reworked'));
  assert.ok(sp.suggest('fones').includes('phones'));
  assert.ok(sp.suggest('workplay').includes('work play'));
  assert.ok(sp.suggest('kreete').includes('create'), 'two substitutions');
  assert.equal(sp.suggest('Wrok')[0], 'Work');
  assert.equal(sp.suggest('WROK')[0], 'WORK');
  assert.ok(!sp.suggest('damm').includes('damn'));
  assert.deepEqual(sp.suggest('work'), []);
});

test('added words and the long, numeric and alias flag formats', () => {
  const s = new Speller('SET UTF-8\n', '1\nhello\n');
  assert.ok(!s.check('photobaer'));
  s.add('photobaer');
  assert.ok(s.check('photobaer') && s.check('Photobaer'));
  const long = new Speller('FLAG long\nSFX Aa Y 1\nSFX Aa 0 s .\nPFX Bb Y 1\nPFX Bb 0 un .\n', '1\ncat/AaBb\n');
  assert.ok(long.check('cats') && long.check('uncats') && !long.check('cat s'));
  const num = new Speller('FLAG num\nSFX 101 Y 1\nSFX 101 0 s .\n', '1\ndog/7,101\n');
  assert.ok(num.check('dogs'));
  const af = new Speller('AF 2\nAF S\nAF SD\nSFX S Y 1\nSFX S 0 s .\nSFX D Y 1\nSFX D 0 ed .\n', '2\njump/2\nwalk/1\n');
  assert.ok(af.check('jumped') && af.check('walks') && !af.check('walked'));
});

test('encodings: SET picks the decoder for both files', () => {
  const latin = Uint8Array.from([...'SET ISO8859-1\nTRY \xfc\n'].map(c => c.charCodeAt(0)));
  assert.equal(affEncoding(latin), 'iso-8859-1');
  assert.equal(decodeDictionary(Uint8Array.from([0x67, 0x72, 0xfc, 0x6e]), 'iso-8859-1'), 'grün');
  assert.equal(affEncoding(new TextEncoder().encode('TRY abc\n')), 'iso-8859-1', 'Hunspell default');
  assert.equal(affEncoding(new TextEncoder().encode('SET UTF-8\n')), 'utf-8');
});

test('spellWords skips numbers and keeps apostrophes; nextMisspelling walks the layers in order', () => {
  assert.deepEqual(spellWords("It's 2nd 42 l'eau-de vie"), [[0, 4], [12, 17], [18, 20], [21, 24]]);
  const layers = [{ id: 1, text: 'work wrok' }, { id: 2, text: 'teh plays' }, { id: 3, text: 'works' }];
  const ok = (w: string) => sp.check(w);
  assert.deepEqual(nextMisspelling(layers, ok, null), { id: 1, start: 5, end: 9 });
  assert.deepEqual(nextMisspelling(layers, ok, { id: 1, start: 5, end: 9 }), { id: 2, start: 0, end: 3 });
  assert.equal(nextMisspelling(layers, ok, { id: 2, start: 0, end: 3 }), null, 'no wrap past the last layer');
  assert.equal(nextMisspelling(layers, w => w === 'wrok' || ok(w), null)?.id, 2, 'ignored words are skipped');
});
