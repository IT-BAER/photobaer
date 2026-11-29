import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addKeyframe, clipEnd, createTimeline, keyedAt, moveClip, moveKeyframe, removeKeyframe, setInterpolation, setKeyframing,
  clipsOf, inClip, playTimes, sourceTime, splitClip, videoTimesAt, setTimelineSettings, setTransition, setWorkArea, syncTimeline, transitionAt, trimIn, trimOut, valueAt,
  type Keyframe, type TrackLook, type VideoTimeline,
} from './videoTimeline.ts';

const look = (id: number, o: Partial<TrackLook> = {}): TrackLook =>
  ({ id, visible: true, opacity: 1, style: null, box: [0, 0, 4, 4], movable: true, length: null, ...o });
const track = (vt: VideoTimeline, id: number) => vt.tracks.find(t => t.id === id)!;
const at = (vt: VideoTimeline, time: number): VideoTimeline => ({ ...vt, time });

test('a new timeline has one full-length clip per track; video clips take their length and extend the duration', () => {
  const vt = createTimeline([look(1), look(2, { length: 8 })]);
  assert.deepEqual([vt.duration, vt.fps, vt.workStart, vt.workEnd, vt.time], [8, 30, 0, 8, 0]);
  assert.deepEqual([track(vt, 1).start, track(vt, 1).in, track(vt, 1).out, track(vt, 1).length], [0, 0, 8, null]);
  assert.deepEqual([track(vt, 2).out, track(vt, 2).length], [8, 8]);
  assert.equal(createTimeline([look(1)]).duration, 5);
});

test('valueAt: linear between keys, hold keeps the left value, before the first and after the last key clamp', () => {
  const keys: Keyframe<number>[] = [{ t: 1, v: 0, interp: 'linear' }, { t: 3, v: 1, interp: 'hold' }, { t: 4, v: 0.5, interp: 'linear' }];
  assert.equal(valueAt(keys, 0), 0);
  assert.equal(valueAt(keys, 1), 0);
  assert.equal(valueAt(keys, 2), 0.5);
  assert.equal(valueAt(keys, 2.5), 0.75);
  assert.equal(valueAt(keys, 3.5), 1);
  assert.equal(valueAt(keys, 4), 0.5);
  assert.equal(valueAt(keys, 9), 0.5);
  assert.equal(valueAt([], 1), undefined);
  // Positions interpolate per axis and land on whole pixels; booleans always hold.
  assert.deepEqual(valueAt([{ t: 0, v: [0, 0], interp: 'linear' }, { t: 3, v: [10, -5], interp: 'linear' }], 1), [3, -2]);
  assert.equal(valueAt([{ t: 0, v: true, interp: 'linear' }, { t: 2, v: false, interp: 'linear' }], 1.9), true);
});

test('keyframes: stopwatch sets the first key at the playhead, add/move/remove/interpolation, keys follow the clip', () => {
  let vt = createTimeline([look(1)]);
  vt = setKeyframing(at(vt, 1), 1, 'opacity', 1);
  assert.deepEqual(track(vt, 1).keys.opacity, [{ t: 1, v: 1, interp: 'linear' }]);
  vt = addKeyframe(at(vt, 3), 1, 'opacity', 0);
  vt = addKeyframe(at(vt, 3), 1, 'opacity', 0.2);
  assert.deepEqual(track(vt, 1).keys.opacity!.map(k => [k.t, k.v]), [[1, 1], [3, 0.2]]);
  assert.equal(keyedAt(vt, 2)[0].opacity, 0.6);
  vt = moveKeyframe(vt, 1, 'opacity', 1, 0.5);
  assert.deepEqual(track(vt, 1).keys.opacity!.map(k => [k.t, k.v]), [[0.5, 0.2], [1, 1]]);
  vt = setInterpolation(vt, 1, 'opacity', 0, 'hold');
  assert.equal(keyedAt(vt, 0.9)[0].opacity, 0.2);
  // Moving the clip moves its keys: the key at 1 s plays at 3 s.
  vt = moveClip(vt, 1, 2);
  assert.equal(keyedAt(vt, 3)[0].opacity, 1);
  vt = removeKeyframe(vt, 1, 'opacity', 0);
  assert.deepEqual(track(vt, 1).keys.opacity!.map(k => k.t), [1]);
  vt = setKeyframing(vt, 1, 'opacity', null);
  assert.equal(track(vt, 1).keys.opacity, null);
  assert.equal(keyedAt(vt, 3)[0].opacity, undefined);
  // Style keys are always Hold.
  vt = setKeyframing(at(vt, 0), 1, 'style', true);
  assert.throws(() => setInterpolation(vt, 1, 'style', 0, 'linear'), /Hold/);
});

