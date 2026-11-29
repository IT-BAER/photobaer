import test from 'node:test';
import assert from 'node:assert/strict';
import { frameTimes, renderRange, renderVideo, type RenderEnv, type RenderSettings, type TimelineInfo } from './videoRender.ts';
import type { AudioTrack } from './audioTrack.ts';

const INFO: TimelineInfo = { mode: 'video', duration: 2, fps: 25, workStart: 0.5, workEnd: 1.5 };
const AVCC = new Uint8Array([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 0]);

function fakeEnv(info = INFO) {
  const calls: [string, unknown[]][] = [];
  const encoded: { timestamp: number; key: boolean }[] = [];
  const audio: number[] = [];
  const state = { closed: 0, configured: null as VideoEncoderConfig | null, frames: 0 };
  const client = {
    async call(op: string, ...args: unknown[]) {
      calls.push([op, args]);
      if (op === 'timelineInfo') return info;
      if (op === 'exportAsset') return { blob: new Blob([new Uint8Array(4)]), width: 4, height: 4 };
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
    constructor(_src: unknown, init: { timestamp: number }) { this.timestamp = init.timestamp; state.frames++; }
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
    decode: async () => ({ close() {} }),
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
  const shown = calls.filter(c => c[0] === 'timelineShowAt').map(c => c[1][0] as number);
  assert.equal(shown.length, 51);
  assert.deepEqual(shown.slice(0, 3), [0, 0.04, 0.08]);
  assert.equal(shown.at(-1), 0.72, 'current time restored');
  assert.equal(progress.at(-1), 50);
  assert.equal(state.frames, 0, 'every VideoFrame closed');
  assert.equal(state.configured!.codec.startsWith('vp09'), true);
  const b = new Uint8Array(await r.blob.arrayBuffer());
  assert.deepEqual([...b.subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);
  assert.equal(r.blob.type, 'video/webm');
  const asset = calls.find(c => c[0] === 'exportAsset')![1][0] as { format: string; size?: unknown };
  assert.equal(asset.format, 'bmp');
  assert.equal(asset.size, undefined, 'document size needs no resampling');
});

test('render: video layer frames go with each time, and the restore hook replaces the time restore', async () => {
  const { env, calls } = fakeEnv();
  const asked: number[] = [];
  let restored = 0;
  const hooked = { ...env, frames: async (t: number) => { asked.push(t); return { 7: new Uint8Array([Math.round(t * 100)]) }; }, restore: async () => { restored++; } };
  await renderVideo(settings({ range: { kind: 'work' } }), hooked, () => {}, new AbortController().signal);
  const shown = calls.filter(c => c[0] === 'timelineShowAt').map(c => c[1]);
  assert.equal(shown.length, 25, 'no extra show for the restore');
  assert.deepEqual(asked, shown.map(a => a[0]));
  assert.ok(shown.every(([t, f]) => (f as Record<number, Uint8Array>)[7][0] === Math.round((t as number) * 100)));
  assert.equal(restored, 1);
});

test('render: the work area range and a custom size', async () => {
  const { env, calls, encoded } = fakeEnv();
  const r = await renderVideo(settings({ range: { kind: 'work' }, width: 32, height: 24, format: 'mp4-h264' }), env, () => {}, new AbortController().signal);
  assert.equal(encoded.length, 25);
  assert.equal(encoded[0].timestamp, 0, 'timestamps start at the range start');
  const shown = calls.filter(c => c[0] === 'timelineShowAt').map(c => c[1][0] as number);
  assert.equal(shown[0], 0.5);
  assert.ok(Math.abs(shown[24] - 1.46) < 1e-9);
  assert.deepEqual((calls.find(c => c[0] === 'exportAsset')![1][0] as { size: number[] }).size, [32, 24]);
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
