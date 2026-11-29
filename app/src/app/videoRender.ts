// File > Export > Render Video: steps the timeline over a range at a frame rate, reads each composite as raw RGBA
// from the worker, encodes with WebCodecs and muxes WebM (VP9/VP8 + Opus) or MP4 (H.264 + AAC) in memory.
import { mixTrack, type AudioTrack } from './audioTrack.ts';
import { muxWebm, type MuxChunk } from './mux/webm.ts';
import { muxMp4 } from './mux/mp4.ts';

/** The worker's timeline summary, times in seconds. */
export interface TimelineInfo { mode: 'frames' | 'video' | null; duration: number; fps: number; workStart: number; workEnd: number }
/** The worker client as this module uses it; the timeline ops are typed here. */
export interface RenderClient { call(op: string, ...args: unknown[]): Promise<unknown> }

export const timelineInfo = (c: RenderClient) => c.call('timelineInfo') as Promise<TimelineInfo>;
/** Shows the document at `t` seconds without a history step; `frames` are the video layers' pixels at `t` by layer id. */
export const timelineShowAt = (c: RenderClient, t: number, frames?: Record<number, Uint8Array>) => c.call('timelineShowAt', t, frames);
/** Shows `t` and reads it in one worker call: opaque RGBA at the document size, or resampled to `size`. */
export const timelineRenderFrame = (c: RenderClient, t: number, frames?: Record<number, Uint8Array>, size?: [number, number]) =>
  c.call('timelineRenderFrame', t, frames, size) as Promise<{ data: ArrayBuffer; width: number; height: number }>;

/** Back to the Timeline's own time `at` with its video frames (undefined: frame mode, the selected frame shows again).
 * A frame that fails to decode still sets the playhead; the video layers keep their committed pixels. */
export async function restoreTimeline(c: RenderClient, at: number | undefined, frames: (t: number) => Promise<Record<number, Uint8Array>>) {
  if (at === undefined) return c.call('playStop');
  let px: Record<number, Uint8Array> | undefined;
  try { px = await frames(at); } catch { px = undefined; }
  return c.call('setTimelineTime', at, px);
}

const starts = new Set<() => void>();
/** Calls `f` whenever a render starts (timeline playback stops then); returns the unsubscribe. */
export function onRenderStart(f: () => void) {
  starts.add(f);
  return () => { starts.delete(f); };
}

export type VideoFormat = 'webm-vp9' | 'webm-vp8' | 'mp4-h264';
export const VIDEO_FORMATS: VideoFormat[] = ['webm-vp9', 'webm-vp8', 'mp4-h264'];
const MP4_AUDIO = 'mp4a.40.2';
/** The WebCodecs codec string for a format at a size (H.264 High at level 4.0, or 5.1 above 1080p). */
export function codecOf(f: VideoFormat, w: number, h: number) {
  return f === 'webm-vp9' ? 'vp09.00.40.08' : f === 'webm-vp8' ? 'vp8' : w * h > 1920 * 1088 ? 'avc1.640033' : 'avc1.640028';
}
export const extOf = (f: VideoFormat) => (f === 'mp4-h264' ? 'mp4' : 'webm');
const audioCodec = (f: VideoFormat) => (f === 'mp4-h264' ? MP4_AUDIO : 'opus');

export type RenderRange = { kind: 'all' } | { kind: 'work' } | { kind: 'custom'; start: number; end: number };
/** `quality` 0-100; `restoreAt` the time shown again when rendering ends. Sizes are even. */
export interface RenderSettings {
  format: VideoFormat; width: number; height: number; docWidth: number; docHeight: number; fps: number;
  range: RenderRange; quality: number; audio: AudioTrack | null; restoreAt: number;
}
type Ctor<T> = { new (...a: never[]): T; isConfigSupported?: unknown };
export interface RenderEnv {
  client: RenderClient;
  VideoEncoder: typeof VideoEncoder; VideoFrame: typeof VideoFrame;
  AudioEncoder?: typeof AudioEncoder; AudioData?: typeof AudioData;
  mix?: (t: AudioTrack, from: number, to: number) => Promise<AudioBuffer | null>;
  /** The video layers' pixels at `t` (decoded on the main thread); none: video layers keep their pixels. */
  frames?: (t: number) => Promise<Record<number, Uint8Array>>;
  /** Shows the Timeline's own time again; none: `timelineShowAt(restoreAt)`. */
  restore?: () => Promise<unknown>;
}

/** The browser's WebCodecs, or null when it has none. */
export function browserEnv(client: RenderClient): RenderEnv | null {
  const g = globalThis as unknown as Partial<RenderEnv> & Record<string, Ctor<unknown> | undefined>;
  if (!g.VideoEncoder || !g.VideoFrame) return null;
  return {
    client, VideoEncoder: g.VideoEncoder, VideoFrame: g.VideoFrame, AudioEncoder: g.AudioEncoder, AudioData: g.AudioData,
  };
}

