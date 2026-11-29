// Window > Timeline video mode in PSD. Photoshop's own structures, read and written by ag-psd: image resource 1075
// (Timeline Information: frame rate and step, duration, playhead, work area, audio clip groups with clips as file
// references) and each top-level layer's 'shmd' metadata 'tmln' (timeScope Strt/duration/inTime/outTime, tracks
// with opacity, sheetPosition and sheetStyle keys). Times are fractions of seconds on a 600 timebase where the frame
// rate allows. What Photoshop has no place for (transitions, track gain, exact times, video lengths, unknown model
// fields, the audio bytes) goes into the private image resource TIMELINE_RESOURCE, which Photoshop ignores.
import type { Fraction, Layer, Psd, Timeline, TimelineKey, TimelineTrack } from 'ag-psd';
import { valueAt, type Interp, type Keyframe, type Keys, type Pos, type Track, type VideoTimeline } from '../app/videoTimeline.ts';
import { audioMeta, parseAudioMeta, parseVideoTimeline, withBytes, type StoredAudio } from '../app/timelinePersist.ts';
import { psdResources } from '../app/iccFiles.ts';

export const TIMELINE_RESOURCE = 4002;
const MAGIC = 'pbTL', VERSION = 1;
// FrameReader type 'QTFR', the one Photoshop's video layers use.
const QTFR = 0x51544652;
const LOST = 'the video timeline could not be read and was not opened';

interface Rate { step: Fraction; den: number }
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
// Integer rates use a multiple of Photoshop's 600 timebase; NTSC rates (24000/1001 ...) their own exact timebase.
function rateOf(fps: number): Rate {
  if (Number.isInteger(fps)) { const den = 600 * fps / gcd(600, fps); return { step: { numerator: den / fps, denominator: den }, den }; }
  const k = Math.round(fps * 1.001);
  if (Math.abs(fps - k * 1000 / 1001) < 0.005) return { step: { numerator: 1001, denominator: k * 1000 }, den: k * 1000 };
  return { step: { numerator: Math.round(600 / fps), denominator: 600 }, den: 600 };
}
const fracOut = (r: Rate, t: number): Fraction => ({ numerator: Math.round(t * r.den), denominator: r.den });
const secs = (f: Fraction | undefined) => {
  if (!f || !Number.isFinite(f.numerator) || !Number.isFinite(f.denominator) || f.denominator <= 0) throw new Error('bad time');
  return f.numerator / f.denominator;
};
// Photoshop keeps opacity keys in whole percent.
const pct = (v: number) => Math.round(v * 100) / 100;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// The first clip of a track: the track itself, or the first entry of a `clips` list.
const clipOf = (tr: Track) => ((tr as Track & { clips?: Track[] }).clips?.[0] ?? tr) as Track;

function layerTimeline(r: Rate, tr: Track): Timeline {
  const c = clipOf(tr), keys = c.keys ?? tr.keys;
  // Video: Strt is where the source starts; a still clip is stored from its in point (Strt = start, inTime 0).
  const video = c.length !== null && c.length !== undefined;
  const shift = video ? 0 : c.in;
  const t = (k: Keyframe<unknown>) => fracOut(r, k.t - shift);
  const base = (k: Keyframe<unknown>) => ({ interpolation: k.interp, time: t(k) });
  const tracks: TimelineTrack[] = [];
  if (keys.opacity) tracks.push({ type: 'opacity', enabled: true, keys: keys.opacity.map(k => ({ ...base(k), type: 'opacity', value: pct(k.v) })) });
  if (keys.position) tracks.push({ type: 'sheetPosition', enabled: true, keys: keys.position.map(k => ({ ...base(k), type: 'position', x: Math.round(k.v[0]), y: Math.round(k.v[1]) })) });
  if (keys.style) tracks.push({ type: 'style', enabled: true, keys: keys.style.map(k => ({ ...base(k), type: 'style', style: { disabled: !k.v } })) });
  return {
    start: fracOut(r, video ? c.start - c.in : c.start), duration: fracOut(r, video ? c.length! : c.out - c.in),
    inTime: fracOut(r, video ? c.in : 0), outTime: fracOut(r, video ? c.out : c.out - c.in), autoScope: true, audioLevel: 1, tracks,
  };
}

