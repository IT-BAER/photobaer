import { Engine } from '../engine-pkg/photobaer_engine.js';
import { tileIds } from '../project.ts';
import { importPsd, compositeRgba, grayIcc, isPsdBytes, type PendingSource } from '../psd.ts';
import { getHandle } from '../links.ts';
import { embedIcc, readIcc } from '../app/iccFiles.ts';
import { embedExif, embedInfo, hasInfo, xmpPacket, type FileInfo } from '../app/fileInfo.ts';
import { exifBlock } from '../app/exif.ts';
import { encodeBmp, encodeTga, encodeTiff, type Raster, type TiffCompression } from '../encoders.ts';
import { encodeGif, encodeGrayPng, encodePng8, encodeRgbPng, quantize, type Dither, type Reduction } from '../app/webExport.ts';
import { encodeGrayJpeg, encodeJpeg } from '../app/grayJpeg.ts';
import { icoSizes, type IcoEntry } from '../formats.ts';
import type { Box, GlobalLight, LayerNode, SmartInfo, SmartLink, TransformKind, TransformOp } from './types.ts';

// Global Light: angle mod 360, altitude clamped to 0..90.
const normLight = (l: GlobalLight): GlobalLight => ({ angle: ((l.angle % 360) + 360) % 360, altitude: Math.min(90, Math.max(0, l.altitude)) });

function propsLabel(props: Record<string, unknown>): string {
  const keys = Object.keys(props);
  if (keys.length !== 1) return 'Layer Properties';
  switch (keys[0]) {
    case 'name': return 'Rename Layer';
    case 'visible': return props.visible ? 'Show Layer' : 'Hide Layer';
    case 'opacity': return 'Opacity';
    case 'fill': return 'Fill Opacity';
    case 'blend': return 'Blend Mode';
    case 'clipping': return props.clipping ? 'Create Clipping Mask' : 'Release Clipping Mask';
    case 'locks': return 'Lock Layer';
    case 'mask_enabled': return props.mask_enabled ? 'Enable Layer Mask' : 'Disable Layer Mask';
    case 'mask_linked': return props.mask_linked ? 'Link Layer Mask' : 'Unlink Layer Mask';
    case 'color': return 'Layer Color';
    default: return 'Layer Properties';
  }
}
// A string is a warp mesh (whole layer only); an array a row-major 3x3 matrix. `hole`: r,g,b that
// fills the area selected pixels leave on the Background, empty elsewhere.
function applyTransform(e: Engine, kind: TransformKind, id: number, m: TransformOp, interp: string, hole: number[] = []) {
  if (typeof m === 'string') {
    if (kind !== 'layer') throw new Error(WARP_LAYER_ONLY);
    e.warp_layer(id, m, interp);
    return;
  }
  const f = Float64Array.from(m);
  if (kind === 'layer') e.transform_layer(id, f, interp, true);
  else if (kind === 'pixels') e.transform_selected_pixels(id, f, interp, Uint8Array.from(hole), false);
  else e.transform_selection(f, interp);
}
const WARP_LAYER_ONLY ='Warp bends a whole layer; deselect to warp it.';
const sameOp = (a: TransformOp, b: TransformOp) => typeof a === 'string' || typeof b === 'string' ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);
// The session preview source: straight RGBA8 at scale f (longest side <= maxSide) over doc rect (x, y, w, h) / f.
function liftPreview(e: Engine, id: number, bounds: Box, selected: boolean, maxSide: number) {
  let f = Math.min(1, maxSide / Math.max(bounds[2], bounds[3]));
  if (f >= 0.9) f = 1;
  const x0 = Math.floor(bounds[0] * f), y0 = Math.floor(bounds[1] * f);
  const w = Math.ceil((bounds[0] + bounds[2]) * f) - x0, h = Math.ceil((bounds[1] + bounds[3]) * f) - y0;
  const data = e.transform_preview(id, Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1), f, selected, x0, y0, w, h).buffer as ArrayBuffer;
  return { image: { x: x0, y: y0, w, h, f }, data };
}
// Straight RGBA8 of the display composite at pyramid `level` over doc rect `r` (inside the canvas), in
// liftPreview's shape with f = 2^-level; null when every pixel is transparent.
function displayRegion(e: Engine, level: number, r: Box) {
  const f = 1 / (1 << level), x0 = Math.floor(r[0] * f), y0 = Math.floor(r[1] * f);
  const w = Math.ceil((r[0] + r[2]) * f) - x0, h = Math.ceil((r[1] + r[3]) * f) - y0;
  const data = e.display_region(level, x0, y0, w, h) as Uint8Array | null | undefined;
  return data ? { image: { x: x0, y: y0, w, h, f }, data: data.buffer as ArrayBuffer } : null;
}
// displayRegion over doc rect `r` anywhere: the parts outside the canvas render with the layers `ids`
// shifted onto it in canvas-sized cells (multiples of 2^level, so pyramid tiles stay aligned), then back.
function shiftedRegion(e: Engine, ids: number[], level: number, r: Box) {
  const W = e.width(), H = e.height(), u = 1 << level;
  const inside = intersect(r, [0, 0, W, H]);
  if (!ids.length || !inside || inside.every((v, i) => v === r[i])) return inside && displayRegion(e, level, inside);
  // A canvas narrower than one pyramid unit has no aligned cell inside it: only the canvas part shows.
  if (W < u || H < u) return displayRegion(e, level, inside);
  const cw = Math.floor(W / u) * u, ch = Math.floor(H / u) * u;
  const f = 1 / u, x0 = Math.floor(r[0] * f), y0 = Math.floor(r[1] * f);
  const w = Math.ceil((r[0] + r[2]) * f) - x0, h = Math.ceil((r[1] + r[3]) * f) - y0;
  const out = new Uint8ClampedArray(w * h * 4);
  let any = false;
  for (let j = Math.floor(r[1] / ch); j * ch < r[1] + r[3]; j++) for (let i = Math.floor(r[0] / cw); i * cw < r[0] + r[2]; i++) {
    const cell = intersect(r, [i * cw, j * ch, cw, ch]);
    if (!cell) continue;
    const dx = -i * cw, dy = -j * ch;
    // A snapshot keeps the layers on their own tiles; an offset back re-cuts them under new ids, which misses every cached effect tile.
    const snap = dx || dy ? e.snapshot() : null;
    let part: ReturnType<typeof displayRegion>;
    try {
      if (snap !== null) for (const id of ids) e.offset_layer(id, dx, dy);
      part = displayRegion(e, level, [cell[0] + dx, cell[1] + dy, cell[2], cell[3]]);
    } finally {
      if (snap !== null) { e.restore(snap); e.drop_snapshot(snap); }
    }
    if (!part) continue;
    const src = new Uint8Array(part.data), { w: pw, h: ph } = part.image;
    const ox = part.image.x - dx * f - x0, oy = part.image.y - dy * f - y0;
    for (let y = 0; y < ph; y++) out.set(src.subarray(y * pw * 4, (y + 1) * pw * 4), ((oy + y) * w + ox) * 4);
    any = true;
  }
  return any ? { image: { x: x0, y: y0, w, h, f }, data: out.buffer as ArrayBuffer } : null;
}
// The display composite as moveFloat's image: doc rect `r` (the canvas by default; outside it through
// `ids`, see shiftedRegion) at the finest level from `level` within 2 MP, plus `over` at `level` over
// doc rect `near` when that is finer; null when it is all transparent.
function displayTiers(e: Engine, level: number, near: Box | null, r: Box = [0, 0, e.width(), e.height()], ids: number[] = []) {
  const c = tierLevel(e, level, r);
  const base = shiftedRegion(e, ids, c, r);
  return base && { ...base, over: near && c > level ? shiftedRegion(e, ids, level, near) : null };
}
// The finest level from `level` at which doc rect `r` fits in 2 MP.
function tierLevel(e: Engine, level: number, r: Box) {
  let c = level;
  while (c < e.max_level() && Math.ceil(r[2] / (1 << c)) * Math.ceil(r[3] / (1 << c)) > 1 << 21) c++;
  return c;
}
function intersect(a: Box | null, b: Box | null): Box | null {
  if (!a || !b) return null;
  const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]), y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
}
function loadEngine(manifest: string, tile: (id: number) => Uint8Array) {
  const e = Engine.from_manifest(manifest);
  try {
    for (const id of tileIds(manifest)) e.put_tile(BigInt(id), tile(id));
    e.finish_load();
  } catch (err) {
    e.free();
    throw err;
  }
  return e;
}