/** [start, end] seconds of a range, clamped to the timeline. */
export function renderRange(info: TimelineInfo, r: RenderRange): [number, number] {
  const clamp = (t: number) => Math.min(info.duration, Math.max(0, t));
  if (r.kind === 'all') return [0, info.duration];
  if (r.kind === 'work') return [clamp(info.workStart), clamp(info.workEnd)];
  const a = clamp(r.start), b = clamp(r.end);
  return [Math.min(a, b), Math.max(a, b)];
}

/** The time of every frame in [start, end) at `fps` (at least one frame). */
export function frameTimes(start: number, end: number, fps: number): number[] {
  const n = Math.max(1, Math.round((end - start) * fps - 1e-6));
  return Array.from({ length: n }, (_, i) => start + i / fps);
}

/** Bits per second for quality 0-100: 0.04 to 0.3 bits per pixel per frame. */
export const bitrateOf = (w: number, h: number, fps: number, quality: number) => Math.round(w * h * fps * (0.04 + 0.26 * quality / 100));

/** The video configs this browser can encode at a size and rate. */
export async function supportedFormats(env: RenderEnv, w: number, h: number, fps: number): Promise<VideoFormat[]> {
  const ok = await Promise.all(VIDEO_FORMATS.map(f => env.VideoEncoder.isConfigSupported(videoConfig(f, w, h, fps, 80)).then(r => !!r.supported, () => false)));
  return VIDEO_FORMATS.filter((_, i) => ok[i]);
}

function videoConfig(f: VideoFormat, w: number, h: number, fps: number, quality: number): VideoEncoderConfig {
  return {
    codec: codecOf(f, w, h), width: w, height: h, framerate: fps, bitrate: bitrateOf(w, h, fps, quality), latencyMode: 'quality',
    ...(f === 'mp4-h264' ? { avc: { format: 'avc' as const } } : {}),
  };
}

const AUDIO_RATE = 48000, AUDIO_CHANNELS = 2, AUDIO_PACKET = 1024;
// AAC-LC encoder delay when the encoder's timestamps do not show it (one frame, as FFmpeg's AAC encoder writes).
const AAC_PRIMING = 1024;

// Opus identification header (RFC 7845) for when the encoder gives no description.
function opusHead(channels: number, rate: number) {
  const b = new Uint8Array(19), dv = new DataView(b.buffer);
  b.set(new TextEncoder().encode('OpusHead'));
  b[8] = 1; b[9] = channels;
  dv.setUint16(10, 312, true);
  dv.setUint32(12, rate, true);
  return b;
}
// AAC-LC AudioSpecificConfig for when the encoder gives no description.
function aacConfig(channels: number, rate: number) {
  const idx = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000].indexOf(rate);
  return new Uint8Array([(2 << 3) | (idx >> 1), ((idx & 1) << 7) | (channels << 3)]);
}

const copyChunk = (c: EncodedVideoChunk | EncodedAudioChunk): MuxChunk => {
  const data = new Uint8Array(c.byteLength);
  c.copyTo(data);
  return { timestamp: c.timestamp, data, key: c.type === 'key' };
};
const bytesOf = (d: AllowSharedBufferSource | undefined) =>
  !d ? null : d instanceof ArrayBuffer || d instanceof SharedArrayBuffer ? new Uint8Array(d.slice(0)) : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));

// Encodes the mixed track in packets; null when the browser cannot encode this format's audio or `signal` aborts.
async function encodeAudio(env: RenderEnv, f: VideoFormat, pcm: AudioBuffer, signal: AbortSignal) {
  if (!env.AudioEncoder || !env.AudioData) return null;
  const config: AudioEncoderConfig = { codec: audioCodec(f), sampleRate: AUDIO_RATE, numberOfChannels: AUDIO_CHANNELS, bitrate: 160_000,
    ...(f === 'mp4-h264' ? { aac: { format: 'aac' as const } } : {}) };
  if (!(await env.AudioEncoder.isConfigSupported(config).catch(() => ({ supported: false }))).supported) return null;
  const chunks: MuxChunk[] = [];
  let description: Uint8Array | null = null, failed: Error | null = null;
  const enc = new env.AudioEncoder({
    output: (c, m) => { chunks.push(copyChunk(c)); description ??= bytesOf(m?.decoderConfig?.description); },
    error: e => { failed = e; },
  });
  try {
    enc.configure(config);
    const planes = Array.from({ length: AUDIO_CHANNELS }, (_, c) => pcm.getChannelData(Math.min(c, pcm.numberOfChannels - 1)));
    for (let at = 0; at < pcm.length; at += AUDIO_PACKET) {
      if (signal.aborted) return null;
      const n = Math.min(AUDIO_PACKET, pcm.length - at), data = new Float32Array(n * AUDIO_CHANNELS);
      planes.forEach((p, c) => data.set(p.subarray(at, at + n), c * n));
      const d = new env.AudioData({ format: 'f32-planar', sampleRate: AUDIO_RATE, numberOfFrames: n, numberOfChannels: AUDIO_CHANNELS, timestamp: Math.round(at / AUDIO_RATE * 1e6), data });
      enc.encode(d);
      d.close();
    }
    await enc.flush();
  } finally {
    enc.close();
  }
  if (failed) throw failed;
  // An encoder that reports its delay starts the first packet before 0.
  const first = chunks[0]?.timestamp ?? 0, priming = first < 0 ? Math.round(-first * AUDIO_RATE / 1e6) : AAC_PRIMING;
  return { chunks, priming, description: description ?? (f === 'mp4-h264' ? aacConfig(AUDIO_CHANNELS, AUDIO_RATE) : opusHead(AUDIO_CHANNELS, AUDIO_RATE)) };
}

