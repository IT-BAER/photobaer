// Window > Timeline in video mode: tracks with clips, keyframes, transitions and the work area. No engine
// import: the worker reads track looks from the engine and applies what this module evaluates.
import { VIDEO_FPS, type Box } from './timeline.ts';

export type Interp = 'linear' | 'hold';
export type KeyProp = 'position' | 'opacity' | 'style';
export type Pos = [number, number];
/** `t` is clip source time (seconds), so keys follow the clip when it moves; `interp` shapes the span to the next key. */
export interface Keyframe<V> { t: number; v: V; interp: Interp }
/** null: the property's stopwatch is off. */
export interface Keys { position: Keyframe<Pos>[] | null; opacity: Keyframe<number>[] | null; style: Keyframe<boolean>[] | null }
export type KeyValue<P extends KeyProp> = P extends 'position' ? Pos : P extends 'opacity' ? number : boolean;
export type TransitionKind = 'fade' | 'crossFade' | 'fadeBlack' | 'fadeWhite';
export interface Transition { kind: TransitionKind; duration: number }
/** One clip: plays source time `in`..`out` from timeline time `start`, with a transition at each edge. */
export interface Clip { start: number; in: number; out: number; fadeIn: Transition | null; fadeOut: Transition | null }
/** One top-level layer or group. Its first clip is the track's own `start`/`in`/`out`/`fadeIn`/`fadeOut`; `rest` holds
 * the further clips (absent with one clip), all in time order without overlap. `length` is the video source length
 * (null for still content). `pos`/`box`: the position offset the document shows and the bounds it was last seen
 * with, so a move of the layer is told apart from a content change. */
export interface Track extends Clip {
  id: number; length: number | null; pos: Pos; box: Box | null; keys: Keys; rest?: Clip[];
}
/** Times in seconds. The document shows the keyed values at `time`; clip ranges and transitions only show through
 * the worker's timelineShowAt. */
export interface VideoTimeline { duration: number; fps: number; workStart: number; workEnd: number; time: number; tracks: Track[] }
/** A top-level layer as the document shows it now; `style` is the layer style's on state (null: no style). */
export interface TrackLook { id: number; visible: boolean; opacity: number; style: boolean | null; box: Box | null; movable: boolean; length: number | null }

/** Keyed values of one track at a time; absent when the property has no keys. */
export interface Keyed { id: number; pos?: Pos; opacity?: number; style?: boolean }

export const DEFAULT_DURATION = 5;
/** Set Timeline Frame Rate presets. */
export const FRAME_RATES = [8, 10, 12, 15, 23.976, 24, 25, 29.97, 30, 50, 59.94, 60] as const;
export const TRANSITIONS: TransitionKind[] = ['fade', 'crossFade', 'fadeBlack', 'fadeWhite'];
// Engine opacity round trip tolerance: an edit within it is not a new keyframe value.
const OPACITY_EPS = 0.003;

const snap = (vt: VideoTimeline, t: number) => Math.round(t * vt.fps) / vt.fps;
const noKeys = (): Keys => ({ position: null, opacity: null, style: null });
const EPS = 1e-9;
/** Every clip of the track in time order (the first is the track's own fields). */
export const clipsOf = (tr: Track): Clip[] => [{ start: tr.start, in: tr.in, out: tr.out, fadeIn: tr.fadeIn, fadeOut: tr.fadeOut }, ...(tr.rest ?? [])];
/** `c` with each transition no longer than the clip and both together no longer than it (shortened in proportion). */
function fitTransitions(c: Clip): Clip {
  const len = c.out - c.in, a = Math.min(c.fadeIn?.duration ?? 0, len), b = Math.min(c.fadeOut?.duration ?? 0, len);
  const k = a + b > len ? len / (a + b) : 1;
  if (a === (c.fadeIn?.duration ?? 0) && b === (c.fadeOut?.duration ?? 0) && k === 1) return c;
  return { ...c, fadeIn: c.fadeIn && { ...c.fadeIn, duration: a * k }, fadeOut: c.fadeOut && { ...c.fadeOut, duration: b * k } };
}
function withClips(tr: Track, clips: Clip[]): Track {
  const [c, ...more] = clips.map(fitTransitions).toSorted((a, b) => a.start - b.start), { rest: _, ...base } = tr;
  return more.length ? { ...base, ...c, rest: more } : { ...base, ...c };
}
/** The end of a clip, or of a track's last clip. */
export const clipEnd = (c: Clip | Track) => { const l = 'rest' in c && c.rest?.length ? c.rest.at(-1)! : c; return l.start + l.out - l.in; };
const covers = (c: Clip, t: number) => t >= c.start - EPS && t < c.start + c.out - c.in - EPS;
/** The index of the clip playing at `t`, or -1 in a gap. */
export const clipAt = (tr: Track, t: number) => clipsOf(tr).findIndex(c => covers(c, t));
export const inClip = (tr: Track, t: number) => clipAt(tr, t) >= 0;
/** Timeline time minus source time of clip `i`; without `i` of the clip at `t` (in a gap the last clip before `t`,
 * else the first clip). Keys are in source time, so they follow their clip. */
