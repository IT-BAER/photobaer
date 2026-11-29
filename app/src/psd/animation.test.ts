import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPsd } from 'ag-psd';
import { readVersionAndDescriptor } from 'ag-psd/dist/descriptor.js';
import { createReader } from 'ag-psd/dist/psdReader.js';
import { initSync, Engine } from '../engine-pkg/photobaer_engine.js';
import { importPsd, exportPsd } from '../psd.ts';
import { psdResources } from '../app/iccFiles.ts';
import { parseAnimation } from './animation.ts';
import type { Animation } from '../app/timeline.ts';

initSync({ module: readFileSync(new URL('../engine-pkg/photobaer_engine_bg.wasm', import.meta.url)) });

// Background (filled), A and B (a 4 x 4 square each) and a group holding B.
function doc() {
  const e = new Engine(16, 16, 8);
  e.fill(1, 'pixels', 200, 200, 200, 255);
  const square = new Uint8Array(256 * 256 * 4);
  for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) square.set([255, 0, 0, 255], (y * 256 + x) * 4);
  const a = e.add_layer('A', 1), b = e.add_layer('B', a);
  e.set_tile_rgba8(a, 0, 0, square);
  e.set_tile_rgba8(b, 0, 0, square);
  const g = e.add_group('G', b);
  e.move_node(b, g, 0);
  return { e, ids: { Background: 1, A: a, B: b, G: g } };
}

const L = (visible: boolean, opacity: number, dx = 0, dy = 0) => ({ visible, opacity, dx, dy });

// Three frames, frame 2 current; the current frame matches the document as built.
function anim(ids: Record<string, number>): Animation {
  const f = (delay: number, a: ReturnType<typeof L>, b: ReturnType<typeof L>, gv: boolean) => ({
    delay, layers: { [ids.Background]: L(true, 1), [ids.A]: a, [ids.B]: b, [ids.G]: L(gv, 1) },
  });
  return {
    frames: [f(0.1, L(false, 1, -3, 0), L(true, 0.25, 4, 1), true), f(0.29, L(true, 1), L(true, 1), true), f(2, L(true, 0.5, 2, 7), L(false, 0.75, -1, -2), false)],
    current: 1, loop: 3, boxes: {},
  };
}

// Frames keyed by layer name, for documents with different ids.
const byName = (a: Animation, ids: Record<string, number>) => a.frames.map(f => ({
  delay: f.delay, layers: Object.fromEntries(Object.entries(ids).map(([n, id]) => [n, f.layers[id]])),
}));
const namesOf = (e: Engine) => {
  const out: Record<string, number> = {};
  const walk = (ns: { id: number; name: string; children?: unknown[] }[]) => { for (const n of ns) { out[n.name] = n.id; if (n.children) walk(n.children as never); } };
  walk(JSON.parse(e.layers_json()));
  return out;
};

test('a three-frame animation round trips through PSD bytes', () => {
  const { e, ids } = doc();
  const a = anim(ids);
  const { bytes } = exportPsd(e, { animation: a });
  e.free();
  const r = importPsd(bytes);
  try {
    assert.ok(r.animation, 'the animation is read back');
    const back = namesOf(r.engine);
    assert.deepEqual([r.animation.current, r.animation.loop, r.animation.frames.length], [1, 3, 3]);
    assert.deepEqual(byName(r.animation, back), byName(a, ids));
    assert.deepEqual(r.warnings.filter(w => /anim/.test(w)), []);
  } finally {
    r.engine.free();
  }
});

test('the file carries Photoshop\'s animation resource and per-layer frame states', () => {
  const { e, ids } = doc();
  const { bytes } = exportPsd(e, { animation: anim(ids) });
  e.free();
  const psd = readPsd(bytes, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true });
  assert.deepEqual(psd.imageResources?.animations, {
    frames: [{ id: 1, delay: 0.1, dispose: 'auto' }, { id: 2, delay: 0.29, dispose: 'auto' }, { id: 3, delay: 2, dispose: 'auto' }],
    animations: [{ id: 0, frames: [1, 2, 3], repeats: 3, activeFrame: 1 }],
  });
  const b = psd.children![2].children![0];
  assert.equal(b.name, 'B');
  assert.deepEqual(b.animationFrames, [
    { frames: [1], enable: true, offset: { x: 4, y: 1 }, opacity: 0.25 },
    { frames: [2], enable: true, offset: { x: 0, y: 0 }, opacity: 1 },
    { frames: [3], enable: false, offset: { x: -1, y: -2 }, opacity: 0.75 },
  ]);
});