function tileLoop(w: number, h: number, fn: (tx: number, ty: number) => void) {
  for (let ty = 0; ty < Math.ceil(h / 256); ty++) for (let tx = 0; tx < Math.ceil(w / 256); tx++) fn(tx, ty);
}

// Flattens `e`'s composite into an encoded image; JPEG has no alpha, so it flattens onto white.
async function encodeFlattened(e: Engine, type: 'image/png' | 'image/jpeg' | 'image/webp', quality?: number) {
  const w = e.width(), h = e.height();
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d')!;
  tileLoop(w, h, (tx, ty) => {
    const px = e.flatten_tile_rgba8(tx, ty);
    ctx.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer, px.byteOffset, px.length), 256, 256), tx * 256, ty * 256);
  });
  // Grayscale documents write one gray channel and their Gray profile; WebP has no gray format, so it
  // writes RGB with the Gray profile's tone curve as an RGB profile.
  const gray = type !== 'image/webp' ? grayIcc(e) : null;
  if (gray) {
    const px = ctx.getImageData(0, 0, w, h).data;
    const one = type === 'image/png' ? await encodeGrayPng(px, w, h) : encodeGrayJpeg(px, w, h, quality);
    return new Blob([(gray.length ? await embedIcc(one, type, gray) : one) as Uint8Array<ArrayBuffer>], { type });
  }
  let out: OffscreenCanvas = c;
  if (type === 'image/jpeg') {
    out = new OffscreenCanvas(w, h);
    const o = out.getContext('2d')!;
    o.fillStyle = '#fff';
    o.fillRect(0, 0, w, h);
    o.drawImage(c, 0, 0);
  }
  const blob = await out.convertToBlob({ type, quality });
  if (blob.type !== type) throw new Error(`${type} export is not supported by this browser`);
  const icc = type === 'image/webp' && grayIcc(e) ? e.gray_rgb_icc() : e.profile_icc();
  return icc.length ? new Blob([await embedIcc(new Uint8Array(await blob.arrayBuffer()), type, icc) as Uint8Array<ArrayBuffer>], { type }) : blob;
}

