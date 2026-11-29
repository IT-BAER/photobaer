import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audioSync, audioToStored, parseAudioMeta, parseStoredAudio, parseVideoTimeline, storedToAudio, wavBytes, type StoredAudio } from './timelinePersist.ts';
import { audioTrack, setAudioTrack, type AudioClip, type AudioTrack } from './audioTrack.ts';
import type { VideoTimeline } from './videoTimeline.ts';

const fakeBuffer = (samples: number[][], sampleRate = 48000) => ({
  numberOfChannels: samples.length, sampleRate, length: samples[0].length, duration: samples[0].length / sampleRate,
  getChannelData: (c: number) => Float32Array.from(samples[c]),
}) as unknown as AudioBuffer;

const vt = (): VideoTimeline => ({
  duration: 6, fps: 30, workStart: 1, workEnd: 4.5, time: 2, tracks: [
    { id: 2, start: 1, in: 0.5, out: 4, length: 7.25, pos: [3, -2], box: [0, 0, 4, 4], keys: { position: [{ t: 0.5, v: [0, 0], interp: 'linear' }], opacity: [{ t: 1, v: 0.25, interp: 'linear' }, { t: 3, v: 1, interp: 'hold' }], style: null }, fadeIn: { kind: 'crossFade', duration: 0.5 }, fadeOut: null },
    { id: 3, start: 0, in: -1, out: 6, length: null, pos: [0, 0], box: null, keys: { position: null, opacity: null, style: [{ t: 0, v: true, interp: 'hold' }] }, fadeIn: null, fadeOut: { kind: 'fadeWhite', duration: 1 } },
  ],
});

test('parseVideoTimeline accepts a timeline, keeps fields it does not know and rejects malformed ones', () => {
  const v = JSON.parse(JSON.stringify(vt()));
  assert.deepEqual(parseVideoTimeline(v), vt());
  const extra = { ...v, loop: true, tracks: [{ ...v.tracks[0], clips: [{ start: 1, in: 0, out: 2, note: 'x' }] }, v.tracks[1]] };
  assert.deepEqual(parseVideoTimeline(structuredClone(extra)), extra);
  // A track with only a clip list (a model with several clips per track).
  const listOnly = { ...v, tracks: [{ id: 2, clips: [{ start: 0, in: 0, out: 1, keys: { opacity: null } }] }] };
  assert.deepEqual(parseVideoTimeline(structuredClone(listOnly)), listOnly);
  const bad = (f: (x: typeof v) => void) => { const x = structuredClone(v); f(x); return parseVideoTimeline(x); };
  assert.equal(parseVideoTimeline(null), null);
  assert.equal(bad(x => { x.fps = 0; }), null);
  assert.equal(bad(x => { x.duration = 4000; }), null);
  assert.equal(bad(x => { x.workEnd = x.workStart; }), null);
  assert.equal(bad(x => { x.tracks[1].id = 2; }), null);
  assert.equal(bad(x => { x.tracks[0].out = 0.2; }), null);
  assert.equal(bad(x => { x.tracks[0].keys.opacity[0].v = 2; }), null);
  assert.equal(bad(x => { x.tracks[0].keys.opacity.reverse(); }), null);
  assert.equal(bad(x => { x.tracks[0].keys.opacity[0].interp = 'ease'; }), null);
  assert.equal(bad(x => { x.tracks[0].fadeIn.kind = 'wipe'; }), null);
  assert.equal(bad(x => { x.tracks[0].clips = [{ start: -1 }]; }), null);
  assert.equal(bad(x => { delete x.tracks[1].start; }), null);
});

test('parseAudioMeta and parseStoredAudio check clip fields', () => {
  const c = { name: 'a.wav', type: 'audio/wav', start: 0.5, in: 0, out: 1, volume: 1, mute: false, fadeIn: 0, fadeOut: 0.1 };
  assert.deepEqual(parseAudioMeta({ volume: 1, mute: false, clips: [{ ...c, ref: 'a00' }] }), { volume: 1, mute: false, clips: [{ ...c, ref: 'a00' }] });
  assert.equal(parseAudioMeta({ volume: 1, mute: false, clips: [{ ...c, ref: 'a00', out: -1 }] }), null);
  assert.equal(parseAudioMeta({ volume: 1, mute: false, clips: [c] }), null);
  assert.ok(parseStoredAudio({ volume: 1, mute: false, clips: [{ ...c, bytes: new Uint8Array(1) }] }));
  assert.equal(parseStoredAudio({ volume: 1, mute: 'no', clips: [] }), null);
  assert.equal(parseStoredAudio({ volume: 1, mute: false, clips: [{ ...c, bytes: [1] }] }), null);
});

