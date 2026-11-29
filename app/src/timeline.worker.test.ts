// Worker tests for Window > Timeline frame animations and video layers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync } from './engine-pkg/photobaer_engine.js';
import { FakeDir } from './fake-opfs.ts';
import type { DocInfo } from './worker/types.ts';
import { Autosave } from './autosave.ts';
import { tileIds } from './project.ts';
import { loadEngine } from './worker/helpers.ts';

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

test('PSD keeps the frame animation, and a video layer as pixels with a warning', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 2, square(0, 0, [255, 0, 0]));
  let d = await call('videoFrame', id, 1, square(8, 8, [0, 0, 255]));
  assert.deepEqual(d.timeline.videos, [{ id, name: 'Clip', duration: 2, time: 1 }]);
  await call('createFrameAnimation');
  await call('newAnimationFrame');
  d = await call('setProps', id, { opacity: 0.25 });
  const { blob, warnings } = await call<{ blob: Blob; warnings: string[] }>('savePsd');
  assert.deepEqual(warnings.filter(w => /frame|video/.test(w)), ['video layers are saved as pixel layers of the current frame']);
  d = await call('openFile', new File([blob], 'anim.psd'));
  assert.deepEqual([d.timeline.frames, d.timeline.current], [[0, 0], 1]);
  assert.deepEqual(d.timeline.videos, []);
  assert.deepEqual([top(d).kind, Math.round(top(d).opacity * 255)], ['pixel', 64]);
  assert.deepEqual(await call('sample', 9, 9, 1, top(d).id), [0, 0, 255, 255]);
  assert.deepEqual(await call('sample', 1, 1, 1, top(d).id), [0, 0, 0, 0]);
  // The reopened frame 1 has the opacity the layer had before frame 2 changed it.
  d = await call('selectFrame', 0);
  assert.equal(top(d).opacity, 1);
});

type Info = { mode: 'frames' | 'video' | null; duration: number; fps: number; workStart: number; workEnd: number };
const trackOf = (d: DocInfo, id: number) => d.timeline.video!.tracks.find(t => t.id === id)!;
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.01, `${a} != ${b}`);
const red = (p: number[]) => p[0] === 255 && p[1] < 255;

test('video timeline: keyframed position and opacity show through timelineShowAt; clips, transitions, undo', async () => {
  const d0 = await fresh();
  assert.deepEqual(await call<Info>('timelineInfo'), { mode: null, duration: 0, fps: 30, workStart: 0, workEnd: 0 });
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 4, square(0, 0, [255, 0, 0]));
  assert.deepEqual(await call<Info>('timelineInfo'), { mode: 'video', duration: 5, fps: 30, workStart: 0, workEnd: 5 });
  await call('setKeyframing', id, 'position', true);
  let d = await call('setKeyframing', id, 'opacity', true);
  assert.deepEqual(trackOf(d, id).keys.opacity, [{ t: 0, v: 1, interp: 'linear' }]);
  // Edits with the playhead at 2 s become keys there.
  d = await call('setTimelineTime', 2);
  assert.equal(d.timeline.video!.time, 2);
  await call('moveLayerBegin', id, false, 'Move');
  await call('moveLayerStep', 8, 0);
  await call('moveLayerCommit');
  d = await call('setProps', id, { opacity: 0.5 });
  assert.deepEqual(trackOf(d, id).keys.position!.map(k => [k.t, k.v]), [[0, [0, 0]], [2, [8, 0]]]);
  assert.deepEqual(trackOf(d, id).keys.opacity!.map(k => k.t), [0, 2]);
  const labels = d.history.labels.length;
  // Three times: the first key, halfway (interpolated), after the last key.
  d = await call('timelineShowAt', 0);
  near(top(d).opacity, 1);
  assert.ok(red(await call('sample', 1, 1, 1, null)));
  d = await call('timelineShowAt', 1);
  near(top(d).opacity, 0.75);
  assert.ok(red(await call('sample', 5, 1, 1, null)));
  assert.deepEqual(await call('sample', 1, 1, 1, null), [255, 255, 255, 255]);
  d = await call('timelineShowAt', 3);
  near(top(d).opacity, 0.5);
  assert.ok(red(await call('sample', 9, 1, 1, null)));
  assert.deepEqual(await call('sample', 5, 1, 1, null), [255, 255, 255, 255]);
  assert.equal(d.history.labels.length, labels);
  // Past the clip end the layer is hidden; a fade in multiplies the keyed opacity.
  d = await call('timelineShowAt', 4.5);
  assert.equal(top(d).visible, false);
  await call('setTransition', id, 'in', { kind: 'fade', duration: 1 });
  d = await call('timelineShowAt', 0.5);
  near(top(d).opacity, 0.875 * 0.5);
  // A normal edit puts the document back to the playhead's keyed look first.
  d = await call('setProps', id, { name: 'Moved' });
  assert.deepEqual([top(d).name, top(d).visible], ['Moved', true]);
  near(top(d).opacity, 0.5);
  assert.ok(red(await call('sample', 9, 1, 1, null)));
  // Clip move and trim, then undo walks the timeline back.
  d = await call('moveClip', id, 1);
  assert.equal(trackOf(d, id).start, 1);
  d = await call('trimClip', id, 'out', 3);
  assert.equal(trackOf(d, id).out, 2);
  d = await call('undo');
  assert.equal(trackOf(d, id).out, 4);
  d = await call('undo');
  assert.equal(trackOf(d, id).start, 0);
  d = await call('undo');
  d = await call('undo');
  assert.equal(trackOf(d, id).fadeIn, null);
  d = await call('undo');
  assert.deepEqual([trackOf(d, id).keys.opacity!.length, top(d).opacity], [1, 1]);
  d = await call('redo');
  assert.deepEqual([trackOf(d, id).keys.opacity!.length, top(d).opacity], [2, 0.5]);
});