export type ExportFormat = 'png' | 'jpeg' | 'webp' | 'gif' | 'png8' | 'tiff' | 'bmp' | 'tga';
/** File > Export: `layer` renders that layer alone (trimmed to its pixels with `trim`), `artboard` that
 * artboard cropped to its rect; neither renders the canvas. `reveal` shows a hidden target and its hidden
 * ancestors. quality 0-1; colors/dither for GIF and PNG-8; `compression` for TIFF, Targa RLE when not 'none'.
 * `size` is the image size at scale 1 (default: the rendered size) and `canvas` the canvas around it (centered,
 * cropping or extending with transparency); either one resamples with the engine's `resample` method ('auto'
 * picks Bicubic Sharper to shrink, Smoother to enlarge). `matte` fills transparency: JPEG and opaque formats
 * flatten onto it, GIF and PNG-8 blend soft edges onto it and keep clear pixels clear. */
export interface ExportOptions {
  format: ExportFormat; quality: number; scale: number; colors: number; dither: Dither; icc: boolean;
  layer?: number; layers?: number[]; trim?: boolean; artboard?: number; reveal?: boolean; meta?: boolean;
  compression?: TiffCompression; size?: [number, number]; canvas?: [number, number]; resample?: string; matte?: [number, number, number];
  /** Save for Web: GIF/PNG-8 color reduction, Web Snap and Lossy (0-100), GIF Transparency Dither; interlaced
   * GIF/PNG or progressive JPEG. */
  reduction?: Reduction; webSnap?: number; lossy?: number; transDither?: Dither; interlace?: boolean;
  /** A layer comp applied to a copy of the document before rendering. */
  comp?: number;
}

/** The document's File > File Info, or null when it has none. */
export const docInfo = (e: Engine): FileInfo | null => (JSON.parse(e.vector_json()) as { info?: FileInfo }).info ?? null;
const docDpi = (e: Engine) => (JSON.parse(e.vector_json()) as { resolution: number }).resolution;

/** 8-bit samples of straight RGBA for TIFF, BMP and Targa: one gray channel for gray documents, alpha only
 * when a pixel is not opaque. */
export function rasterOf(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, gray: boolean): Raster {
  let alpha = false;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { alpha = true; break; }
  const c = ((gray ? 1 : 3) + (alpha ? 1 : 0)) as Raster['channels'];
  if (c === 4) return { width: w, height: h, channels: 4, data: new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.length) };
  const out = new Uint8Array(w * h * c);
  for (let p = 0, o = 0; p < w * h; p++) {
    const i = p * 4;
    out[o++] = rgba[i];
    if (!gray) { out[o++] = rgba[i + 1]; out[o++] = rgba[i + 2]; } else if (alpha) out[o++] = rgba[i + 3];
  }
  return { width: w, height: h, channels: c, data: out };
}

/** The composite at the document's depth: 8 and 16-bit samples as stored, 32-bit as linear floats (like EXR). */
function flatRaster(e: Engine): Raster {
  const W = e.width(), H = e.height(), depth = e.depth();
  if (depth === 8) return rasterOf(renderRgba(e, {})!.data, W, H, grayIcc(e) !== null);
  if (W * H * 4 * (depth === 16 ? 2 : 4) > 2 ** 32) throw new Error('The image is too large to save at this bit depth.');
  const gray = grayIcc(e) !== null, n = W * H, data = depth === 16 ? new Uint16Array(n * 4) : new Float32Array(n * 4);
  // 16-bit samples and float alpha are clamped to 0..1; float color keeps values above 1.
  const put = (o: number, v: number, a = false) => { data[o] = depth === 16 ? Math.round(Math.min(1, Math.max(0, v)) * 65535) : a ? Math.min(1, Math.max(0, v)) : v; };
  let alpha = false;
  tileLoop(W, H, (tx, ty) => {
    const t = depth === 16 ? e.flatten_tile_f32(tx, ty) : e.flatten_tile_linear(tx, ty), w = Math.min(256, W - tx * 256);
    for (let y = 0; y < 256 && ty * 256 + y < H; y++) for (let x = 0; x < w; x++) {
      const i = y * 1024 + x * 4, o = ((ty * 256 + y) * W + tx * 256 + x) * 4;
      if (t[i + 3] < 1) alpha = true;
      put(o, t[i]); put(o + 1, t[i + 1]); put(o + 2, t[i + 2]); put(o + 3, t[i + 3], true);
    }
  });
  const c = ((gray ? 1 : 3) + (alpha ? 1 : 0)) as Raster['channels'];
  // Compact the 4-channel buffer in place: the write index never passes the read index.
  if (c < 4) for (let p = 0, o = 0; p < n; p++) {
    const i = p * 4;
    data[o++] = data[i];
    if (!gray) { data[o++] = data[i + 1]; data[o++] = data[i + 2]; }
    if (alpha) data[o++] = data[i + 3];
  }
  return { width: W, height: H, channels: c, data: data.subarray(0, n * c) };
}

/** TIFF tags and XMP from File Info; empty without it. */
function tiffMeta(info: FileInfo | null) {
  return hasInfo(info) ? { xmp: xmpPacket(info), description: info.description, artist: info.author, copyright: info.copyright } : {};
}

