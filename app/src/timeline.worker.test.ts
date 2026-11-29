// Worker tests for Window > Timeline frame animations and video layers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync } from './engine-pkg/photobaer_engine.js';
import { FakeDir } from './fake-opfs.ts';
import type { DocInfo } from './worker/types.ts';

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
const W = 32, H = 32;
const fresh = async () => {
  await call('init');
  for (let i = 0; i < 100 && await call<DocInfo | null>('closeDoc'); i++);
  return call('newDoc', W, H, 8, [255, 255, 255, 255]);
};
// A canvas-sized frame: a 4 x 4 square of `rgb` at (x, y), transparent elsewhere.
const square = (x: number, y: number, rgb: number[]) => {
  const px = new Uint8Array(W * H * 4);
  for (let j = y; j < y + 4; j++) for (let i = x; i < x + 4; i++) px.set([...rgb, 255], (j * W + i) * 4);
  return px;
};
const top = (d: DocInfo) => d.layers.at(-1)!;

test('frames store visibility, opacity and position per layer; selecting a frame applies them; undo covers it', async () => {
  const d0 = await fresh();
  const v = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 2, square(0, 0, [255, 0, 0]));
  const id = v.created;
  assert.equal((await call('createFrameAnimation')).timeline.frames?.length, 1);
  let d = await call('newAnimationFrame');
  assert.deepEqual([d.timeline.frames, d.timeline.current, d.timeline.loop], [[0, 0], 1, 0]);
  // Edits with frame 2 selected: opacity and a move land in frame 2 only.
  await call('setProps', id, { opacity: 0.5 });
  await call('moveLayerBegin', id, false, 'Move');
  await call('moveLayerStep', 10, 6);
  await call('moveLayerCommit');
  assert.deepEqual(await call('sample', 11, 7, 1, null), [255, 128, 128, 255]);
  d = await call('selectFrame', 0);
  assert.equal(top(d).opacity, 1);
  assert.deepEqual(await call('sample', 1, 1, 1, null), [255, 0, 0, 255]);
  assert.deepEqual(await call('sample', 11, 7, 1, null), [255, 255, 255, 255]);
  d = await call('selectFrame', 1);
  assert.equal(top(d).opacity, 0.5);
  assert.deepEqual(await call('sample', 11, 7, 1, null), [255, 128, 128, 255]);
  // A frame without the layer: hide it in a new frame 3, delays and looping.
  await call('newAnimationFrame');
  d = await call('setProps', id, { visible: false });
  d = await call('setFrameDelay', [2], 0.5);
  d = await call('setFrameLoop', 3);
  assert.deepEqual([d.timeline.frames, d.timeline.current, d.timeline.loop], [[0, 0, 0.5], 2, 3]);
  d = await call('selectFrame', 1);
  assert.equal(top(d).visible, true);
  // Undo walks back through the history: the frame selection, then the loop count.
  d = await call('undo');
  assert.deepEqual([d.timeline.current, top(d).visible], [2, false]);
  d = await call('undo');
  assert.equal(d.timeline.loop, 0);
  // Delete Frame on the selected last frame shows the one before it.
  d = await call('deleteFrame', 2);
  assert.deepEqual([d.timeline.frames, d.timeline.current, top(d).visible, top(d).opacity], [[0, 0], 1, true, 0.5]);
  await assert.rejects(call('createFrameAnimation'), /already has a frame animation/);
});

test('Play shows frames outside the history and Stop returns to the selected frame', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('addLayer', d0.layers[0].id);
  await call('createFrameAnimation');
  await call('newAnimationFrame');
  await call('setProps', id, { visible: false });
  const labels = (await call('selectFrame', 1)).history.labels.length;
  let d = await call('playFrame', 0);
  assert.equal(top(d).visible, true);
  d = await call('playFrame', 1);
  assert.equal(top(d).visible, false);
  d = await call('playFrame', 0);
  d = await call('playStop');
  assert.equal(top(d).visible, false);
  assert.equal(d.history.labels.length, labels);
  assert.equal((await call<unknown[]>('frameThumbs', 8)).length, 2);
});

test('an edit during Play first stops it, so the edit lands in the selected frame and stays', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('addLayer', d0.layers[0].id);
  await call('createFrameAnimation');
  await call('newAnimationFrame');
  await call('setProps', id, { visible: false });
  await call('playFrame', 0);
  let d = await call('setProps', id, { opacity: 0.5 });
  assert.deepEqual([top(d).visible, top(d).opacity], [false, 0.5]);
  d = await call('playFrame', 0);
  d = await call('playStop');
  assert.deepEqual([top(d).visible, top(d).opacity], [false, 0.5]);
  d = await call('undo');
  assert.equal(top(d).opacity, 1);
});

test('PSD keeps the current frame and a video layer as pixels, with warnings', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 2, square(0, 0, [255, 0, 0]));
  let d = await call('videoFrame', id, 1, square(8, 8, [0, 0, 255]));
  assert.deepEqual(d.timeline.videos, [{ id, name: 'Clip', duration: 2, time: 1 }]);
  await call('createFrameAnimation');
  await call('newAnimationFrame');
  d = await call('setProps', id, { opacity: 0.25 });
  const { blob, warnings } = await call<{ blob: Blob; warnings: string[] }>('savePsd');
  assert.deepEqual(warnings.filter(w => /frame|video/.test(w)), ['frame animations are not stored in PSD; the current frame is saved', 'video layers are saved as pixel layers of the current frame']);
  d = await call('openFile', new File([blob], 'anim.psd'));
  assert.equal(d.timeline.frames, null);
  assert.deepEqual(d.timeline.videos, []);
  assert.deepEqual([top(d).kind, Math.round(top(d).opacity * 255)], ['pixel', 64]);
  assert.deepEqual(await call('sample', 9, 9, 1, top(d).id), [0, 0, 255, 255]);
  assert.deepEqual(await call('sample', 1, 1, 1, top(d).id), [0, 0, 0, 0]);
});
