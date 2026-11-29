import test from 'node:test';
import assert from 'node:assert/strict';
import { muxWebm, type MuxChunk } from './webm.ts';

// A minimal EBML reader for the test: element id, payload offset and size.
type El = { id: number; begin: number; start: number; size: number; end: number };
function vint(b: Uint8Array, p: number, keepMarker: boolean) {
  const first = b[p];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  let v = keepMarker ? first : first & (0xff >> len);
  for (let i = 1; i < len; i++) v = v * 256 + b[p + i];
  return { v, len };
}
function children(b: Uint8Array, from: number, to: number): El[] {
  const out: El[] = [];
  for (let p = from; p < to;) {
    const id = vint(b, p, true), size = vint(b, p + id.len, false), start = p + id.len + size.len;
    out.push({ id: id.v, begin: p, start, size: size.v, end: start + size.v });
    p = start + size.v;
  }
  return out;
}
const kid = (b: Uint8Array, e: El, id: number) => children(b, e.start, e.end).find(c => c.id === id);
const kids = (b: Uint8Array, e: El, id: number) => children(b, e.start, e.end).filter(c => c.id === id);
const uint = (b: Uint8Array, e: El) => { let v = 0; for (let i = e.start; i < e.end; i++) v = v * 256 + b[i]; return v; };
const str = (b: Uint8Array, e: El) => new TextDecoder().decode(b.subarray(e.start, e.end));
const float = (b: Uint8Array, e: El) => new DataView(b.buffer, b.byteOffset + e.start, e.size)[e.size === 4 ? 'getFloat32' : 'getFloat64'](0);

const frame = (i: number, key: boolean): MuxChunk => ({ timestamp: Math.round(i * 1e6 / 25), data: new Uint8Array([i, i, i]), key });

test('webm: EBML header, info, video track and one SimpleBlock per frame with ms timestamps', () => {
  const chunks = Array.from({ length: 50 }, (_, i) => frame(i, i % 25 === 0));
  const b = muxWebm({ video: { codec: 'V_VP9', width: 64, height: 48 }, videoChunks: chunks, duration: 2e6 });
  const top = children(b, 0, b.length);
  assert.deepEqual(top.map(e => e.id), [0x1a45dfa3, 0x18538067]);
  assert.equal(top[1].end, b.length, 'segment size covers the file');
  assert.equal(str(b, kid(b, top[0], 0x4282)!), 'webm');
  const seg = top[1];
  const info = kid(b, seg, 0x1549a966)!;
  assert.equal(uint(b, kid(b, info, 0x2ad7b1)!), 1_000_000);
  assert.equal(float(b, kid(b, info, 0x4489)!), 2000);
  const tracks = kids(b, kid(b, seg, 0x1654ae6b)!, 0xae);
  assert.equal(tracks.length, 1);
  assert.equal(str(b, kid(b, tracks[0], 0x86)!), 'V_VP9');
  assert.equal(uint(b, kid(b, tracks[0], 0x83)!), 1);
  const video = kid(b, tracks[0], 0xe0)!;
  assert.equal(uint(b, kid(b, video, 0xb0)!), 64);
  assert.equal(uint(b, kid(b, video, 0xba)!), 48);

  const clusters = kids(b, seg, 0x1f43b675);
  assert.equal(clusters.length, 2, 'a cluster per keyframe');
  const times: number[] = [], keys: boolean[] = [];
  for (const c of clusters) {
    const base = uint(b, kid(b, c, 0xe7)!);
    for (const s of kids(b, c, 0xa3)) {
      assert.equal(b[s.start], 0x81);
      times.push(base + new DataView(b.buffer, b.byteOffset + s.start + 1, 2).getInt16(0));
      keys.push((b[s.start + 3] & 0x80) !== 0);
      assert.equal(s.size, 4 + 3);
    }
  }
  assert.equal(times.length, 50);
  assert.deepEqual(times, chunks.map(c => Math.round(c.timestamp / 1000)));
  assert.deepEqual(keys, chunks.map(c => c.key));

  const cues = kids(b, kid(b, seg, 0x1c53bb6b)!, 0xbb);
  assert.equal(cues.length, 2);
  for (const [i, cp] of cues.entries()) {
    const pos = uint(b, kid(b, kid(b, cp, 0xb7)!, 0xf1)!);
    assert.equal(seg.start + pos, clusters[i].begin, 'cue points at its cluster');
    assert.equal(uint(b, kid(b, cp, 0xb3)!), uint(b, kid(b, clusters[i], 0xe7)!));
  }
});

test('webm: an Opus track with OpusHead, interleaved by time', () => {
  const head = new Uint8Array([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 2, 0x38, 1, 0x80, 0xbb, 0, 0, 0, 0, 0]);
  const audio = Array.from({ length: 10 }, (_, i) => ({ timestamp: i * 20_000, data: new Uint8Array([9]), key: true }));
  const b = muxWebm({
    video: { codec: 'V_VP8', width: 2, height: 2 }, videoChunks: [frame(0, true), frame(1, false), frame(2, false), frame(3, false), frame(4, false)],
    audio: { codec: 'A_OPUS', sampleRate: 48000, channels: 2, codecPrivate: head }, audioChunks: audio, duration: 200_000,
  });
  const seg = children(b, 0, b.length)[1];
  const tracks = kids(b, kid(b, seg, 0x1654ae6b)!, 0xae);
  assert.equal(tracks.length, 2);
  const a = tracks[1];
  assert.equal(str(b, kid(b, a, 0x86)!), 'A_OPUS');
  assert.equal(uint(b, kid(b, a, 0x83)!), 2);
  assert.deepEqual([...b.subarray(kid(b, a, 0x63a2)!.start, kid(b, a, 0x63a2)!.end)], [...head]);
  const au = kid(b, a, 0xe1)!;
  assert.equal(float(b, kid(b, au, 0xb5)!), 48000);
  assert.equal(uint(b, kid(b, au, 0x9f)!), 2);
  const blocks = kids(b, seg, 0x1f43b675).flatMap(c => {
    const base = uint(b, kid(b, c, 0xe7)!);
    return kids(b, c, 0xa3).map(s => ({ track: b[s.start] & 0x7f, t: base + new DataView(b.buffer, b.byteOffset + s.start + 1, 2).getInt16(0) }));
  });
  assert.equal(blocks.filter(x => x.track === 1).length, 5);
  assert.equal(blocks.filter(x => x.track === 2).length, 10);
  for (let i = 1; i < blocks.length; i++) assert.ok(blocks[i].t >= blocks[i - 1].t, 'blocks in time order');
});