/** Save As TIFF, BMP or Targa: a flattened copy; TIFF keeps 16 and 32 bits, the profile and File Info. */
export async function saveRaster(e: Engine, format: 'tiff' | 'bmp' | 'tga'): Promise<Blob> {
  const dpi = docDpi(e);
  if (format === 'tiff') {
    const img = flatRaster(e), gray = grayIcc(e);
    const icc = e.depth() === 32 ? undefined : gray ?? e.profile_icc();
    return new Blob([await encodeTiff(img, { compression: 'lzw', dpi, icc, software: 'photobaer', ...tiffMeta(docInfo(e)) })], { type: 'image/tiff' });
  }
  const img = rasterOf(renderRgba(e, {})!.data, e.width(), e.height(), grayIcc(e) !== null);
  return format === 'bmp' ? new Blob([encodeBmp(img, dpi)], { type: 'image/bmp' }) : new Blob([encodeTga(img, true)], { type: 'image/x-tga' });
}
interface Rgba { data: Uint8ClampedArray<ArrayBuffer>; w: number; h: number }

// The composite of `e`, or of some layers (ancestors kept, every other branch hidden in a clone) or one
// root artboard; null when the trimmed layers or the clipped artboard have no pixels.
function renderRgba(e: Engine, o: Pick<ExportOptions, 'layer' | 'layers' | 'trim' | 'artboard' | 'reveal'>): Rgba | null {
  const one = o.layer ?? o.artboard;
  const only = o.layers ?? (one === undefined ? undefined : [one]);
  const src = only === undefined ? e : loadEngine(e.manifest(), t => e.tile_bytes(BigInt(t)));
  try {
    const tree = JSON.parse(src.layers_json()) as LayerNode[];
    const hide = (nodes: LayerNode[]) => {
      for (const n of nodes) {
        const kept = only!.includes(n.id), branch = !kept && !!n.children && only!.some(id => containsId(n.children!, id));
        if (o.reveal && !n.visible && (kept || branch)) src.set_props(n.id, JSON.stringify({ visible: true }));
        if (kept) continue;
        if (branch) hide(n.children!);
        else if (n.visible) src.set_props(n.id, JSON.stringify({ visible: false }));
      }
    };
    if (only !== undefined) hide(tree);
    const W = src.width(), H = src.height(), all = new Uint8ClampedArray(W * H * 4);
    tileLoop(W, H, (tx, ty) => {
      const px = src.flatten_tile_rgba8(tx, ty), w = Math.min(256, W - tx * 256);
      for (let y = 0; y < 256 && ty * 256 + y < H; y++) all.set(px.subarray(y * 1024, y * 1024 + w * 4), ((ty * 256 + y) * W + tx * 256) * 4);
    });
    let [x0, y0, x1, y1] = [0, 0, W, H];
    const ab = o.artboard === undefined ? null : tree.find(n => n.id === o.artboard)?.artboard;
    if (ab) [x0, y0, x1, y1] = [Math.max(0, ab.rect[0]), Math.max(0, ab.rect[1]), Math.min(W, ab.rect[2]), Math.min(H, ab.rect[3])];
    else if ((o.layer ?? o.layers) !== undefined && o.trim) {
      [x0, y0, x1, y1] = [W, H, 0, 0];
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if (!all[(y * W + x) * 4 + 3]) continue;
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1);
      }
    }
    const w = x1 - x0, h = y1 - y0;
    if (w <= 0 || h <= 0) return null;
    if (w === W && h === H) return { data: all, w, h };
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) data.set(all.subarray(((y0 + y) * W + x0) * 4, ((y0 + y) * W + x1) * 4), y * w * 4);
    return { data, w, h };
  } finally {
    if (src !== e) src.free();
  }
}

