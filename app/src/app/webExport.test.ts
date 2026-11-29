import assert from 'node:assert/strict';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { assetDefaults, assetFile, assetSize, assetSpecs, encodeGif, encodeGrayPng, joinGifs, encodePng8, encodeRgbPng, fileStem, layerFileName, makePdf, pathsSvg, quantize, takenStems, webPalette } from './webExport.ts';

// 4 x 2: red, green, blue, transparent / white, black, red, red.
const W = 4, H = 2;
const PX = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 0, 255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]);
const rgbaOf = (q: ReturnType<typeof quantize>) => [...q.index].map(i => (i === q.transparent ? [0, 0, 0, 0] : [...q.palette.subarray(i * 3, i * 3 + 3), 255]));

// Minimal GIF reader (one frame, global table): an LZW decoder independent of the encoder.
function readGif(b: Uint8Array) {
  assert.equal(new TextDecoder().decode(b.subarray(0, 6)), 'GIF89a');
  const w = b[6] | b[7] << 8, h = b[8] | b[9] << 8, size = 2 << (b[10] & 7);
  const table = b.subarray(13, 13 + size * 3);
  let p = 13 + size * 3, transparent = -1;
  if (b[p] === 0x21 && b[p + 1] === 0xf9) { if (b[p + 3] & 1) transparent = b[p + 6]; p += 8; }
  assert.equal(b[p], 0x2c);
  const interlaced = !!(b[p + 9] & 0x40);
  p += 10;
  const min = b[p++];
  const data: number[] = [];
  for (let n = b[p++]; n; n = b[p++]) { data.push(...b.subarray(p, p + n)); p += n; }
  assert.equal(b[p], 0x3b, 'trailer');
  const out: number[] = [], clear = 1 << min;
  let dict: number[][] = [], width = min + 1, bit = 0, prev: number[] | null = null;
  const reset = () => { dict = Array.from({ length: clear + 2 }, (_, i) => [i]); width = min + 1; prev = null; };
  reset();
  while (bit + width <= data.length * 8) {
    let c = 0;
    for (let i = 0; i < width; i++, bit++) c |= (data[bit >> 3] >> (bit & 7) & 1) << i;
    if (c === clear) { reset(); continue; }
    if (c === clear + 1) break;
    const e: number[] = c < dict.length ? dict[c] : [...prev!, prev![0]];
    out.push(...e);
    if (prev) dict.push([...prev, e[0]]);
    prev = e;
    if (dict.length === 1 << width && width < 12) width++;
  }
  if (!interlaced) return { w, h, table, transparent, index: out, interlaced };
  const rows: number[] = [];
  for (const [y0, dy] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let y = y0; y < h; y += dy) rows.push(y);
  const index = new Array<number>(w * h);
  rows.forEach((y, r) => { for (let x = 0; x < w; x++) index[y * w + x] = out[r * w + x]; });
  return { w, h, table, transparent, index, interlaced };
}

// PNG chunks by type, and the pixels of filter-0 rows (Adam7 passes when IHDR says so).
function readPng(png: Uint8Array) {
  const chunks = new Map<string, Uint8Array>();
  for (let p = 8; p < png.length;) {
    const n = new DataView(png.buffer, png.byteOffset).getUint32(p);
    chunks.set(new TextDecoder().decode(png.subarray(p + 4, p + 8)), png.subarray(p + 8, p + 8 + n));
    p += 12 + n;
  }
  const ihdr = chunks.get('IHDR')!, v = new DataView(ihdr.buffer, ihdr.byteOffset);
  const w = v.getUint32(0), h = v.getUint32(4), bpp = ({ 3: 1, 2: 3, 6: 4 } as Record<number, number>)[ihdr[9]], raw = inflateSync(chunks.get('IDAT')!);
  const px = new Uint8Array(w * h * bpp);
  const passes = ihdr[12] ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  let o = 0;
  for (const [x0, y0, dx, dy] of passes) {
    if (x0 >= w) continue;
    for (let y = y0; y < h; y += dy) {
      assert.equal(raw[o++], 0, 'filter 0');
      for (let x = x0; x < w; x += dx) for (let k = 0; k < bpp; k++) px[(y * w + x) * bpp + k] = raw[o++];
    }
  }
  assert.equal(o, raw.length);
  return { chunks, w, h, interlace: ihdr[12], px };
}

