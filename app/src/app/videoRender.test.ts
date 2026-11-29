import test from 'node:test';
import assert from 'node:assert/strict';
import { frameTimes, onRenderStart, renderRange, renderVideo, restoreTimeline, type RenderEnv, type RenderSettings, type TimelineInfo } from './videoRender.ts';
import type { AudioTrack } from './audioTrack.ts';

const INFO: TimelineInfo = { mode: 'video', duration: 2, fps: 25, workStart: 0.5, workEnd: 1.5 };
const AVCC = new Uint8Array([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 0]);

function fakeEnv(info = INFO) {
  const calls: [string, unknown[]][] = [];
  const encoded: { timestamp: number; key: boolean }[] = [];
  const audio: number[] = [];
  const state = { closed: 0, configured: null as VideoEncoderConfig | null, frames: 0, inits: [] as { format: string; codedWidth: number; codedHeight: number; bytes: number }[] };
  const client = {
    async call(op: string, ...args: unknown[]) {
      calls.push([op, args]);
      if (op === 'timelineInfo') return info;
      if (op === 'timelineRenderFrame') { const [w, h] = (args[2] as number[] | undefined) ?? [64, 48]; return { data: new ArrayBuffer(w * h * 4), width: w, height: h }; }
      return {};
    },
  };
  class VideoEncoder {
    #out: (c: unknown, m?: unknown) => void;
    encodeQueueSize = 0;
    constructor(init: { output: (c: unknown, m?: unknown) => void }) { this.#out = init.output; }
    static async isConfigSupported(config: VideoEncoderConfig) { return { supported: true, config }; }
    configure(c: VideoEncoderConfig) { state.configured = c; }
    encode(f: { timestamp: number }, o: { keyFrame: boolean }) {
      encoded.push({ timestamp: f.timestamp, key: o.keyFrame });
      this.#out({ type: o.keyFrame ? 'key' : 'delta', timestamp: f.timestamp, byteLength: 3, copyTo: (d: Uint8Array) => d.set([1, 2, 3]) },
        encoded.length === 1 ? { decoderConfig: { codec: state.configured!.codec, description: AVCC } } : undefined);
    }
    async flush() {}
    close() { state.closed++; }
  }
  class VideoFrame {
    timestamp: number;
    constructor(src: Uint8Array, init: { timestamp: number; format: string; codedWidth: number; codedHeight: number }) {
      this.timestamp = init.timestamp; state.frames++;
      state.inits.push({ format: init.format, codedWidth: init.codedWidth, codedHeight: init.codedHeight, bytes: src.byteLength });
    }
    close() { state.frames--; }
  }
  class AudioEncoder {
    #out: (c: unknown, m?: unknown) => void;
    constructor(init: { output: (c: unknown, m?: unknown) => void }) { this.#out = init.output; }
    static async isConfigSupported(config: AudioEncoderConfig) { return { supported: true, config }; }
    configure() {}
    encode(d: { timestamp: number; numberOfFrames: number }) {
      audio.push(d.numberOfFrames);
      this.#out({ type: 'key', timestamp: d.timestamp, byteLength: 1, copyTo: (b: Uint8Array) => b.set([5]) });
    }
    async flush() {}
    close() {}
  }
  class AudioData {
    timestamp: number; numberOfFrames: number;
    constructor(init: { timestamp: number; numberOfFrames: number }) { this.timestamp = init.timestamp; this.numberOfFrames = init.numberOfFrames; }
    close() {}
  }
  const env = {
    client, VideoEncoder, VideoFrame, AudioEncoder, AudioData,
  } as unknown as RenderEnv;
  return { env, calls, encoded, audio, state };
}

const settings = (over: Partial<RenderSettings> = {}): RenderSettings => ({
  format: 'webm-vp9', width: 64, height: 48, docWidth: 64, docHeight: 48, fps: 25, range: { kind: 'all' }, quality: 80, audio: null, restoreAt: 0.72, ...over,
});

test('frame times and ranges', () => {
  assert.equal(frameTimes(0, 2, 25).length, 50);
  assert.deepEqual(frameTimes(0.5, 1.5, 25).slice(0, 2), [0.5, 0.54]);
  assert.deepEqual(renderRange(INFO, { kind: 'all' }), [0, 2]);
  assert.deepEqual(renderRange(INFO, { kind: 'work' }), [0.5, 1.5]);
  assert.deepEqual(renderRange(INFO, { kind: 'custom', start: -1, end: 9 }), [0, 2]);
  assert.deepEqual(renderRange(INFO, { kind: 'custom', start: 1.5, end: 1 }), [1, 1.5]);
});

test('render: 2 s at 25 fps encodes 50 frames with 40 ms timestamps, a keyframe every 2 s, and restores the time', async () => {
  const { env, calls, encoded, state } = fakeEnv();
  const progress: number[] = [];
  const r = await renderVideo(settings(), env, d => progress.push(d), new AbortController().signal);
  assert.ok(r);
  assert.equal(encoded.length, 50);
  assert.deepEqual(encoded.map(e => e.timestamp), Array.from({ length: 50 }, (_, i) => i * 40_000));
  assert.deepEqual(encoded.flatMap((e, i) => (e.key ? [i] : [])), [0]);
  const shown = calls.filter(c => c[0] === 'timelineRenderFrame').map(c => c[1][0] as number);
  assert.equal(shown.length, 50);
  assert.deepEqual(shown.slice(0, 3), [0, 0.04, 0.08]);
  assert.deepEqual(calls.filter(c => c[0] === 'timelineShowAt').map(c => c[1][0]), [0.72], 'current time restored');
  assert.deepEqual(calls.filter(c => c[0] === 'exportAsset'), [], 'one worker call per frame');
  assert.deepEqual(state.inits[0], { format: 'RGBA', codedWidth: 64, codedHeight: 48, bytes: 64 * 48 * 4 });
  assert.equal(progress.at(-1), 50);
  assert.equal(state.frames, 0, 'every VideoFrame closed');
  assert.equal(state.configured!.codec.startsWith('vp09'), true);
  const b = new Uint8Array(await r.blob.arrayBuffer());
  assert.deepEqual([...b.subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);
  assert.equal(r.blob.type, 'video/webm');
  assert.equal(calls.find(c => c[0] === 'timelineRenderFrame')![1][2], undefined, 'document size needs no resampling');
});

test('render: video layer frames go with each time, and the restore hook replaces the time restore', async () => {
  const { env, calls } = fakeEnv();
  const asked: number[] = [];
  let restored = 0;
  const hooked = { ...env, frames: async (t: number) => { asked.push(t); return { 7: new Uint8Array([Math.round(t * 100)]) }; }, restore: async () => { restored++; } };
  await renderVideo(settings({ range: { kind: 'work' } }), hooked, () => {}, new AbortController().signal);
  const shown = calls.filter(c => c[0] === 'timelineRenderFrame').map(c => c[1]);
  assert.equal(shown.length, 25);
  assert.equal(calls.filter(c => c[0] === 'timelineShowAt').length, 0, 'no extra show for the restore');
  assert.deepEqual(asked, shown.map(a => a[0]));
  assert.ok(shown.every(([t, f]) => (f as Record<number, Uint8Array>)[7][0] === Math.round((t as number) * 100)));
  assert.equal(restored, 1);
});

test('render: the work area range and a custom size', async () => {
  const { env, calls, encoded } = fakeEnv();
  const r = await renderVideo(settings({ range: { kind: 'work' }, width: 32, height: 24, format: 'mp4-h264' }), env, () => {}, new AbortController().signal);
  assert.equal(encoded.length, 25);
  assert.equal(encoded[0].timestamp, 0, 'timestamps start at the range start');
  const shown = calls.filter(c => c[0] === 'timelineRenderFrame').map(c => c[1][0] as number);
  assert.equal(shown[0], 0.5);
  assert.ok(Math.abs(shown[24] - 1.46) < 1e-9);
  assert.deepEqual(calls.find(c => c[0] === 'timelineRenderFrame')![1][2], [32, 24]);
  const b = new Uint8Array(await r!.blob.arrayBuffer());
  assert.equal(new TextDecoder().decode(b.subarray(4, 8)), 'ftyp');
  assert.equal(r!.blob.type, 'video/mp4');
});

test('render: cancel stops encoding, closes the encoder and restores the time', async () => {
  const { env, calls, encoded, state } = fakeEnv();
  const ac = new AbortController();
  const r = await renderVideo(settings(), env, d => { if (d === 3) ac.abort(); }, ac.signal);
  assert.equal(r, null);
  assert.equal(encoded.length, 3);
  assert.ok(state.closed >= 1);
  assert.equal(calls.filter(c => c[0] === 'timelineShowAt').at(-1)![1][0], 0.72);
});

test('render: the audio track is mixed for the range and encoded in 1024-frame packets', async () => {
  const { env, audio } = fakeEnv();
  const d = new Float32Array(48000 * 2).fill(0.5);
  const buffer = { sampleRate: 48000, numberOfChannels: 1, length: d.length, duration: 2, getChannelData: () => d } as unknown as AudioBuffer;
  const track: AudioTrack = { clips: [{ id: 1, name: 'a', buffer, start: 0, in: 0, out: 2, volume: 1, mute: false, fadeIn: 0, fadeOut: 0 }], volume: 1, mute: false };
  let mixed: [number, number] | null = null;
  const mixEnv = { ...env, mix: async (_t: AudioTrack, from: number, to: number) => { mixed = [from, to]; const n = Math.ceil((to - from) * 48000); const z = new Float32Array(n); return { sampleRate: 48000, numberOfChannels: 2, length: n, duration: to - from, getChannelData: () => z } as unknown as AudioBuffer; } };
  const r = await renderVideo(settings({ range: { kind: 'work' }, audio: track }), mixEnv, () => {}, new AbortController().signal);
  assert.deepEqual(mixed, [0.5, 1.5]);
  assert.equal(r!.audio, true);
  assert.equal(audio.reduce((a, b) => a + b, 0), 48000);
  assert.ok(audio.slice(0, -1).every(n => n === 1024));
});

test('render: cancel during the audio mix stops before encoding audio or muxing', async () => {
  const { env, audio } = fakeEnv();
  const d = new Float32Array(48000).fill(0.5);
  const buffer = { sampleRate: 48000, numberOfChannels: 1, length: d.length, duration: 1, getChannelData: () => d } as unknown as AudioBuffer;
  const track: AudioTrack = { clips: [{ id: 1, name: 'a', buffer, start: 0, in: 0, out: 1, volume: 1, mute: false, fadeIn: 0, fadeOut: 0 }], volume: 1, mute: false };
  const ac = new AbortController();
  const mix = async (_t: AudioTrack, from: number, to: number) => {
    ac.abort();
    const n = Math.ceil((to - from) * 48000), z = new Float32Array(n);
    return { sampleRate: 48000, numberOfChannels: 2, length: n, duration: to - from, getChannelData: () => z } as unknown as AudioBuffer;
  };
  const r = await renderVideo(settings({ range: { kind: 'work' }, audio: track }), { ...env, mix }, () => {}, ac.signal);
  assert.equal(r, null);
  assert.equal(audio.length, 0);
});

test('render: a failing frame keeps its error when the restore fails too, and the restore still runs', async () => {
  const { env } = fakeEnv();
  let restored = 0;
  const broken = {
    ...env,
    client: { async call(op: string, ...args: unknown[]) { if (op === 'timelineRenderFrame') throw new Error('frame failed'); return env.client.call(op, ...args); } },
    restore: async () => { restored++; throw new Error('restore failed'); },
  };
  await assert.rejects(renderVideo(settings(), broken, () => {}, new AbortController().signal), /frame failed/);
  assert.equal(restored, 1);
});

test('render: listeners hear a render start, so timeline playback can stop', async () => {
  const { env } = fakeEnv();
  let heard = 0;
  const off = onRenderStart(() => { heard++; });
  await renderVideo(settings({ range: { kind: 'work' } }), env, () => {}, new AbortController().signal);
  off();
  await renderVideo(settings({ range: { kind: 'work' } }), env, () => {}, new AbortController().signal);
  assert.equal(heard, 1);
});

test('restoreTimeline: a frame decode error still sets the playhead (without frames); frame mode stops the show', async () => {
  const calls: [string, unknown[]][] = [];
  const c = { async call(op: string, ...args: unknown[]) { calls.push([op, args]); return {}; } };
  await restoreTimeline(c, 1.5, async () => { throw new Error('decode failed'); });
  await restoreTimeline(c, 2, async () => ({ 3: new Uint8Array(1) }));
  await restoreTimeline(c, undefined, async () => ({}));
  assert.deepEqual(calls.map(x => [x[0], x[1][0], x[1][1] === undefined]), [['setTimelineTime', 1.5, true], ['setTimelineTime', 2, false], ['playStop', undefined, true]]);
});

test('render: MP4 audio gets an edit list that skips the AAC priming', async () => {
  const { env } = fakeEnv();
  const silence = async (_t: AudioTrack, from: number, to: number) => {
    const n = Math.ceil((to - from) * 48000), z = new Float32Array(n);
    return { sampleRate: 48000, numberOfChannels: 2, length: n, duration: to - from, getChannelData: () => z } as unknown as AudioBuffer;
  };
  const track: AudioTrack = { clips: [], volume: 1, mute: false };
  const r = await renderVideo(settings({ format: 'mp4-h264', range: { kind: 'work' }, audio: track }), { ...env, mix: silence }, () => {}, new AbortController().signal);
  const b = new Uint8Array(await r!.blob.arrayBuffer()), dv = new DataView(b.buffer);
  const at = new TextDecoder('latin1').decode(b).indexOf('elst');
  assert.ok(at > 0, 'elst present');
  assert.equal(dv.getUint32(at + 4 + 4 + 8), 1024, 'media time = priming samples');
});
