import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync, RawImage } from './engine-pkg/photobaer_engine.js';

initSync({ module: readFileSync(new URL('./engine-pkg/photobaer_engine_bg.wasm', import.meta.url)) });

// A little-endian 2 x 1 LinearRaw DNG, red then blue at 16 bits, as one strip.
function linearDng(): Uint8Array {
  const px = [65535, 0, 0, 0, 0, 65535];
  const tags: [number, number, number[]][] = [
    [256, 4, [2]], [257, 4, [1]], [258, 3, [16, 16, 16]], [262, 3, [34892]], [273, 4, [8]], [277, 3, [3]], [278, 4, [1]], [279, 4, [12]], [50706, 1, [1, 4, 0, 0]],
  ];
  const ifd = 8 + 12, extra = ifd + 2 + tags.length * 12 + 4;
  const b = new DataView(new ArrayBuffer(extra + 6));
  [0x49, 0x49, 42, 0].forEach((v, i) => b.setUint8(i, v));
  b.setUint32(4, ifd, true);
  px.forEach((v, i) => b.setUint16(8 + i * 2, v, true));
  b.setUint16(ifd, tags.length, true);
  tags.forEach(([tag, type, vals], i) => {
    const e = ifd + 2 + i * 12, size = type === 3 ? 2 : type === 4 ? 4 : 1, at = vals.length * size > 4 ? extra : e + 8;
    b.setUint16(e, tag, true); b.setUint16(e + 2, type, true); b.setUint32(e + 4, vals.length, true);
    if (at === extra) b.setUint32(e + 8, extra, true);
    vals.forEach((v, k) => size === 2 ? b.setUint16(at + k * 2, v, true) : size === 4 ? b.setUint32(at + k * 4, v, true) : b.setUint8(at + k, v));
  });
  return new Uint8Array(b.buffer);
}

test('a camera raw decodes, previews and develops to a 16-bit document', () => {
  const r = new RawImage(linearDng());
  assert.deepEqual([r.width(), r.height()], [2, 1]);
  assert.deepEqual([...r.preview('{}', 2, 1)], [255, 0, 0, 255, 0, 0, 255, 255]);
  const e = r.develop(JSON.stringify({ exposure: -1 }));
  assert.deepEqual([e.width(), e.height(), e.depth()], [2, 1, 16]);
  e.free();
  r.free();
  assert.throws(() => new RawImage(new Uint8Array([1, 2, 3, 4])), /not a TIFF-based raw/);
});
