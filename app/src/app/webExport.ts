// File > Export encoders the browser canvas lacks: palette quantization, GIF, PNG-8, a JPEG-page PDF and saved
// paths as SVG. Pure functions over RGBA8, so Node tests can decode their output.
import { pathData } from './svgcss.ts';
import type { VectorPath } from '../worker/types.ts';

export type Dither = 'none' | 'diffusion' | 'pattern' | 'noise';
/** Save for Web color reduction: Perceptual and Selective weigh green over red over blue, Selective also keeps
 * near-web colors web-safe, Adaptive is plain median cut, Restrictive uses only the 216-color web palette. */
export type Reduction = 'perceptual' | 'selective' | 'adaptive' | 'restrictive';
export interface QuantizeOptions {
  reduction?: Reduction;
  /** Web Snap 0-100: palette colors within this share of the web grid spacing move to the web color. */
  webSnap?: number;
  /** Keep partial alpha as palette alpha (PNG-8 tRNS) instead of a clear/opaque decision. */
  partialAlpha?: boolean;
  /** How partly transparent pixels become clear or opaque without partial alpha (none: alpha < 50% is clear). */
  transDither?: Dither;
  /** Lossy 0-100 (GIF): a pixel takes its left or upper neighbor's entry when close enough, for longer LZW runs. */
  lossy?: number;
}
/** `alpha` per palette entry when any is below 255 (partial alpha); `transparent` is the fully clear entry or -1. */
export interface Indexed { palette: Uint8Array; index: Uint8Array; transparent: number; alpha?: Uint8Array }

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const bayer = (i: number, w: number) => BAYER[(Math.floor(i / w) & 3) * 4 + (i % w & 3)] / 16 + 1 / 32;
// A fixed pseudo-random value in [0, 1) per pixel, so exports are reproducible.
const noise = (i: number) => { let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return ((x ^ x >>> 16) >>> 0) / 4294967296; };
const WEB = (v: number) => Math.round(v / 51) * 51;
const PERCEPTUAL = [3, 4, 2, 3], FLAT = [1, 1, 1, 1];

/** At most `colors` entries (one is the clear entry when `transparency` and any pixel turns clear).
 * Without transparency, pixels are flattened onto white. Median cut on the exact color histogram. */
