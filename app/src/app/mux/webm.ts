// A minimal WebM writer (Matroska subset): EBML header, Segment with SeekHead, Info, Tracks, Clusters of
// SimpleBlocks and Cues. Everything is built in memory, so every element size is known and written exactly.

/** One encoded frame or audio packet; `timestamp` in microseconds from the start of the file. */
export interface MuxChunk { timestamp: number; data: Uint8Array; key: boolean }
export interface WebmVideo { codec: 'V_VP9' | 'V_VP8'; width: number; height: number }
export interface WebmAudio { codec: 'A_OPUS'; sampleRate: number; channels: number; codecPrivate: Uint8Array }
/** `duration` in microseconds. */
export interface WebmInput { video: WebmVideo; videoChunks: MuxChunk[]; audio?: WebmAudio; audioChunks?: MuxChunk[]; duration: number }

const ID = {
  EBML: 0x1a45dfa3, Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, Tracks: 0x1654ae6b, Cluster: 0x1f43b675, Cues: 0x1c53bb6b,
} as const;
// A cluster's SimpleBlock timestamps are int16 milliseconds relative to the cluster.
const CLUSTER_SPAN_MS = 30_000;

function concat(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function beBytes(v: number, len: number) {
  const b = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) { b[i] = v % 256; v = Math.floor(v / 256); }
  return b;
}
const minLen = (v: number) => { let n = 1; while (v >= 256 ** n) n++; return n; };
const idBytes = (id: number) => beBytes(id, minLen(id));
function sizeBytes(n: number) {
  let len = 1;
  while (n >= 2 ** (7 * len) - 1) len++;
  const b = beBytes(n, len);
  b[0] |= 0x80 >> (len - 1);
  return b;
}

const el = (id: number, ...body: Uint8Array[]) => { const c = concat(body); return concat([idBytes(id), sizeBytes(c.length), c]); };
const uint = (id: number, v: number) => el(id, beBytes(v, minLen(v)));
const uint8 = (id: number, v: number) => el(id, beBytes(v, 8));
const str = (id: number, s: string) => el(id, new TextEncoder().encode(s));
function float(id: number, v: number) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return el(id, b); }

function tracksEl(v: WebmVideo, a?: WebmAudio) {
  const video = el(0xae, uint(0xd7, 1), uint(0x73c5, 1), uint(0x83, 1), str(0x86, v.codec),
    el(0xe0, uint(0xb0, v.width), uint(0xba, v.height)));
  if (!a) return el(ID.Tracks, video);
  const preSkip = a.codecPrivate.length >= 12 ? a.codecPrivate[10] | (a.codecPrivate[11] << 8) : 0;
  const audio = el(0xae, uint(0xd7, 2), uint(0x73c5, 2), uint(0x83, 2), str(0x86, a.codec), el(0x63a2, a.codecPrivate),
    uint(0x56aa, Math.round(preSkip / 48000 * 1e9)), uint(0x56bb, 80_000_000),
    el(0xe1, float(0xb5, a.sampleRate), uint(0x9f, a.channels)));
  return el(ID.Tracks, video, audio);
}

function block(track: number, rel: number, c: MuxChunk) {
  const h = new Uint8Array(4);
  h[0] = 0x80 | track;
  new DataView(h.buffer).setInt16(1, rel);
  h[3] = c.key ? 0x80 : 0;
  return el(0xa3, h, c.data);
}

/** The whole WebM file. Clusters start at each video keyframe (and at least every 30 s); each keyframe cluster
 * gets a cue. */
export function muxWebm(input: WebmInput): Uint8Array {
  const all = [
    ...input.videoChunks.map(c => ({ track: 1, c })),
    ...(input.audio ? (input.audioChunks ?? []).map(c => ({ track: 2, c })) : []),
  ].sort((x, y) => x.c.timestamp - y.c.timestamp || x.track - y.track);

  const clusters: { time: number; key: boolean; blocks: Uint8Array[] }[] = [];
  for (const { track, c } of all) {
    const ms = Math.round(c.timestamp / 1000), cur = clusters.at(-1);
    if (!cur || (track === 1 && c.key && cur.blocks.length) || ms - cur.time > CLUSTER_SPAN_MS) {
      clusters.push({ time: ms, key: track === 1 && c.key, blocks: [] });
    }
    const cl = clusters.at(-1)!;
    cl.blocks.push(block(track, ms - cl.time, c));
  }
  const clusterEls = clusters.map(c => el(ID.Cluster, uint(0xe7, c.time), ...c.blocks));

  const info = el(ID.Info, uint(0x2ad7b1, 1_000_000), str(0x4d80, 'photobaer'), str(0x5741, 'photobaer'), float(0x4489, input.duration / 1000));
  const tracks = tracksEl(input.video, input.audio);
  const seekHead = (pos: [number, number, number]) => el(ID.SeekHead,
    ...([ID.Info, ID.Tracks, ID.Cues] as const).map((id, i) => el(ID.Seek, el(ID.SeekID, idBytes(id)), uint8(ID.SeekPosition, pos[i]))));
  const headLen = seekHead([0, 0, 0]).length;
  let at = headLen + info.length + tracks.length;
  const cuePoints: Uint8Array[] = [];
  clusterEls.forEach((c, i) => {
    if (clusters[i].key) cuePoints.push(el(0xbb, uint(0xb3, clusters[i].time), el(0xb7, uint(0xf7, 1), uint(0xf1, at))));
    at += c.length;
  });
  const cues = el(ID.Cues, ...cuePoints);
  const head = seekHead([headLen, headLen + info.length, at]);

  const ebml = el(ID.EBML, uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8), str(0x4282, 'webm'), uint(0x4287, 4), uint(0x4285, 2));
  return concat([ebml, el(ID.Segment, head, info, tracks, ...clusterEls, cues)]);
}
