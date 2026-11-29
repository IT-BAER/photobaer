import test from 'node:test';
import assert from 'node:assert/strict';
import { muxMp4 } from './mp4.ts';
import type { MuxChunk } from './webm.ts';

type Box = { type: string; start: number; end: number; body: number };
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts']);
function boxes(b: Uint8Array, from: number, to: number): Box[] {
  const dv = new DataView(b.buffer, b.byteOffset), out: Box[] = [];
  for (let p = from; p < to;) {
    const size = dv.getUint32(p), type = String.fromCharCode(...b.subarray(p + 4, p + 8));
    assert.ok(size >= 8 && p + size <= to, `${type} size ${size} fits its parent`);
    out.push({ type, start: p, end: p + size, body: p + 8 });
    p += size;
  }
  return out;
}
const find = (b: Uint8Array, parent: Box, path: string[]): Box => {
  let cur = parent;
  for (const t of path) {
    const skip = cur.type === 'stsd' ? 8 : 0;
    const k = boxes(b, cur.body + skip, cur.end).find(x => x.type === t);
    assert.ok(k, `box ${t}`);
    cur = k;
  }
  return cur;
};
const u32 = (b: Uint8Array, p: number) => new DataView(b.buffer, b.byteOffset).getUint32(p);
const u64 = (b: Uint8Array, p: number) => Number(new DataView(b.buffer, b.byteOffset).getBigUint64(p));
const u16 = (b: Uint8Array, p: number) => new DataView(b.buffer, b.byteOffset).getUint16(p);

const AVCC = new Uint8Array([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 2, 0x68, 0xce]);
const frames: MuxChunk[] = Array.from({ length: 50 }, (_, i) => ({ timestamp: Math.round(i * 1e6 / 25), data: new Uint8Array(10 + i).fill(i), key: i % 25 === 0 }));

test('mp4: ftyp, moov before mdat, avc1 with avcC, sample tables match the frames', () => {
  const b = muxMp4({ video: { width: 64, height: 48, avcC: AVCC, frameDuration: 40_000 }, videoChunks: frames });
  const top = boxes(b, 0, b.length);
  assert.deepEqual(top.map(x => x.type), ['ftyp', 'moov', 'mdat']);
  const moov = top[1], mdat = top[2];
  const traks = boxes(b, moov.body, moov.end).filter(x => x.type === 'trak');
  assert.equal(traks.length, 1);
  const mvhd = find(b, moov, ['mvhd']);
  assert.equal(u32(b, mvhd.body + 12), 1000);
  assert.equal(u32(b, mvhd.body + 16), 2000, 'movie duration 2 s');
  const tr = traks[0];
  const tkhd = find(b, tr, ['tkhd']);
  assert.equal(u32(b, tkhd.body + 76) >>> 16, 64);
  assert.equal(u32(b, tkhd.body + 80) >>> 16, 48);
  const mdhd = find(b, tr, ['mdia', 'mdhd']);
  const scale = u32(b, mdhd.body + 12);
  assert.equal(u32(b, mdhd.body + 16) / scale, 2);
  const hdlr = find(b, tr, ['mdia', 'hdlr']);
  assert.equal(String.fromCharCode(...b.subarray(hdlr.body + 8, hdlr.body + 12)), 'vide');
  const stbl = find(b, tr, ['mdia', 'minf', 'stbl']);
  const avc1 = find(b, stbl, ['stsd', 'avc1']);
  assert.equal(u16(b, avc1.body + 24), 64);
  assert.equal(u16(b, avc1.body + 26), 48);
  const avcC = boxes(b, avc1.body + 78, avc1.end).find(x => x.type === 'avcC')!;
  assert.deepEqual([...b.subarray(avcC.body, avcC.end)], [...AVCC]);

  const stts = find(b, stbl, ['stts']);
  assert.equal(u32(b, stts.body + 4), 1, 'one run of equal deltas');
  assert.equal(u32(b, stts.body + 8), 50);
  assert.equal(u32(b, stts.body + 12) / scale, 0.04);
  const stss = find(b, stbl, ['stss']);
  assert.equal(u32(b, stss.body + 4), 2);
  assert.deepEqual([u32(b, stss.body + 8), u32(b, stss.body + 12)], [1, 26]);
  const stsz = find(b, stbl, ['stsz']);
  assert.equal(u32(b, stsz.body + 8), 50);
  const sizes = Array.from({ length: 50 }, (_, i) => u32(b, stsz.body + 12 + i * 4));
  assert.deepEqual(sizes, frames.map(f => f.data.length));
  const co64 = find(b, stbl, ['co64']);
  assert.equal(u32(b, co64.body + 4), 50);
  for (let i = 0; i < 50; i++) {
    const off = u64(b, co64.body + 8 + i * 8);
    assert.ok(off >= mdat.body && off + sizes[i] <= mdat.end);
    assert.deepEqual([...b.subarray(off, off + sizes[i])], [...frames[i].data], `sample ${i} bytes`);
  }
  const stsc = find(b, stbl, ['stsc']);
  assert.deepEqual([u32(b, stsc.body + 4), u32(b, stsc.body + 8), u32(b, stsc.body + 12), u32(b, stsc.body + 16)], [1, 1, 1, 1]);
});

