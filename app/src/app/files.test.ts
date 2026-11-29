import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addRecent, isRaw, kindOf, recentAge, saveFormat, saveRoute, type Recent } from './files.ts';

// A fake handle: entries with the same path are the same file.
const h = (path: string) => ({ name: path.split('/').at(-1)!, isSameEntry: async (o: { path?: string }) => o.path === path, path }) as unknown as FileSystemFileHandle;
const rec = (path: string, time: number): Recent => ({ name: path.split('/').at(-1)!, kind: kindOf(path), handle: h(path), time });

test('kindOf and saveFormat follow the extension, case-insensitive', () => {
  assert.equal(kindOf('a.psd'), 'psd');
  assert.equal(kindOf('a.png'), 'image');
  assert.equal(kindOf('a.PSB'), 'psd');
  assert.equal(saveFormat('x.PSD'), 'psd');
  assert.equal(saveFormat('x.Exr'), 'exr');
  for (const f of ['psb', 'hdr', 'ico', 'tiff', 'bmp', 'tga'] as const) assert.equal(saveFormat(`x.${f}`), f);
  assert.equal(saveFormat('x.TIF'), 'tiff');
  assert.equal(saveFormat('x'), null);
  assert.equal(saveFormat('x.png'), null);
});

test('saveRoute writes back only to a cleanly opened .psd outside Edit Contents', () => {
  assert.equal(saveRoute(undefined, false), 'saveAs');
  assert.equal(saveRoute({ kind: 'psd', warned: false }, false), 'write');
  assert.equal(saveRoute({ kind: 'psd', warned: true }, false), 'saveAs');
  assert.equal(saveRoute({ kind: 'image', warned: false }, false), 'saveAs');
  assert.equal(saveRoute({ kind: 'psd', warned: false }, true), 'saveAs');
});

test('addRecent puts the entry first, drops the same file, caps at 10', async () => {
  let list: Recent[] = [];
  for (let i = 0; i < 12; i++) list = await addRecent(list, rec(`/d/f${i}.png`, i));
  assert.equal(list.length, 10);
  assert.deepEqual(list.map(r => r.time), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  list = await addRecent(list, rec('/d/f5.png', 99));
  assert.equal(list.length, 10);
  assert.deepEqual(list.slice(0, 3).map(r => r.time), [99, 11, 10]);
  assert.equal(list.filter(r => r.name === 'f5.png').length, 1);
  list = await addRecent(list, rec('/e/f5.png', 100));
  assert.equal(list.filter(r => r.name === 'f5.png').length, 2, 'same name, other folder is another file');
});

test('Recent File List Contains caps the list (Preferences > File Handling)', async () => {
  const { DEFAULT_PREFERENCES, setPreferences } = await import('../shell/preferences.ts');
  (globalThis as { localStorage?: unknown }).localStorage ??= { getItem: () => null, setItem: () => {} };
  setPreferences({ ...DEFAULT_PREFERENCES, recentFiles: 3 });
  let list: Recent[] = [];
  for (let i = 0; i < 5; i++) list = await addRecent(list, rec(`/d/g${i}.png`, i));
  assert.deepEqual(list.map(r => r.time), [4, 3, 2]);
  setPreferences({ ...DEFAULT_PREFERENCES, recentFiles: 0 });
  assert.equal((await addRecent(list, rec('/d/h.png', 9))).length, 0);
  setPreferences(DEFAULT_PREFERENCES);
});

test('addRecent keeps the earlier thumbnail of the same file when the new entry has none', async () => {
  const old = new Blob(['old']), fresh = new Blob(['new']);
  let list = await addRecent([], { ...rec('/d/a.png', 1), thumb: old });
  list = await addRecent(list, rec('/d/a.png', 2));
  assert.equal(list.length, 1);
  assert.equal(list[0].time, 2);
  assert.equal(list[0].thumb, old);
  list = await addRecent(list, { ...rec('/d/a.png', 3), thumb: fresh });
  assert.equal(list[0].thumb, fresh);
  list = await addRecent(list, rec('/e/a.png', 4));
  assert.equal(list[0].thumb, undefined, 'another file does not inherit the thumbnail');
});

test('recentAge picks the largest whole unit for the start screen', () => {
  const now = Date.UTC(2026, 10, 13, 12);
  assert.deepEqual(recentAge(now - 20_000, now), [0, 'minute']);
  assert.deepEqual(recentAge(now - 5 * 60_000, now), [-5, 'minute']);
  assert.deepEqual(recentAge(now - 3 * 3_600_000, now), [-3, 'hour']);
  assert.deepEqual(recentAge(now - 2 * 86_400_000, now), [-2, 'day']);
  assert.deepEqual(recentAge(now - 40 * 86_400_000, now), [-1, 'month']);
  assert.deepEqual(recentAge(now - 800 * 86_400_000, now), [-2, 'year']);
  assert.deepEqual(recentAge(now + 60_000, now), [0, 'minute'], 'a clock skew into the future reads as now');
});

test('addRecent keeps the list when a stored handle cannot compare', async () => {
  const broken = { ...rec('/d/x.png', 1), handle: { name: 'x.png', isSameEntry: async () => { throw new Error('gone'); } } as unknown as FileSystemFileHandle };
  const list = await addRecent([broken], rec('/d/y.png', 2));
  assert.deepEqual(list.map(r => r.name), ['y.png', 'x.png']);
});

test('isRaw takes the camera raw extensions the develop dialog opens', () => {
  for (const x of ['dng', 'CR2', 'cr3', 'nef', 'arw', 'pef', 'orf', 'RAF', 'rw2']) assert.equal(isRaw(`photo.${x}`), true);
  for (const x of ['tif', 'jpg', 'dng.png']) assert.equal(isRaw(`photo.${x}`), false);
});
