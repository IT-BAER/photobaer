import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { decodeExr, decodeExrParts } from './formats.ts';
import { floatToHalf } from './exr/common.ts';
import { attr, box, cat, chlist, comp, enc, exr, f32, i32, u64, type ExrPart as Part } from './formats.exr.fixtures.ts';

const near = (got: ArrayLike<number>, want: number[], tol: number, what: string) =>
  want.forEach((w, i) => assert.ok(Math.abs(got[i] - w) <= tol, `${what}[${i}]: ${got[i]} vs ${w}`));

// B44 stores halves in a monotonic order; a flat (B44A) 4x4 block is 3 bytes.
const flatB44 = (h: number) => { const t = h & 0x8000 ? ~h & 0xffff : h | 0x8000; return new Uint8Array([t >> 8, t & 255, 0xfc]); };

test('decodeExr reads B44 channels with pLinear set (stored as exp(v / 8))', async () => {
  const file = exr(0, [{
    attrs: [chlist([['B', 1, 1], ['G', 1, 0], ['R', 1, 1]]), comp(6), box(0, 0, 3, 3)],
    chunks: [cat(i32(0, 9), flatB44(floatToHalf(Math.exp(-1 / 8))), flatB44(floatToHalf(0.5)), flatB44(floatToHalf(Math.exp(2 / 8))))],
  }]);
  const img = await decodeExr(file);
  assert.equal(img.width, 4);
  for (let i = 0; i < 16; i++) near(img.data.subarray(i * 4, i * 4 + 4), [2, 0.5, -1, 1], 1e-2, `pixel ${i}`);
});

test('decodeExrParts opens every image part on the union of their data windows and skips parts without colour', async () => {
  const part = (name: string, chs: [string, number][], win: [number, number, number, number], chunks: Uint8Array[]): Part =>
    ({ attrs: [chlist(chs), comp(0), box(...win), attr('name', 'string', enc.encode(name)), attr('type', 'string', enc.encode('scanlineimage')), attr('chunkCount', 'int', i32(chunks.length))], chunks });
  const file = exr(0, [
    part('beauty', [['B', 2], ['G', 2], ['R', 2]], [0, 0, 1, 1], [cat(i32(0, 24), f32(0.1, 0.2, 0.3, 0.4, 0.5, 0.6)), cat(i32(1, 24), f32(1, 2, 3, 4, 5, 6))]),
    part('depth', [['Z', 2]], [0, 0, 1, 0], [cat(i32(0, 8), f32(9, 9))]),
    part('spec', [['A', 2], ['B', 2], ['G', 2], ['R', 2]], [1, 1, 2, 2], [cat(i32(1, 32), f32(1, 0.5, 0, 0, 0, 0.25, 0, 0)), cat(i32(2, 32), f32(1, 1, 0, 0, 0, 0, 0.75, 0))]),
  ]);
  const { width, height, parts } = await decodeExrParts(file);
  assert.deepEqual([width, height, parts.map(p => p.name)], [3, 3, ['beauty', 'spec']]);
  near(parts[0].data.subarray(0, 8), [0.5, 0.3, 0.1, 1, 0.6, 0.4, 0.2, 1], 1e-6, 'beauty row 0');
  near(parts[0].data.subarray(8, 12), [0, 0, 0, 0], 0, 'beauty outside its window');
  near(parts[1].data.subarray((1 * 3 + 1) * 4, (1 * 3 + 3) * 4), [0, 0, 0, 1, 0, 0.25, 0, 0.5], 1e-6, 'spec row 1');
  assert.deepEqual((await decodeExr(file)).data, parts[0].data);
});

test('decodeExr flattens deep scanline samples front to back by Z', async () => {
  // Pixel 0: a half-transparent blue sample at Z 5 stored before a half-transparent red one at Z 1; pixel 1: no samples.
  const samples = cat(f32(0.5, 0.5), f32(0.5, 0), f32(0, 0), f32(0, 0.5), f32(5, 1));
  const file = exr(0x800, [{
    attrs: [chlist([['A', 2], ['B', 2], ['G', 2], ['R', 2], ['Z', 2]]), comp(0), box(0, 0, 1, 0), attr('type', 'string', enc.encode('deepscanline'))],
    chunks: [cat(i32(0), u64(8, samples.length, samples.length), i32(2, 2), samples)],
  }]);
  const img = await decodeExr(file);
  near(img.data, [0.5 / 0.75, 0, 0.25 / 0.75, 0.75, 0, 0, 0, 0], 1e-6, 'flattened');
});

// ZIP data: bytes split into even/odd halves, stored as differences, deflated.
function zip(b: Uint8Array) {
  const t = new Uint8Array(b.length), half = (b.length + 1) >> 1;
  for (let i = 0; i < b.length; i++) t[i & 1 ? half + (i >> 1) : i >> 1] = b[i];
  for (let i = t.length - 1; i > 0; i--) t[i] = (t[i] - t[i - 1] + 128) & 255;
  return new Uint8Array(deflateSync(t));
}

test('decodeExr flattens ZIP-compressed deep tiles; without an A channel the front sample is opaque', async () => {
  // 8 x 2 image in 8 x 1 tiles; every pixel has one grey sample at Z 2, pixel 3 of row 1 also a red one in front at Z 1.
  const tile = (ty: number) => {
    const extra = ty === 1 ? 1 : 0, n = 8 + extra;
    const cum = Array.from({ length: 8 }, (_, x) => x + 1 + (x >= 3 ? extra : 0));
    const ch = (front: number, grey: number) => Array.from({ length: n }, (_, s) => extra && s === 4 ? front : grey);
    const raw = cat(f32(...ch(0, 0.25)), f32(...ch(0, 0.25)), f32(...ch(1, 0.25)), f32(...ch(1, 2)));
    const table = zip(i32(...cum)), samples = zip(raw);
    assert.ok(table.length < 32 && samples.length < raw.length, 'the ZIP path is exercised');
    return cat(i32(0, ty, 0, 0), u64(table.length, samples.length, raw.length), table, samples);
  };
  const file = exr(0x800 | 0x200, [{
    attrs: [chlist([['B', 2], ['G', 2], ['R', 2], ['Z', 2]]), comp(3), box(0, 0, 7, 1), attr('tiles', 'tiledesc', cat(i32(8, 1), new Uint8Array([0]))), attr('type', 'string', enc.encode('deeptile'))],
    chunks: [tile(0), tile(1)],
  }]);
  const img = await decodeExr(file);
  near(img.data.subarray(0, 4), [0.25, 0.25, 0.25, 1], 1e-6, 'grey');
  near(img.data.subarray((8 + 3) * 4, (8 + 4) * 4), [1, 0, 0, 1], 1e-6, 'red in front');
  near(img.data.subarray((8 + 4) * 4, (8 + 5) * 4), [0.25, 0.25, 0.25, 1], 1e-6, 'grey after it');
});
