// A minimal MP4 writer: ftyp, moov (one H.264 track, an optional AAC track) ahead of mdat, so playback can
// start before the whole file is read. One sample per chunk, 64-bit chunk offsets, samples interleaved by time.
import type { MuxChunk } from './webm.ts';

/** `avcC`: the AVCDecoderConfigurationRecord (VideoEncoder's decoderConfig.description in 'avc' format);
 * `frameDuration` in microseconds, used for the last sample. */
export interface Mp4Video { width: number; height: number; avcC: Uint8Array; frameDuration: number }
/** `asc`: the AAC AudioSpecificConfig; `frameDuration` in microseconds; `priming`: encoder delay samples at the start,
 * which an edit list skips. */
export interface Mp4Audio { sampleRate: number; channels: number; asc: Uint8Array; frameDuration: number; priming?: number }
export interface Mp4Input { video: Mp4Video; videoChunks: MuxChunk[]; audio?: Mp4Audio; audioChunks?: MuxChunk[] }

const VIDEO_SCALE = 90_000;
const MOVIE_SCALE = 1000;

function concat(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Big-endian fields: [bytes, value] pairs; strings are written as ASCII.
type Field = [1 | 2 | 3 | 4 | 8, number] | string | Uint8Array;
function bytes(...fields: Field[]) {
  return concat(fields.map(f => {
    if (typeof f === 'string') return new TextEncoder().encode(f);
    if (f instanceof Uint8Array) return f;
    const [n, v] = f, b = new Uint8Array(n), dv = new DataView(b.buffer);
    if (n === 8) dv.setBigUint64(0, BigInt(v));
    else if (n === 4) dv.setUint32(0, v >>> 0);
    else if (n === 3) { dv.setUint16(0, v >>> 8); b[2] = v & 0xff; }
    else if (n === 2) dv.setUint16(0, v & 0xffff);
    else b[0] = v;
    return b;
  }));
}
const box = (type: string, ...body: Uint8Array[]) => { const c = concat(body); return concat([bytes([4, c.length + 8], type), c]); };
const full = (type: string, version: number, flags: number, ...body: Uint8Array[]) => box(type, bytes([1, version], [3, flags]), ...body);
const zeros = (n: number) => new Uint8Array(n);
const MATRIX = bytes([4, 0x10000], [4, 0], [4, 0], [4, 0], [4, 0x10000], [4, 0], [4, 0], [4, 0], [4, 0x40000000]);
// MPEG-4 descriptor: tag, one length byte (every descriptor here is under 128 bytes).
const desc = (tag: number, ...body: Uint8Array[]) => { const c = concat(body); return concat([bytes([1, tag], [1, c.length]), c]); };

interface Track {
  id: number; kind: 'vide' | 'soun'; scale: number; chunks: MuxChunk[]; lastDelta: number; entry: Uint8Array;
  width: number; height: number; skip: number;
}

const toScale = (us: number, scale: number) => Math.round(us * scale / 1e6);

function deltas(t: Track) {
  const ts = t.chunks.map(c => toScale(c.timestamp, t.scale));
  return ts.map((v, i) => (i + 1 < ts.length ? ts[i + 1] - v : toScale(t.lastDelta, t.scale)));
}

function trak(t: Track, offsets: number[]) {
  const d = deltas(t), duration = d.reduce((a, b) => a + b, 0), skip = Math.min(t.skip, duration);
  const movieDur = Math.round((duration - skip) / t.scale * MOVIE_SCALE);
  // One edit: play from media time `skip` for the rest of the track.
  const edts = skip ? [box('edts', full('elst', 0, 0, bytes([4, 1], [4, movieDur], [4, skip], [4, 0x10000])))] : [];
  const runs: [number, number][] = [];
  for (const v of d) { const r = runs.at(-1); if (r && r[1] === v) r[0]++; else runs.push([1, v]); }
  const keys = t.chunks.flatMap((c, i) => (c.key ? [i + 1] : []));
  const video = t.kind === 'vide';
  const stbl = box('stbl',
    full('stsd', 0, 0, bytes([4, 1]), t.entry),
    full('stts', 0, 0, bytes([4, runs.length], ...runs.flatMap(([n, v]) => [[4, n], [4, v]] as Field[]))),
    ...(video && keys.length < t.chunks.length ? [full('stss', 0, 0, bytes([4, keys.length], ...keys.map(k => [4, k] as Field)))] : []),
    full('stsc', 0, 0, bytes([4, 1], [4, 1], [4, 1], [4, 1])),
    full('stsz', 0, 0, bytes([4, 0], [4, t.chunks.length], ...t.chunks.map(c => [4, c.data.length] as Field))),
    full('co64', 0, 0, bytes([4, offsets.length], ...offsets.map(o => [8, o] as Field))),
  );
  const minf = box('minf',
    video ? full('vmhd', 0, 1, zeros(8)) : full('smhd', 0, 0, zeros(4)),
    box('dinf', full('dref', 0, 0, bytes([4, 1]), full('url ', 0, 1))),
    stbl,
  );
  const mdia = box('mdia',
    full('mdhd', 0, 0, bytes([4, 0], [4, 0], [4, t.scale], [4, duration], [2, 0x55c4], [2, 0])),
    full('hdlr', 0, 0, bytes([4, 0], t.kind, zeros(12), video ? 'VideoHandler' : 'SoundHandler', zeros(1))),
    minf,
  );
  const tkhd = full('tkhd', 0, 3, bytes([4, 0], [4, 0], [4, t.id], [4, 0], [4, movieDur], zeros(8), [2, 0], [2, 0],
    [2, video ? 0 : 0x100], [2, 0], MATRIX, [4, t.width * 0x10000], [4, t.height * 0x10000]));
  return { box: box('trak', tkhd, ...edts, mdia), movieDur };
}

function videoEntry(v: Mp4Video) {
  return box('avc1', zeros(6), bytes([2, 1], [2, 0], [2, 0]), zeros(12), bytes([2, v.width], [2, v.height], [4, 0x480000], [4, 0x480000],
    [4, 0], [2, 1]), zeros(32), bytes([2, 0x18], [2, 0xffff]), box('avcC', v.avcC));
}

function audioEntry(a: Mp4Audio, id: number) {
  const esds = full('esds', 0, 0, desc(3, bytes([2, id], [1, 0]),
    desc(4, bytes([1, 0x40], [1, 0x15], [3, 0], [4, 0], [4, 0]), desc(5, a.asc)),
    desc(6, bytes([1, 2]))));
  return box('mp4a', zeros(6), bytes([2, 1]), zeros(8), bytes([2, a.channels], [2, 16], [2, 0], [2, 0], [4, a.sampleRate * 0x10000]), esds);
}

/** The whole MP4 file. Samples are taken in decode order as given; no composition offsets (no B-frames). */
export function muxMp4(input: Mp4Input): Uint8Array {
  const tracks: Track[] = [{
    id: 1, kind: 'vide', scale: VIDEO_SCALE, chunks: input.videoChunks, lastDelta: input.video.frameDuration,
    entry: videoEntry(input.video), width: input.video.width, height: input.video.height, skip: 0,
  }];
  if (input.audio && input.audioChunks?.length) tracks.push({
    id: 2, kind: 'soun', scale: input.audio.sampleRate, chunks: input.audioChunks, lastDelta: input.audio.frameDuration,
    entry: audioEntry(input.audio, 2), width: 0, height: 0, skip: Math.max(0, Math.round(input.audio.priming ?? 0)),
  });

  const order = tracks.flatMap((t, ti) => t.chunks.map((c, i) => ({ ti, i, c })))
    .sort((x, y) => x.c.timestamp - y.c.timestamp || x.ti - y.ti);
  const payload = order.reduce((n, s) => n + s.c.data.length, 0);
  const large = payload + 8 > 0xffffffff;
  const ftyp = box('ftyp', bytes('isom', [4, 0x200], 'isom', 'iso2', 'avc1', 'mp41'));

  const moov = (offsets: number[][]) => {
    const traks = tracks.map((t, i) => trak(t, offsets[i]));
    const dur = Math.max(...traks.map(x => x.movieDur));
    const mvhd = full('mvhd', 0, 0, bytes([4, 0], [4, 0], [4, MOVIE_SCALE], [4, dur], [4, 0x10000], [2, 0x100], zeros(10)),
      MATRIX, zeros(24), bytes([4, tracks.length + 1]));
    return box('moov', mvhd, ...traks.map(x => x.box));
  };
  const offsets = tracks.map(t => t.chunks.map(() => 0));
  let at = ftyp.length + moov(offsets).length + (large ? 16 : 8);
  for (const s of order) { offsets[s.ti][s.i] = at; at += s.c.data.length; }

  const mdatHead = large ? bytes([4, 1], 'mdat', [8, payload + 16]) : bytes([4, payload + 8], 'mdat');
  return concat([ftyp, moov(offsets), mdatHead, ...order.map(s => s.c.data)]);
}
