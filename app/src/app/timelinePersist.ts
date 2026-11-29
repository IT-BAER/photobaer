// Window > Timeline persistence shared by PSD and autosave: checks for a stored video timeline and audio track, and
// the main-thread side of the audio track (encoded clip bytes to the worker, decoded clips back after open/restore).
// Checks keep fields they do not know, so a timeline model with more fields (several clips per track) survives.
import { TRANSITIONS, type VideoTimeline } from './videoTimeline.ts';
import { audioTrack, newClip, setAudioTrack, subscribeAudio, type AudioClip, type AudioTrack } from './audioTrack.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, lo = -1e9, hi = 1e9): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const EPS = 1e-6;

const okPos = (v: unknown) => Array.isArray(v) && v.length === 2 && v.every(x => num(x));
const KEY_VALUE: Record<string, (v: unknown) => boolean> = { position: okPos, opacity: v => num(v, 0, 1), style: v => typeof v === 'boolean' };
function okKeys(prop: string, v: unknown) {
  if (v === null) return true;
  if (!Array.isArray(v)) return false;
  const okV = KEY_VALUE[prop] ?? (() => true);
  return v.every((k, i) => isObj(k) && num(k.t) && okV(k.v) && (k.interp === 'linear' || k.interp === 'hold') && (i === 0 || (k.t as number) > ((v[i - 1] as Obj).t as number)));
}
const okTransition = (v: unknown) => v === null || (isObj(v) && TRANSITIONS.includes(v.kind as never) && num(v.duration, EPS, 3600));

// The clip-level fields a track (or an entry of a track's `clips`) may carry; absent fields are not required here.
function okClip(c: Obj) {
  if ('start' in c && !num(c.start, 0)) return false;
  if ('in' in c && !num(c.in)) return false;
  if ('out' in c && !num(c.out)) return false;
  if (num(c.in) && num(c.out) && !(c.out > c.in)) return false;
  if ('length' in c && c.length !== null && !num(c.length, EPS)) return false;
  if ('pos' in c && !okPos(c.pos)) return false;
  if ('box' in c && c.box !== null && !(Array.isArray(c.box) && c.box.length === 4 && c.box.every(x => num(x)))) return false;
  if ('keys' in c && !(isObj(c.keys) && Object.entries(c.keys).every(([p, k]) => okKeys(p, k)))) return false;
  if ('fadeIn' in c && !okTransition(c.fadeIn)) return false;
  if ('fadeOut' in c && !okTransition(c.fadeOut)) return false;
  return true;
}

/** A stored video timeline (autosave JSON, the PSD's photobaer block) checked field by field, or null when a field
 * is malformed. A track needs an integer id and either its own clip fields or a `clips` list. */
export function parseVideoTimeline(v: unknown): VideoTimeline | null {
  if (!isObj(v) || !num(v.duration, EPS, 3600) || !num(v.fps, 1, 120) || !Array.isArray(v.tracks)) return null;
  if (!num(v.workStart, 0, v.duration) || !num(v.workEnd, v.workStart + EPS, v.duration + EPS) || !num(v.time, 0, v.duration + EPS)) return null;
  const ids = new Set<number>();
  for (const tr of v.tracks) {
    if (!isObj(tr) || !Number.isInteger(tr.id) || !num(tr.id, 1, 2 ** 32) || ids.has(tr.id as number)) return null;
    ids.add(tr.id as number);
    const clips = 'clips' in tr ? tr.clips : undefined;
    if (clips !== undefined && !(Array.isArray(clips) && clips.every(c => isObj(c) && okClip(c)))) return null;
    if (clips === undefined && !(num(tr.start) && num(tr.in) && num(tr.out) && isObj(tr.keys))) return null;
    if (!okClip(tr)) return null;
  }
  return v as unknown as VideoTimeline;
}

/** An audio clip as stored: the source file's bytes and type (or 16-bit WAV of the decoded audio) and its timing. */
export interface StoredClip {
  name: string; type: string; bytes: Uint8Array; start: number; in: number; out: number;
  volume: number; mute: boolean; fadeIn: number; fadeOut: number; [k: string]: unknown;
}
export interface StoredAudio { volume: number; mute: boolean; clips: StoredClip[]; [k: string]: unknown }
/** A stored clip with `ref` naming where its bytes are (an autosave file or a PSD block offset). */
export type ClipMeta = Omit<StoredClip, 'bytes'> & { ref: string | number };
export type AudioMeta = Omit<StoredAudio, 'clips'> & { clips: ClipMeta[] };

const GAIN_MAX = 16;
function okClipFields(c: Obj) {
  return typeof c.name === 'string' && typeof c.type === 'string' && num(c.start, 0) && num(c.in, 0) && num(c.out, c.in as number)
    && num(c.volume, 0, GAIN_MAX) && typeof c.mute === 'boolean' && num(c.fadeIn, 0) && num(c.fadeOut, 0);
}

/** Stored audio track metadata checked field by field (clip bytes referenced by `ref`), or null when malformed. */
export function parseAudioMeta(v: unknown): AudioMeta | null {
  if (!isObj(v) || !num(v.volume, 0, GAIN_MAX) || typeof v.mute !== 'boolean' || !Array.isArray(v.clips)) return null;
  const ok = v.clips.every(c => isObj(c) && okClipFields(c) && (typeof c.ref === 'string' || (Number.isInteger(c.ref) && num(c.ref, 0))));
  return ok ? v as unknown as AudioMeta : null;
}

/** A stored audio track with its bytes (worker messages), or null when malformed. */
export function parseStoredAudio(v: unknown): StoredAudio | null {
  if (!isObj(v) || !num(v.volume, 0, GAIN_MAX) || typeof v.mute !== 'boolean' || !Array.isArray(v.clips)) return null;
  return v.clips.every(c => isObj(c) && okClipFields(c) && c.bytes instanceof Uint8Array) ? v as unknown as StoredAudio : null;
}