test('keyframe ops: add at the playhead, drag, Hold, delete; the document follows the keyed value', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 4, square(0, 0, [255, 0, 0]));
  await call('setKeyframing', id, 'opacity', true);
  await call('setTimelineTime', 2);
  await call('setProps', id, { opacity: 0.2 });
  let d = await call('setTimelineTime', 1);
  near(top(d).opacity, 0.6);
  d = await call('setKeyframeInterpolation', id, 'opacity', 0, 'hold');
  near(top(d).opacity, 1);
  d = await call('addKeyframe', id, 'opacity');
  assert.deepEqual(trackOf(d, id).keys.opacity!.map(k => k.t), [0, 1, 2]);
  d = await call('moveKeyframe', id, 'opacity', 2, 0.5);
  assert.deepEqual(trackOf(d, id).keys.opacity!.map(k => [k.t, k.v]), [[0, 1], [0.5, 0.2], [1, 1]]);
  d = await call('removeKeyframe', id, 'opacity', 2);
  near(top(d).opacity, 0.2);
  d = await call('setKeyframing', id, 'opacity', false);
  assert.equal(trackOf(d, id).keys.opacity, null);
  near(top(d).opacity, 0.2);
  await call('setTimelineSettings', { duration: 3, fps: 25 });
  assert.deepEqual(await call<Info>('timelineInfo'), { mode: 'video', duration: 3, fps: 25, workStart: 0, workEnd: 3 });
  await call('setWorkArea', 0.6, 2);
  assert.deepEqual(await call<Info>('timelineInfo'), { mode: 'video', duration: 3, fps: 25, workStart: 0.6, workEnd: 2 });
});

test('Fade With Black and Fade With White cover the clip with the color while showing', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 4, square(0, 0, [255, 0, 0]));
  await call('setTransition', id, 'out', { kind: 'fadeBlack', duration: 2 });
  await call('timelineShowAt', 3.5);
  const dark = await call<number[]>('sample', 1, 1, 1, null);
  assert.ok(dark[0] < 128 && dark[1] < 64, String(dark));
  // A renderer decodes these source times, and an export reads the shown time.
  assert.deepEqual(await call('timelineVideoTimes', 3.5), [{ id, time: 3.5 }]);
  assert.deepEqual(await call('timelineVideoTimes', 4.5), []);
  await call('exportAsset', { format: 'bmp', quality: 1, scale: 1, colors: 256, dither: 'none', icc: false });
  assert.deepEqual(await call('sample', 1, 1, 1, null), dark);
  // Render Video shows and reads a time in one call: opaque RGBA, at the document size or resampled.
  await call('timelineShowAt', 0);
  const f = await call<{ data: ArrayBuffer; width: number; height: number }>('timelineRenderFrame', 3.5);
  const px = new Uint8Array(f.data);
  assert.deepEqual([f.width, f.height, px.length], [W, H, W * H * 4]);
  assert.deepEqual([...px.subarray((1 * W + 1) * 4, (1 * W + 1) * 4 + 4)], dark);
  const half = await call<{ data: ArrayBuffer; width: number; height: number }>('timelineRenderFrame', 3.5, undefined, [16, 16]);
  assert.deepEqual([half.width, half.height, half.data.byteLength], [16, 16, 16 * 16 * 4]);
  await call('setTransition', id, 'in', { kind: 'fadeWhite', duration: 2 });
  await call('timelineShowAt', 0.5);
  const light = await call<number[]>('sample', 1, 1, 1, null);
  assert.ok(light[0] === 255 && light[1] > 128, String(light));
  // An edit keeps the playhead's look (time 0: fully white), the transition never lands in the layer's style.
  let d = await call('setProps', id, { name: 'Clip 2' });
  assert.deepEqual(await call('sample', 1, 1, 1, null), [255, 255, 255, 255]);
  d = await call('setTransition', id, 'in', null);
  assert.equal(top(d).style, null);
  assert.deepEqual(await call('sample', 1, 1, 1, null), [255, 0, 0, 255]);
});