// The 'mani' / 'IRFR' sub-blocks of resource 4000: key and data.
function maniBlocks(bytes: Uint8Array) {
  const res = [...psdResources(bytes)].find(([id]) => id === 4000)!;
  const d = bytes.subarray(res[3], res[3] + res[4]), v = new DataView(d.buffer, d.byteOffset, d.byteLength), txt = (o: number) => String.fromCharCode(...d.subarray(o, o + 4));
  assert.deepEqual([txt(0), txt(4)], ['mani', 'IRFR']);
  const out: [string, Uint8Array][] = [];
  for (let o = 12; o < 12 + v.getUint32(8);) {
    const n = v.getUint32(o + 8);
    assert.equal(txt(o), '8BIM');
    out.push([txt(o + 4), d.subarray(o + 12, o + 12 + n)]);
    o += 12 + n;
  }
  return out;
}

test('the animation resource has the keys Photoshop writes: AFSt, frame set id 0 and an 8-byte Roll block', () => {
  const { e, ids } = doc();
  const { bytes } = exportPsd(e, { animation: anim(ids) });
  e.free();
  const blocks = maniBlocks(bytes);
  assert.deepEqual(blocks.map(b => b[0]), ['AnDs', 'Roll']);
  assert.deepEqual([...blocks[1][1]], [0, 0, 0, 0, 0, 0, 0, 0]);
  const d = blocks[0][1], desc = readVersionAndDescriptor(createReader(d.buffer as ArrayBuffer, d.byteOffset, d.byteLength));
  // Key order and set as in Photoshop-written files (tests/corpus/group.psd); FrDl and FrDs are Photoshop's optional frame keys.
  assert.deepEqual(Object.keys(desc), ['AFSt', 'FrIn', 'FSts']);
  assert.equal(desc.AFSt, 0);
  assert.deepEqual(Object.keys(desc.FSts[0]), ['FsID', 'AFrm', 'FsFr', 'LCnt']);
  assert.deepEqual([desc.FSts[0].FsID, desc.FSts[0].AFrm, desc.FSts[0].LCnt], [0, 1, 3]);
  assert.deepEqual(desc.FrIn.map((f: object) => Object.keys(f)), [['FrID', 'FrDl', 'FrDs'], ['FrID', 'FrDl', 'FrDs'], ['FrID', 'FrDl', 'FrDs']]);
  assert.deepEqual(desc.FrIn.map((f: { FrDl: number }) => f.FrDl), [10, 29, 200]);
});

test('offsets are stored relative to the current frame', () => {
  const { e, ids } = doc();
  const a = anim(ids);
  a.frames.forEach(f => { f.layers[ids.A] = { ...f.layers[ids.A], dx: f.layers[ids.A].dx + 10 }; });
  const r = importPsd(exportPsd(e, { animation: a }).bytes);
  e.free();
  try {
    const back = namesOf(r.engine);
    assert.deepEqual(r.animation!.frames.map(f => f.layers[back.A].dx), [-3, 0, 2]);
  } finally {
    r.engine.free();
  }
});

test('a PSD without animation data opens without an animation', () => {
  const { e } = doc();
  const r = importPsd(exportPsd(e).bytes);
  e.free();
  assert.equal(r.animation, null);
  assert.deepEqual(r.warnings.filter(w => /anim/.test(w)), []);
  r.engine.free();
});

test('a corrupt animation resource is ignored with a warning and the document opens', () => {
  const { e, ids } = doc();
  const bytes = exportPsd(e, { animation: anim(ids) }).bytes;
  e.free();
  const res = [...psdResources(bytes)].find(([id]) => id === 4000)!;
  assert.ok(res, 'resource 4000 is written');
  // Past 'mani', 'IRFR', the section length, '8BIM', 'AnDs' and its length: the descriptor itself.
  bytes.fill(0xff, res[3] + 24, res[3] + res[4]);
  const r = importPsd(bytes);
  try {
    assert.equal(r.animation, null);
    assert.ok(r.warnings.some(w => /frame animation/.test(w)), r.warnings.join('; '));
    assert.equal(Object.keys(namesOf(r.engine)).length, 4);
  } finally {
    r.engine.free();
  }
});

test('parseAnimation accepts a stored animation and rejects malformed ones', () => {
  const a = anim({ Background: 1, A: 2, B: 3, G: 4 });
  const json = JSON.parse(JSON.stringify(a));
  assert.deepEqual(parseAnimation(json), a);
  assert.equal(parseAnimation(null), null);
  assert.equal(parseAnimation({ ...json, frames: [] }), null);
  assert.equal(parseAnimation({ ...json, current: 5 }), null);
  assert.equal(parseAnimation({ ...json, loop: -1 }), null);
  assert.equal(parseAnimation({ ...json, frames: [{ delay: 'x', layers: {} }] }), null);
  assert.equal(parseAnimation({ ...json, frames: [{ delay: 0, layers: { 1: { visible: true, opacity: 2, dx: 0, dy: 0 } } }], current: 0 }), null);
});