export function origin(tr: Track, t?: number, i?: number) {
  const cs = clipsOf(tr);
  let k = i ?? 0;
  if (i === undefined && t !== undefined) {
    k = cs.findIndex(c => covers(c, t));
    if (k < 0) k = Math.max(0, cs.findLastIndex(c => c.start <= t + EPS));
  }
  const c = cs[k] ?? cs[0];
  return c.start - c.in;
}
/** The source time at timeline time `t` (of clip `i`, else of the clip at `t`). */
export const sourceTime = (tr: Track, t: number, i?: number) => t - origin(tr, t, i);

function newTrack(l: TrackLook, duration: number): Track {
  return { id: l.id, start: 0, in: 0, out: l.length ?? duration, length: l.length, pos: [0, 0], box: l.box, keys: noKeys(), fadeIn: null, fadeOut: null };
}

/** Create Video Timeline: a clip per layer over the whole duration (5 s, or the longest video). */
export function createTimeline(looks: TrackLook[], fps = VIDEO_FPS): VideoTimeline {
  const duration = Math.max(DEFAULT_DURATION, ...looks.map(l => l.length ?? 0));
  return { duration, fps, workStart: 0, workEnd: duration, time: 0, tracks: looks.map(l => newTrack(l, duration)) };
}

/** The value of `keys` at source time `t`: clamped before the first and after the last key; booleans hold. */
export function valueAt<V extends number | boolean | Pos>(keys: Keyframe<V>[], t: number): V | undefined {
  if (!keys.length) return undefined;
  if (t <= keys[0].t) return keys[0].v;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1];
    if (t >= b.t) continue;
    if (a.interp === 'hold' || typeof a.v === 'boolean') return a.v;
    const f = (t - a.t) / (b.t - a.t);
    if (typeof a.v === 'number') return (a.v + ((b.v as number) - a.v) * f) as V;
    const [ax, ay] = a.v as Pos, [bx, by] = b.v as Pos;
    return [Math.round(ax + (bx - ax) * f), Math.round(ay + (by - ay) * f)] as V;
  }
  return keys.at(-1)!.v;
}

/** The keyed values of every track at timeline time `t` (each at the source time of its clip at `t`). */
export function keyedAt(vt: VideoTimeline, t: number): Keyed[] {
  return vt.tracks.map(tr => keyedOf(tr, sourceTime(tr, t)));
}
/** The keyed values of one track at source time `s`. */
export function keyedOf(tr: Track, s: number): Keyed {
  {
    const k: Keyed = { id: tr.id };
    const pos = tr.keys.position && valueAt(tr.keys.position, s), op = tr.keys.opacity && valueAt(tr.keys.opacity, s), st = tr.keys.style && valueAt(tr.keys.style, s);
    if (pos) k.pos = pos;
    if (op !== null && op !== undefined) k.opacity = op;
    if (st !== null && st !== undefined) k.style = st;
    return k;
  }
}

/** The transition look at `t` (in a clip): `alpha` multiplies the opacity, `tint` covers the layer with black (0) or
 * white (255). A cross fade at a cut between two clips of the track sets `other`: the index of the clip on the other
 * side of the cut, which shows at full weight below this one. */