export function quantize(rgba: Uint8ClampedArray, w: number, colors: number, dither: Dither, transparency: boolean, opt: QuantizeOptions = {}): Indexed {
  const n = rgba.length / 4, reduction = opt.reduction ?? 'adaptive';
  const partial = transparency && !!opt.partialAlpha && reduction !== 'restrictive', ch = partial ? 4 : 3;
  const weight = reduction === 'perceptual' || reduction === 'selective' ? PERCEPTUAL : FLAT;
  const px = new Float32Array(n * ch), clear = new Uint8Array(n), aErr = new Float32Array(n);
  const hist = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    if (transparency && !partial) {
      const td = opt.transDither ?? 'none', v = a / 255 + aErr[i];
      const thr = a === 0 ? 2 : a === 255 ? 0 : td === 'pattern' ? bayer(i, w) : td === 'noise' ? noise(i) : 0.5;
      clear[i] = v < thr ? 1 : 0;
      if (td === 'diffusion' && a > 0 && a < 255) diffuse(aErr, i, w, n, 1, 0, v - (clear[i] ? 0 : 1));
    } else if (transparency && a === 0) clear[i] = 1;
    if (clear[i]) continue;
    const k = transparency ? 1 : a / 255;
    let key = 0;
    for (let c = 0; c < 3; c++) key = key * 256 + (px[i * ch + c] = Math.round(rgba[i * 4 + c] * k + 255 * (1 - k)));
    if (partial) key = key * 256 + (px[i * ch + 3] = a);
    hist.set(key, (hist.get(key) ?? 0) + 1);
  }
  const hasClear = clear.includes(1);
  const max = Math.max(1, Math.min(256, colors) - (hasClear ? 1 : 0));
  const entries = [...hist].map(([k, cnt]) => ({ c: Array.from({ length: ch }, (_, c) => Math.floor(k / 256 ** (ch - 1 - c)) % 256), w: cnt }));
  let exact = reduction !== 'restrictive' && entries.length <= max;
  let pal = reduction === 'restrictive' ? webPalette() : exact ? entries.map(e => e.c) : medianCut(entries, max, weight);
  const snap = reduction === 'selective' ? Math.max(opt.webSnap ?? 0, 16) : opt.webSnap ?? 0;
  if (snap > 0 && reduction !== 'restrictive') {
    const tol = snap / 100 * 25.5;
    const snapped = pal.map(c => (c.slice(0, 3).every(v => Math.abs(v - WEB(v)) <= tol) ? [...c.slice(0, 3).map(WEB), ...c.slice(3)] : c));
    if (snapped.some((c, i) => c.some((v, k) => v !== pal[i][k]))) { pal = snapped; exact = false; }
  }
  let index = mapPixels(px, clear, w, ch, pal, weight, exact ? 'none' : dither, opt.lossy ?? 0);
  if (reduction === 'restrictive') {
    // Only the most used web colors stay when the image uses more than `colors` of them.
    const used = new Map<number, number>();
    for (let i = 0; i < n; i++) if (!clear[i]) used.set(index[i], (used.get(index[i]) ?? 0) + 1);
    if (used.size > max) {
      pal = [...used].sort((p, q) => q[1] - p[1]).slice(0, max).map(([i]) => pal[i]);
      index = mapPixels(px, clear, w, ch, pal, weight, dither, opt.lossy ?? 0);
    }
  }
  // Unused entries are dropped; the clear entry comes last.
  const remap = new Int32Array(pal.length).fill(-1), kept: number[][] = [];
  for (let i = 0; i < n; i++) if (!clear[i] && remap[index[i]] < 0) { remap[index[i]] = kept.length; kept.push(pal[index[i]]); }
  const transparent = hasClear ? kept.length : -1;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = clear[i] ? transparent : remap[index[i]];
  const palette = new Uint8Array((kept.length + (hasClear ? 1 : 0)) * 3);
  kept.forEach((c, i) => palette.set(c.slice(0, 3), i * 3));
  const q: Indexed = { palette, index: out, transparent };
  if (partial && kept.some(c => c[3] < 255)) q.alpha = Uint8Array.from([...kept.map(c => c[3]), ...(hasClear ? [0] : [])]);
  return q;
}

/** The 216 web-safe colors: every channel a multiple of 51. */
export function webPalette(): number[][] {
  const out: number[][] = [];
  for (let r = 0; r < 256; r += 51) for (let g = 0; g < 256; g += 51) for (let b = 0; b < 256; b += 51) out.push([r, g, b]);
  return out;
}

// Floyd-Steinberg: `err` of channel `c` at pixel i to its unvisited neighbors in a buffer of `ch` channels.
function diffuse(buf: Float32Array, i: number, w: number, n: number, ch: number, c: number, err: number) {
  const x = i % w;
  if (x + 1 < w) buf[(i + 1) * ch + c] += err * 7 / 16;
  if (i + w >= n) return;
  if (x > 0) buf[(i + w - 1) * ch + c] += err * 3 / 16;
  buf[(i + w) * ch + c] += err * 5 / 16;
  if (x + 1 < w) buf[(i + w + 1) * ch + c] += err / 16;
}

