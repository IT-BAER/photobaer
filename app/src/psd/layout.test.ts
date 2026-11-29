import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writePsd, readPsd, type Psd } from 'ag-psd';
import { initSync } from '../engine-pkg/photobaer_engine.js';
import { importPsd, exportPsd } from '../psd.ts';

initSync({ module: readFileSync(new URL('../engine-pkg/photobaer_engine_bg.wasm', import.meta.url)) });

const open = (psd: Psd) => {
  const { engine } = importPsd(new Uint8Array(writePsd(psd, { generateThumbnail: false })));
  try {
    const out = exportPsd(engine).bytes;
    return { vec: JSON.parse(engine.vector_json()), back: readPsd(out, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true }) };
  } finally {
    engine.free();
  }
};

test('pixel aspect ratio (resource 1064) survives open -> save -> open', () => {
  const { vec, back } = open({ width: 8, height: 8, imageResources: { pixelAspectRatio: { aspect: 1.4587 } }, children: [] });
  assert.equal(vec.pixel_aspect, 1.4587);
  assert.equal(back.imageResources!.pixelAspectRatio!.aspect, 1.4587);
});

test('square pixels and out-of-range ratios open as square and save 1', () => {
  for (const aspect of [1, 0.01, 50]) {
    const { vec, back } = open({ width: 8, height: 8, imageResources: { pixelAspectRatio: { aspect } }, children: [] });
    assert.equal(vec.pixel_aspect, undefined, String(aspect));
    assert.equal(back.imageResources!.pixelAspectRatio!.aspect, 1);
  }
  assert.equal(open({ width: 8, height: 8, children: [] }).vec.pixel_aspect, undefined);
});