// `img` resized to w x h through a smoothed canvas.
function scaleRgba(img: Rgba, w: number, h: number): Uint8ClampedArray {
  const c = new OffscreenCanvas(img.w, img.h);
  c.getContext('2d')!.putImageData(new ImageData(img.data, img.w, img.h), 0, 0);
  const s = new OffscreenCanvas(w, h), ctx = s.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(c, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

// A matte as one gray value for gray documents: 0.3 R + 0.59 G + 0.11 B, as the color tools use (app/channels.ts).
const grayMatte = (m: [number, number, number]): [number, number, number] => { const g = Math.round(0.3 * m[0] + 0.59 * m[1] + 0.11 * m[2]); return [g, g, g]; };

async function encodeRaster(e: Engine, rgba: Uint8ClampedArray, width: number, height: number, dpi: number, o: ExportOptions) {
  const gray = grayIcc(e), ras = rasterOf(rgba, width, height, gray !== null);
  if (o.format === 'bmp') return { blob: new Blob([encodeBmp(ras, dpi)], { type: 'image/bmp' }), width, height };
  if (o.format === 'tga') return { blob: new Blob([encodeTga(ras, (o.compression ?? 'lzw') !== 'none')], { type: 'image/x-tga' }), width, height };
  const icc = o.icc ? gray ?? e.profile_icc() : undefined;
  const meta = o.meta ? tiffMeta(docInfo(e)) : {};
  return { blob: new Blob([await encodeTiff(ras, { compression: o.compression ?? 'lzw', dpi, icc, ...meta })], { type: 'image/tiff' }), width, height };
}

/** `img` resampled to w x h by the engine's Image Size (`method` as there, or 'auto'). */
export function resampleRgba(img: Rgba, w: number, h: number, method: string): Rgba {
  const interp = method !== 'auto' ? method : w <= img.w && h <= img.h ? 'bicubicSharper' : w >= img.w && h >= img.h ? 'bicubicSmoother' : 'bicubic';
  const t = new Engine(img.w, img.h, 8);
  try {
    const tile = new Uint8Array(256 * 256 * 4);
    tileLoop(img.w, img.h, (tx, ty) => {
      tile.fill(0);
      const cw = Math.min(256, img.w - tx * 256);
      for (let y = 0; y < 256 && ty * 256 + y < img.h; y++) tile.set(img.data.subarray(((ty * 256 + y) * img.w + tx * 256) * 4, ((ty * 256 + y) * img.w + tx * 256 + cw) * 4), y * 1024);
      t.set_tile_rgba8(1, tx, ty, tile);
    });
    t.image_size(w, h, interp, false);
    return renderRgba(t, {})!;
  } finally {
    t.free();
  }
}

/** `img` centered on a transparent w x h canvas (cropped where it is larger). */
export function placeRgba(img: Rgba, w: number, h: number): Rgba {
  if (w === img.w && h === img.h) return img;
  const out = new Uint8ClampedArray(w * h * 4), ox = Math.round((w - img.w) / 2), oy = Math.round((h - img.h) / 2);
  const x0 = Math.max(0, ox), x1 = Math.min(w, ox + img.w);
  if (x1 > x0) for (let y = Math.max(0, oy); y < Math.min(h, oy + img.h); y++) out.set(img.data.subarray(((y - oy) * img.w + x0 - ox) * 4, ((y - oy) * img.w + x1 - ox) * 4), (y * w + x0) * 4);
  return { data: out, w, h };
}

/** `img` over `matte`: every pixel made opaque, or with `keepClear` only the partly transparent ones. */
export function matteRgba(img: Rgba, matte: [number, number, number], keepClear: boolean): Rgba {
  const d = new Uint8ClampedArray(img.data);
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a === 255 || (keepClear && a === 0)) continue;
    for (let k = 0; k < 3; k++) d[i + k] = Math.round((d[i + k] * a + matte[k] * (255 - a)) / 255);
    d[i + 3] = 255;
  }
  return { data: d, w: img.w, h: img.h };
}

// Sizes and encodes `src`: canvas smoothing for a plain scale, the engine for `size`/`canvas`/`resample`;
// JPEG flattens onto the matte (white by default), GIF/PNG-8 keep alpha < 50% as transparent.
async function encodeRgba(e: Engine, src: Rgba, o: ExportOptions): Promise<{ blob: Blob; width: number; height: number }> {
  const base = o.size ?? [src.w, src.h], matte = o.matte && grayIcc(e) ? grayMatte(o.matte) : o.matte;
  let img = src, width = Math.max(1, Math.round(base[0] * o.scale)), height = Math.max(1, Math.round(base[1] * o.scale));
  if (o.resample || o.canvas || o.size) {
    if (width !== img.w || height !== img.h) img = resampleRgba(img, width, height, o.resample ?? 'auto');
    if (o.canvas) img = placeRgba(img, Math.max(1, Math.round(o.canvas[0] * o.scale)), Math.max(1, Math.round(o.canvas[1] * o.scale)));
    width = img.w; height = img.h;
  }
  if (matte && o.format !== 'jpeg') img = matteRgba(img, matte, o.format === 'gif' || o.format === 'png8');
  const scaled = width !== img.w || height !== img.h, dpi = docDpi(e);
  // TIFF, BMP and Targa encode unscaled pixels directly: the canvas's premultiplied storage rounds soft edges.
  if (o.format === 'tiff' || o.format === 'bmp' || o.format === 'tga') return encodeRaster(e, scaled ? scaleRgba(img, width, height) : img.data, width, height, dpi, o);
  let c = new OffscreenCanvas(img.w, img.h);
  c.getContext('2d')!.putImageData(new ImageData(img.data, img.w, img.h), 0, 0);
  if (scaled || o.format === 'jpeg') {
    const s = new OffscreenCanvas(width, height), ctx = s.getContext('2d')!;
    if (o.format === 'jpeg') { const [r, g, b] = matte ?? [255, 255, 255]; ctx.fillStyle = `rgb(${r} ${g} ${b})`; ctx.fillRect(0, 0, width, height); }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(c, 0, 0, width, height);
    c = s;
  }
  if (o.format === 'gif' || o.format === 'png8') {
    const gif = o.format === 'gif';
    const q = quantize(c.getContext('2d')!.getImageData(0, 0, width, height).data, width, o.colors, o.dither, true,
      { reduction: o.reduction, webSnap: o.webSnap, lossy: gif ? o.lossy : 0, transDither: o.transDither, partialAlpha: !gif });
    const bytes = gif ? encodeGif(q, width, height, o.interlace) : await encodePng8(q, width, height, o.interlace);
    return { blob: new Blob([bytes], { type: `image/${o.format === 'gif' ? 'gif' : 'png'}` }), width, height };
  }
  const type = `image/${o.format}` as 'image/png' | 'image/jpeg' | 'image/webp';
  const gray = type !== 'image/webp' ? grayIcc(e) : null;
  // The canvas encoder writes neither interlaced PNG nor progressive JPEG; gray PNG stays non-interlaced.
  const own = !!gray || (!!o.interlace && type !== 'image/webp');
  const px = own && c.getContext('2d')!.getImageData(0, 0, width, height).data;
  const blob = px ? new Blob([type === 'image/png' ? (gray ? await encodeGrayPng(px, width, height) : await encodeRgbPng(px, width, height, o.interlace))
    : encodeJpeg(px, width, height, o.quality, { gray: !!gray, progressive: o.interlace })], { type })
    : await c.convertToBlob({ type, quality: o.quality });
  if (blob.type !== type) throw new Error(`${type} export is not supported by this browser`);
  const icc = o.icc ? gray ?? e.profile_icc() : new Uint8Array();
  const info = o.meta ? docInfo(e) : null;
  if (!icc.length && !hasInfo(info)) return { blob, width, height };
  let bytes: Uint8Array = new Uint8Array(await blob.arrayBuffer());
  if (icc.length) bytes = await embedIcc(bytes, type, icc);
  if (hasInfo(info)) {
    bytes = embedInfo(bytes, type, info);
    const exif = exifBlock({ description: info.description, artist: info.author, copyright: info.copyright, dpi });
    if (exif) bytes = embedExif(bytes, type, exif);
  }
  return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type }), width, height };
}