// Palette index per pixel (clear pixels untouched) by weighted nearest color, with color dither and Lossy.
function mapPixels(src: Float32Array, clear: Uint8Array, w: number, ch: number, pal: number[][], weight: number[], dither: Dither, lossy: number): Uint8Array {
  const n = clear.length, px = src.slice(), index = new Uint8Array(n), cache = new Map<number, number>();
  const dist = (p: number[], v: ArrayLike<number>) => { let d = 0; for (let c = 0; c < ch; c++) d += weight[c] * (p[c] - v[c]) ** 2; return d; };
  const nearest = (v: number[]) => {
    let key = 0;
    for (let c = 0; c < ch; c++) key = key * 256 + (v[c] = Math.max(0, Math.min(255, Math.round(v[c]))));
    let best = cache.get(key);
    if (best !== undefined) return best;
    let d = Infinity;
    for (let i = 0; i < pal.length; i++) { const e = dist(pal[i], v); if (e < d) { d = e; best = i; } }
    cache.set(key, best!);
    return best!;
  };
  // Lossy 100 accepts a neighbor about 40 levels away per channel.
  const tol = (lossy / 100 * 40) ** 2 * weight.slice(0, ch).reduce((s, x) => s + x, 0);
  for (let i = 0; i < n; i++) {
    if (clear[i]) continue;
    const v = Array.from(px.subarray(i * ch, i * ch + ch));
    if (dither === 'pattern' || dither === 'noise') {
      const t = ((dither === 'pattern' ? bayer(i, w) : noise(i)) - 0.5) * 48;
      for (let c = 0; c < 3; c++) v[c] += t;
    }
    let p = -1;
    if (tol > 0) {
      const orig = src.subarray(i * ch, i * ch + ch);
      for (const j of [i - 1, i - w]) if (j >= 0 && (j !== i - 1 || i % w) && !clear[j] && dist(pal[index[j]], orig) <= tol) { p = index[j]; break; }
    }
    if (p < 0) p = nearest(v);
    index[i] = p;
    if (dither === 'diffusion') for (let c = 0; c < 3; c++) diffuse(px, i, w, n, ch, c, px[i * ch + c] - pal[p][c]);
  }
  return index;
}

function medianCut(entries: { c: number[]; w: number }[], max: number, weight: number[]): number[][] {
  const boxes = [entries], ch = entries[0]?.c.length ?? 3;
  const range = (b: typeof entries, c: number) => b.reduce((m, e) => Math.max(m, e.c[c]), 0) - b.reduce((m, e) => Math.min(m, e.c[c]), 255);
  while (boxes.length < max) {
    let pick = -1, wide = 0, axis = 0;
    boxes.forEach((b, i) => {
      if (b.length < 2) return;
      for (let c = 0; c < ch; c++) { const r = range(b, c) * weight[c]; if (r > wide) { wide = r; pick = i; axis = c; } }
    });
    if (pick < 0) break;
    const b = boxes[pick].sort((p, q) => p.c[axis] - q.c[axis]);
    const total = b.reduce((s, e) => s + e.w, 0);
    let acc = 0, cut = 1;
    for (; cut < b.length - 1; cut++) if ((acc += b[cut - 1].w) >= total / 2) break;
    boxes.splice(pick, 1, b.slice(0, cut), b.slice(cut));
  }
  return boxes.map(b => {
    const s = b.reduce((m, e) => m + e.w, 0);
    return Array.from({ length: ch }, (_, c) => Math.round(b.reduce((m, e) => m + e.c[c] * e.w, 0) / s));
  });
}

/** GIF89a, one frame, global color table, binary transparency; `interlace` writes rows in the four GIF passes. */
export function encodeGif(q: Indexed, w: number, h: number, interlace = false): Uint8Array<ArrayBuffer> {
  if (w > 65535 || h > 65535) throw new Error('GIF images are at most 65535 pixels wide and high.');
  const count = q.palette.length / 3;
  let bits = 1;
  while (1 << bits < count) bits++;
  const out: number[] = [...new TextEncoder().encode('GIF89a'), w & 255, w >> 8, h & 255, h >> 8, 0xf0 | (bits - 1), 0, 0];
  const table = new Uint8Array(3 << bits);
  table.set(q.palette);
  out.push(...table);
  if (q.transparent >= 0) out.push(0x21, 0xf9, 4, 1, 0, 0, q.transparent, 0);
  out.push(0x2c, 0, 0, 0, 0, w & 255, w >> 8, h & 255, h >> 8, interlace ? 0x40 : 0);
  const min = Math.max(2, bits);
  out.push(min);
  let index = q.index;
  if (interlace) {
    index = new Uint8Array(index.length);
    let o = 0;
    for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let y = start; y < h; y += step, o += w) index.set(q.index.subarray(y * w, y * w + w), o);
  }
  const data = lzw(index, min);
  for (let p = 0; p < data.length; p += 255) out.push(Math.min(255, data.length - p), ...data.subarray(p, p + 255));
  out.push(0, 0x3b);
  return Uint8Array.from(out);
}

/** An animated GIF from single-frame GIFs of one size (encodeGif output): each frame keeps its palette as a local
 * table and is cleared to the background before the next; `delays` in seconds, `loop` 0 forever, 1 once. */