test('the canvas keeps the playhead look after edits, but never inside an open move session', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 2, square(0, 0, [255, 0, 0]));
  // Past the clip end the layer hides at once, without a timelineShowAt.
  let d = await call('setTimelineTime', 3);
  assert.equal(top(d).visible, false);
  d = await call('setProps', id, { name: 'Renamed' });
  assert.deepEqual([top(d).name, top(d).visible], ['Renamed', false]);
  assert.deepEqual(await call('sample', 1, 1, 1, null), [255, 255, 255, 255]);
  // A move session works on the committed document, and the look comes back when it closes.
  d = await call('moveLayerBegin', id, false, 'Move');
  assert.equal(top(d).visible, true);
  await call('moveLayerStep', 4, 0);
  d = await call('moveLayerCommit');
  assert.equal(top(d).visible, false);
  d = await call('undo');
  assert.equal(top(d).visible, false);
  // Back inside the clip the layer shows with the moved pixels undone.
  d = await call('setTimelineTime', 1);
  assert.equal(top(d).visible, true);
  assert.ok(red(await call('sample', 1, 1, 1, null)));
});

test('frame mode: timelineInfo from the delays, timelineShowAt shows the frame at a time outside the history', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('addLayer', d0.layers[0].id);
  await call('createFrameAnimation');
  await call('newAnimationFrame');
  await call('setProps', id, { visible: false });
  await call('setFrameDelay', [0], 0.5);
  let d = await call('setFrameDelay', [1], 0.2);
  assert.deepEqual(await call<Info>('timelineInfo'), { mode: 'frames', duration: 0.7, fps: 10, workStart: 0, workEnd: 0.7 });
  const labels = d.history.labels.length;
  d = await call('timelineShowAt', 0.2);
  assert.equal(top(d).visible, true);
  d = await call('timelineShowAt', 0.6);
  assert.equal(top(d).visible, false);
  d = await call('timelineShowAt', 0.1);
  assert.equal(d.history.labels.length, labels);
  d = await call('setProps', id, { opacity: 0.5 });
  assert.deepEqual([top(d).visible, d.timeline.current], [false, 1]);
  // Converting to a video timeline replaces the frame animation in one step; undo brings it back.
  d = await call('createVideoTimeline');
  assert.deepEqual([d.timeline.frames, d.timeline.video?.tracks.length], [null, 2]);
  d = await call('undo');
  assert.deepEqual([d.timeline.frames, d.timeline.video], [[0.5, 0.2], null]);
});

test('an autosave while the timeline shows a time stores the committed document, not the shown look', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 2, square(0, 0, [255, 0, 0]));
  await call('setTimelineTime', 3);
  const d = await call('timelineShowAt', 3);
  assert.equal(top(d).visible, false);
  await new Promise(r => setTimeout(r, 1300));
  const s = (await (await Autosave.fromRoot(root as unknown as FileSystemDirectoryHandle)).load())!;
  const m = s.docs.find(x => x.key === s.active)!.manifest;
  const tiles = new Map<number, Uint8Array>();
  for (const t of tileIds(m)) tiles.set(t, await s.docs.find(x => x.key === s.active)!.tile(t));
  const e = loadEngine(m, t => tiles.get(t)!);
  assert.equal((JSON.parse(e.layers_json()) as { id: number; visible: boolean }[]).find(n => n.id === id)!.visible, true);
  e.free();
});