test('quantize keeps exact colors when they fit and marks transparency', () => {
  const q = quantize(PX, W, 256, 'none', true);
  assert.deepEqual(rgbaOf(q), [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [0, 0, 0, 0], [255, 255, 255, 255], [0, 0, 0, 255], [255, 0, 0, 255], [255, 0, 0, 255]]);
  assert.ok(q.palette.length / 3 <= 6);
  const two = quantize(PX, W, 2, 'diffusion', false);
  assert.equal(two.palette.length / 3, 2);
  assert.equal(two.transparent, -1);
  assert.ok(two.index.every(i => i < 2));
});

test('GIF and PNG-8 decode back to the quantized pixels', async () => {
  const q = quantize(PX, W, 256, 'none', true);
  const g = readGif(encodeGif(q, W, H));
  assert.deepEqual([g.w, g.h], [W, H]);
  assert.deepEqual(g.index, [...q.index]);
  assert.equal(g.transparent, q.transparent);
  assert.deepEqual([...g.table.subarray(0, q.palette.length)], [...q.palette]);
  // A long run exercises code-width growth past 9 bits.
  const big = new Uint8ClampedArray(64 * 64 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 7) % 251));
  const bq = quantize(big, 64, 64, 'pattern', false);
  assert.deepEqual(readGif(encodeGif(bq, 64, 64)).index, [...bq.index]);

  const png = await encodePng8(q, W, H);
  const chunks = new Map<string, Uint8Array>();
  for (let p = 8; p < png.length;) {
    const n = new DataView(png.buffer, png.byteOffset).getUint32(p);
    chunks.set(new TextDecoder().decode(png.subarray(p + 4, p + 8)), png.subarray(p + 8, p + 8 + n));
    p += 12 + n;
  }
  const ihdr = chunks.get('IHDR')!;
  assert.deepEqual([...ihdr.subarray(8, 10)], [8, 3], '8-bit palette');
  assert.deepEqual([...chunks.get('PLTE')!], [...q.palette]);
  assert.equal(chunks.get('tRNS')![q.transparent], 0);
  const raw = inflateSync(chunks.get('IDAT')!);
  assert.deepEqual([...raw], [0, ...q.index.subarray(0, 4), 0, ...q.index.subarray(4)]);
  assert.ok(chunks.has('IEND'));
});