/** `audio` with each clip's bytes replaced by `ref(clip, i)`. */
export function audioMeta(audio: StoredAudio, ref: (c: StoredClip, i: number) => string | number): AudioMeta {
  return { ...audio, clips: audio.clips.map(({ bytes: _, ...c }, i) => ({ ...c, ref: ref(audio.clips[i], i) })) };
}
/** Metadata with each clip's bytes from `bytes(ref)`; a clip whose bytes are missing is dropped and named in `lost`. */
export function withBytes(meta: AudioMeta, bytes: (ref: string | number) => Uint8Array | null): { audio: StoredAudio; lost: string[] } {
  const lost: string[] = [], clips: StoredClip[] = [];
  for (const { ref, ...c } of meta.clips) {
    const b = bytes(ref);
    if (b) clips.push({ ...c, bytes: b } as StoredClip); else lost.push(c.name as string);
  }
  return { audio: { ...meta, clips } as StoredAudio, lost };
}

interface PcmSource { numberOfChannels: number; sampleRate: number; length: number; getChannelData(c: number): Float32Array }
/** 16-bit PCM WAV of a decoded buffer, for clips without their source file. */
export function wavBytes(b: PcmSource): Uint8Array {
  const ch = b.numberOfChannels, n = b.length, data = ch * n * 2, out = new Uint8Array(44 + data), v = new DataView(out.buffer);
  const tag = (o: number, s: string) => { for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i); };
  tag(0, 'RIFF'); v.setUint32(4, 36 + data, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, b.sampleRate, true);
  v.setUint32(28, b.sampleRate * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
  tag(36, 'data'); v.setUint32(40, data, true);
  const planes = Array.from({ length: ch }, (_, c) => b.getChannelData(c));
  for (let i = 0, o = 44; i < n; i++) for (let c = 0; c < ch; c++, o += 2) v.setInt16(o, Math.round(Math.max(-1, Math.min(1, planes[c][i])) * 32767), true);
  return out;
}

const wavs = new WeakMap<object, Uint8Array>();
/** The audio track as stored: each clip's source bytes, or WAV of its decoded audio. Unknown fields are kept. */
export function audioToStored(t: AudioTrack): StoredAudio {
  const clips = t.clips.map(({ id: _, buffer, source, ...c }) => {
    if (source) return { ...c, type: source.type, bytes: source.bytes };
    let w = wavs.get(buffer);
    if (!w) wavs.set(buffer, w = wavBytes(buffer));
    return { ...c, type: 'audio/wav', bytes: w };
  });
  return { ...t, clips } as StoredAudio;
}

/** The audio track of stored audio; clips the browser cannot decode are left out and named in `failed`. */
export async function storedToAudio(s: StoredAudio, decode: (bytes: Uint8Array, type: string) => Promise<AudioBuffer>): Promise<{ track: AudioTrack; failed: string[] }> {
  const clips: AudioClip[] = [], failed: string[] = [];
  for (const { bytes, type, ...c } of s.clips) {
    try {
      const buffer = await decode(bytes, type);
      clips.push({ ...newClip(c.name, buffer, c.start), ...c, buffer, source: { bytes, type } });
    } catch {
      failed.push(c.name);
    }
  }
  return { track: { ...s, clips } as unknown as AudioTrack, failed };
}

/** The worker ops the audio sync calls. */
export interface AudioClient { call(op: 'setTimelineAudio' | 'timelineAudio', ...args: unknown[]): Promise<unknown> }

const browserDecode = (bytes: Uint8Array, _type: string) => {
  const Offline = (globalThis as unknown as { OfflineAudioContext: new (c: number, l: number, r: number) => OfflineAudioContext }).OfflineAudioContext;
  return new Offline(2, 1, 48000).decodeAudioData(bytes.slice().buffer);
};

/** Keeps the worker's copy of each document's audio track current (for autosave and PSD) and brings a saved track
 * back once per document key. `decode` defaults to the browser's audio decoder. */
export function audioSync(client: AudioClient, decode = browserDecode) {
  const pushed = new Map<string, AudioTrack>(), loaded = new Set<string>();
  let quiet = false;
  const push = async (key: string, t: AudioTrack) => {
    pushed.set(key, t);
    const s = t.clips.length ? audioToStored(t) : null;
    // One retry: a call issued just before a tab switch is refused by the worker's document check.
    try { await client.call('setTimelineAudio', key, s); } catch {
      try { await client.call('setTimelineAudio', key, s); } catch (err) { console.error('the audio track was not handed to the autosave', err); }
    }
  };
  const unsubscribe = subscribeAudio(() => {
    if (quiet) return;
    for (const key of loaded) { const t = audioTrack(key); if (pushed.get(key) !== t) void push(key, t); }
  });
  return {
    unsubscribe,
    /** Fetches the saved track of document `key` the first time it is seen; a track edited meanwhile wins. */
    async load(key: string) {
      if (loaded.has(key)) return;
      loaded.add(key);
      pushed.set(key, audioTrack(key));
      const s = parseStoredAudio(await client.call('timelineAudio', key).catch(() => null));
      if (!s || audioTrack(key).clips.length) return;
      const { track, failed } = await storedToAudio(s, decode);
      if (failed.length) console.error('audio clips the browser cannot decode were not restored', failed);
      if (audioTrack(key).clips.length) return;
      quiet = true;
      try { setAudioTrack(key, () => track); } finally { quiet = false; }
      pushed.set(key, audioTrack(key));
    },
  };
}