export function joinGifs(gifs: Uint8Array[], delays: number[], loop: number): Uint8Array<ArrayBuffer> {
  const out: number[] = [...gifs[0].subarray(0, 10), 0, 0, 0];
  // NETSCAPE2.0 counts repeats after the first play.
  if (loop !== 1) out.push(0x21, 0xff, 11, ...new TextEncoder().encode('NETSCAPE2.0'), 3, 1, Math.max(0, loop - 1) & 255, Math.max(0, loop - 1) >> 8, 0);
  gifs.forEach((g, i) => {
    const packed = g[10], table = g.subarray(13, 13 + (3 << ((packed & 7) + 1)));
    let p = 13 + table.length, transparent = -1;
    if (g[p] === 0x21 && g[p + 1] === 0xf9) { if (g[p + 3] & 1) transparent = g[p + 6]; p += 8; }
    const cs = Math.round((delays[i] ?? 0) * 100);
    out.push(0x21, 0xf9, 4, 2 << 2 | (transparent >= 0 ? 1 : 0), cs & 255, cs >> 8, Math.max(0, transparent), 0);
    out.push(...g.subarray(p, p + 9), 0x80 | g[p + 9] & 0x40 | packed & 7, ...table);
    p += 10;
    const start = p++;
    for (let n = g[p++]; n; n = g[p++]) p += n;
    out.push(...g.subarray(start, p));
  });
  out.push(0x3b);
  return Uint8Array.from(out);
}

function lzw(index: Uint8Array, min: number): Uint8Array {
  const clear = 1 << min, eoi = clear + 1, out: number[] = [];
  let acc = 0, nbits = 0, width = min + 1, next = eoi + 1, dict = new Map<number, number>();
  const emit = (c: number) => {
    acc |= c << nbits;
    nbits += width;
    while (nbits >= 8) { out.push(acc & 255); acc >>>= 8; nbits -= 8; }
  };
  emit(clear);
  let prefix = index[0] ?? 0;
  for (let i = 1; i < index.length; i++) {
    const k = index[i], key = prefix << 8 | k, hit = dict.get(key);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix);
    if (next === 4096) {
      emit(clear);
      dict = new Map(); width = min + 1; next = eoi + 1;
    } else {
      if (next >= 1 << width) width++;
      dict.set(key, next++);
    }
    prefix = k;
  }
  if (index.length) emit(prefix);
  emit(eoi);
  if (nbits) out.push(acc & 255);
  return Uint8Array.from(out);
}

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ c >>> 1 : c >>> 1; return c >>> 0; });
const crc32 = (b: Uint8Array) => { let c = ~0; for (const x of b) c = CRC[(c ^ x) & 255] ^ c >>> 8; return ~c >>> 0; };

/** 8-bit palette PNG; tRNS holds the palette alpha (the clear entry 0), trailing opaque entries left out. */
export async function encodePng8(q: Indexed, w: number, h: number, interlace = false): Promise<Uint8Array<ArrayBuffer>> {
  const extra: [string, Uint8Array][] = [['PLTE', q.palette]];
  const alpha = q.alpha ?? Uint8Array.from({ length: q.palette.length / 3 }, (_, i) => (i === q.transparent ? 0 : 255));
  let last = alpha.length;
  while (last && alpha[last - 1] === 255) last--;
  if (last) extra.push(['tRNS', alpha.slice(0, last)]);
  return pngFile(w, h, 3, pngRows(q.index, w, h, 1, interlace), extra, interlace);
}

/** An 8-bit RGBA (color type 6) or RGB (type 2, when every pixel is opaque) PNG of straight RGBA. */
export async function encodeRgbPng(rgba: Uint8ClampedArray, w: number, h: number, interlace = false): Promise<Uint8Array<ArrayBuffer>> {
  let alpha = false;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { alpha = true; break; }
  const px = alpha ? new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.length) : new Uint8Array(w * h * 3);
  if (!alpha) for (let i = 0; i < w * h; i++) px.set(rgba.subarray(i * 4, i * 4 + 3), i * 3);
  return pngFile(w, h, alpha ? 6 : 2, pngRows(px, w, h, alpha ? 4 : 3, interlace), [], interlace);
}