test('mp4: an AAC track with esds carrying the AudioSpecificConfig', () => {
  const asc = new Uint8Array([0x11, 0x90]);
  const audio: MuxChunk[] = Array.from({ length: 4 }, (_, i) => ({ timestamp: Math.round(i * 1024 / 48000 * 1e6), data: new Uint8Array([7, i]), key: true }));
  const b = muxMp4({
    video: { width: 2, height: 2, avcC: AVCC, frameDuration: 40_000 }, videoChunks: frames.slice(0, 3),
    audio: { sampleRate: 48000, channels: 2, asc, frameDuration: Math.round(1024 / 48000 * 1e6) }, audioChunks: audio,
  });
  const moov = boxes(b, 0, b.length)[1];
  const traks = boxes(b, moov.body, moov.end).filter(x => x.type === 'trak');
  assert.equal(traks.length, 2);
  const tr = traks[1];
  assert.equal(String.fromCharCode(...b.subarray(find(b, tr, ['mdia', 'hdlr']).body + 8, find(b, tr, ['mdia', 'hdlr']).body + 12)), 'soun');
  assert.equal(u32(b, find(b, tr, ['tkhd']).body + 12), 2, 'track id 2');
  const stbl = find(b, tr, ['mdia', 'minf', 'stbl']);
  const mp4a = find(b, stbl, ['stsd', 'mp4a']);
  assert.equal(u16(b, mp4a.body + 16), 2);
  assert.equal(u32(b, mp4a.body + 24) >>> 16, 48000);
  const esds = boxes(b, mp4a.body + 28, mp4a.end).find(x => x.type === 'esds')!;
  const e = b.subarray(esds.body + 4, esds.end);
  assert.equal(e[0], 3);
  const dsi = e.indexOf(5, 5);
  assert.deepEqual([...e.subarray(dsi + 2, dsi + 2 + e[dsi + 1])], [...asc]);
  assert.equal(u32(b, find(b, stbl, ['stsz']).body + 8), 4);
  const co64 = find(b, stbl, ['co64']), off = u64(b, co64.body + 8 + 3 * 8);
  assert.deepEqual([...b.subarray(off, off + 2)], [7, 3]);
});

test('mp4: the AAC priming samples are cut by an edit list, so audio starts with the video', () => {
  const audio: MuxChunk[] = Array.from({ length: 4 }, (_, i) => ({ timestamp: Math.round(i * 1024 / 48000 * 1e6), data: new Uint8Array([7, i]), key: true }));
  const b = muxMp4({
    video: { width: 2, height: 2, avcC: AVCC, frameDuration: 40_000 }, videoChunks: frames.slice(0, 3),
    audio: { sampleRate: 48000, channels: 2, asc: new Uint8Array([0x11, 0x90]), frameDuration: Math.round(1024 / 48000 * 1e6), priming: 1024 }, audioChunks: audio,
  });
  const moov = boxes(b, 0, b.length)[1];
  const [video, sound] = boxes(b, moov.body, moov.end).filter(x => x.type === 'trak');
  assert.ok(!boxes(b, video.body, video.end).some(x => x.type === 'edts'), 'the video needs no edit');
  const elst = find(b, sound, ['edts', 'elst']);
  // entry count, segment duration (movie ms), media time (samples), rate 1.0
  assert.deepEqual([u32(b, elst.body + 4), u32(b, elst.body + 8), u32(b, elst.body + 12), u32(b, elst.body + 16)], [1, 64, 1024, 0x10000]);
  assert.equal(u32(b, find(b, sound, ['tkhd']).body + 20), 64, 'the track duration is the edited length');
});
