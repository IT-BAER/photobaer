// Worker test: a video timeline and audio track survive Save (PSD) and Open, and the PSD open hands the audio back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync } from '../engine-pkg/photobaer_engine.js';
import { FakeDir } from '../fake-opfs.ts';
import type { DocInfo } from '../worker/types.ts';
import type { StoredAudio } from '../app/timelinePersist.ts';

initSync({ module: readFileSync(new URL('../engine-pkg/photobaer_engine_bg.wasm', import.meta.url)) });
const root = new FakeDir();
Object.defineProperty(navigator, 'storage', { value: { getDirectory: async () => root } });
Object.defineProperty(navigator, 'locks', { value: { request: (_n: string, _o: unknown, cb: (l: object) => unknown) => cb({}) } });
const replies = new Map<number, (m: { result?: unknown; error?: string }) => void>();
const g = globalThis as unknown as { postMessage(m: { id?: number; result?: unknown; error?: string }): void; onmessage: ((e: { data: unknown }) => void) | null };
g.onmessage = null;
g.postMessage = m => { if (m.id !== undefined) replies.get(m.id)?.(m); };
await import('../engine.worker.ts');

let nextId = 0;
async function call<T = DocInfo>(op: string, ...args: unknown[]): Promise<T> {
  const id = ++nextId;
  const p = new Promise<{ result?: unknown; error?: string }>(r => replies.set(id, r));
  g.onmessage!({ data: { id, op, args } });
  const r = await p;
  if (r.error) throw new Error(r.error);
  return r.result as T;
}
type Video = { duration: number; fps: number; workStart: number; workEnd: number; time: number; tracks: { id: number; fadeIn: unknown; keys: { opacity: unknown } }[] };
const video = (d: DocInfo) => (d.timeline as unknown as { video: Video | null }).video;

test('Save and Open keep the video timeline and the audio track; a plain PSD opens without them', async () => {
  await call('init');
  let d = await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  d = await call('addLayer', d.layers[0].id);
  const id = d.layers.at(-1)!.id;
  await call('createVideoTimeline');
  await call('setWorkArea', 1, 4);
  await call('setKeyframing', id, 'opacity', true);
  await call('setTimelineTime', 2);
  await call('setProps', id, { opacity: 0.5 });
  await call('setTransition', id, 'in', { kind: 'fadeBlack', duration: 0.5 });
  const audio: StoredAudio = { volume: 0.7, mute: false, clips: [{ name: 'tone.ogg', type: 'audio/ogg', bytes: new Uint8Array([79, 103, 103, 83, 1, 2]), start: 0.5, in: 0, out: 3, volume: 1, mute: true, fadeIn: 0.5, fadeOut: 0 }] };
  await call('setTimelineAudio', d.key, audio);
  const before = video(await call('setTimelineTime', 2))!;
  assert.deepEqual(before.tracks.find(t => t.id === id)!.keys.opacity, [{ t: 0, v: 1, interp: 'linear' }, { t: 2, v: 0.5, interp: 'linear' }]);
  const { blob, warnings } = await call<{ blob: Blob; warnings: string[] }>('savePsd');
  assert.deepEqual(warnings, []);
  const o = await call('openFile', new File([blob], 'video.psd'));
  const after = video(o)!;
  const ids = new Map(o.layers.map((l, k) => [l.id, d.layers[k].id]));
  assert.deepEqual({ ...after, tracks: after.tracks.map(t => ({ ...t, id: ids.get(t.id) })) }, before);
  assert.deepEqual(await call('timelineAudio', o.key), audio);
  assert.equal(await call('timelineAudio', 'no-such-key'), null);
  await assert.rejects(call('setTimelineAudio', o.key, { volume: 1, mute: false, clips: [{ name: 'x' }] }), /malformed/);
  // Removing the track clears the stored copy, and the next save has no audio.
  await call('setTimelineAudio', o.key, null);
  assert.equal(await call('timelineAudio', o.key), null);
  const plain = await call('newDoc', 8, 8, 8, [255, 255, 255, 255]);
  const { blob: b2 } = await call<{ blob: Blob }>('savePsd');
  const p = await call('openFile', new File([b2], 'plain.psd'));
  assert.equal(video(p), null);
  assert.equal(await call('timelineAudio', p.key), null);
  assert.ok(plain);
});