// Filter-0 scanlines of `px` (bpp bytes per pixel): one image, or the seven Adam7 passes in order.
function pngRows(px: Uint8Array, w: number, h: number, bpp: number, interlace: boolean): Uint8Array {
  const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  const span = (s: number, d: number, n: number) => Math.max(0, Math.ceil((n - s) / d));
  const out = new Uint8Array(passes.reduce((s, [x0, y0, dx, dy]) => s + (span(x0, dx, w) ? span(y0, dy, h) * (1 + span(x0, dx, w) * bpp) : 0), 0));
  let o = 0;
  for (const [x0, y0, dx, dy] of passes) {
    if (x0 >= w) continue;
    for (let y = y0; y < h; y += dy) {
      o++;
      if (dx === 1) { out.set(px.subarray(y * w * bpp, (y + 1) * w * bpp), o); o += w * bpp; continue; }
      for (let x = x0; x < w; x += dx) for (let k = 0; k < bpp; k++) out[o++] = px[(y * w + x) * bpp + k];
    }
  }
  return out;
}

/** An 8-bit Grayscale PNG of straight RGBA (gray from red): with alpha (color type 4) only when needed. */
export async function encodeGrayPng(rgba: Uint8ClampedArray, w: number, h: number): Promise<Uint8Array<ArrayBuffer>> {
  let alpha = false;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { alpha = true; break; }
  const n = alpha ? 2 : 1, raw = new Uint8Array((w * n + 1) * h);
  for (let y = 0, o = 0; y < h; y++) {
    o++;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      raw[o++] = rgba[i];
      if (alpha) raw[o++] = rgba[i + 3];
    }
  }
  return pngFile(w, h, alpha ? 4 : 0, raw, []);
}