export function transitionAt(tr: Track, t: number): { alpha: number; tint: { color: 0 | 255; amount: number } | null; other: number | null } {
  let alpha = 1, tint: { color: 0 | 255; amount: number } | null = null, other: number | null = null;
  const cs = clipsOf(tr), i = cs.findIndex(c => covers(c, t));
  if (i < 0) return { alpha, tint, other };
  const c = fitTransitions(cs[i]), u = t - c.start, len = c.out - c.in;
  const apply = (x: Transition | null, p: number, side: number) => {
    if (!x || p >= 1 || p < 0) return;
    if (x.kind === 'fade' || x.kind === 'crossFade') {
      alpha *= p;
      const n = cs[side];
      const cut = n && (side < i ? Math.abs(clipEnd(n) - c.start) : Math.abs(n.start - clipEnd(c))) < 1e-6;
      if (x.kind === 'crossFade' && cut) other = side;
    } else if (1 - p > (tint?.amount ?? 0)) tint = { color: x.kind === 'fadeBlack' ? 0 : 255, amount: 1 - p };
  };
  if (c.fadeIn) apply(c.fadeIn, u / c.fadeIn.duration, i - 1);
  if (c.fadeOut) apply(c.fadeOut, (len - u) / c.fadeOut.duration, i + 1);
  return { alpha, tint, other };
}

function mapTrack(vt: VideoTimeline, id: number, f: (tr: Track) => Track): VideoTimeline {
  if (!vt.tracks.some(tr => tr.id === id)) throw new Error('The layer has no track in the timeline.');
  return { ...vt, tracks: vt.tracks.map(tr => (tr.id === id ? f(tr) : tr)) };
}
const withKeys = <P extends KeyProp>(tr: Track, prop: P, keys: Keyframe<KeyValue<P>>[] | null): Track => ({ ...tr, keys: { ...tr.keys, [prop]: keys } });
const keysOf = <P extends KeyProp>(tr: Track, prop: P) => tr.keys[prop] as Keyframe<KeyValue<P>>[] | null;
function needKeys<P extends KeyProp>(tr: Track, prop: P) {
  const k = keysOf(tr, prop);
  if (!k) throw new Error('Keyframing is off for this property.');
  return k;
}
const sorted = <V>(keys: Keyframe<V>[]) => keys.toSorted((a, b) => a.t - b.t);
function upsert<V>(keys: Keyframe<V>[], t: number, v: V, interp: Interp): Keyframe<V>[] {
  const i = keys.findIndex(k => Math.abs(k.t - t) < 1e-6);
  return i >= 0 ? keys.with(i, { ...keys[i], v }) : sorted([...keys, { t, v, interp }]);
}

/** The stopwatch: on puts a first key with `value` at the playhead, null removes every key of the property. */
export function setKeyframing<P extends KeyProp>(vt: VideoTimeline, id: number, prop: P, value: KeyValue<P> | null): VideoTimeline {
  return mapTrack(vt, id, tr => withKeys(tr, prop, value === null ? null : [{ t: snap(vt, sourceTime(tr, vt.time)), v: value, interp: prop === 'style' ? 'hold' : 'linear' }]));
}

/** Add Keyframe at the playhead with `value` (replaces the value of a key already there). */
export function addKeyframe<P extends KeyProp>(vt: VideoTimeline, id: number, prop: P, value: KeyValue<P>): VideoTimeline {
  return mapTrack(vt, id, tr => withKeys(tr, prop, upsert(needKeys(tr, prop), snap(vt, sourceTime(tr, vt.time)), value, prop === 'style' ? 'hold' : 'linear')));
}

export function removeKeyframe(vt: VideoTimeline, id: number, prop: KeyProp, index: number): VideoTimeline {
  return mapTrack(vt, id, tr => withKeys(tr, prop, needKeys(tr, prop).filter((_, i) => i !== index)));
}

/** Drags key `index` to timeline time `t`; a key already at that time is replaced. */
export function moveKeyframe(vt: VideoTimeline, id: number, prop: KeyProp, index: number, t: number): VideoTimeline {
  return mapTrack(vt, id, tr => {
    const keys = needKeys(tr, prop), k = keys[index];
    if (!k) throw new Error('There is no such keyframe.');
    const to = snap(vt, sourceTime(tr, t));
    return withKeys(tr, prop, sorted([...keys.filter((x, i) => i !== index && Math.abs(x.t - to) > 1e-6), { ...k, t: to }]));
  });
}