test('clips: move clamps at 0, trimming the in point keeps the content in place, video clips stay inside the source', () => {
  let vt = createTimeline([look(1), look(2, { length: 4 })]);
  vt = moveClip(vt, 2, -3);
  assert.equal(track(vt, 2).start, 0);
  vt = moveClip(vt, 2, 1);
  assert.deepEqual([track(vt, 2).start, clipEnd(track(vt, 2))], [1, 5]);
  vt = trimIn(vt, 2, 2);
  assert.deepEqual([track(vt, 2).start, track(vt, 2).in, track(vt, 2).out], [2, 1, 4]);
  vt = trimIn(vt, 2, 0);
  assert.deepEqual([track(vt, 2).start, track(vt, 2).in], [1, 0]);
  vt = trimOut(vt, 2, 9);
  assert.equal(track(vt, 2).out, 4);
  vt = trimOut(vt, 2, 3);
  assert.deepEqual([track(vt, 2).out, clipEnd(track(vt, 2))], [2, 3]);
  // Still clips have no source bound: the out point goes past the old length, never before the in point.
  vt = trimOut(vt, 1, 7);
  assert.equal(clipEnd(track(vt, 1)), 7);
  vt = trimOut(vt, 1, -1);
  assert.equal(clipEnd(track(vt, 1)), 1 / 30);
  // Times snap to the frame grid.
  vt = moveClip(vt, 1, 0.512);
  assert.equal(track(vt, 1).start, 0.5);
});

test('transitions: fade and cross fade ramp the opacity, black and white fade the tint, at both clip ends', () => {
  let vt = createTimeline([look(1)]);
  vt = trimOut(vt, 1, 4);
  vt = setTransition(vt, 1, 'in', { kind: 'fade', duration: 1 });
  vt = setTransition(vt, 1, 'out', { kind: 'fadeBlack', duration: 2 });
  const tr = track(vt, 1);
  assert.deepEqual([0, 0.25, 0.5, 1, 2].map(t => transitionAt(tr, t).alpha), [0, 0.25, 0.5, 1, 1]);
  assert.deepEqual([1.9, 2, 3, 3.5].map(t => transitionAt(tr, t).tint?.amount ?? 0), [0, 0, 0.5, 0.75]);
  assert.equal(transitionAt(tr, 3).tint?.color, 0);
  vt = setTransition(vt, 1, 'out', { kind: 'crossFade', duration: 2 });
  assert.equal(transitionAt(track(vt, 1), 3).alpha, 0.5);
  vt = setTransition(vt, 1, 'in', { kind: 'fadeWhite', duration: 1 });
  assert.deepEqual(transitionAt(track(vt, 1), 0.5).tint, { color: 255, amount: 0.5 });
  // The duration clamps to the clip, both transitions together too (shared in proportion); null removes it.
  vt = setTransition(vt, 1, 'in', { kind: 'fade', duration: 10 });
  assert.ok(Math.abs(track(vt, 1).fadeIn!.duration + track(vt, 1).fadeOut!.duration - 4) < 1e-9);
  vt = setTransition(vt, 1, 'out', null);
  vt = setTransition(vt, 1, 'in', { kind: 'fade', duration: 10 });
  assert.equal(track(vt, 1).fadeIn!.duration, 4);
  vt = setTransition(vt, 1, 'in', null);
  assert.equal(track(vt, 1).fadeIn, null);
});

