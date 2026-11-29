// Worker tests for the Background layer's colour and conversions: the document's background colour in action
// replays and the Liquify commit, Duplicate (merged only), and EXR/HDR open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync } from './engine-pkg/photobaer_engine.js';
import { FakeDir } from './fake-opfs.ts';
import { encodeHdr } from './formats.ts';
import { withBackground, type ActionStep } from './actions.ts';
import type { DocInfo } from './worker/types.ts';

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
const px = (x: number, y: number) => call<number[]>('sample', x, y, 1, null);

test('withBackground replaces the colour argument of ops that take one and leaves the rest alone', () => {
  assert.deepEqual(withBackground({ op: 'revealAll', args: [[255, 255, 255]] }, [1, 2, 3]).args, [[1, 2, 3]]);
  assert.deepEqual(withBackground({ op: 'applyFilter', args: [1, 'pixels', {}, 'Offset'] }, [1, 2, 3]).args.slice(7), [[1, 2, 3]]);
  const keep = { op: 'fill', args: [1] };
  assert.equal(withBackground(keep, [1, 2, 3]), keep);
  assert.equal(withBackground({ op: 'toString', args: [] }, [1, 2, 3]).args.length, 0);
  assert.equal(withBackground(keep, undefined), keep);
});

test('an action replay fills the Background with the current background colour, not the recorded one', async () => {
  await call('init');
  await call('newDoc', 16, 8, 8, [255, 255, 255, 255]);
  const offset = { kind: 'other.offset', params: { horizontal: 5, vertical: 0, undefinedAreas: 'setToBackground' } };
  // Recorded with white, replayed with blue.
  const step: ActionStep = { id: 's', label: 'Offset', enabled: true, calls: [{ op: 'applyFilter', args: [1, 'pixels', offset, 'Offset', false, [], 1, [255, 255, 255]] }] };
  await call('playAction', [step], null, false, [0, 0, 255]);
  assert.deepEqual(await px(0, 4), [0, 0, 255, 255]);
});

test('the Liquify commit takes the background colour and keeps the Background opaque', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  const v = await call<{ cols: number; rows: number }>('liquifyBegin', 1, 64, 4, null);
  const shift = new Float32Array(v.cols * v.rows * 2).map((_, i) => (i % 2 ? 0 : 40));
  await call('liquifyEdit', 1, [{ op: 'face', disp: shift }], false);
  const d = await call('liquifyCommit', 1, null, null, [0, 0, 255]);
  assert.equal(d.undoLabel, 'Liquify');
  assert.ok((await Promise.all([0, 31].map(x => px(x, 16)))).every(p => p[3] === 255));
});

test('Duplicate with merged layers only makes the result a flattened Background', async () => {
  await call('init');
  for (let i = 0; i < 100 && await call<DocInfo | null>('closeDoc'); i++);
  await call('newDoc', 8, 8, 8, null);
  await call('command', 'fill', 1, 'pixels', [255, 0, 0, 255]);
  const d = await call('duplicateDoc', 'copy', true);
  assert.deepEqual(d.layers.map(l => [l.name, l.background]), [['Background', true]]);
  assert.deepEqual(await px(2, 2), [255, 0, 0, 255]);
});

// A 2 x 1 EXR with float R, G, B (and A when `alpha` is given).
async function exrFile(alpha?: number) {
  const { attr, box, cat, chlist, comp, enc, exr, f32, i32 } = await import('./formats.exr.fixtures.ts');
  const chans: [string, number][] = alpha === undefined ? [['B', 2], ['G', 2], ['R', 2]] : [['A', 2], ['B', 2], ['G', 2], ['R', 2]];
  const data = alpha === undefined ? f32(0.2, 0.2, 0.2, 0.2, 0.2, 0.2) : f32(alpha, alpha, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2);
  const part = { attrs: [chlist(chans), comp(0), box(0, 0, 1, 0), attr('name', 'string', enc.encode('beauty')), attr('type', 'string', enc.encode('scanlineimage')), attr('chunkCount', 'int', i32(1))], chunks: [cat(i32(0, data.length), data)] };
  return new File([exr(0, [part]) as Uint8Array<ArrayBuffer>], 'a.exr');
}

test('an opaque EXR or HDR opens as a 32-bit Background, an EXR with transparency as Layer 0', async () => {
  await call('init');
  const opaque = await call('openFile', await exrFile());
  assert.deepEqual([opaque.depth, ...opaque.layers.map(l => [l.name, l.background])], [32, ['Background', true]]);
  const hdr = await call('openFile', new File([encodeHdr({ width: 4, height: 2, data: new Float32Array(4 * 2 * 4).fill(0.5) })], 'a.hdr'));
  assert.deepEqual([hdr.depth, ...hdr.layers.map(l => [l.name, l.background])], [32, ['Background', true]]);
  const clear = await call('openFile', await exrFile(0.5));
  assert.deepEqual([clear.depth, ...clear.layers.map(l => [l.name, l.background, l.locks.transparency])], [32, ['Layer 0', undefined, false]]);
});