export function setInterpolation(vt: VideoTimeline, id: number, prop: KeyProp, index: number, interp: Interp): VideoTimeline {
  if (prop === 'style' && interp !== 'hold') throw new Error('Style keyframes are always Hold.');
  return mapTrack(vt, id, tr => withKeys(tr, prop, needKeys(tr, prop).map((k, i) => (i === index ? { ...k, interp } : k))));
}

// Replaces clip `i` of track `id` with `f` of it, given the end of the clip before it and the start of the next.
function mapClip(vt: VideoTimeline, id: number, i: number, f: (c: Clip, prevEnd: number, nextStart: number, tr: Track) => Clip): VideoTimeline {
  return mapTrack(vt, id, tr => {
    const cs = clipsOf(tr);
    if (!cs[i]) throw new Error('There is no such clip.');
    return withClips(tr, cs.with(i, f(cs[i], i > 0 ? clipEnd(cs[i - 1]) : 0, cs[i + 1]?.start ?? Infinity, tr)));
  });
}

/** Drags clip `clip` to start at `start`: never before 0 or into its neighbours on the track. */
export function moveClip(vt: VideoTimeline, id: number, start: number, clip = 0): VideoTimeline {
  return mapClip(vt, id, clip, (c, prev, next) => ({ ...c, start: Math.max(prev, Math.min(next - (c.out - c.in), snap(vt, start))) }));
}

const minLen = (vt: VideoTimeline) => 1 / vt.fps;
/** Drags the clip's left edge to `t` (not before the clip before it): the in point moves with it, so the content
 * stays in place. */
export function trimIn(vt: VideoTimeline, id: number, t: number, clip = 0): VideoTimeline {
  return mapClip(vt, id, clip, (c, prev, _next, tr) => {
    const low = Math.max(tr.length === null ? -Infinity : 0, c.in + prev - c.start);
    const inPt = Math.min(c.out - minLen(vt), Math.max(low, snap(vt, c.in + t - c.start)));
    return { ...c, in: inPt, start: c.start + inPt - c.in };
  });
}

/** Drags the clip's right edge to `t`, before the next clip and inside the source for video clips. */
export function trimOut(vt: VideoTimeline, id: number, t: number, clip = 0): VideoTimeline {
  return mapClip(vt, id, clip, (c, _prev, next, tr) =>
    ({ ...c, out: Math.min(tr.length ?? Infinity, c.in + next - c.start, Math.max(c.in + minLen(vt), snap(vt, c.in + t - c.start))) }));
}

/** Split at Playhead: the clip under `t` becomes two clips that meet at `t`; each keeps its outer transition. */
export function splitClip(vt: VideoTimeline, id: number, t: number): VideoTimeline {
  const at = snap(vt, t);
  return mapTrack(vt, id, tr => {
    const cs = clipsOf(tr), i = cs.findIndex(c => at - c.start >= minLen(vt) - EPS && clipEnd(c) - at >= minLen(vt) - EPS);
    if (i < 0) throw new Error('Move the playhead inside a clip to split it.');
    const c = cs[i], cut = c.in + at - c.start;
    return withClips(tr, cs.toSpliced(i, 1, { ...c, out: cut, fadeOut: null }, { start: at, in: cut, out: c.out, fadeIn: null, fadeOut: c.fadeOut }));
  });
}

/** The transition at clip `clip`'s start (`in`) or end (`out`); its duration is clamped to the clip. */
export function setTransition(vt: VideoTimeline, id: number, edge: 'in' | 'out', x: Transition | null, clip = 0): VideoTimeline {
  if (x && !TRANSITIONS.includes(x.kind)) throw new Error('Unknown transition.');
  if (x && !(x.duration > 0)) throw new Error('The transition duration must be more than 0 seconds.');
  return mapClip(vt, id, clip, c => {
    const y = x && { kind: x.kind, duration: Math.min(c.out - c.in, snap(vt, x.duration) || minLen(vt)) };
    return edge === 'in' ? { ...c, fadeIn: y } : { ...c, fadeOut: y };
  });
}

/** The source time each video layer in `ids` shows at `t`; `owner` gives a layer's track (top-level layer) id. Inside a
 * cross fade the outgoing clip's time follows with `outgoing` (its frame goes under the negative layer id). */
