// Window > Timeline audio track: clips decoded by the browser, kept per document on the main thread (the worker
// keeps a stored copy for autosave and PSD, app/timelinePersist.ts), mixed with OfflineAudioContext for Render Video.

/** Times in seconds: `start` on the timeline, `in`/`out` the used part of the source, fades inside it. `source`:
 * the file's bytes, which the document stores instead of the decoded audio. */
export interface AudioClip {
  id: number; name: string; buffer: AudioBuffer; start: number; in: number; out: number;
  volume: number; mute: boolean; fadeIn: number; fadeOut: number; source?: { bytes: Uint8Array; type: string };
}
export interface AudioTrack { clips: AudioClip[]; volume: number; mute: boolean }
export type OfflineCtor = new (channels: number, length: number, sampleRate: number) => OfflineAudioContext;

let nextId = 1;
export const newClip = (name: string, buffer: AudioBuffer, start: number): AudioClip =>
  ({ id: nextId++, name, buffer, start, in: 0, out: buffer.duration, volume: 1, mute: false, fadeIn: 0, fadeOut: 0 });
export const clipLength = (c: AudioClip) => Math.max(0, c.out - c.in);

// The fade envelope (0-1) at `x` seconds into the clip: the lower of the fade-in and fade-out ramps.
function envelope(c: AudioClip, x: number) {
  const len = clipLength(c), fi = Math.min(c.fadeIn, len), fo = Math.min(c.fadeOut, len);
  let g = 1;
  if (fi > 0) g = Math.min(g, x / fi);
  if (fo > 0) g = Math.min(g, (len - x) / fo);
  return Math.max(0, Math.min(1, g));
}

/** The track mixed over [from, to) seconds, or null when nothing is audible there. */
export async function mixTrack(track: AudioTrack, from: number, to: number,
  o: { sampleRate: number; channels: number; Offline?: OfflineCtor }): Promise<AudioBuffer | null> {
  if (track.mute || track.volume <= 0 || to <= from) return null;
  const parts = track.clips.flatMap(c => {
    const len = clipLength(c), a = Math.max(0, from - c.start), b = Math.min(len, to - c.start);
    return !c.mute && c.volume > 0 && b > a ? [{ c, a, b, len }] : [];
  });
  if (!parts.length) return null;
  const Offline = o.Offline ?? (globalThis as unknown as { OfflineAudioContext: OfflineCtor }).OfflineAudioContext;
  const ctx = new Offline(o.channels, Math.ceil((to - from) * o.sampleRate), o.sampleRate);
  for (const { c, a, b, len } of parts) {
    const src = ctx.createBufferSource(), gain = ctx.createGain(), vol = c.volume * track.volume;
    src.buffer = c.buffer;
    // The envelope is linear between these points, so ramps between them reproduce it exactly.
    const fi = Math.min(c.fadeIn, len), fo = Math.min(c.fadeOut, len);
    const xs = [a, b, fi, len - fo, ...(fi + fo > 0 ? [len * fi / (fi + fo)] : [])]
      .filter(x => x >= a && x <= b).sort((p, q) => p - q).filter((x, i, l) => i === 0 || x > l[i - 1]);
    const at = (x: number) => c.start - from + x;
    gain.gain.setValueAtTime(vol * envelope(c, xs[0]), at(xs[0]));
    for (const x of xs.slice(1)) gain.gain.linearRampToValueAtTime(vol * envelope(c, x), at(x));
    src.connect(gain).connect(ctx.destination);
    src.start(at(a), c.in + a, b - a);
  }
  return ctx.startRendering();
}

const tracks = new Map<string, AudioTrack>();
const listeners = new Set<() => void>();
const EMPTY: AudioTrack = { clips: [], volume: 1, mute: false };

/** The audio track of the document with tab key `doc`. */
export const audioTrack = (doc: string) => tracks.get(doc) ?? EMPTY;
export function setAudioTrack(doc: string, f: (t: AudioTrack) => AudioTrack) {
  tracks.set(doc, f(audioTrack(doc)));
  for (const l of listeners) l();
}
export function subscribeAudio(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; }

/** Decodes an audio file (resampled to 48 kHz) and adds it to the document's track at `start` seconds. */
export async function addAudioFile(doc: string, file: File, start: number) {
  const Offline = (globalThis as unknown as { OfflineAudioContext: OfflineCtor }).OfflineAudioContext;
  const bytes = new Uint8Array(await file.arrayBuffer());
  // decodeAudioData detaches the buffer it gets, so it decodes a copy.
  const buffer = await new Offline(2, 1, 48000).decodeAudioData(bytes.slice().buffer);
  setAudioTrack(doc, t => ({ ...t, clips: [...t.clips, { ...newClip(file.name, buffer, start), source: { bytes, type: file.type } }] }));
}