test('sync: an edit at the playhead updates keyed values only; moves accumulate; tracks follow the layers', () => {
  let vt = createTimeline([look(1), look(2, { movable: false, box: null })]);
  vt = setKeyframing(vt, 1, 'position', [0, 0]);
  vt = setKeyframing(vt, 1, 'opacity', 1);
  vt = at(vt, 2);
  vt = syncTimeline(vt, [look(1, { box: [5, 3, 4, 4], opacity: 0.5 }), look(2, { movable: false, box: null, opacity: 0.3 })]);
  assert.deepEqual(track(vt, 1).keys.position!.map(k => [k.t, k.v]), [[0, [0, 0]], [2, [5, 3]]]);
  assert.deepEqual(track(vt, 1).keys.opacity!.map(k => [k.t, k.v]), [[0, 1], [2, 0.5]]);
  assert.deepEqual(track(vt, 1).pos, [5, 3]);
  assert.equal(track(vt, 2).keys.opacity, null);
  // Same values within rounding: no new key.
  vt = syncTimeline(vt, [look(1, { box: [5, 3, 4, 4], opacity: 0.501 }), look(2, { movable: false, box: null })]);
  assert.equal(track(vt, 1).keys.opacity!.length, 2);
  // A resized layer is not a move; deleted layers lose their track; new ones get one.
  vt = syncTimeline(vt, [look(1, { box: [0, 0, 20, 20], opacity: 0.5 }), look(3)]);
  assert.deepEqual(track(vt, 1).pos, [5, 3]);
  assert.deepEqual(vt.tracks.map(t => t.id), [1, 3]);
});

test('settings: duration, frame rate and work area are validated', () => {
  let vt = createTimeline([look(1)]);
  vt = setWorkArea(vt, 1, 4);
  vt = setTimelineSettings(vt, { duration: 3, fps: 25 });
  assert.deepEqual([vt.duration, vt.fps, vt.workStart, vt.workEnd], [3, 25, 1, 3]);
  assert.throws(() => setTimelineSettings(vt, { fps: 0 }), /frame rate/);
  assert.throws(() => setTimelineSettings(vt, { duration: 0 }), /duration/);
  assert.throws(() => setWorkArea(vt, 2, 1), /work area/);
});

test('playTimes: frames from the playhead (or the work start outside the work area) up to the last frame before the work end', () => {
  const vt = { ...createTimeline([look(1)]), fps: 10, workStart: 1, workEnd: 2 };
  const from = (t: number) => [...playTimes(vt, t)];
  assert.equal(from(1.5).length, 5);
  assert.ok(Math.abs(from(1.5)[0] - 1.5) < 1e-9);
  assert.ok(Math.abs(from(1.5).at(-1)! - 1.9) < 1e-9, 'the last shown frame is inside every clip ending at the work end');
  assert.equal(from(0).length, 10);
  assert.equal(from(2)[0], 1);
  assert.equal(from(4)[0], 1);
});

test('several clips per track: split at the playhead, gaps, moves and trims stay between the neighbours', () => {
  let vt = createTimeline([look(1)]);
  vt = setTransition(vt, 1, 'in', { kind: 'fade', duration: 1 });
  vt = setTransition(vt, 1, 'out', { kind: 'fadeBlack', duration: 1 });
  assert.equal('rest' in track(vt, 1), false, 'a one-clip track keeps the one-clip shape');
  assert.throws(() => splitClip(vt, 1, 5), /inside a clip/);
  vt = splitClip(vt, 1, 2);
  let c = clipsOf(track(vt, 1));
  assert.deepEqual(c.map(x => [x.start, x.in, x.out, x.fadeIn?.kind ?? null, x.fadeOut?.kind ?? null]), [[0, 0, 2, 'fade', null], [2, 2, 5, null, 'fadeBlack']]);
  assert.deepEqual([track(vt, 1).start, track(vt, 1).out, track(vt, 1).rest!.length], [0, 2, 1], 'the first clip stays in the track fields');
  // A gap: the second clip moves right; the first cannot move into it.
  vt = moveClip(vt, 1, 3, 1);
  vt = moveClip(vt, 1, 2.5, 0);
  c = clipsOf(track(vt, 1));
  assert.deepEqual(c.map(x => x.start), [1, 3]);
  assert.deepEqual([inClip(track(vt, 1), 2.5), inClip(track(vt, 1), 3.5), clipEnd(track(vt, 1))], [true, true, 6]);
  vt = moveClip(vt, 1, 0, 0);
  assert.equal(inClip(track(vt, 1), 2.5), false, 'nothing plays in the gap');
  // Trims stop at the neighbour: the first clip's end at 3, the second clip's start at 2.
  vt = trimOut(vt, 1, 4, 0);
  assert.equal(clipEnd(clipsOf(track(vt, 1))[0]), 3);
  vt = trimOut(vt, 1, 2, 0);
  vt = trimIn(vt, 1, 1, 1);
  assert.equal(clipsOf(track(vt, 1))[1].start, 2);
  assert.equal(clipsOf(track(vt, 1))[1].in, 1);
  vt = setTransition(vt, 1, 'out', { kind: 'fadeWhite', duration: 1 }, 1);
  assert.equal(clipsOf(track(vt, 1))[1].fadeOut!.kind, 'fadeWhite');
});