test('transitions on the Background and on adjustment layers show without the refused properties', async () => {
  const d0 = await fresh();
  const bg = d0.layers[0].id;
  await call('createVideoTimeline');
  const level = (p: number[], v: number) => assert.ok(p.slice(0, 3).every(c => Math.abs(c - v) <= 3), String(p));
  // A fade of the Background shows transparency below it; Fade With Black covers it with black.
  await call('setTransition', bg, 'in', { kind: 'fade', duration: 2 });
  let d = await call('timelineShowAt', 1);
  const faded = await call<number[]>('sample', 1, 1, 1, null);
  assert.ok(Math.abs(faded[3] - 128) <= 2, String(faded));
  await call('setTransition', bg, 'in', { kind: 'fadeBlack', duration: 2 });
  await call('timelineShowAt', 1);
  level(await call<number[]>('sample', 1, 1, 1, null), 128);
  await call('setTransition', bg, 'in', null);
  // An Invert adjustment over white: a fade halves it, Fade With White covers the composite below with white.
  const { created: adj } = await call<DocInfo & { created: number }>('newAdjustmentLayer', bg, { kind: 'invert', params: {} }, 'Invert');
  await call('setTransition', adj, 'in', { kind: 'fade', duration: 2 });
  await call('timelineShowAt', 1);
  level(await call<number[]>('sample', 1, 1, 1, null), 128);
  await call('setTransition', adj, 'out', { kind: 'fadeWhite', duration: 2 });
  d = await call('timelineShowAt', 4);
  level(await call<number[]>('sample', 1, 1, 1, null), 128);
  assert.deepEqual(d.layers.map(n => n.id), [bg, adj]);
  // An edit puts the committed document back: the Background stays the Background, no layer is left over.
  d = await call('setProps', adj, { name: 'Inv' });
  assert.deepEqual(d.layers.map(n => [n.id, n.background ?? false]), [[bg, true], [adj, false]]);
});

test('a video layer inside a group stores the source time of its group clip', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 4, square(0, 0, [255, 0, 0]));
  const { created: g } = await call<DocInfo & { created: number }>('groupNodes', [id]);
  await call('moveClip', g, 1);
  const d = await call('setTimelineTime', 2.5, { [id]: square(4, 4, [0, 255, 0]) });
  assert.deepEqual(d.timeline.videos.map(v => [v.id, v.time]), [[id, 1.5]]);
  assert.deepEqual(await call('timelineVideoTimes', 2.5), [{ id, time: 1.5 }]);
});

test('split clips on one track: a cross fade blends the outgoing clip below the incoming one', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 5, square(0, 0, [255, 0, 0]));
  // Position keys: x 0 at 0 s, x 16 at 4 s.
  await call('setKeyframing', id, 'position', true);
  await call('setTimelineTime', 4);
  await call('moveLayerBegin', id, false, 'Move');
  await call('moveLayerStep', 16, 0);
  await call('moveLayerCommit');
  await call('setTimelineTime', 0);
  await assert.rejects(call('splitClip', id, 0), /inside a clip/);
  let d = await call('splitClip', id, 2);
  assert.deepEqual([trackOf(d, id).out, trackOf(d, id).rest!.map(c => [c.start, c.in, c.out])], [2, [[2, 2, 5]]]);
  // The second clip starts later in its source (3 s) and sits right after the first: x 14 at 2.5 s, the first clip x 10.
  await call('trimClip', id, 'in', 3, 1);
  await call('moveClip', id, 2, 1);
  d = await call('setTransition', id, 'in', { kind: 'crossFade', duration: 1 }, 1);
  assert.deepEqual(trackOf(d, id).rest![0].fadeIn, { kind: 'crossFade', duration: 1 });
  d = await call('timelineShowAt', 2.5);
  assert.deepEqual(d.layers.map(n => n.id), [d0.layers[0].id, id], 'the outgoing copy is not listed');
  assert.deepEqual(await call('sample', 11, 1, 1, null), [255, 0, 0, 255]);
  const half = await call<number[]>('sample', 16, 1, 1, null);
  assert.ok(half[0] === 255 && Math.abs(half[1] - 128) <= 2, String(half));
  // After the cross fade only the incoming clip shows.
  await call('timelineShowAt', 3.5);
  assert.deepEqual(await call('sample', 11, 1, 1, null), [255, 255, 255, 255]);
  // Undo removes the transition and the split comes back with redo.
  d = await call('undo');
  assert.equal(trackOf(d, id).rest![0].fadeIn, null);
});

test('position keys on a group move its children', async () => {
  const d0 = await fresh();
  const { created: id } = await call<DocInfo & { created: number }>('newVideoLayer', d0.layers[0].id, 'Clip', 5, square(0, 0, [255, 0, 0]));
  const { created: g } = await call<DocInfo & { created: number }>('groupNodes', [id]);
  await call('setKeyframing', g, 'position', true);
  await call('setTimelineTime', 2);
  await call('moveLayerBegin', g, false, 'Move');
  await call('moveLayerStep', 8, 0);
  let d = await call('moveLayerCommit');
  assert.deepEqual(trackOf(d, g).keys.position!.map(k => [k.t, k.v]), [[0, [0, 0]], [2, [8, 0]]]);
  d = await call('setTimelineTime', 1);
  assert.ok(red(await call('sample', 5, 1, 1, null)));
  assert.deepEqual(await call('sample', 1, 1, 1, null), [255, 255, 255, 255]);
});
