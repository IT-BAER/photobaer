import test from 'node:test';
import assert from 'node:assert/strict';
import { clipLength, mixTrack, newClip, type AudioClip, type AudioTrack, type OfflineCtor } from './audioTrack.ts';

// A sample-accurate stand-in for OfflineAudioContext: buffer sources through gain nodes with
// setValueAtTime / linearRampToValueAtTime automation, summed into the destination.
type Ev = { v: number; t: number; ramp: boolean };
class FakeParam {
  value = 1; ev: Ev[] = [];
  setValueAtTime(v: number, t: number) { this.ev.push({ v, t, ramp: false }); }
  linearRampToValueAtTime(v: number, t: number) { this.ev.push({ v, t, ramp: true }); }
  at(t: number) {
    let prev: Ev | null = null;
    for (const e of this.ev) {
      if (t < e.t) return e.ramp && prev ? prev.v + (e.v - prev.v) * (t - prev.t) / (e.t - prev.t) : prev ? prev.v : this.value;
      prev = e;
    }
    return prev ? prev.v : this.value;
  }
}
class FakeOffline {
  sources: { buffer: any; gain: FakeParam | null; when: number; offset: number; dur: number }[] = [];
  destination = {};
  channels: number; length: number; sampleRate: number;
  constructor(channels: number, length: number, sampleRate: number) { this.channels = channels; this.length = length; this.sampleRate = sampleRate; }
  createGain() { return { gain: new FakeParam(), connect: (n: unknown) => n }; }
  createBufferSource() {
    const s = { buffer: null as any, gain: null as FakeParam | null, when: 0, offset: 0, dur: 0 };
    this.sources.push(s);
    return {
      set buffer(b: any) { s.buffer = b; },
      connect: (g: { gain: FakeParam }) => { s.gain = g.gain; return g; },
      start: (when: number, offset: number, dur: number) => { s.when = when; s.offset = offset; s.dur = dur; },
    };
  }
  async startRendering() {
    const out = Array.from({ length: this.channels }, () => new Float32Array(this.length));
    for (const s of this.sources) {
      const from = Math.round(s.when * this.sampleRate), n = Math.round(s.dur * this.sampleRate);
      for (let i = 0; i < n && from + i < this.length; i++) {
        const t = (from + i) / this.sampleRate, src = Math.round((s.offset + i / this.sampleRate) * s.buffer.sampleRate);
        for (let c = 0; c < this.channels; c++) {
          const d = s.buffer.getChannelData(Math.min(c, s.buffer.numberOfChannels - 1));
          out[c][from + i] += (d[src] ?? 0) * s.gain!.at(t);
        }
      }
    }
    return { sampleRate: this.sampleRate, numberOfChannels: this.channels, length: this.length, duration: this.length / this.sampleRate, getChannelData: (c: number) => out[c] };
  }
}
const Offline = FakeOffline as unknown as OfflineCtor;

const SR = 1000;
function pcm(seconds: number, f: (t: number) => number): AudioBuffer {
  const d = Float32Array.from({ length: seconds * SR }, (_, i) => f(i / SR));
  return { sampleRate: SR, numberOfChannels: 1, length: d.length, duration: seconds, getChannelData: () => d } as unknown as AudioBuffer;
}
const track = (...clips: AudioClip[]): AudioTrack => ({ clips, volume: 1, mute: false });
const near = (a: number, b: number, msg: string) => assert.ok(Math.abs(a - b) < 0.01, `${msg}: ${a} vs ${b}`);

test('audio mix: start, trim, volume and fades shape the sample envelope', async () => {
  const clip = { ...newClip('tone', pcm(4, () => 1), 1), in: 0.5, out: 3.5, fadeIn: 1, fadeOut: 1, volume: 0.5 };
  assert.equal(clipLength(clip), 3);
  const r = (await mixTrack(track(clip), 0, 5, { sampleRate: SR, channels: 2, Offline }))!;
  assert.equal(r.length, 5 * SR);
  const L = r.getChannelData(0), R = r.getChannelData(1);
  near(L[500], 0, 'silent before the clip');
  near(L[1500], 0.25, 'half way through the fade in');
  near(L[2500], 0.5, 'full volume');
  near(L[3500], 0.25, 'half way through the fade out');
  near(L[4500], 0, 'silent after the clip');
  near(R[2500], 0.5, 'mono fills both channels');

  const mid = (await mixTrack(track(clip), 1.5, 2.5, { sampleRate: SR, channels: 1, Offline }))!.getChannelData(0);
  near(mid[0], 0.25, 'a range starting inside the fade');
  near(mid[999], 0.5, 'reaches full volume');
});

test('audio mix: the trim in point and the render range pick the source samples', async () => {
  const clip = { ...newClip('ramp', pcm(4, t => t), 2), in: 1, out: 3 };
  const d = (await mixTrack(track(clip), 2.5, 4.5, { sampleRate: SR, channels: 1, Offline }))!.getChannelData(0);
  near(d[0], 1.5, 'render start 0.5 s into the clip plays source second 1.5');
  near(d[1000], 2.5, 'one second later');
  near(d[1600], 0, 'past the out point');
});

test('audio mix: muted clips, a muted track or no clip in range give no audio', async () => {
  const clip = newClip('tone', pcm(1, () => 1), 0);
  const o = { sampleRate: SR, channels: 1, Offline };
  assert.equal(await mixTrack(track({ ...clip, mute: true }), 0, 1, o), null);
  assert.equal(await mixTrack({ ...track(clip), mute: true }, 0, 1, o), null);
  assert.equal(await mixTrack(track(clip), 2, 3, o), null);
  const half = (await mixTrack({ ...track(clip), volume: 0.5 }, 0, 1, o))!.getChannelData(0);
  near(half[500], 0.5, 'track volume');
});