// Save As ICO: the composite as one PNG per icon size.
export async function icoEntries(e: Engine): Promise<IcoEntry[]> {
  const img = renderRgba(e, {})!;
  return Promise.all(icoSizes(img.w, img.h).map(async ([w, h]) => {
    const { blob } = await encodeRgba(e, img, { format: 'png', quality: 1, scale: w / img.w, colors: 256, dither: 'none', icc: false });
    return { png: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
  }));
}

async function exportAsset(e: Engine, o: ExportOptions) {
  if (o.comp !== undefined) {
    const c = loadEngine(e.manifest(), t => e.tile_bytes(BigInt(t)));
    try {
      c.apply_layer_comp(o.comp);
      return await exportAsset(c, { ...o, comp: undefined });
    } finally {
      c.free();
    }
  }
  const img = renderRgba(e, o);
  if (!img) throw new Error(o.artboard !== undefined ? 'The artboard is outside the canvas.' : 'The layer has no pixels.');
  return encodeRgba(e, img, o);
}

// The layer alone, trimmed to its non-transparent pixels, as PNG base64; null when nothing is left.
async function layerPng(e: Engine, id: number): Promise<{ w: number; h: number; base64: string } | null> {
  const img = renderRgba(e, { layer: id, trim: true });
  if (!img) return null;
  const { blob } = await encodeRgba(e, img, { format: 'png', quality: 1, scale: 1, colors: 256, dither: 'none', icc: false });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { w: img.w, h: img.h, base64: btoa(bin) };
}

type Sparse = [number, number, number][];
interface TileNode { id: number; tiles?: Sparse; children?: TileNode[] }

function nodeTiles(e: Engine, id: number): Sparse | undefined {
  const walk = (nodes: TileNode[]): Sparse | undefined => {
    for (const n of nodes) {
      if (n.id === id) return n.tiles;
      const t = n.children && walk(n.children);
      if (t) return t;
    }
    return undefined;
  };
  return walk((JSON.parse(e.manifest()) as { layers: TileNode[] }).layers);
}

// A tile as straight RGBA8 (16/32-bit stored values scaled and clamped), or null (transparent) for a missing tile id.
function layerTile(e: Engine, ids: Sparse | undefined, tx: number, ty: number): Uint8Array | null {
  const id = ids?.find(t => t[0] === tx && t[1] === ty)?.[2];
  if (!id) return null;
  const b = e.tile_bytes(BigInt(id)), depth = e.depth();
  if (depth === 8) return b;
  const v = depth === 16 ? new Uint16Array(b.buffer, b.byteOffset, b.byteLength / 2) : new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  const k = depth === 16 ? 255 / 65535 : 255;
  return new Uint8Array(Uint8ClampedArray.from(v, x => x * k).buffer);
}

// Straight RGBA8 (w x h) of a layer's stored tiles over the canvas (W x H), by alpha-weighted box sampling;
// for layers (type) that transform_preview refuses.
function tileThumb(e: Engine, ids: Sparse | undefined, W: number, H: number, w: number, h: number): ArrayBuffer {
  const out = new Uint8Array(w * h * 4), n = Math.min(4, Math.ceil(W / w)), seen = new Map<number, Uint8Array | null>();
  const tile = (tx: number, ty: number) => { const k = ty * 65536 + tx; if (!seen.has(k)) seen.set(k, layerTile(e, ids, tx, ty)); return seen.get(k)!; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const px = Math.min(W - 1, Math.floor((x + (i + 0.5) / n) * W / w)), py = Math.min(H - 1, Math.floor((y + (j + 0.5) / n) * H / h));
      const tx = px >> 8, ty = py >> 8, t = tile(tx, ty);
      if (!t) continue;
      const o = ((py - ty * 256) * 256 + (px - tx * 256)) * 4, al = t[o + 3];
      r += t[o] * al; g += t[o + 1] * al; b += t[o + 2] * al; a += al;
    }
    const o = (y * w + x) * 4;
    if (a) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); out[o + 3] = Math.round(a / (n * n)); }
  }
  return out.buffer;
}