/** Renders the video; null when cancelled. `audio` is false when the track was on but the browser cannot encode
 * its audio for this format. The document returns to `restoreAt` in every case. */
export async function renderVideo(s: RenderSettings, env: RenderEnv, progress: (done: number, total: number) => void,
  signal: AbortSignal): Promise<{ blob: Blob; audio: boolean } | null> {
  const info = await timelineInfo(env.client);
  const [start, end] = renderRange(info, s.range);
  const times = frameTimes(start, end, s.fps), frameUs = 1e6 / s.fps, gop = Math.max(1, Math.round(s.fps * 2));
  const chunks: MuxChunk[] = [];
  let avcC: Uint8Array | null = null, failed: Error | null = null;
  const enc = new env.VideoEncoder({
    output: (c, m) => { chunks.push(copyChunk(c)); avcC ??= bytesOf(m?.decoderConfig?.description); },
    error: e => { failed = e; },
  });
  const size: [number, number] | undefined = s.width !== s.docWidth || s.height !== s.docHeight ? [s.width, s.height] : undefined;
  for (const f of starts) f();
  let first: unknown = null;
  try {
    enc.configure(videoConfig(s.format, s.width, s.height, s.fps, s.quality));
    for (let i = 0; i < times.length; i++) {
      if (signal.aborted) return null;
      const img = await timelineRenderFrame(env.client, times[i], await env.frames?.(times[i]), size);
      const frame = new env.VideoFrame(new Uint8Array(img.data), {
        format: 'RGBA', codedWidth: img.width, codedHeight: img.height, timestamp: Math.round(i * frameUs), duration: Math.round(frameUs),
      });
      enc.encode(frame, { keyFrame: i % gop === 0 });
      frame.close();
      while (enc.encodeQueueSize > 2) await new Promise(r => setTimeout(r, 1));
      if (failed) throw failed;
      progress(i + 1, times.length);
    }
    if (signal.aborted) return null;
    await enc.flush();
    if (failed) throw failed;
  } catch (e) {
    first = e;
    throw e;
  } finally {
    if (enc.state !== 'closed') enc.close();
    // A restore error never hides the render error.
    try { await (env.restore ? env.restore() : timelineShowAt(env.client, s.restoreAt)); } catch (e) { if (first === null) throw e; }
  }

  const duration = times.length * frameUs;
  const pcm = s.audio ? await (env.mix ?? ((t, a, b) => mixTrack(t, a, b, { sampleRate: AUDIO_RATE, channels: AUDIO_CHANNELS })))(s.audio, start, start + duration / 1e6) : null;
  if (signal.aborted) return null;
  const sound = pcm ? await encodeAudio(env, s.format, pcm, signal) : null;
  if (signal.aborted) return null;
  if (s.format === 'mp4-h264') {
    if (!avcC) throw new Error('The H.264 encoder gave no decoder configuration.');
    const bytes = muxMp4({
      video: { width: s.width, height: s.height, avcC, frameDuration: frameUs }, videoChunks: chunks,
      ...(sound ? { audio: { sampleRate: AUDIO_RATE, channels: AUDIO_CHANNELS, asc: sound.description, frameDuration: AUDIO_PACKET / AUDIO_RATE * 1e6, priming: sound.priming }, audioChunks: sound.chunks } : {}),
    });
    return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'video/mp4' }), audio: !pcm || !!sound };
  }
  const bytes = muxWebm({
    video: { codec: s.format === 'webm-vp9' ? 'V_VP9' : 'V_VP8', width: s.width, height: s.height }, videoChunks: chunks, duration,
    ...(sound ? { audio: { codec: 'A_OPUS' as const, sampleRate: AUDIO_RATE, channels: AUDIO_CHANNELS, codecPrivate: sound.description }, audioChunks: sound.chunks } : {}),
  });
  return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'video/webm' }), audio: !pcm || !!sound };
}

export type Picked = { write(b: Blob): Promise<void> } | null;
// Asks for the target while the click still counts as a user gesture; null falls back to a download.
export async function pickTarget(name: string, ext: string, mime: string): Promise<Picked | 'cancel'> {
  const picker = (window as unknown as { showSaveFilePicker?: (o: object) => Promise<FileSystemFileHandle> }).showSaveFilePicker;
  if (!picker) return null;
  try {
    const h = await picker({ suggestedName: name, types: [{ description: ext.toUpperCase(), accept: { [mime]: [`.${ext}`] } }] });
    return { async write(b) { const w = await h.createWritable(); await w.write(b); await w.close(); } };
  } catch (e) {
    if ((e as Error).name === 'AbortError') return 'cancel';
    throw e;
  }
}
export function download(b: Blob, name: string) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(b), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}
