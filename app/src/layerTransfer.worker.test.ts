// Worker tests for layers between documents: Duplicate Layer to another document and drags between tabs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync } from './engine-pkg/photobaer_engine.js';
import { FakeDir } from './fake-opfs.ts';
import type { DocInfo } from './worker/types.ts';
import type { LayerPackage } from './app/layerDrag.ts';
import { DEFAULT_COLOR_SETTINGS } from './app/colorSettings.ts';

// Runs the real worker module in Node: WASM loaded up front, worker globals and OPFS faked.
initSync({ module: readFileSync(new URL('./engine-pkg/photobaer_engine_bg.wasm', import.meta.url)) });
const root = new FakeDir();
Object.defineProperty(navigator, 'storage', { value: { getDirectory: async () => root } });
Object.defineProperty(navigator, 'locks', { value: { request: (_n: string, _o: unknown, cb: (l: object) => unknown) => cb({}) } });
const replies = new Map<number, (m: { result?: unknown; error?: string }) => void>();
const g = globalThis as unknown as { postMessage(m: { id?: number; result?: unknown; error?: string }): void; onmessage: ((e: { data: unknown }) => void) | null };
g.onmessage = null;
g.postMessage = m => { if (m.id !== undefined) replies.get(m.id)?.(m); };
await import('./engine.worker.ts');

let nextId = 0;
async function call<T = DocInfo>(op: string, ...args: unknown[]): Promise<T> {
  const id = ++nextId;
  const p = new Promise<{ result?: unknown; error?: string }>(r => replies.set(id, r));
  g.onmessage!({ data: { id, op, args } });
  const r = await p;
  if (r.error) throw new Error(r.error);
  return r.result as T;
}
type Imported = DocInfo & { created: number[]; ask?: { source: string; doc: string } };

// Source A (32 x 32, red Background and a green "Layer 1" square) and target B (16 x 16, white), A active.
async function twoDocs() {
  await call('init');
  await call('setColorSettings', null);
  for (let i = 0; i < 100 && await call<DocInfo | null>('closeDoc'); i++);
  await call('newDoc', 32, 32, 8, [255, 0, 0, 255]);
  const added = await call<DocInfo & { created: number }>('addLayer', 0);
  await call('select', { kind: 'rect', x: 4, y: 6, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', added.created, 'pixels', [0, 255, 0, 255]);
  await call('selectCommand', 'deselect');
  const b = await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  const a = await call('switchDoc', b.docs[0].key);
  return { a, b, layer: added.created };
}

test('duplicateLayersTo exports from the named source even when another tab became active', async () => {
  const { a, b, layer } = await twoDocs();
  await call('switchDoc', b.key);
  const r = await call<Imported>('duplicateLayersTo', [layer], b.key, { source: a.key, colorPolicy: 'keep' });
  assert.deepEqual(r.layers.map(n => n.name), ['Background', 'Layer 1'], 'the layer from A, not a copy of B');
  assert.equal(r.created.length, 1);
});

test('importing into another open document is one undo step there and none in the source', async () => {
  const { a, b, layer } = await twoDocs();
  const labels = a.history.labels.length;
  const pkg = await call<LayerPackage>('exportLayers', [layer]);
  assert.deepEqual(pkg.bounds, [4, 6, 8, 8]);
  const r = await call<Imported>('importLayers', pkg, { doc: b.key, dx: 2, dy: 1 });
  assert.equal(r.key, a.key, 'the source stays active');
  assert.equal(r.history.labels.length, labels, 'no step in the source');
  assert.equal(r.created.length, 1);
  const t = await call('switchDoc', b.key);
  assert.deepEqual(t.layers.map(n => n.name), ['Background', 'Layer 1']);
  assert.equal(t.undoLabel, 'Duplicate Layer');
  assert.equal(t.history.labels.length, b.history.labels.length + 1);
  assert.deepEqual(await call('sample', 7, 8, 1, null), [0, 255, 0, 255]);
  const u = await call('undo');
  assert.deepEqual(u.layers.map(n => n.name), ['Background'], 'undo removes the import');
  assert.deepEqual(await call('sample', 7, 8, 1, null), [255, 255, 255, 255]);
});

test('a drop into the active document lands at the given index as one step', async () => {
  const { b, layer } = await twoDocs();
  const pkg = await call<LayerPackage>('exportLayers', [layer]);
  await call('switchDoc', b.key);
  await call('addLayer', 0);
  const r = await call<Imported>('importLayers', pkg, { parent: 0, index: 1 });
  assert.deepEqual(r.layers.map(n => n.id === r.created[0] ? 'new' : n.name), ['Background', 'new', 'Layer 1']);
  assert.equal(r.undoLabel, 'Duplicate Layer');
  const u = await call('undo');
  assert.deepEqual(u.layers.map(n => n.name), ['Background', 'Layer 1']);
});

test('Duplicate Layer to a new document opens it with only the layers, without history', async () => {
  const { a, layer } = await twoDocs();
  const r = await call<Imported>('duplicateLayersTo', [layer], 'new', { docName: 'Copy', name: 'Moved' });
  assert.equal(r.docs.length, a.docs.length + 1);
  assert.deepEqual([r.name, r.width, r.height, r.depth, r.undoLabel], ['Copy', 32, 32, 8, null]);
  assert.deepEqual(r.layers.map(n => n.name), ['Moved']);
  const back = await call('switchDoc', a.key);
  assert.equal(back.history.labels.length, a.history.labels.length, 'no step in the source');
});

test('Duplicate Layer to an open document goes through importLayers', async () => {
  const { b, layer } = await twoDocs();
  await call('duplicateLayersTo', [layer], b.key);
  const t = await call('switchDoc', b.key);
  assert.deepEqual([t.layers.length, t.undoLabel], [2, 'Duplicate Layer']);
});

test('different profiles ask when the Color Settings ask on paste; the answer imports', async () => {
  await call('init');
  await call('setColorSettings', { ...DEFAULT_COLOR_SETTINGS, askWhenPasting: true });
  for (let i = 0; i < 100 && await call<DocInfo | null>('closeDoc'); i++);
  const a = await call('newDoc', 8, 8, 8, [255, 0, 0, 255]);
  const b = await call('newDoc', 8, 8, 8, [255, 255, 255, 255]);
  await call('assignProfile', 'Adobe RGB (1998)');
  await call('switchDoc', a.key);
  const pkg = await call<LayerPackage>('exportLayers', [a.layers[0].id]);
  const r = await call<Imported>('importLayers', pkg, { doc: b.key });
  assert.ok(r.ask, 'asks');
  assert.equal(r.created.length, 0);
  await call('importLayers', pkg, { doc: b.key, colorPolicy: 'keep' });
  const t = await call('switchDoc', b.key);
  assert.equal(t.layers.length, 2);
  assert.deepEqual(await call('sample', 2, 2, 1, null), [255, 0, 0, 255], 'kept numbers');
  await call('setColorSettings', null);
});