// Every node, topmost first (reading order): each root sibling before its children, siblings in
// top-to-bottom (reverse array) order; skips a node, and its whole subtree, once hidden or under
// a hidden ancestor.
function visibleTopDown(nodes: LayerNode[], ancestorVisible = true): LayerNode[] {
  const out: LayerNode[] = [];
  for (const n of [...nodes].reverse()) {
    const vis = ancestorVisible && n.visible;
    if (vis) out.push(n);
    if (n.children) out.push(...visibleTopDown(n.children, vis));
  }
  return out;
}

function containsId(nodes: LayerNode[], id: number): boolean {
  return nodes.some(n => n.id === id || (n.children && containsId(n.children, id)));
}

// The root-level sibling (direct child of `tree`) whose subtree contains `id`, or `id` itself
// when it is already root-level.
function topLevelAncestor(tree: LayerNode[], id: number): number {
  for (const n of tree) if (n.id === id || (n.children && containsId(n.children, id))) return n.id;
  return id;
}

// Every pixel-layer and smart-object id under `id` (itself included), depth-first.
function collectPixelIds(tree: LayerNode[], id: number): number[] {
  const moves = (n: LayerNode) => ['pixel', 'smart', 'shape', 'text'].includes(n.kind);
  const flatten = (nodes: LayerNode[]): number[] => nodes.flatMap(n => (moves(n) ? [n.id] : []).concat(n.children ? flatten(n.children) : []));
  const find = (nodes: LayerNode[]): LayerNode | undefined => {
    for (const n of nodes) { if (n.id === id) return n; const h = n.children && find(n.children); if (h) return h; }
    return undefined;
  };
  const node = find(tree);
  if (!node) return [];
  return moves(node) ? [node.id] : flatten(node.children ?? []);
}

// Preset patterns copied into documents (D3), RGBA by preset id. A use re-adds a copy that an undo or
// a preview rerun dropped; a document pattern with the same id is reused as is.
type DocPattern = { id: string; name: string; width: number; height: number; blob: number };
const presetPatterns = new Map<string, { name: string; width: number; height: number; rgba: Uint8Array }>();

function docPatterns(e: Engine): DocPattern[] {
  return (JSON.parse(e.manifest()) as { patterns: DocPattern[] }).patterns;
}

// Adds the registered presets among `ids` that the document lacks; unknown ids are left to the engine to refuse.
function ensurePatterns(e: Engine, ids: Iterable<string>) {
  const have = new Set((JSON.parse(e.channels_json()) as { patterns: { id: string }[] }).patterns.map(p => p.id));
  const add = [...new Set(ids)].filter(id => !have.has(id) && presetPatterns.has(id));
  if (!add.length) return;
  const patterns = docPatterns(e);
  for (const id of add) {
    const p = presetPatterns.get(id)!;
    patterns.push({ id, name: p.name, width: p.width, height: p.height, blob: Number(e.blob_add(p.rgba)) });
  }
  e.set_document_m3(JSON.stringify({ patterns }));
}
// ---------- smart objects (docs/M3.md section 6) ----------

const uuid = () => crypto.randomUUID();

function findNode(e: Engine, id: number): LayerNode | undefined {
  const walk = (nodes: LayerNode[]): LayerNode | undefined => {
    for (const n of nodes) { if (n.id === id) return n; const c = n.children && walk(n.children); if (c) return c; }
    return undefined;
  };
  return walk(JSON.parse(e.layers_json()) as LayerNode[]);
}

function smartOf(e: Engine, id: number): { node: LayerNode; smart: SmartInfo } {
  const node = findNode(e, id);
  if (!node?.smart) throw new Error('Select a smart object first.');
  return { node, smart: node.smart };
}

// Straight RGBA8 of an image file (a PSD/PSB: its flattened document) and its embedded ICC profile, if any.
async function decodeSource(bytes: Uint8Array): Promise<{ w: number; h: number; rgba: Uint8Array; icc?: Uint8Array }> {
  if (isPsdBytes(bytes)) {
    const { engine } = importPsd(bytes, { psb: true });
    try { return { w: engine.width(), h: engine.height(), rgba: compositeRgba(engine) }; } finally { engine.free(); }
  }
  const icc = await readIcc(bytes);
  const bmp = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>]), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const w = bmp.width, h = bmp.height;
  if (!w || !h) { bmp.close(); throw new Error('That file has no pixels to place.'); }
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const d = ctx.getImageData(0, 0, w, h).data;
  return { w, h, rgba: new Uint8Array(d.buffer, d.byteOffset, d.length), ...(icc ? { icc } : {}) };
}

// Imported smart objects whose sources are image files get their source pixels here (no undo step).
async function loadSources(e: Engine, sources: PendingSource[], warn: (m: string) => void) {
  for (const { id, bytes } of sources) {
    try {
      e.load_smart_source(id, (await decodeSource(bytes)).rgba);
    } catch {
      warn('smart object sources that could not be read were not imported');
    }
  }
}

// Writes straight RGBA8 (w x h) into pixel layer `id` of `e`.
function putRgba(e: Engine, id: number, w: number, h: number, rgba: Uint8Array) {
  tileLoop(w, h, (tx, ty) => {
    const buf = new Uint8Array(256 * 256 * 4);
    const cw = Math.min(256, w - tx * 256);
    for (let y = 0; y < Math.min(256, h - ty * 256); y++) {
      const s = ((ty * 256 + y) * w + tx * 256) * 4;
      buf.set(rgba.subarray(s, s + cw * 4), y * 256 * 4);
    }
    e.set_tile_rgba8(id, tx, ty, buf);
  });
}