export function videoTimesAt(vt: VideoTimeline, owner: (id: number) => number | undefined, ids: number[], t: number) {
  const out: { id: number; time: number; outgoing?: true }[] = [];
  for (const id of ids) {
    const tr = vt.tracks.find(x => x.id === owner(id));
    if (!tr || !inClip(tr, t)) continue;
    out.push({ id, time: sourceTime(tr, t) });
    const other = transitionAt(tr, t).other;
    if (other !== null) out.push({ id, time: sourceTime(tr, t, other), outgoing: true });
  }
  return out;
}

/** Playback frame times: from `from` (the work start when `from` is outside the work area) while before the work end. */
export function* playTimes(vt: VideoTimeline, from: number): Generator<number> {
  const start = from < vt.workStart || from >= vt.workEnd ? vt.workStart : from;
  for (let i = 0, t = start; t < vt.workEnd - 1e-9; t = start + ++i / vt.fps) yield t;
}

/** Document Settings and Set Timeline Frame Rate; the work area shrinks with the duration. */
export function setTimelineSettings(vt: VideoTimeline, s: { duration?: number; fps?: number }): VideoTimeline {
  const duration = s.duration ?? vt.duration, fps = s.fps ?? vt.fps;
  if (!(duration > 0) || duration > 3600) throw new Error('The duration must be more than 0 and at most 3600 seconds.');
  if (!(fps >= 1) || fps > 120) throw new Error('The frame rate must be between 1 and 120 fps.');
  const workEnd = Math.min(vt.workEnd, duration), workStart = vt.workStart < workEnd ? vt.workStart : 0;
  return { ...vt, duration, fps, workStart, workEnd: workEnd > workStart ? workEnd : duration, time: Math.min(vt.time, duration) };
}

export function setWorkArea(vt: VideoTimeline, start: number, end: number): VideoTimeline {
  const s = snap(vt, start), e = snap(vt, end);
  if (!(s >= 0 && e > s && e <= vt.duration + 1e-9)) throw new Error('The work area must lie inside the duration and end after it starts.');
  return { ...vt, workStart: s, workEnd: Math.min(e, vt.duration) };
}

/** Records an edit made with the playhead at `vt.time`: a keyed property (one key or more) whose document value differs
 * from the keyed value gets a key at the playhead; a pure move (same bounds size) shifts the position. New layers get a track,
 * deleted ones lose theirs; new video tracks extend the duration. */
export function syncTimeline(vt: VideoTimeline, looks: TrackLook[]): VideoTimeline {
  const old = new Map(vt.tracks.map(tr => [tr.id, tr]));
  let duration = vt.duration;
  const tracks = looks.map(l => {
    const tr = old.get(l.id);
    if (!tr) {
      if (l.length !== null && l.length > duration) duration = l.length;
      return newTrack(l, vt.duration);
    }
    const b0 = tr.box, b1 = l.box, s = snap(vt, sourceTime(tr, vt.time));
    const moved = l.movable && b0 && b1 && b0[2] === b1[2] && b0[3] === b1[3];
    const pos: Pos = moved ? [tr.pos[0] + b1[0] - b0[0], tr.pos[1] + b1[1] - b0[1]] : tr.pos;
    const keys = { ...tr.keys };
    const kp = keys.position && valueAt(keys.position, s);
    if (keys.position?.length && (!kp || kp[0] !== pos[0] || kp[1] !== pos[1])) keys.position = upsert(keys.position, s, pos, 'linear');
    const ko = keys.opacity && valueAt(keys.opacity, s);
    if (keys.opacity?.length && (ko === undefined || ko === null || Math.abs(ko - l.opacity) > OPACITY_EPS)) keys.opacity = upsert(keys.opacity, s, l.opacity, 'linear');
    const ks = keys.style && valueAt(keys.style, s);
    if (keys.style?.length && l.style !== null && ks !== l.style) keys.style = upsert(keys.style, s, l.style, 'hold');
    return { ...tr, pos, box: b1, keys };
  });
  const workEnd = vt.workEnd === vt.duration ? duration : vt.workEnd;
  return { ...vt, duration, workEnd, tracks };
}