test('wavBytes writes a 16-bit PCM WAV of the decoded audio', () => {
  const w = wavBytes(fakeBuffer([[0, 1, -1], [0.5, 0, -0.5]], 44100));
  const v = new DataView(w.buffer);
  assert.equal(String.fromCharCode(...w.subarray(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...w.subarray(8, 16)), 'WAVEfmt ');
  assert.deepEqual([v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true), v.getUint32(40, true), w.length], [2, 44100, 16, 12, 56]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(i => v.getInt16(44 + i * 2, true)), [0, 16384, 32767, 0, -32767, -16383]);
});

const clip = (p: Partial<AudioClip>): AudioClip => ({ id: 1, name: 'a.wav', buffer: fakeBuffer([[0, 0.5]]), start: 0.75, in: 0.1, out: 1.4, volume: 0.5, mute: false, fadeIn: 0.2, fadeOut: 0.3, ...p });

test('an audio track stores the source file bytes, or WAV without them, and comes back with its timing', async () => {
  const src = new Uint8Array([7, 7, 7]);
  const t: AudioTrack = { volume: 0.8, mute: true, clips: [clip({ id: 4, source: { bytes: src, type: 'audio/mpeg' } }), clip({ id: 5, name: 'gen' })] };
  const s = audioToStored(t);
  assert.deepEqual(s.clips.map(c => [c.name, c.type, c.bytes.length]), [['a.wav', 'audio/mpeg', 3], ['gen', 'audio/wav', 48]]);
  assert.equal(s.clips[0].bytes, src);
  assert.equal(audioToStored(t).clips[1].bytes, s.clips[1].bytes, 'the WAV of a buffer is made once');
  const decoded: string[] = [];
  const { track, failed } = await storedToAudio(s, async (b, type) => { decoded.push(type); if (b.length === 3) return fakeBuffer([[1]]); throw new Error('no'); });
  assert.deepEqual(decoded, ['audio/mpeg', 'audio/wav']);
  assert.deepEqual(failed, ['gen']);
  assert.deepEqual([track.volume, track.mute], [0.8, true]);
  const { id: _a, buffer: _b, ...rest } = track.clips[0];
  assert.deepEqual(rest, { name: 'a.wav', start: 0.75, in: 0.1, out: 1.4, volume: 0.5, mute: false, fadeIn: 0.2, fadeOut: 0.3, source: { bytes: src, type: 'audio/mpeg' } });
});

test('audioSync hands each edit of a loaded document\'s track to the worker and restores a saved track once, without echo', async () => {
  const calls: unknown[][] = [];
  const saved: StoredAudio = { volume: 1, mute: false, clips: [{ name: 's.wav', type: 'audio/wav', bytes: new Uint8Array([1, 2]), start: 1, in: 0, out: 2, volume: 1, mute: false, fadeIn: 0, fadeOut: 0 }] };
  let refuse = 1;
  const client = {
    async call(op: string, ...args: unknown[]) {
      calls.push([op, ...args]);
      if (op === 'timelineAudio') return args[0] === 'k1' ? saved : null;
      if (refuse-- > 0) throw new Error('The document changed before this command ran, so it was not applied.');
      return undefined;
    },
  };
  const sync = audioSync(client, async () => fakeBuffer([[0, 0]]));
  try {
    await sync.load('k1');
    await sync.load('k1');
    assert.deepEqual(calls, [['timelineAudio', 'k1']], 'loaded once, the restored track is not sent back');
    assert.deepEqual(audioTrack('k1').clips.map(c => [c.name, c.start, c.out]), [['s.wav', 1, 2]]);
    calls.length = 0;
    setAudioTrack('k1', t => ({ ...t, mute: true }));
    await new Promise(r => setTimeout(r, 0));
    // The first send is refused (a tab switch in between) and sent again.
    assert.deepEqual(calls.map(c => c[0]), ['setTimelineAudio', 'setTimelineAudio']);
    const sent = calls[1][2] as unknown as StoredAudio;
    assert.deepEqual([calls[1][1], sent.mute, sent.clips[0].bytes], ['k1', true, saved.clips[0].bytes]);
    // A document the sync has not seen is left alone; removing every clip sends null.
    calls.length = 0;
    setAudioTrack('other', t => ({ ...t, volume: 0.5 }));
    setAudioTrack('k1', t => ({ ...t, clips: [] }));
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(calls, [['setTimelineAudio', 'k1', null]]);
  } finally {
    sync.unsubscribe();
  }
});