function keysIn(tracks: TimelineTrack[] | undefined): Keys {
  const keys: Keys = { position: null, opacity: null, style: null };
  const kf = <V>(k: TimelineKey, v: V): Keyframe<V> => ({ t: secs(k.time), v, interp: (k.interpolation === 'hold' ? 'hold' : 'linear') as Interp });
  const sorted = <V>(l: Keyframe<V>[]) => (l.length ? l.toSorted((a, b) => a.t - b.t).filter((k, i, s) => i === 0 || k.t > s[i - 1].t) : null);
  for (const tr of tracks ?? []) {
    if (tr.enabled === false) continue;
    if (tr.type === 'opacity') keys.opacity = sorted(tr.keys.flatMap(k => (k.type === 'opacity' && Number.isFinite(k.value) ? [kf(k, Math.min(1, Math.max(0, pct(k.value))))] : [])));
    else if (tr.type === 'sheetPosition') keys.position = sorted(tr.keys.flatMap(k => (k.type === 'position' && Number.isFinite(k.x) && Number.isFinite(k.y) ? [kf<Pos>(k, [Math.round(k.x), Math.round(k.y)])] : [])));
    else if (tr.type === 'style') keys.style = sorted(tr.keys.flatMap(k => (k.type === 'style' ? [kf(k, !k.style?.disabled)] : [])));
  }
  for (const p of ['opacity', 'position'] as const) keys[p]?.forEach(k => { if (k.interp !== 'hold') k.interp = 'linear'; });
  keys.style?.forEach(k => { k.interp = 'hold'; });
  return keys;
}

type Info = NonNullable<Psd['imageResources']>['timelineInformation'];
/** The timeline Photoshop's structures describe, track ids from `top` (top-level layer, engine id); null without any
 * layer timeline. Throws on malformed values. */
function fromPhotoshop(ti: Info | undefined, top: [Layer, number][]): VideoTimeline | null {
  const layers = top.filter(([l]) => l.timeline);
  if (!layers.length) return null;
  const fps = ti && Number.isFinite(ti.frameRate) && ti.frameRate >= 1 && ti.frameRate <= 120 ? ti.frameRate : 30;
  const tracks: Track[] = layers.map(([l, id]) => {
    const tl = l.timeline!, inT = secs(tl.inTime), outT = secs(tl.outTime), strt = secs(tl.start);
    if (!(outT > inT)) throw new Error('bad clip');
    const keys = keysIn(tl.tracks), start = Math.max(0, strt + inT);
    const tr: Track = { id, start, in: inT, out: outT, length: null, pos: [0, 0], box: null, keys, fadeIn: null, fadeOut: null };
    return tr;
  });
  const end = Math.max(...tracks.map(tr => tr.start + tr.out - tr.in));
  const duration = Math.min(3600, ti ? secs(ti.duration) : end);
  if (!(duration > 0)) throw new Error('bad duration');
  const clamp = (t: number) => Math.min(duration, Math.max(0, t));
  let workStart = ti ? clamp(secs(ti.workInTime)) : 0, workEnd = ti ? clamp(secs(ti.workOutTime)) : duration;
  if (!(workEnd > workStart)) [workStart, workEnd] = [0, duration];
  const time = ti ? clamp(secs(ti.time)) : 0;
  // The document shows the keyed position at the playhead, so that is the offset its layers carry.
  for (const tr of tracks) {
    const p = tr.keys.position && valueAt(tr.keys.position, time - (tr.start - tr.in));
    if (p) tr.pos = p;
  }
  return { duration, fps, workStart, workEnd, time, tracks };
}

// Track ids as top-level layer positions, so the photobaer block and its check do not depend on engine ids.
const toAt = (vt: VideoTimeline, ids: number[]) => ({ ...vt, tracks: vt.tracks.map(({ id, ...tr }) => ({ ...tr, at: ids.indexOf(id) })) });
function fromAt(v: { tracks: { at: number }[] } & object, ids: number[]): unknown {
  return { ...v, tracks: v.tracks.flatMap(({ at, ...tr }) => (Number.isInteger(at) && at >= 0 && at < ids.length ? [{ id: ids[at], ...tr }] : [])) };
}

/** Sets resource 1075 and the top-level layers' timelines (and their layer ids, which LyrI refers to) on `psd`, whose
 * `children` mirror `nodes`, and returns the private resource (its `base` null when no track maps to a top-level layer). */
export function timelineOut(psd: Psd, nodes: { id: number }[], vt: VideoTimeline, audio: StoredAudio | null): Uint8Array | null {
  const r = rateOf(vt.fps), ids = nodes.map(n => n.id);
  const children = psd.children ?? [];
  let motion = false;
  for (const tr of vt.tracks) {
    const k = ids.indexOf(tr.id), l = children[k];
    if (!l) continue;
    l.id = tr.id;
    l.timeline = layerTimeline(r, tr);
    motion ||= !!l.timeline.tracks?.length;
  }
  psd.imageResources = {
    ...psd.imageResources,
    timelineInformation: {
      enabled: true, frameStep: r.step, frameRate: vt.fps, time: fracOut(r, vt.time), duration: fracOut(r, vt.duration),
      workInTime: fracOut(r, vt.workStart), workOutTime: fracOut(r, vt.workEnd), repeats: 1, hasMotion: motion, globalTracks: [],
      audioClipGroups: audio?.clips.length ? [{
        id: 'photobaer-audio', muted: audio.mute,
        audioClips: audio.clips.map((c, i) => ({
          id: `photobaer-audio-${i + 1}`, start: fracOut(r, c.start - c.in), duration: fracOut(r, c.out), inTime: fracOut(r, c.in), outTime: fracOut(r, c.out),
          muted: c.mute, audioLevel: c.volume, frameReader: { type: QTFR, mediaDescriptor: '', link: { name: c.name, fullPath: c.name, relativePath: c.name } },
        })),
      }] : [],
    },
  };
  const top: [Layer, number][] = children.map((l, k) => [l, ids[k]]);
  const ps = fromPhotoshop(psd.imageResources.timelineInformation, top);
  const base = ps && JSON.stringify(toAt(ps, ids));
  const blobs: Uint8Array[] = [];
  const meta = audio && audioMeta(audio, c => blobs.push(c.bytes) - 1);
  return pack({ photobaer: 'timeline', version: VERSION, video: toAt(vt, ids), audio: meta, sizes: blobs.map(b => b.length), base }, blobs);
}