test('keys play at the source time of the clip under the playhead; cross fade blends adjacent clips of the track', () => {
  let vt = createTimeline([look(1)]);
  vt = setKeyframing(at(vt, 0), 1, 'opacity', 0);
  vt = addKeyframe(at(vt, 4), 1, 'opacity', 1);
  vt = splitClip(vt, 1, 2);
  vt = moveClip(vt, 1, 3, 1);
  // The second clip starts at source time 2 and moved by 1 s: at 3.5 it plays source 2.5.
  assert.equal(keyedAt(vt, 3.5)[0].opacity, 0.625);
  assert.equal(keyedAt(vt, 1)[0].opacity, 0.25);
  vt = moveClip(vt, 1, 2, 1);
  vt = setTransition(vt, 1, 'in', { kind: 'crossFade', duration: 1 }, 1);
  const tr = track(vt, 1);
  // Inside the cross fade the incoming clip takes the weight, the outgoing clip (0) shows below it.
  assert.deepEqual(transitionAt(tr, 2.25), { alpha: 0.25, tint: null, other: 0 });
  assert.deepEqual(transitionAt(tr, 3), { alpha: 1, tint: null, other: null });
  assert.equal(sourceTime(tr, 2.25, 0), 2.25);
  // Video layer 5 inside track 1: one source time per clip, plus the outgoing clip's time inside the cross fade.
  const owner = (id: number) => (id === 5 ? 1 : undefined);
  assert.deepEqual(videoTimesAt(vt, owner, [5, 6], 3), [{ id: 5, time: 3 }]);
  assert.deepEqual(videoTimesAt(vt, owner, [5], 2.25), [{ id: 5, time: 2.25 }, { id: 5, time: 2.25, outgoing: true }]);
  // Without a neighbour a cross fade ramps like a fade.
  vt = moveClip(vt, 1, 2.5, 1);
  assert.deepEqual(transitionAt(track(vt, 1), 2.75), { alpha: 0.25, tint: null, other: null });
});

test('transitions shrink with their clip after trims and splits, so the clip still reaches full opacity', () => {
  let vt = createTimeline([look(1)]);
  vt = trimOut(vt, 1, 4);
  vt = setTransition(vt, 1, 'in', { kind: 'fade', duration: 3 });
  vt = trimOut(vt, 1, 1);
  assert.equal(track(vt, 1).fadeIn!.duration, 1);
  assert.equal(transitionAt(track(vt, 1), 0.5).alpha, 0.5);
  // Both edges: together never longer than the clip.
  vt = trimOut(vt, 1, 4);
  vt = setTransition(vt, 1, 'in', { kind: 'fade', duration: 2 });
  vt = setTransition(vt, 1, 'out', { kind: 'fade', duration: 2 });
  vt = trimIn(vt, 1, 2);
  const tr = track(vt, 1);
  assert.ok(Math.abs(tr.fadeIn!.duration + tr.fadeOut!.duration - 2) < 1e-9, `${tr.fadeIn!.duration} + ${tr.fadeOut!.duration}`);
  assert.equal(transitionAt(tr, 3).alpha, 1);
  // Split: the first half keeps the start transition, clamped to its length.
  vt = createTimeline([look(1)]);
  vt = setTransition(vt, 1, 'in', { kind: 'fade', duration: 3 });
  vt = splitClip(vt, 1, 1);
  assert.equal(clipsOf(track(vt, 1))[0].fadeIn!.duration, 1);
  // Stored data that was never refitted still renders fitted.
  const raw = { ...track(createTimeline([look(1)]), 1), out: 1, fadeIn: { kind: 'fade' as const, duration: 3 } };
  assert.equal(transitionAt(raw, 0.5).alpha, 0.5);
});