// Document rect `b` (inside the canvas) read out of 256 px tiles of `bpp` bytes per pixel; a null tile reads as `fill`.
function gather(b: Box, bpp: number, tile: (tx: number, ty: number) => Uint8Array | null, fill = 0) {
  const [x, y, w, h] = b, out = new Uint8Array(w * h * bpp).fill(fill);
  for (let ty = y >> 8; ty <= (y + h - 1) >> 8; ty++) for (let tx = x >> 8; tx <= (x + w - 1) >> 8; tx++) {
    const t = tile(tx, ty);
    if (!t) continue;
    const x0 = Math.max(x, tx * 256), x1 = Math.min(x + w, tx * 256 + 256);
    for (let py = Math.max(y, ty * 256); py < Math.min(y + h, ty * 256 + 256); py++) {
      const s = ((py - ty * 256) * 256 + x0 - tx * 256) * bpp;
      out.set(t.subarray(s, s + (x1 - x0) * bpp), ((py - y) * w + x0 - x) * bpp);
    }
  }
  return out;
}

const unavailable = (name: string) => new Error(`The linked source is unavailable: ${name}. Relink the Smart Object to an existing file.`);

async function readLinked(link: SmartLink & { type: 'linked' }): Promise<Uint8Array> {
  const h = await getHandle(link.handle).catch(() => null);
  if (!h) throw unavailable(link.name);
  try { return new Uint8Array(await (await h.getFile()).arrayBuffer()); } catch { throw unavailable(link.name); }
}

// The placed file's bytes, unmodified: the embedded blob or the linked file.
async function sourceBytes(e: Engine, s: SmartInfo): Promise<Uint8Array | null> {
  if (s.link.type === 'linked') return readLinked(s.link);
  return s.source.blob === null ? null : e.tile_bytes(BigInt(s.source.blob));
}

async function writeHandle(h: FileSystemFileHandle, bytes: Uint8Array) {
  const w = await (h as unknown as { createWritable(): Promise<{ write(b: Uint8Array): Promise<void>; close(): Promise<void> }> }).createWritable();
  await w.write(bytes);
  await w.close();
}

const RASTER: Record<string, 'image/png' | 'image/jpeg' | 'image/webp'> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

function extOf(b: Uint8Array): string {
  if (isPsdBytes(b)) return b[5] === 2 ? 'psb' : 'psd';
  if (b[0] === 0x89 && b[1] === 0x50) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b[0] === 0x52 && b[8] === 0x57) return 'webp';
  return 'bin';
}

// The warp session source of a smart object: the mesh parameter box B (the placement's bounding box), the source
// drawn axis-aligned into B as the preview, and the current look as a mesh (the stored warp, else the transform).
function smartWarpStart(e: Engine, id: number, maxSide: number) {
  const s = smartOf(e, id).smart, [sw, sh] = s.source_size, t = s.transform;
  const at = (x: number, y: number): [number, number] => {
    const d = t[6] * x + t[7] * y + t[8];
    return [(t[0] * x + t[1] * y + t[2]) / d, (t[3] * x + t[4] * y + t[5]) / d];
  };
  const q = [at(0, 0), at(sw, 0), at(sw, sh), at(0, sh)];
  const x0 = Math.min(...q.map(p => p[0])), y0 = Math.min(...q.map(p => p[1]));
  const bounds: Box = [x0, y0, Math.max(...q.map(p => p[0])) - x0, Math.max(...q.map(p => p[1])) - y0];
  const snap = e.snapshot();
  let lifted;
  try {
    e.set_smart_placement(id, Float64Array.of(bounds[2] / sw, 0, x0, 0, bounds[3] / sh, y0, 0, 0, 1), '');
    const found = e.layer_bounds(id) as Box | null;
    if (!found) throw new Error('There are no pixels to warp.');
    lifted = liftPreview(e, id, Array.from(found) as Box, false, maxSide);
  } finally {
    e.restore(snap);
    e.drop_snapshot(snap);
  }
  const w = s.warp;
  const mesh = w
    ? { cols: w.cols, rows: w.rows, points: w.points, columnStops: w.column_stops, rowStops: w.row_stops }
    : { cols: 1, rows: 1, points: Array.from({ length: 16 }, (_, k) => at((k % 4) * sw / 3, Math.floor(k / 4) * sh / 3)), columnStops: [0, 1], rowStops: [0, 1] };
  return { bounds, ...lifted, mesh };
}

export { flatRaster, renderRgba, encodeRgba, applyTransform, collectPixelIds, decodeSource, displayRegion, displayTiers, shiftedRegion, docPatterns, encodeFlattened, exportAsset, ensurePatterns, extOf, findNode, gather, intersect, layerPng, layerTile, liftPreview, loadEngine, loadSources, nodeTiles, normLight, presetPatterns, propsLabel, putRgba, RASTER, readLinked, sameOp, smartOf, smartWarpStart, sourceBytes, tierLevel, tileLoop, tileThumb, topLevelAncestor, unavailable, uuid, visibleTopDown, WARP_LAYER_ONLY, writeHandle };