// MAGIC, u32 version, u32 JSON length, the JSON (UTF-8), then the audio bytes; clips refer to them by index into `sizes`.
function pack(json: object, blobs: Uint8Array[]): Uint8Array {
  const j = new TextEncoder().encode(JSON.stringify(json)), size = blobs.reduce((s, b) => s + b.length, 0);
  const out = new Uint8Array(12 + j.length + size), v = new DataView(out.buffer);
  out.set(new TextEncoder().encode(MAGIC));
  v.setUint32(4, VERSION);
  v.setUint32(8, j.length);
  out.set(j, 12);
  let o = 12 + j.length;
  for (const b of blobs) { out.set(b, o); o += b.length; }
  return out;
}
function unpack(b: Uint8Array): { json: Record<string, unknown>; blob: Uint8Array } | null {
  if (b.length < 12 || String.fromCharCode(...b.subarray(0, 4)) !== MAGIC) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), n = v.getUint32(8);
  if (v.getUint32(4) !== VERSION || 12 + n > b.length) return null;
  try {
    const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(12, 12 + n)));
    return json?.photobaer === 'timeline' ? { json, blob: b.subarray(12 + n) } : null;
  } catch {
    return null;
  }
}

/** The video timeline and audio track of a read PSD, track ids from `top` (each top-level layer record and its
 * engine id), or null. A file opens with a timeline only when its layers carry timelines or it has the photobaer
 * block; resource 1075 alone (Photoshop writes it into most files) is not one. A block that cannot be read warns. */
export function timelineIn(psd: Psd, top: [Layer, number][], bytes: Uint8Array, warn: (m: string) => void): { video: VideoTimeline; audio: StoredAudio | null } | null {
  try {
    const ids = top.map(([, id]) => id);
    const res = new Map<number, [number, number]>();
    try { for (const [id, , , d, n] of psdResources(bytes)) res.set(id, [d, n]); } catch { /* a truncated header has no resources */ }
    const own = res.get(TIMELINE_RESOURCE), ti = psd.imageResources?.timelineInformation;
    const hasLayers = top.some(([l]) => l.timeline);
    if (!own && !hasLayers) return null;
    // Resource 1075 is there but ag-psd could not read it.
    if (res.has(1075) && !ti) { warn(LOST); return null; }
    const ps = fromPhotoshop(ti, top);
    if (!own) return ps && { video: ps, audio: null };
    const p = unpack(bytes.subarray(own[0], own[0] + own[1]));
    const video = p && isObj(p.json.video) && Array.isArray(p.json.video.tracks) ? parseVideoTimeline(fromAt(p.json.video as never, ids)) : null;
    const meta = p?.json.audio === null ? null : parseAudioMeta(p?.json.audio);
    const sizes = p?.json.sizes;
    // One blob per clip at most, all inside the block: a crafted list cannot make the offsets below costly or wrong.
    const starts: number[] = [];
    let end = 0;
    if (p && Array.isArray(sizes) && sizes.length <= (meta?.clips.length ?? 0)) {
      for (const n of sizes) { if (!Number.isInteger(n) || n < 0) break; starts.push(end); end += n; }
    }
    if (!p || !video || (p.json.audio !== null && !meta) || !Array.isArray(sizes) || starts.length !== sizes.length || end > p.blob.length) { warn(LOST); return null; }
    if ((ps ? JSON.stringify(toAt(ps, ids)) : null) !== p.json.base) {
      warn('the video timeline was changed in another app: transitions and photobaer settings were not kept');
      return ps && { video: ps, audio: null };
    }
    let audio: StoredAudio | null = null;
    if (meta) {
      const got = withBytes(meta, ref => {
        const i = ref as number;
        return Number.isInteger(i) && i >= 0 && i < sizes.length && starts[i] + sizes[i] <= p.blob.length ? p.blob.slice(starts[i], starts[i] + sizes[i]) : null;
      });
      if (got.lost.length) warn('audio clips of the video timeline could not be read and were dropped');
      audio = got.audio;
    }
    return { video, audio };
  } catch {
    warn(LOST);
    return null;
  }
}