// An 8-bit PNG of filter-0 rows `raw` (Adam7 passes when `interlace`), with `extra` chunks before the image data.
async function pngFile(w: number, h: number, colorType: number, raw: Uint8Array, extra: [string, Uint8Array][], interlace = false): Promise<Uint8Array<ArrayBuffer>> {
  const idat = new Uint8Array(await new Response(new Blob([raw as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, w);
  new DataView(ihdr.buffer).setUint32(4, h);
  ihdr.set([8, colorType, 0, 0, interlace ? 1 : 0], 8);
  const chunks: [string, Uint8Array][] = [['IHDR', ihdr], ...extra, ['IDAT', idat], ['IEND', new Uint8Array()]];
  const parts: Uint8Array[] = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)];
  for (const [type, data] of chunks) {
    const c = new Uint8Array(12 + data.length), v = new DataView(c.buffer);
    v.setUint32(0, data.length);
    c.set(new TextEncoder().encode(type), 4);
    c.set(data, 8);
    v.setUint32(8 + data.length, crc32(c.subarray(4, 8 + data.length)));
    parts.push(c);
  }
  return new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
}

export interface PdfPage { jpeg: Uint8Array; width: number; height: number; ptW: number; ptH: number }

// Component count from the JPEG's start-of-frame header (3 when none is found).
function jpegComponents(b: Uint8Array): number {
  for (let p = 2; p + 9 < b.length && b[p] === 0xff;) {
    const m = b[p + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return b[p + 9];
    p += 2 + (b[p + 2] << 8 | b[p + 3]);
  }
  return 3;
}
const ICC_SPACE: Record<string, number> = { 'GRAY': 1, 'RGB ': 3, 'CMYK': 4 };

/** One page per JPEG, the image filling a ptW x ptH page (points). `icc` becomes an ICCBased color space for the
 * pages whose component count matches its data color space (ICC header bytes 16-19). */
export function makePdf(pages: PdfPage[], icc?: Uint8Array): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder(), parts: Uint8Array[] = [], offsets: number[] = [];
  let size = 0;
  const put = (x: string | Uint8Array) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); size += b.length; };
  const obj = (n: number, body: string, stream?: Uint8Array) => {
    offsets[n] = size;
    put(`${n} 0 obj\n${body}\n`);
    if (stream) { put('stream\n'); put(stream); put('\nendstream\n'); }
    put('endobj\n');
  };
  put('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  const iccN = icc && icc.length >= 20 ? ICC_SPACE[String.fromCharCode(...icc.subarray(16, 20))] : undefined, iccObj = 3 + pages.length * 3;
  pages.forEach((p, i) => {
    const o = 3 + i * 3, draw = enc.encode(`q ${p.ptW} 0 0 ${p.ptH} 0 0 cm /Im Do Q`), n = jpegComponents(p.jpeg);
    const space = n === iccN ? `[/ICCBased ${iccObj} 0 R]` : n === 1 ? '/DeviceGray' : n === 4 ? '/DeviceCMYK' : '/DeviceRGB';
    obj(o, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.ptW} ${p.ptH}] /Resources << /XObject << /Im ${o + 2} 0 R >> >> /Contents ${o + 1} 0 R >>`);
    obj(o + 1, `<< /Length ${draw.length} >>`, draw);
    obj(o + 2, `<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace ${space} /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>`, p.jpeg);
  });
  const iccUsed = iccN !== undefined && pages.some(p => jpegComponents(p.jpeg) === iccN);
  if (iccUsed) obj(iccObj, `<< /N ${iccN} /Length ${icc!.length} >>`, icc);
  const xref = size, count = iccObj + (iccUsed ? 1 : 0);
  put(`xref\n0 ${count}\n0000000000 65535 f \n${offsets.slice(1).map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`);
  put(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(size);
  let p = 0;
  for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** File > Export > Paths to SVG: each saved path as an unfilled black outline named by its id, in document pixels. */
export function pathsSvg(w: number, h: number, paths: { name: string; path: VectorPath }[]): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">\n`
    + paths.map(p => `<path id="${esc(p.name)}" d="${pathData(p.path)}" fill="none" stroke="black" fill-rule="${p.path.fill_rule}"/>\n`).join('')
    + '</svg>\n';
}

/** A file name stem without characters file systems refuse, unique (case-insensitive) within `used`; `numbered`
 * appends _1, _2 (Layers to Files) instead of -2, -3. */
export function fileStem(name: string, used: Set<string>, numbered = false): string {
  const base = name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, '').trim() || 'Untitled';
  let s = base;
  for (let n = numbered ? 1 : 2; used.has(s.toLowerCase()); n++) s = numbered ? `${base}_${n}` : `${base}-${n}`;
  used.add(s.toLowerCase());
  return s;
}

/** The lower-case stems of the `names` (files already in a folder) that end in `.ext`, to seed fileStem's `used`. */
export function takenStems(names: Iterable<string>, ext: string): Set<string> {
  const out = new Set<string>(), tail = `.${ext.toLowerCase()}`;
  for (const n of names) if (n.toLowerCase().endsWith(tail)) out.add(n.slice(0, -tail.length).toLowerCase());
  return out;
}

/** Layers to Files: prefix, layer comp and layer name joined with underscores, empty parts left out. */
export const layerFileName = (prefix: string, comp: string | null, layer: string) => [prefix.trim(), comp, layer].filter(Boolean).join('_');

/** `size`: target pixels, null for a "?" side that keeps the aspect ratio; `file` may hold "folder/" parts. */
export interface AssetSpec { file: string; format: 'png' | 'png8' | 'jpeg' | 'webp' | 'gif'; scale: number; quality: number; size?: AssetBox }
type AssetBox = [number | null, number | null];
/** A variant of every asset from a layer named "default …": scale or size, output folder and name suffix. */
export interface AssetDefault { scale: number; size?: AssetBox; folder: string; suffix: string }

const UNIT = '(\\?|\\d+(?:\\.\\d+)?(?:px|in|cm|mm)?)';
const SIZE = new RegExp(`^(?:(\\d+(?:\\.\\d+)?)%|${UNIT}\\s*x\\s*${UNIT})(?:\\s+|$)`, 'i');
const PER_INCH: Record<string, number> = { in: 1, cm: 2.54, mm: 25.4 };
// A leading "200%" or "WxH" of `s` (px, in, cm, mm; "?" keeps the aspect ratio) and the text after it.
function assetSize0(s: string, dpi: number): { scale: number; size?: AssetBox; tail: string } | null {
  const m = SIZE.exec(s);
  if (!m) return { scale: 1, tail: s };
  if (m[1]) return Number(m[1]) > 0 ? { scale: Number(m[1]) / 100, tail: s.slice(m[0].length) } : null;
  const px = (v: string) => {
    if (v === '?') return null;
    const u = /[a-z]+$/i.exec(v)?.[0].toLowerCase() ?? 'px', n = parseFloat(v);
    return Math.round(u === 'px' ? n : n / PER_INCH[u] * dpi);
  };
  const size: AssetBox = [px(m[2]), px(m[3])];
  return size.some(v => v === 0) || size.every(v => v === null) ? null : { scale: 1, size, tail: s.slice(m[0].length) };
}
// Relative folders only: no backslash, empty, "." or ".." part.
const safePath = (p: string) => !p.includes('\\') && p.split('/').every(s => s.trim() && s !== '.' && s !== '..');

/** File > Generate > Image Assets: the assets a layer name asks for, e.g. "200% icon.png, 48x48 icon@2x.png,
 * folder/name.jpg80%" (JPEG/WebP quality 1-10 or 11-100 percent, or with "%", default 90%; sizes at `dpi`). */
export function assetSpecs(name: string, dpi = 72): AssetSpec[] {
  const out: AssetSpec[] = [];
  for (const part of name.split(',')) {
    const z = assetSize0(part.trim(), dpi);
    const m = z && /^([^\\:*?"<>|]+?)\.(png8|png24|png32|png|jpe?g|gif|webp)(\d{1,3}%?)?$/i.exec(z.tail);
    if (!z || !m || !safePath(m[1])) continue;
    const ext = m[2].toLowerCase(), q = m[3] ? parseInt(m[3], 10) : 0;
    const format = ext === 'png8' ? 'png8' : ext.startsWith('png') ? 'png' : ext.startsWith('jp') ? 'jpeg' : ext as 'gif' | 'webp';
    const lossy = format === 'jpeg' || format === 'webp';
    out.push({
      file: `${m[1]}.${ext.startsWith('png') ? 'png' : ext}`, format, scale: z.scale,
      quality: !lossy ? 1 : !q ? 0.9 : Math.min(1, q <= 10 && !m[3].endsWith('%') ? q / 10 : q / 100),
      ...(z.size && { size: z.size }),
    });
  }
  return out;
}

/** The variants of a layer named "default 50% lo/ + 200% hi/@2x" (items split by "+" or ","); null for
 * other names. */
export function assetDefaults(name: string, dpi = 72): AssetDefault[] | null {
  const m = /^default(?:\s+([\s\S]*))?$/.exec(name.trim());
  if (!m) return null;
  const out: AssetDefault[] = [];
  for (const item of (m[1] ?? '').split(/[+,]/)) {
    const z = assetSize0(item.trim(), dpi);
    if (!z) continue;
    const tail = z.tail.trim(), cut = tail.lastIndexOf('/') + 1;
    const folder = tail.slice(0, cut), suffix = tail.slice(cut);
    if ((folder && !safePath(folder.slice(0, -1))) || /[\\/:*?"<>|]/.test(suffix)) continue;
    if (z.scale === 1 && !z.size && !folder && !suffix) continue;
    out.push({ scale: z.scale, ...(z.size && { size: z.size }), folder, suffix });
  }
  return out;
}

/** The relative output path of `a` in default variant `v`. */
export function assetFile(a: AssetSpec, v?: AssetDefault): string {
  if (!v) return a.file;
  const dot = a.file.lastIndexOf('.');
  return `${v.folder}${a.file.slice(0, dot)}${v.suffix}${a.file.slice(dot)}`;
}

/** The pixel size of an asset from a `w0` x `h0` layer: its own scale or size, then the default variant's. */
export function assetSize(w0: number, h0: number, a: AssetSpec, v?: AssetDefault): [number, number] {
  const fit = (w: number, h: number, b: AssetBox | undefined): [number, number] =>
    !b ? [w, h] : [b[0] ?? w * b[1]! / h, b[1] ?? h * b[0]! / w];
  let [w, h] = fit(w0 * a.scale, h0 * a.scale, a.size);
  [w, h] = fit(w * (v?.scale ?? 1), h * (v?.scale ?? 1), v?.size);
  return [Math.max(1, Math.round(w)), Math.max(1, Math.round(h))];
}