test('encodeGrayPng writes gray (type 0) or gray with alpha (type 4) from the red channel', async () => {
  const chunksOf = (png: Uint8Array) => {
    const m = new Map<string, Uint8Array>();
    for (let p = 8; p < png.length;) {
      const n = new DataView(png.buffer, png.byteOffset).getUint32(p);
      m.set(new TextDecoder().decode(png.subarray(p + 4, p + 8)), png.subarray(p + 8, p + 8 + n));
      p += 12 + n;
    }
    return m;
  };
  const opaque = new Uint8ClampedArray([10, 10, 10, 255, 200, 200, 200, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
  let c = chunksOf(await encodeGrayPng(opaque, 2, 2));
  assert.deepEqual([...c.get('IHDR')!.subarray(0, 13)], [0, 0, 0, 2, 0, 0, 0, 2, 8, 0, 0, 0, 0]);
  assert.deepEqual([...inflateSync(c.get('IDAT')!)], [0, 10, 200, 0, 0, 255]);
  c = chunksOf(await encodeGrayPng(PX, W, H));
  assert.deepEqual([...c.get('IHDR')!.subarray(8, 10)], [8, 4]);
  const rows = [0, 1].flatMap(y => [0, ...[0, 1, 2, 3].flatMap(x => [PX[(y * W + x) * 4], PX[(y * W + x) * 4 + 3]])]);
  assert.deepEqual([...inflateSync(c.get('IDAT')!)], rows);
  assert.ok(c.has('IEND'));
});

test('makePdf writes one page per JPEG at its point size', async () => {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // The PDF embeds the JPEG bytes untouched (DCTDecode); reading page sizes never decodes them.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const pdf = makePdf([{ jpeg, width: 1, height: 1, ptW: 144, ptH: 72 }, { jpeg, width: 1, height: 1, ptW: 72, ptH: 72 }]);
  const doc = await getDocument({ data: pdf.slice() }).promise;
  assert.equal(doc.numPages, 2);
  assert.deepEqual((await doc.getPage(1)).view, [0, 0, 144, 72]);
  assert.deepEqual((await doc.getPage(2)).view, [0, 0, 72, 72]);
});

test('pathsSvg writes each path with its name; fileStem strips bad characters and dedupes', () => {
  const svg = pathsSvg(10, 20, [{ name: 'A <b>', path: { fill_rule: 'evenodd', subpaths: [{ closed: true, op: 'combine', points: [[0, 0, 0, 0, 0, 0], [5, 0, 5, 0, 5, 0], [5, 5, 5, 5, 5, 5]] }] } }]);
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="10" height="20" viewBox="0 0 10 20">/);
  assert.match(svg, /<path id="A &lt;b&gt;" d="M 0 0 C 0 0 5 0 5 0 C 5 0 5 5 5 5 C 5 5 0 0 0 0 Z" fill="none" stroke="black" fill-rule="evenodd"\/>/);
  const used = new Set<string>();
  assert.equal(fileStem('a/b:c', used), 'abc');
  assert.equal(fileStem('ABC', used), 'ABC-2');
  assert.equal(fileStem('  ', used), 'Untitled');
});

test('Layers to Files names: prefix and comp joined, unique across runs in the same folder with _1, _2', () => {
  assert.equal(layerFileName(' Doc ', null, 'Sky'), 'Doc_Sky');
  assert.equal(layerFileName('', 'Night', 'Sky'), 'Night_Sky');
  // A second run into a folder that already holds the first run's files.
  const used = takenStems(['Doc_Sky.png', 'doc_sea.PNG', 'Doc_Sky.jpg', 'notes.txt'], 'png');
  assert.deepEqual([...used], ['doc_sky', 'doc_sea']);
  assert.equal(fileStem('Doc_Sky', used, true), 'Doc_Sky_1');
  assert.equal(fileStem('Doc_Sky', used, true), 'Doc_Sky_2');
  assert.equal(fileStem('Doc_Sun', used, true), 'Doc_Sun');
  assert.equal(fileStem('Doc_Sky', takenStems([], 'png'), true), 'Doc_Sky');
});

test('Image Assets: comma-separated file names with scale and quality, others ignored', () => {
  assert.deepEqual(assetSpecs('200% icon.png, photo.jpg80 ,logo.jpg5, small.png8, a b.webp, c.gif, card, d.tiff, x.png32'), [
    { file: 'icon.png', format: 'png', scale: 2, quality: 1 },
    { file: 'photo.jpg', format: 'jpeg', scale: 1, quality: 0.8 },
    { file: 'logo.jpg', format: 'jpeg', scale: 1, quality: 0.5 },
    { file: 'small.png', format: 'png8', scale: 1, quality: 1 },
    { file: 'a b.webp', format: 'webp', scale: 1, quality: 0.9 },
    { file: 'c.gif', format: 'gif', scale: 1, quality: 1 },
    { file: 'x.png', format: 'png', scale: 1, quality: 1 },
  ]);
  assert.deepEqual(assetSpecs('m.jpg10, n.webp11'), [{ file: 'm.jpg', format: 'jpeg', scale: 1, quality: 1 }, { file: 'n.webp', format: 'webp', scale: 1, quality: 0.11 }]);
  assert.deepEqual(assetSpecs('Layer 1'), []);
  assert.deepEqual(assetSpecs(String.raw`a\b.png, ../d.png, /e.png, f//g.png`), [], 'no backslash, parent or empty folders');
  assert.deepEqual(assetSpecs('0% a.png, 50.5% b.jpg100'), [{ file: 'b.jpg', format: 'jpeg', scale: 0.505, quality: 1 }]);
});

// 16 x 16: a smooth gradient with every channel varying, partly transparent on the right.
const GW = 16;
const GRAD = new Uint8ClampedArray(GW * GW * 4).map((_, i) => {
  const p = i >> 2, x = p % GW, y = Math.floor(p / GW);
  return [x * 16, y * 16, (x + y) * 8, x < 12 ? 255 : x === 12 ? 0 : 128][i & 3];
});
const paletteOf = (q: ReturnType<typeof quantize>) => Array.from({ length: q.palette.length / 3 }, (_, i) => [...q.palette.subarray(i * 3, i * 3 + 3)]);

test('palette reduction: Restrictive uses only web colors, Perceptual differs from Adaptive, Web Snap snaps', () => {
  const web = new Set(webPalette().map(c => c.join()));
  assert.equal(web.size, 216);
  const r = quantize(GRAD, GW, 256, 'none', true, { reduction: 'restrictive' });
  assert.ok(paletteOf(r).every((c, i) => i === r.transparent || web.has(c.join())));
  assert.ok(quantize(GRAD, GW, 8, 'diffusion', true, { reduction: 'restrictive' }).palette.length / 3 <= 8);
  const a = quantize(GRAD, GW, 8, 'none', true, { reduction: 'adaptive' }), p = quantize(GRAD, GW, 8, 'none', true, { reduction: 'perceptual' });
  assert.ok(a.palette.length / 3 <= 8 && p.palette.length / 3 <= 8);
  assert.notDeepEqual([...a.palette], [...p.palette]);
  // 50, 100, 150 are 1, 2 and 3 levels from web values 51, 102, 153; the grid step is 51, half of it 25.5.
  const near = new Uint8ClampedArray([50, 100, 150, 255, 0, 0, 0, 255]);
  assert.deepEqual(paletteOf(quantize(near, 2, 256, 'none', true)), [[50, 100, 150], [0, 0, 0]]);
  assert.deepEqual(paletteOf(quantize(near, 2, 256, 'none', true, { webSnap: 10 })), [[50, 100, 150], [0, 0, 0]], '3 > 2.55');
  assert.deepEqual(paletteOf(quantize(near, 2, 256, 'none', true, { webSnap: 12 })), [[51, 102, 153], [0, 0, 0]]);
  assert.deepEqual(paletteOf(quantize(near, 2, 256, 'none', true, { reduction: 'selective' })), [[51, 102, 153], [0, 0, 0]]);
});

test('transparency: PNG-8 keeps partial alpha in tRNS; GIF dithers it to clear or opaque', async () => {
  const q = quantize(GRAD, GW, 256, 'none', true, { partialAlpha: true });
  assert.ok(q.alpha && q.alpha.includes(128) && q.alpha[q.transparent] === 0);
  const png = readPng(await encodePng8(q, GW, GW));
  const trns = png.chunks.get('tRNS')!;
  assert.equal(trns[q.index[13]], 128, 'x = 13 is half transparent');
  assert.equal(trns[q.index[12]], 0);
  // Binary: alpha 128 is opaque without dither; pattern, noise and diffusion make a mix of clear and opaque.
  const half = (d: 'none' | 'pattern' | 'noise' | 'diffusion') => {
    const b = quantize(GRAD, GW, 256, 'none', true, { transDither: d });
    let clear = 0;
    for (let y = 0; y < GW; y++) for (let x = 13; x < GW; x++) clear += b.index[y * GW + x] === b.transparent ? 1 : 0;
    assert.equal(b.alpha, undefined);
    assert.ok([...b.index].filter((_, i) => i % GW < 12).every(i => i !== b.transparent), 'opaque pixels stay opaque');
    assert.ok([...b.index].filter((_, i) => i % GW === 12).every(i => i === b.transparent), 'clear pixels stay clear');
    return clear;
  };
  assert.equal(half('none'), 0);
  for (const d of ['pattern', 'noise', 'diffusion'] as const) { const c = half(d); assert.ok(c > 8 && c < 40, `${d}: ${c} of 48 clear`); }
});

test('noise dither and Lossy keep valid indexes; Lossy makes the GIF smaller', () => {
  const big = new Uint8ClampedArray(64 * 64 * 4).map((_, i) => (i % 4 === 3 ? 255 : ((i >> 2) * 13 + (i & 3) * 7 + (Math.imul(i, 0x9e3779b1) >>> 28)) % 256));
  const n = quantize(big, 64, 32, 'noise', false);
  assert.ok(n.index.every(i => i < n.palette.length / 3));
  const plain = quantize(big, 64, 64, 'none', false), lossy = quantize(big, 64, 64, 'none', false, { lossy: 80 });
  assert.ok(lossy.index.every(i => i < lossy.palette.length / 3));
  assert.ok(encodeGif(lossy, 64, 64).length < encodeGif(plain, 64, 64).length);
  assert.deepEqual([...quantize(big, 64, 64, 'none', false, { lossy: 0 }).index], [...plain.index]);
});

test('interlaced GIF, PNG-8 and RGBA PNG decode back to the same pixels', async () => {
  const q = quantize(GRAD, GW, 64, 'diffusion', true);
  const g = readGif(encodeGif(q, GW, GW, true));
  assert.ok(g.interlaced);
  assert.deepEqual(g.index, [...q.index]);
  assert.ok(!readGif(encodeGif(q, GW, GW)).interlaced);
  const p8 = readPng(await encodePng8(q, GW, GW, true));
  assert.equal(p8.interlace, 1);
  assert.deepEqual([...p8.px], [...q.index]);
  for (const [w, h] of [[GW, GW], [3, 5], [1, 1]]) {
    const img = GRAD.slice(0, w * h * 4);
    const rgba = readPng(await encodeRgbPng(img, w, h, true));
    assert.equal(rgba.interlace, 1);
    const opaqueImg = img.every((v, i) => i % 4 !== 3 || v === 255);
    assert.deepEqual([...rgba.px], opaqueImg ? [...img].filter((_, i) => i % 4 !== 3) : [...img], `${w}x${h}`);
  }
  const opaque = readPng(await encodeRgbPng(GRAD.slice(0, 4 * 4), 4, 1));
  assert.deepEqual([opaque.chunks.get('IHDR')![9], opaque.interlace, ...opaque.px], [2, 0, ...[0, 1, 2, 3].flatMap(i => [...GRAD.subarray(i * 4, i * 4 + 3)])]);
});

test('makePdf: an RGB profile becomes the ICCBased color space of RGB JPEG pages', async () => {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // SOI, SOF0 with 3 components, EOI.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9]);
  const icc = new Uint8Array(128);
  icc.set(new TextEncoder().encode('RGB '), 16);
  const text = (b: Uint8Array) => new TextDecoder('latin1').decode(b);
  const pdf = makePdf([{ jpeg, width: 1, height: 1, ptW: 72, ptH: 72 }], icc);
  assert.match(text(pdf), /\/ColorSpace \[\/ICCBased 6 0 R\]/);
  assert.match(text(pdf), /6 0 obj\n<< \/N 3 \/Length 128 >>\nstream\n/);
  assert.equal((await getDocument({ data: pdf.slice() }).promise).numPages, 1);
  const gray = new Uint8Array(128);
  gray.set(new TextEncoder().encode('GRAY'), 16);
  const plain = text(makePdf([{ jpeg, width: 1, height: 1, ptW: 72, ptH: 72 }], gray));
  assert.doesNotMatch(plain, /ICCBased/);
  assert.match(plain, /\/ColorSpace \/DeviceRGB/);
});

test('Image Assets: size (WxH with units and ?), subfolders and quality percent', () => {
  assert.deepEqual(assetSpecs('48x48 icon@2x.png, folder/name.jpg80%, ?x100 a/b/c.webp, 1in x 0.5in d.png, 2cmx? e.gif, ?x? f.png'), [
    { file: 'icon@2x.png', format: 'png', scale: 1, quality: 1, size: [48, 48] },
    { file: 'folder/name.jpg', format: 'jpeg', scale: 1, quality: 0.8 },
    { file: 'a/b/c.webp', format: 'webp', scale: 1, quality: 0.9, size: [null, 100] },
    { file: 'd.png', format: 'png', scale: 1, quality: 1, size: [72, 36] },
    { file: 'e.gif', format: 'gif', scale: 1, quality: 1, size: [57, null] },
  ]);
  assert.deepEqual(assetSpecs('1in x 1in d.png', 300)[0].size, [300, 300], 'units use the document resolution');
  assert.deepEqual(assetSpecs('m.jpg5%')[0].quality, 0.05);
});

test('Image Assets: a default layer adds folders, suffixes and sizes to every asset', () => {
  assert.equal(assetDefaults('Layer 1'), null);
  assert.equal(assetDefaults('defaults.png'), null);
  assert.deepEqual(assetDefaults('default'), []);
  assert.deepEqual(assetDefaults('default 50% lo/ + 200% hi/@2x, 32x? icons/'), [
    { scale: 0.5, folder: 'lo/', suffix: '' }, { scale: 2, folder: 'hi/', suffix: '@2x' }, { scale: 1, size: [32, null], folder: 'icons/', suffix: '' },
  ]);
  assert.deepEqual(assetDefaults('default ../x/'), [], 'unsafe folders are skipped');
  const [s] = assetSpecs('sub/icon.png'), [v] = assetDefaults('default 200% hi/@2x')!;
  assert.equal(assetFile(s), 'sub/icon.png');
  assert.equal(assetFile(s, v), 'hi/sub/icon@2x.png');
  assert.deepEqual(assetSize(100, 50, s), [100, 50]);
  assert.deepEqual(assetSize(100, 50, s, v), [200, 100]);
  assert.deepEqual(assetSize(100, 50, assetSpecs('?x10 a.png')[0]), [20, 10]);
  assert.deepEqual(assetSize(100, 50, assetSpecs('48x48 a.png')[0], v), [96, 96]);
  assert.deepEqual(assetSize(100, 50, assetSpecs('50% a.png')[0], assetDefaults('default 10x? x/')![0]), [10, 5]);
});

// Animated GIF walker: loop count, then per frame its delay, disposal, local table and decoded indices.
function readFrames(b: Uint8Array) {
  assert.equal(b[10] & 0x80, 0, 'no global table');
  let p = 13, loop: number | null = null, gce = { delay: 0, dispose: 0, transparent: -1 };
  const frames: { delay: number; dispose: number; transparent: number; table: number[]; index: number[] }[] = [];
  while (b[p] !== 0x3b) {
    if (b[p] === 0x21 && b[p + 1] === 0xff) { loop = b[p + 16] | b[p + 17] << 8; p += 19; continue; }
    if (b[p] === 0x21 && b[p + 1] === 0xf9) { gce = { delay: b[p + 4] | b[p + 5] << 8, dispose: b[p + 3] >> 2 & 7, transparent: b[p + 3] & 1 ? b[p + 6] : -1 }; p += 8; continue; }
    assert.equal(b[p], 0x2c);
    const packed = b[p + 9];
    assert.ok(packed & 0x80, 'local table');
    const size = 2 << (packed & 7), table = [...b.subarray(p + 10, p + 10 + size * 3)];
    p += 10 + size * 3;
    const min = b[p++], data: number[] = [];
    for (let n = b[p++]; n; n = b[p++]) { data.push(...b.subarray(p, p + n)); p += n; }
    const out: number[] = [], clear = 1 << min;
    let dict: number[][] = [], width = min + 1, bit = 0, prev: number[] | null = null;
    const reset = () => { dict = Array.from({ length: clear + 2 }, (_, i) => [i]); width = min + 1; prev = null; };
    reset();
    while (bit + width <= data.length * 8) {
      let c = 0;
      for (let i = 0; i < width; i++, bit++) c |= (data[bit >> 3] >> (bit & 7) & 1) << i;
      if (c === clear) { reset(); continue; }
      if (c === clear + 1) break;
      const e: number[] = c < dict.length ? dict[c] : [...prev!, prev![0]];
      out.push(...e);
      if (prev) dict.push([...prev, e[0]]);
      prev = e;
      if (dict.length === 1 << width && width < 12) width++;
    }
    frames.push({ ...gce, table, index: out });
  }
  return { loop, frames };
}

test('an animated GIF keeps every frame with its palette, delay and the loop count', () => {
  const a = quantize(PX, W, 256, 'none', true), red = quantize(new Uint8ClampedArray(W * H * 4).map((_, i) => (i % 4 === 1 || i % 4 === 2 ? 0 : 255)), W, 256, 'none', true);
  const gif = joinGifs([encodeGif(a, W, H), encodeGif(red, W, H)], [0.5, 0.1], 3);
  const { loop, frames } = readFrames(gif);
  assert.equal(loop, 2);
  assert.deepEqual(frames.map(f => [f.delay, f.dispose]), [[50, 2], [10, 2]]);
  assert.deepEqual(frames[0].index, [...a.index]);
  assert.equal(frames[0].transparent, a.transparent);
  assert.deepEqual(frames[0].table.slice(0, a.palette.length), [...a.palette]);
  assert.deepEqual(frames[1].index.map(i => frames[1].table.slice(i * 3, i * 3 + 3)), Array.from({ length: W * H }, () => [255, 0, 0]));
  assert.equal(readFrames(joinGifs([encodeGif(a, W, H)], [0], 0)).loop, 0);
  assert.equal(readFrames(joinGifs([encodeGif(a, W, H)], [0], 1)).loop, null);
});
