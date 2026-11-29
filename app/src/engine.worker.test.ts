import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync, Engine } from './engine-pkg/photobaer_engine.js';
import { exportPsd } from './psd.ts';
import { concat, crc, embedIcc, psdWithIcc } from './app/iccFiles.ts';
import { Autosave } from './autosave.ts';
import { tileIds } from './project.ts';
import { cutValue, emptyInfo, normInfo } from './app/fileInfo.ts';
import { loadEngine } from './worker/helpers.ts';
import { inkGray } from './app/channels.ts';
import { FakeDir, fs } from './fake-opfs.ts';
import { engineMesh, identityMesh } from './transform/warp.ts';
import { croppedSize } from './crop/geometry.ts';
import { decodeExr, encodeHdr, toLinear } from './formats.ts';
import { ADJUSTMENT_KINDS, DESTRUCTIVE_KINDS, DESTRUCTIVE_LABEL, MENU_EN, defaultAdjustment, defaultDestructive } from './adjustments.ts';
import { defaultBlending, defaultEffect, emptyStyle, type LayerStyle } from './layerStyle.ts';
import type { LayerNode } from './worker/types.ts';

// Runs the real worker module in Node: WASM loaded up front, worker globals and OPFS faked.
initSync({ module: readFileSync(new URL('./engine-pkg/photobaer_engine_bg.wasm', import.meta.url)) });
const root = new FakeDir();
Object.defineProperty(navigator, 'storage', { value: { getDirectory: async () => root } });
Object.defineProperty(navigator, 'locks', { value: { request: (_n: string, _o: unknown, cb: (l: object) => unknown) => cb({}) } });
const replies = new Map<number, (m: { result?: unknown; error?: string }) => void>();
const events: unknown[] = [];
const g = globalThis as unknown as { postMessage(m: { id?: number; result?: unknown; error?: string }): void; onmessage: ((e: { data: unknown }) => void) | null };
g.onmessage = null;
g.postMessage = m => { if (m.id !== undefined) replies.get(m.id)?.(m); else events.push(m); };
await import('./engine.worker.ts');

let nextId = 0;
function call(op: string, ...args: unknown[]) {
  const id = ++nextId;
  const p = new Promise<{ result?: unknown; error?: string }>(r => replies.set(id, r));
  g.onmessage!({ data: { id, op, args } });
  return p;
}
// A call stamped with the document id the UI saw when it issued the call.
function callAt(doc: number, op: string, ...args: unknown[]) {
  const id = ++nextId;
  const p = new Promise<{ result?: unknown; error?: string }>(r => replies.set(id, r));
  g.onmessage!({ data: { id, op, args, doc } });
  return p;
}
const settle = () => new Promise(r => setTimeout(r, 200));

// The active document as the next start restores it from the autosave.
async function restored() {
  await new Promise(r => setTimeout(r, 1300));
  const s = (await (await Autosave.fromRoot(root as unknown as FileSystemDirectoryHandle)).load())!;
  const d = s.docs.find(x => x.key === s.active)!;
  const tiles = new Map<number, Uint8Array>();
  for (const id of tileIds(d.manifest)) tiles.set(id, await d.tile(id));
  return { manifest: JSON.parse(d.manifest), tiles, e: loadEngine(d.manifest, id => tiles.get(id)!) };
}

test('a new transparent document has one pixel layer named Layer 1 and no Background', async () => {
  await call('init');
  const r = await call('newDoc', 64, 64, 8, null);
  const doc = r.result as { layers: { id: number; name: string; kind: string }[] };
  const range = { source: [0, 0, 255, 255], destination: [0, 0, 255, 255] };
  const blending = {
    blend_if: { gray: range, red: range, green: range, blue: range }, channels: [true, true, true], knockout: 'none',
    blend_interior: false, blend_clipped: true, transparency_shapes: true, layer_mask_hides_effects: false, vector_mask_hides_effects: false,
  };
  assert.deepEqual(doc.layers, [{ id: 1, name: 'Layer 1', kind: 'pixel', visible: true, opacity: 1, fill: 1, blend: 'normal', clipping: false, locks: { transparency: false, pixels: false, position: false }, mask: null, style: null, blending, vector_mask: null }]);
});

test('addLayer picks the next free default name and reports the created id', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const a = await call('addLayer', 0);
  assert.equal((a.result as { created: number }).created, 2);
  assert.equal((a.result as { layers: { name: string }[] }).layers.at(-1)!.name, 'Layer 2');
  const b = await call('addLayer', 0);
  assert.equal((b.result as { layers: { name: string }[] }).layers.at(-1)!.name, 'Layer 3');
});

test('undo removes the new layer and updates labels', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const a = await call('addLayer', 0);
  assert.equal((a.result as { undoLabel: string }).undoLabel, 'New Layer');
  const u = await call('undo');
  assert.equal((u.result as { layers: unknown[] }).layers.length, 1);
  assert.equal((u.result as { undoLabel: string | null; redoLabel: string | null }).undoLabel, null);
  assert.equal((u.result as { redoLabel: string | null }).redoLabel, 'New Layer');
});

test('setProps single-key labels and updates the tree', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const blended = await call('setProps', 1, { blend: 'multiply' });
  assert.equal((blended.result as { undoLabel: string }).undoLabel, 'Blend Mode');
  assert.equal((blended.result as { layers: { blend: string }[] }).layers[0].blend, 'multiply');
  const hidden = await call('setProps', 1, { visible: false });
  assert.equal((hidden.result as { undoLabel: string }).undoLabel, 'Hide Layer');
  assert.equal((hidden.result as { layers: { visible: boolean }[] }).layers[0].visible, false);
  const shown = await call('setProps', 1, { visible: true });
  assert.equal((shown.result as { undoLabel: string }).undoLabel, 'Show Layer');
});

test('groupNodes and ungroup round trip keeps order', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const l = await call('addLayer', 0);
  const id = (l.result as { created: number }).created;
  const g = await call('groupNodes', [1, id]);
  const gr = g.result as { created: number; layers: { id: number; kind: string; children: { id: number }[] }[] };
  assert.equal(gr.layers.length, 1);
  assert.equal(gr.layers[0].kind, 'group');
  assert.deepEqual(gr.layers[0].children.map(c => c.id), [1, id]);
  const u = await call('ungroup', gr.created);
  const ur = u.result as { layers: { id: number }[] };
  assert.deepEqual(ur.layers.map(n => n.id), [1, id]);
});

test('deleteNode on the only root node errors without a history step', async () => {
  await call('init');
  const n = await call('newDoc', 64, 64, 8, null);
  const before = n.result as { version: number; undoLabel: string | null };
  const r = await call('deleteNode', 1);
  assert.ok(r.error);
  const after = await call('undo');
  assert.equal((after.result as { undoLabel: string | null }).undoLabel, before.undoLabel);
  const info = (await call('addLayer', 0)).result as { version: number; undoLabel: string };
  assert.equal(info.version, before.version + 1);
  assert.equal(info.undoLabel, 'New Layer');
});

test('command fill on a group errors with no history step', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const g = await call('addGroup', 0);
  const id = (g.result as { created: number }).created;
  const before = g.result as { version: number };
  const r = await call('command', 'fill', id, 'pixels', [255, 0, 0, 255]);
  assert.ok(r.error);
  const after = await call('setProps', id, { name: 'x' });
  assert.equal((after.result as { version: number }).version, before.version + 1);
});

test('addMask then invert with target mask flips default', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('addMask', 1, true);
  const before = (await call('setProps', 1, { name: 'Background' })).result as { layers: { mask: { default: number } }[] };
  const inverted = await call('command', 'invert', 1, 'mask');
  const after = (inverted.result as { layers: { mask: { default: number } }[] });
  assert.notEqual(after.layers[0].mask.default, before.layers[0].mask.default);
});

test('newFillLayer masks to the selection, drops it, and undoes under the menu label', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('select', { kind: 'rect', x: 2, y: 2, w: 10, h: 10 }, 'new', false, 0, 'Rectangular Marquee');
  const solid = { type: 'solid', color: [10, 20, 30] };
  const r = await call('newFillLayer', 1, solid, 'Color Fill', 'Solid Color');
  const info = r.result as { created: number; undoLabel: string; selection: unknown; layers: { id: number; kind: string; mask: { default: number } | null }[] };
  assert.equal(info.undoLabel, 'Solid Color');
  assert.equal(info.selection, null, 'the selection is dropped');
  const node = info.layers.find(l => l.id === info.created)!;
  assert.equal(node.kind, 'fill');
  assert.ok(node.mask, 'the new fill layer is masked to the selection');
  assert.equal(node.mask!.default, 0, 'outside the selection is not revealed');
});

test('setFillContent edits every selected fill layer as one undo step', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const original = { type: 'solid', color: [1, 2, 3] };
  const a = await call('newFillLayer', 1, original, 'Color Fill', 'Solid Color');
  const idA = (a.result as { created: number }).created;
  const b = await call('newFillLayer', idA, original, 'Color Fill', 'Solid Color');
  const idB = (b.result as { created: number }).created;
  const edited = await call('setFillContent', [idA, idB], { type: 'solid', color: [9, 8, 7] });
  const info = edited.result as { undoLabel: string; layers: { id: number; content?: { color: number[] } }[] };
  assert.equal(info.undoLabel, 'Layer Content Options');
  assert.deepEqual(info.layers.find(l => l.id === idA)!.content, { type: 'solid', color: [9, 8, 7] });
  assert.deepEqual(info.layers.find(l => l.id === idB)!.content, { type: 'solid', color: [9, 8, 7] });
  const u = await call('undo');
  const afterUndo = u.result as { layers: { id: number; content?: { color: number[] } }[] };
  assert.deepEqual(afterUndo.layers.find(l => l.id === idA)!.content, original, 'one undo step restores both layers');
  assert.deepEqual(afterUndo.layers.find(l => l.id === idB)!.content, original);
});

// M3.md section 3 / B5: adjustment layers, destructive apply and B5-5 undo labels.
const invertAdj = { kind: 'invert', params: {} };

test('newAdjustmentLayer names and undoes under the kind\'s plain menu label', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  const r = await call('newAdjustmentLayer', 1, invertAdj, 'Invert');
  const info = r.result as { created: number; undoLabel: string; layers: { id: number; name: string; kind: string; adjustment?: unknown }[] };
  assert.equal(info.undoLabel, 'Invert');
  const node = info.layers.find(l => l.id === info.created)!;
  assert.equal(node.kind, 'adjustment');
  assert.equal(node.name, 'Invert');
  assert.deepEqual(node.adjustment, invertAdj);
});

test('newAdjustmentLayer then a Properties edit are two undo steps with the create/edit label split (B5-5)', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  const hueSat = { kind: 'hue_saturation', params: { master: { hue: 0, saturation: 0, lightness: 0 }, ranges: Array.from({ length: 6 }, () => ({ bands: [0, 0, 0, 0], hue: 0, saturation: 0, lightness: 0 })), colorize: false, colorize_values: { hue: 0, saturation: 25, lightness: 0 } } };
  const created = await call('newAdjustmentLayer', 1, hueSat, 'Hue/Saturation');
  const id = (created.result as { created: number }).created;
  const edited = { ...hueSat, params: { ...hueSat.params, master: { hue: 10, saturation: 0, lightness: 0 } } };
  const e = await call('setAdjustment', id, edited, 'Hue / Saturation');
  const info = e.result as { undoLabel: string; history: { labels: string[] } };
  assert.equal(info.undoLabel, 'Hue / Saturation');
  assert.deepEqual(info.history.labels, ['Hue/Saturation', 'Hue / Saturation']);
});

test('setAdjustment validates each kind\'s ranges, naming the out-of-range field', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  const layer = (await call('newAdjustmentLayer', 1, invertAdj, 'Invert')).result as { created: number };
  const id = layer.created;
  const cases: [string, Record<string, unknown>, string][] = [
    ['brightness_contrast', { brightness: 200, contrast: 0, legacy: false }, 'brightness'],
    ['levels', { composite: { input_black: 0, input_white: 255, gamma: 10, output_black: 0, output_white: 255 }, red: null, green: null, blue: null }, 'gamma'],
    ['curves', { mode: 'point', composite: [], red: null, green: null, blue: null }, 'curves.composite'],
    ['exposure', { exposure: 100, offset: 0, gamma: 1 }, 'exposure'],
    ['vibrance', { vibrance: 200, saturation: 0 }, 'vibrance'],
    ['color_balance', { shadows: [200, 0, 0], midtones: [0, 0, 0], highlights: [0, 0, 0], preserve_luminosity: true }, 'shadows'],
    ['black_white', { reds: 1000, yellows: 60, greens: 40, cyans: 60, blues: 20, magentas: 80, tint: false, tint_color: [206, 185, 155] }, 'reds'],
    ['photo_filter', { color: [236, 138, 0], density: 200, preserve_luminosity: true }, 'density'],
    ['channel_mixer', { red: [1000, 0, 0, 0], green: [0, 100, 0, 0], blue: [0, 0, 100, 0], gray: [40, 40, 20, 0], monochrome: false }, 'red'],
    ['posterize', { levels: 1 }, 'levels'],
    ['threshold', { level: 0 }, 'level'],
    ['selective_color', { mode: 'relative', reds: [200, 0, 0, 0], yellows: [0, 0, 0, 0], greens: [0, 0, 0, 0], cyans: [0, 0, 0, 0], blues: [0, 0, 0, 0], magentas: [0, 0, 0, 0], whites: [0, 0, 0, 0], neutrals: [0, 0, 0, 0], blacks: [0, 0, 0, 0] }, 'reds'],
  ];
  for (const [kind, params, field] of cases) {
    const r = await call('setAdjustment', id, { kind, params }, 'Adjustment');
    assert.ok(r.error?.includes(field), `${kind}: expected an error naming ${field}, got ${r.error}`);
  }
  // hue_saturation needs its full [6] ranges tuple to deserialize; validated separately.
  const badHue = { kind: 'hue_saturation', params: { master: { hue: 999, saturation: 0, lightness: 0 }, ranges: Array.from({ length: 6 }, () => ({ bands: [0, 0, 0, 0], hue: 0, saturation: 0, lightness: 0 })), colorize: false, colorize_values: { hue: 0, saturation: 25, lightness: 0 } } };
  const rh = await call('setAdjustment', id, badHue, 'Adjustment');
  assert.ok(rh.error?.includes('master.hue'), `expected an error naming master.hue, got ${rh.error}`);
  // invert, gradient_map and color_lookup have no rejectable numeric range (gap b5-a: gradient
  // stops are clamped by compile, not rejected; color lookup's bound is its LUT-size check).
  const gradientMap = { kind: 'gradient_map', params: { gradient: { method: 'classic', color_stops: [{ position: 2, color: [0, 0, 0], midpoint: 0.5 }, { position: 1, color: [255, 255, 255], midpoint: 0.5 }], opacity_stops: [{ position: 0, opacity: 1, midpoint: 0.5 }, { position: 1, opacity: 1, midpoint: 0.5 }] }, reverse: false, dither: false } };
  assert.equal((await call('setAdjustment', id, gradientMap, 'Adjustment')).error, undefined);
});

test('adjust applies destructively, mixes by selection coverage, and a preview cancel restores the tiles', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, [200, 200, 200, 255]);
  await call('fillEx', 1, 'selection', { source: 'solid', rgba: [128, 128, 128, 255], mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  const r = await call('adjust', 1, invertAdj, 'Invert');
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'Invert');
  assert.deepEqual(await px(3, 3), [127, 127, 127, 255], '200 and its invert 55 average to the midpoint at ~50% coverage');

  const u = await call('undo');
  assert.equal((u.result as { undoLabel: string }).undoLabel, 'Fill', 'one undo pops just the destructive Invert step');
  await call('adjust', 1, invertAdj, 'Invert', true);
  assert.deepEqual(await px(3, 3), [127, 127, 127, 255], 'the preview shows the same result live');
  const cancelled = await call('previewEnd', false);
  assert.equal((cancelled.result as { undoLabel: string | null }).undoLabel, 'Fill', 'the preview session drops, leaving the last committed step');
  assert.deepEqual(await px(3, 3), [200, 200, 200, 255], 'cancel restores the untouched tile');
});

test('each destructive-only command is one undo step under its menu label', async () => {
  await call('init');
  const doc = (await call('newDoc', 8, 8, 8, [200, 100, 50, 255])).result as { history: { labels: string[] } };
  let steps = doc.history.labels.length;
  for (const kind of DESTRUCTIVE_KINDS) {
    const r = await call('adjust', 1, defaultDestructive(kind), DESTRUCTIVE_LABEL[kind]);
    assert.equal(r.error, undefined, `${kind}: ${r.error}`);
    const info = r.result as { undoLabel: string; history: { labels: string[] } };
    assert.equal(info.undoLabel, DESTRUCTIVE_LABEL[kind]);
    assert.equal(info.history.labels.length, ++steps, `${kind} adds exactly one step`);
  }
  // A dialog kind previews live and commits once.
  const sh = defaultDestructive('shadows_highlights');
  await call('adjust', 1, sh, 'Shadows/Highlights', true);
  await call('adjust', 1, sh, 'Shadows/Highlights', true);
  const done = (await call('previewEnd', true)).result as { undoLabel: string; history: { labels: string[] } };
  assert.equal(done.undoLabel, 'Shadows/Highlights');
  assert.equal(done.history.labels.length, steps + 1);
  const bad = await call('adjust', 1, { kind: 'match_color', params: { luminance: 500, color_intensity: 100, fade: 0, neutralize: false } }, 'Match Color');
  assert.ok(bad.error?.includes('luminance'), `expected an error naming luminance, got ${bad.error}`);
});

test('every kind\'s default params create an adjustment layer under its menu label', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  for (const kind of ADJUSTMENT_KINDS) {
    const r = await call('newAdjustmentLayer', 1, defaultAdjustment(kind), MENU_EN[kind]);
    assert.equal(r.error, undefined, `${kind}: ${r.error}`);
    const info = r.result as { created: number; layers: { id: number; name: string; adjustment?: { kind: string } }[] };
    const node = info.layers.find(l => l.id === info.created)!;
    assert.equal(node.name, MENU_EN[kind]);
    assert.equal(node.adjustment?.kind, kind);
  }
});

test('setAdjustment live preview reruns land as one undo step on commit', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  const id = ((await call('newAdjustmentLayer', 1, defaultAdjustment('posterize'), 'Posterize')).result as { created: number }).created;
  for (const levels of [5, 6, 7]) await call('setAdjustment', id, { kind: 'posterize', params: { levels } }, 'Posterize', true);
  const r = await call('previewEnd', true);
  const info = r.result as { history: { labels: string[] }; layers: { id: number; adjustment?: { params: { levels: number } } }[] };
  assert.deepEqual(info.history.labels, ['Posterize', 'Posterize']);
  assert.equal(info.layers.find(l => l.id === id)!.adjustment!.params.levels, 7);
});

test('panel reads during a live adjustment preview keep the session open for the commit', async () => {
  await call('init');
  const key = ((await call('newDoc', 8, 8, 8, null)).result as { key: string }).key;
  const id = ((await call('newAdjustmentLayer', 1, defaultAdjustment('posterize'), 'Posterize')).result as { created: number }).created;
  await call('setAdjustment', id, { kind: 'posterize', params: { levels: 5 } }, 'Posterize', true);
  for (const [op, ...args] of [['layerThumbs', [id], 26], ['navigatorThumb', 64], ['histogram', 0], ['documentHistogram', key, null], ['documentSample', key, 1, 1, 1, null], ['channelMask', 0, 0]] as [string, ...unknown[]][]) {
    await call(op, ...args);
  }
  const info = (await call('previewEnd', true)).result as { history: { labels: string[] }; layers: { id: number; adjustment?: { params: { levels: number } } }[] };
  assert.deepEqual(info.history.labels, ['Posterize', 'Posterize']);
  assert.equal(info.layers.find(l => l.id === id)!.adjustment!.params.levels, 5);
});

test('layer comps: new, apply, options and delete are undo steps with their labels', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const n = await call('captureLayerComp');
  const info = n.result as { created: number; undoLabel: string; layerComps: { id: number; name: string; layerCount: number }[] };
  assert.equal(info.undoLabel, 'New Layer Comp');
  assert.deepEqual(info.layerComps, [{ id: info.created, name: 'Layer Comp 1', layerCount: 1 }]);
  const second = await call('captureLayerComp');
  assert.equal((second.result as { layerComps: { name: string }[] }).layerComps[1].name, 'Layer Comp 2');
  await call('setProps', 1, { visible: false });
  const applied = await call('applyLayerComp', info.created);
  const a = applied.result as { undoLabel: string; layers: { id: number; visible: boolean }[] };
  assert.equal(a.undoLabel, 'Apply Layer Comp');
  assert.equal(a.layers[0].visible, true, 'the comp restores visibility');
  const renamed = await call('updateLayerComp', info.created, { name: 'Hero' });
  assert.equal((renamed.result as { undoLabel: string }).undoLabel, 'Layer Comp Options');
  const deleted = await call('deleteLayerComp', info.created);
  const d = deleted.result as { undoLabel: string; layerComps: { name: string }[] };
  assert.equal(d.undoLabel, 'Delete Layer Comp');
  assert.deepEqual(d.layerComps.map(c => c.name), ['Layer Comp 2']);
  assert.ok((await call('applyLayerComp', info.created)).error, 'a deleted comp refuses');
  const u = await call('undo');
  assert.deepEqual((u.result as { layerComps: { name: string }[] }).layerComps.map(c => c.name), ['Hero', 'Layer Comp 2']);
});

test('moveNode moves a layer into a group', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const l = await call('addLayer', 0);
  const id = (l.result as { created: number }).created;
  const g = await call('addGroup', 0);
  const gid = (g.result as { created: number }).created;
  const m = await call('moveNode', id, gid, 0);
  const r = m.result as { layers: { id: number; children?: { id: number }[] }[] };
  const group = r.layers.find(n => n.id === gid)!;
  assert.deepEqual(group.children!.map(c => c.id), [id]);
});

type ArrDoc = { layers: { id: number; locks: { transparency: boolean; pixels: boolean; position: boolean }; children?: ArrDoc['layers'] }[]; undoLabel: string | null };
async function fourLayers() {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const ids = [1];
  for (let i = 0; i < 3; i++) ids.push(((await call('addLayer', ids[i])).result as { created: number }).created);
  return ids; // A,B,C,D bottom to top
}

test('arrangeNodes moves one layer and one history step per command', async () => {
  const [a, b, c, d] = await fourLayers();
  const r = (await call('arrangeNodes', [b], 'forward')).result as ArrDoc;
  assert.deepEqual(r.layers.map(n => n.id), [a, c, b, d]);
  assert.equal(r.undoLabel, 'Bring Forward');
  assert.deepEqual(((await call('undo')).result as ArrDoc).layers.map(n => n.id), [a, b, c, d]);
  assert.deepEqual(((await call('arrangeNodes', [d], 'back')).result as ArrDoc).layers.map(n => n.id), [d, a, b, c]);
  assert.deepEqual(((await call('undo')).result as ArrDoc).layers.map(n => n.id), [a, b, c, d]);
});

test('arrangeNodes at the bounds is a no-op without a history step', async () => {
  const [a, , , d] = await fourLayers();
  for (const [id, mode] of [[d, 'front'], [d, 'forward'], [a, 'back'], [a, 'backward']] as const) {
    const r = (await call('arrangeNodes', [id], mode)).result as ArrDoc;
    assert.equal(r.undoLabel, 'New Layer');
  }
});

test('arrangeNodes moves a selection as a block keeping its order', async () => {
  const [a, b, c, d] = await fourLayers();
  assert.deepEqual(((await call('arrangeNodes', [b, a], 'front')).result as ArrDoc).layers.map(n => n.id), [c, d, a, b]);
  assert.deepEqual(((await call('arrangeNodes', [a, b], 'back')).result as ArrDoc).layers.map(n => n.id), [a, b, c, d]);
  assert.deepEqual(((await call('arrangeNodes', [a, c], 'forward')).result as ArrDoc).layers.map(n => n.id), [b, a, d, c]);
});

const bounds = async (id: number) => (await call('movingBounds', id)).result as number[];
async function alignDoc() {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 255, 255, 255]);
  const a = await rectLayer(1, 4, 4, 10, 10, [255, 0, 0, 255]);
  const b = await rectLayer(a, 20, 10, 6, 20, [0, 255, 0, 255]);
  const c = await rectLayer(b, 40, 30, 8, 4, [0, 0, 255, 255]);
  return [a, b, c];
}
const origins = async (ids: number[]) => Promise.all(ids.map(async id => (await bounds(id)).slice(0, 2)));

test('alignLayers aligns each edge and center to the union of the layers', async () => {
  const ids = await alignDoc();
  const want: Record<string, number[][]> = {
    'align-top': [[4, 4], [20, 4], [40, 4]], 'align-bottom': [[4, 24], [20, 14], [40, 30]], 'align-vcenter': [[4, 14], [20, 9], [40, 17]],
    'align-left': [[4, 4], [4, 10], [4, 30]], 'align-right': [[38, 4], [42, 10], [40, 30]], 'align-hcenter': [[21, 4], [23, 10], [22, 30]],
  };
  for (const [mode, expected] of Object.entries(want)) {
    await call('alignLayers', ids, mode);
    assert.deepEqual(await origins(ids), expected, mode);
    await call('undo');
  }
});

test('alignLayers is one undo step and a no-op makes none', async () => {
  const ids = await alignDoc();
  const r = (await call('alignLayers', ids, 'align-left')).result as ArrDoc;
  assert.equal(r.undoLabel, 'Align Left Edges');
  assert.deepEqual(await origins(ids), [[4, 4], [4, 10], [4, 30]]);
  const again = (await call('alignLayers', ids, 'align-left')).result as ArrDoc;
  assert.equal(again.undoLabel, 'Align Left Edges');
  const u = (await call('undo')).result as ArrDoc;
  assert.notEqual(u.undoLabel, 'Align Left Edges', 'the repeat moved nothing and added no step');
  assert.deepEqual(await origins(ids), [[4, 4], [20, 10], [40, 30]], 'one undo restores every layer');
});

test('alignLayers aligns to the selection, and a single layer to the canvas', async () => {
  const [a, b, c] = await alignDoc();
  await call('select', { kind: 'rect', x: 10, y: 5, w: 30, h: 30 }, 'new', false, 0, 'Rectangular Marquee');
  await call('alignLayers', [a, b, c], 'align-left');
  assert.deepEqual(await origins([a, b, c]), [[10, 4], [10, 10], [10, 30]]);
  await call('selectCommand', 'deselect');
  await call('alignLayers', [a], 'align-hcenter');
  await call('alignLayers', [a], 'align-bottom');
  assert.deepEqual(await bounds(a), [27, 54, 10, 10]);
});

test('alignLayers moves a group subtree and skips position-locked layers', async () => {
  const [a, b, c] = await alignDoc();
  const g = ((await call('groupNodes', [b])).result as { created: number }).created;
  await call('setLocks', [c], { transparency: false, pixels: false, position: true });
  await call('alignLayers', [a, g, c], 'align-right');
  assert.deepEqual(await origins([a, b, c]), [[16, 4], [20, 10], [40, 30]], 'the group is bounded by its child; the locked layer stays and is not a target');
});

test('distributeLayers spaces the middle layers evenly and keeps the outer two', async () => {
  const [a, b, c] = await alignDoc();
  const want: Record<string, number[][]> = {
    'distribute-left': [[4, 4], [22, 10], [40, 30]], 'distribute-top': [[4, 4], [20, 17], [40, 30]], 'distribute-bottom': [[4, 4], [20, 4], [40, 30]],
    'distribute-right': [[4, 4], [25, 10], [40, 30]], 'distribute-hcenter': [[4, 4], [24, 10], [40, 30]],
  };
  for (const [mode, expected] of Object.entries(want)) {
    const r = (await call('alignLayers', [c, a, b], mode)).result as ArrDoc;
    assert.equal(r.undoLabel?.startsWith('Distribute'), true, mode);
    assert.deepEqual(await origins([a, b, c]), expected, mode);
    await call('undo');
  }
  const before = (await call('alignLayers', [a], 'align-left')).result as ArrDoc;
  assert.equal(((await call('alignLayers', [a, b], 'distribute-left')).result as ArrDoc).undoLabel, before.undoLabel, 'fewer than three layers is a no-op');
});

test('setLocks locks every listed layer in one history step', async () => {
  const [, b, c, d] = await fourLayers();
  const all = { transparency: true, pixels: true, position: true };
  const r = (await call('setLocks', [b, c, d], all)).result as ArrDoc;
  assert.deepEqual(r.layers.filter(n => n.id !== 1).map(n => n.locks), [all, all, all]);
  assert.equal(r.undoLabel, 'Lock All Layers in Group');
  const u = (await call('undo')).result as ArrDoc;
  assert.ok(u.layers.every(n => !n.locks.pixels && !n.locks.position && !n.locks.transparency));
});

type MergeNode = { id: number; name: string; kind: string; visible: boolean; blend: string; opacity: number; children?: MergeNode[] };
type MergeDoc = { layers: MergeNode[]; undoLabel: string | null };
const composite = async () => new Uint8Array(((await call('copy', 1, true, false)).result as { clip: { data: ArrayBuffer } }).clip.data);
const maxDiff = (a: Uint8Array, b: Uint8Array) => { assert.equal(a.length, b.length); return a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0); };
async function rectLayer(above: number, x: number, y: number, w: number, h: number, rgba: number[]) {
  const id = ((await call('addLayer', above)).result as { created: number }).created;
  await call('select', { kind: 'rect', x, y, w, h }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', id, 'pixels', rgba);
  await call('selectCommand', 'deselect');
  return id;
}
test('setLocks takes the Lock Layers label', async () => {
  const [, b, c] = await fourLayers();
  const r = (await call('setLocks', [b, c], { transparency: true, pixels: false, position: true }, 'Lock Layers')).result as ArrDoc;
  assert.equal(r.undoLabel, 'Lock Layers');
  assert.deepEqual(r.layers.filter(n => n.id === b || n.id === c).map(n => n.locks.position), [true, true]);
});

test('setVisibility hides and shows every listed layer in one history step', async () => {
  const [a, b, c] = await fourLayers();
  type VisDoc = { layers: { id: number; visible: boolean }[]; undoLabel: string | null };
  const hidden = (await call('setVisibility', [b, c], false)).result as VisDoc;
  assert.equal(hidden.undoLabel, 'Hide Layers');
  assert.deepEqual(hidden.layers.filter(n => !n.visible).map(n => n.id), [b, c]);
  const shown = (await call('setVisibility', [b, c], true)).result as VisDoc;
  assert.equal(shown.undoLabel, 'Show Layers');
  assert.ok(shown.layers.every(n => n.visible));
  await call('undo');
  const u = (await call('undo')).result as VisDoc;
  assert.ok(u.layers.every(n => n.visible), 'one undo per command');
  assert.ok(u.layers.some(n => n.id === a));
});

test('arrangeNodes reverse flips the selected siblings in their slots, one step', async () => {
  const [a, b, c, d] = await fourLayers();
  const r = (await call('arrangeNodes', [a, c, d], 'reverse')).result as ArrDoc;
  assert.deepEqual(r.layers.map(n => n.id), [d, b, c, a]);
  assert.equal(r.undoLabel, 'Reverse');
  assert.deepEqual(((await call('undo')).result as ArrDoc).layers.map(n => n.id), [a, b, c, d]);
  const one = (await call('arrangeNodes', [b], 'reverse')).result as ArrDoc;
  assert.equal(one.undoLabel, 'New Layer', 'one selected layer is a no-op without a step');
});

type MaskDoc = { layers: { id: number; mask: { enabled: boolean; default: number } | null }[]; undoLabel: string | null; selection: unknown; hasLastSelection: boolean };
const maskOf = (d: MaskDoc, id: number) => d.layers.find(n => n.id === id)!.mask;

test('addMaskFromSelection masks to the selection or its inverse and deselects, one step', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 255, 255, 255]);
  const a = await rectLayer(1, 0, 0, 64, 64, [255, 0, 0, 255]);
  for (const hide of [false, true]) {
    await call('select', { kind: 'rect', x: 8, y: 8, w: 16, h: 16 }, 'new', false, 0, 'Rectangular Marquee');
    const r = (await call('addMaskFromSelection', a, hide)).result as MaskDoc;
    assert.equal(r.undoLabel, 'Add Layer Mask');
    assert.equal(r.selection, null);
    assert.equal(maskOf(r, a)!.default, hide ? 255 : 0);
    const u = (await call('undo')).result as MaskDoc;
    assert.equal(maskOf(u, a), null);
    assert.notEqual(u.selection, null, 'undo restores the selection');
  }
  await call('selectCommand', 'deselect');
  assert.ok((await call('addMaskFromSelection', a, false)).error, 'no selection is an error');
});

test('maskFromTransparency and applyMask are one step each and undo restores', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 255, 255, 255]);
  const a = await rectLayer(1, 8, 8, 16, 16, [255, 0, 0, 255]);
  const before = await composite();
  const m = (await call('maskFromTransparency', a)).result as MaskDoc;
  assert.equal(m.undoLabel, 'From Transparency');
  assert.equal(maskOf(m, a)!.default, 0);
  assert.ok(maxDiff(before, await composite()) <= 1, 'the mask hides what the alpha hid');
  assert.ok((await call('maskFromTransparency', a)).error, 'a second mask is an error');
  const ap = (await call('applyMask', a)).result as MaskDoc;
  assert.equal(ap.undoLabel, 'Apply Layer Mask');
  assert.equal(maskOf(ap, a), null);
  assert.ok(maxDiff(before, await composite()) <= 1);
  assert.ok((await call('applyMask', a)).error, 'no mask is an error');
  const u1 = (await call('undo')).result as MaskDoc;
  assert.equal(maskOf(u1, a)!.default, 0);
  const u2 = (await call('undo')).result as MaskDoc;
  assert.equal(maskOf(u2, a), null);
  assert.ok(maxDiff(before, await composite()) <= 1);
});

test('Matting commands are one history step each and undo restores', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 255, 255, 255]);
  const a = await rectLayer(1, 8, 8, 16, 16, [255, 0, 0, 255]);
  await call('select', { kind: 'rect', x: 8, y: 8, w: 16, h: 1 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', a, 'pixels', [0, 255, 0, 255]);
  await call('select', { kind: 'rect', x: 30, y: 8, w: 16, h: 16 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', a, 'pixels', [0, 128, 0, 128]);
  await call('selectCommand', 'deselect');
  await call('addMask', a, true);
  await call('select', { kind: 'rect', x: 14, y: 8, w: 4, h: 16 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', a, 'mask', [128, 128, 128, 255]);
  await call('select', { kind: 'rect', x: 14, y: 12, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', a, 'pixels', [0, 0, 255, 255]);
  await call('selectCommand', 'deselect');
  type D = { undoLabel: string | null };
  const steps: [string, () => Promise<{ result?: unknown; error?: unknown }>][] = [
    ['Defringe', () => call('defringe', a, 1)],
    ['Remove Black Matte', () => call('removeMatte', a, false)],
    ['Remove White Matte', () => call('removeMatte', a, true)],
    ['Color Decontaminate', () => call('colorDecontaminate', a, 100)],
  ];
  for (const [label, op] of steps) {
    const before = await composite();
    const r = await op();
    assert.equal(r.error, undefined, `${label}: ${String(r.error)}`);
    assert.equal((r.result as D).undoLabel, label);
    assert.ok(maxDiff(before, await composite()) > 0, `${label} changes pixels`);
    const u = (await call('undo')).result as D;
    assert.equal(u.undoLabel, 'Deselect');
    assert.equal(maxDiff(before, await composite()), 0, `${label} undoes in one step`);
  }
  await call('deleteMask', a);
  assert.ok((await call('colorDecontaminate', a, 100)).error, 'no mask is an error');
});

async function mergeDoc() {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 255, 255, 255]);
  const a = await rectLayer(1, 4, 4, 30, 30, [255, 0, 0, 255]);
  const b = await rectLayer(a, 20, 20, 30, 30, [0, 0, 255, 255]);
  return [a, b];
}

test('mergeNodes down bakes blend and opacity into the bottom layer, one undo step', async () => {
  const [a, b] = await mergeDoc();
  await call('setProps', b, { blend: 'multiply', opacity: 0.5 });
  const before = await composite();
  const r = (await call('mergeNodes', [b], 'down')).result as MergeDoc;
  assert.deepEqual(r.layers.map(n => n.name), ['Background', 'Layer 1']);
  assert.equal(r.undoLabel, 'Merge Down');
  assert.deepEqual([r.layers[1].kind, r.layers[1].blend, r.layers[1].opacity], ['pixel', 'normal', 1]);
  assert.ok(maxDiff(before, await composite()) <= 1);
  const u = (await call('undo')).result as MergeDoc;
  assert.deepEqual(u.layers.map(n => n.id), [1, a, b]);
  assert.deepEqual([u.layers[2].blend, u.layers[2].opacity], ['multiply', 0.5]);
  assert.equal(((await call('mergeNodes', [1], 'down')).error ?? '').length > 0, true);
});

test('mergeNodes merges selected siblings with a mask and a drop shadow', async () => {
  const [a, b] = await mergeDoc();
  const c = await rectLayer(b, 30, 2, 20, 20, [0, 255, 0, 255]);
  await call('addMask', b, false);
  await call('setLayerStyle', c, { ...emptyStyle(), drop_shadows: [defaultEffect('drop_shadows')] }, defaultBlending(), 1, null);
  const before = await composite();
  const r = (await call('mergeNodes', [a, b, c], 'layers')).result as MergeDoc;
  assert.deepEqual(r.layers.map(n => n.name), ['Background', 'Layer 1']);
  assert.equal(r.undoLabel, 'Merge Layers');
  assert.ok(maxDiff(before, await composite()) <= 1);
});

test('mergeNodes refuses nodes with different parents without a history step', async () => {
  const [a, b] = await mergeDoc();
  await call('groupNodes', [b]);
  const r = await call('mergeNodes', [a, b], 'layers');
  assert.match(r.error ?? '', /same/);
  assert.equal(((await call('setProps', a, { name: 'x' })).result as MergeDoc & { history: { labels: string[] } }).history.labels.includes('Merge Layers'), false);
});

test('mergeNodes visible keeps hidden layers in place, stamp adds a top layer, flatten fills white', async () => {
  const [a, b] = await mergeDoc();
  const c = await rectLayer(b, 0, 0, 10, 10, [0, 255, 0, 255]);
  await call('setProps', 1, { visible: false });
  await call('setProps', c, { visible: false });
  const before = await composite();
  const v = (await call('mergeNodes', [], 'visible')).result as MergeDoc;
  assert.deepEqual(v.layers.map(n => [n.id, n.visible]), [[1, false], [v.layers[1].id, true], [c, false]]);
  assert.equal(v.layers[1].name, 'Layer 1');
  assert.ok(maxDiff(before, await composite()) <= 1);
  await call('undo');
  const s = (await call('mergeNodes', [], 'stamp')).result as MergeDoc;
  assert.deepEqual(s.layers.slice(0, 4).map(n => n.id), [1, a, b, c]);
  assert.equal(s.layers.length, 5);
  assert.equal(s.undoLabel, 'Stamp Visible');
  assert.ok(maxDiff(before, await composite()) <= 1);
  await call('undo');
  const f = (await call('mergeNodes', [], 'flatten')).result as MergeDoc;
  assert.deepEqual(f.layers.map(n => [n.name, n.kind]), [['Background', 'pixel']]);
  assert.equal(f.undoLabel, 'Flatten Image');
  const flat = await composite();
  assert.ok(flat.every((v, i) => i % 4 !== 3 || v === 255));
  assert.deepEqual([...flat.subarray(0, 4)], [255, 255, 255, 255]);
  assert.ok(maxDiff(flat.subarray((25 * 64 + 4) * 4, (25 * 64 + 50) * 4), before.subarray((25 * 64 + 4) * 4, (25 * 64 + 50) * 4)) <= 1);
});

test('mergeNodes down keeps a merged clipped stack clipped', async () => {
  const [a, b] = await mergeDoc();
  const c = await rectLayer(b, 0, 40, 64, 10, [0, 255, 0, 255]);
  await call('setProps', b, { clipping: true });
  await call('setProps', c, { clipping: true });
  const before = await composite();
  const r = (await call('mergeNodes', [c], 'down')).result as MergeDoc;
  assert.deepEqual(r.layers.slice(0, 2).map(n => n.id), [1, a]);
  assert.equal(r.layers.length, 3);
  assert.ok(maxDiff(before, await composite()) <= 1);
});

test('mergeNodes visible, stamp and flatten skip layers clipped to a hidden base', async () => {
  const [a, b] = await mergeDoc();
  await call('setProps', b, { clipping: true });
  await call('setProps', a, { visible: false });
  const before = await composite();
  for (const mode of ['visible', 'stamp']) {
    await call('mergeNodes', [], mode);
    assert.ok(maxDiff(before, await composite()) <= 1, mode);
    await call('undo');
  }
  const f = (await call('mergeNodes', [], 'flatten')).result as MergeDoc;
  assert.deepEqual(f.layers.map(n => n.name), ['Background']);
  assert.ok(maxDiff(before, await composite()) <= 1);
});

test('mergeNodes down on a group merges its subtree into one layer named after the group', async () => {
  const [a, b] = await mergeDoc();
  const c = await rectLayer(b, 30, 2, 20, 20, [0, 255, 0, 255]);
  const g = ((await call('groupNodes', [b, c])).result as { created: number }).created;
  const name = ((await call('setProps', g, { opacity: 0.7 })).result as MergeDoc).layers[2].name;
  const before = await composite();
  const r = (await call('mergeNodes', [g], 'down')).result as MergeDoc;
  assert.deepEqual(r.layers.slice(0, 2).map(n => n.id), [1, a]);
  assert.deepEqual([r.layers[2].name, r.layers[2].kind, r.layers.length], [name, 'pixel', 3]);
  assert.ok(maxDiff(before, await composite()) <= 1);
});

test('mergeNodes flatten with only hidden layers gives a white Background', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 0, 0, 255]);
  await call('setProps', 1, { visible: false });
  const f = (await call('mergeNodes', [], 'flatten')).result as MergeDoc;
  assert.deepEqual(f.layers.map(n => [n.name, n.visible]), [['Background', true]]);
  assert.ok((await composite()).every(v => v === 255));
});

test('closing a document and creating the next one right away keeps the new autosave', async () => {
  await call('init');
  await call('newDoc', 256, 256, 8, null);
  await settle();
  fs.slow = true;
  const closed = call('closeDoc');
  const created = call('newDoc', 512, 256, 8, null);
  await Promise.all([closed, created]);
  await settle();
  fs.slow = false;
  // The save after the close commits once its writes finish, later under CPU load: wait for it, not a fixed time.
  let width: number | null = null;
  for (const t = Date.now(); width !== 512 && Date.now() - t < 5000; await settle()) {
    const r = await (await Autosave.fromRoot(root as unknown as FileSystemDirectoryHandle)).load();
    width = r ? JSON.parse(r.docs.find(d => d.key === r.active)!.manifest).width : null;
  }
  assert.equal(width, 512, 'the new document must be the restorable one');
});

test('an autosave never stores the hidden source of an open transform session', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 0, 0, 255]);
  await new Promise(r => setTimeout(r, 1300));
  await call('setProps', 1, { name: 'Renamed' });
  await call('transformBegin', 1, 'layer', 'Free Transform');
  await new Promise(r => setTimeout(r, 1300));
  const r = await (await Autosave.fromRoot(root as unknown as FileSystemDirectoryHandle)).load();
  await call('transformCancel');
  assert.ok(r);
  assert.ok(JSON.parse(r.docs.find(d => d.key === r.active)!.manifest).layers[0].tiles.length > 0, 'the saved layer keeps its pixels');
});

test('an autosave due during an open filter preview never stores the preview pixels', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 0, 0, 255]);
  await new Promise(r => setTimeout(r, 1300));
  const tiles = async () => {
    const r = await (await Autosave.fromRoot(root as unknown as FileSystemDirectoryHandle)).load();
    return JSON.stringify(JSON.parse(r!.docs.find(d => d.key === r!.active)!.manifest).layers[0].tiles);
  };
  await call('setProps', 1, { name: 'Renamed' });
  await call('adjust', 1, invertAdj, 'Invert', true);
  await new Promise(r => setTimeout(r, 1300));
  const during = await tiles();
  await call('previewEnd', false);
  await new Promise(r => setTimeout(r, 1300));
  assert.equal(during, await tiles());
});

test('transformCommit without an open session fails instead of reporting success', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, [255, 0, 0, 255]);
  const r = await call('transformCommit', [1, 0, 1, 0, 1, 0, 0, 0, 1]);
  assert.ok(r.error);
});

test('select with feather is one history step, and undo clears the selection', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const r = await call('select', { kind: 'rect', x: 10, y: 10, w: 20, h: 20 }, 'new', false, 5, 'Rectangular Marquee');
  const sel = r.result as { undoLabel: string; history: { labels: string[] }; selection: { bounds: number[] } | null };
  assert.equal(sel.undoLabel, 'Rectangular Marquee');
  assert.equal(sel.history.labels.length, 1);
  assert.ok(sel.selection);
  const u = await call('undo');
  assert.equal((u.result as { selection: unknown }).selection, null);
});

test('a zero-size marquee in add mode is a no-op with no history step', async () => {
  await call('init');
  const before = (await call('newDoc', 64, 64, 8, null)).result as { version: number };
  const r = await call('select', { kind: 'rect', x: 10, y: 10, w: 0, h: 0 }, 'add', false, 0, 'Rectangular Marquee');
  assert.equal((r.result as { version: number }).version, before.version);
});

test('selectionMask assembles tiles at a level, filling missing tiles with the default', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 64, h: 64 }, 'new', false, 0, 'Rectangular Marquee');
  const m = await call('selectionMask', 0);
  const r = m.result as { w: number; h: number; data: ArrayBuffer | null };
  assert.equal(r.w, 64);
  assert.equal(r.h, 64);
  assert.ok(r.data);
  assert.equal(new Uint8Array(r.data!)[0], 255);
  await call('selectCommand', 'deselect');
  const empty = (await call('selectionMask', 0)).result as { data: ArrayBuffer | null };
  assert.equal(empty.data, null);
});

test('channel ops: new, rename, duplicate, delete and channelMask, one history step each', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  type Ch = { channels: { id: number; name: string }[]; history: { labels: string[] }; created: number };
  const a = (await call('newChannel')).result as Ch;
  assert.deepEqual(a.channels.map(c => c.name), ['Alpha 1']);
  assert.equal(new Uint8Array(((await call('channelMask', a.created, 0)).result as { data: ArrayBuffer }).data)[0], 0);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 32, h: 64 }, 'new', false, 0, 'Rectangular Marquee');
  await call('saveSelection', 'left', null, 'new');
  const left = ((await call('newChannel')).result as Ch).channels.find(c => c.name === 'left')!;
  await call('renameChannel', left.id, 'half');
  const d = (await call('duplicateChannel', left.id)).result as Ch;
  assert.deepEqual(d.channels.map(c => c.name), ['Alpha 1', 'half', 'Alpha 2', 'half copy']);
  const m = (await call('channelMask', d.created, 1)).result as { w: number; h: number; data: ArrayBuffer };
  const px = new Uint8Array(m.data);
  assert.equal(m.w, 32);
  assert.deepEqual([px[0], px[31]], [255, 0]);
  const del = (await call('deleteChannel', a.created)).result as Ch;
  assert.equal(del.channels.length, 3);
  assert.deepEqual(del.history.labels.slice(-4), ['New Channel', 'Rename Channel', 'Duplicate Channel', 'Delete Channel']);
  assert.ok((await call('channelMask', 999, 0)).error);
});

test('setChannelTarget: a fill changes only the targeted color channel, or fills the targeted saved channel', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', [10, 20, 30, 255]);
  await call('setChannelTarget', [false, true, false], []);
  await call('command', 'fill', 1, 'pixels', [200, 200, 200, 255]);
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [10, 200, 30, 255]);
  const ch = ((await call('newChannel')).result as { created: number }).created;
  const ch2 = ((await call('newChannel')).result as { created: number }).created;
  await call('setChannelTarget', [true, true, true], [ch, ch2]);
  const r = (await call('command', 'fill', 1, 'selection', [255, 255, 255, 255])).result as { history: { labels: string[] } };
  assert.equal(r.history.labels.at(-1), 'Fill');
  for (const c of [ch, ch2]) assert.equal(new Uint8Array(((await call('channelMask', c, 0)).result as { data: ArrayBuffer }).data)[0], 255, `channel ${c}`);
  assert.equal(((await call('selectionMask', 0)).result as { data: ArrayBuffer | null }).data, null, 'the selection is untouched');
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [10, 200, 30, 255], 'the layer is untouched');
});

test('setChannelTarget: a pixel stroke paints the targeted color channel and every targeted saved channel live', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', [0, 0, 0, 255]);
  const ch = ((await call('newChannel')).result as { created: number }).created;
  const ch2 = ((await call('newChannel')).result as { created: number }).created;
  await call('setChannelTarget', [true, false, false], [ch, ch2]);
  const mask = async (c: number) => new Uint8Array(((await call('channelMask', c, 0)).result as { data: ArrayBuffer }).data);
  await call('strokeBegin', 1, 'pixels', { rgba: [255, 255, 255, 255], mode: 'normal', size: 20, hardness: 1 }, 'Brush');
  await call('strokeTo', Float64Array.from([10, 10, 1]));
  for (const c of [ch, ch2]) assert.equal((await mask(c))[10 * 64 + 10], 255, `channel ${c} while the stroke runs`);
  await call('strokeEnd');
  for (const c of [ch, ch2]) assert.deepEqual([(await mask(c))[10 * 64 + 10], (await mask(c))[10 * 64 + 40]], [255, 0], `channel ${c}`);
  assert.deepEqual((await call('sample', 10, 10, 1, null)).result, [255, 0, 0, 255], 'only red among the color channels');
});

test('spot channels: new with no ink, options, duplicate keeps the ink, one step each', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, null);
  type Ch = { channels: { id: number; name: string; spot: { color: number[]; solidity: number } | null }[]; history: { labels: string[] }; created: number };
  const a = (await call('newSpotChannel', { color: [0, 153, 230], solidity: 0 })).result as Ch;
  assert.deepEqual(a.channels.map(c => [c.name, c.spot]), [['Spot Color 1', { color: [0, 153, 230], solidity: 0 }]]);
  assert.equal(new Uint8Array(((await call('channelMask', a.created, 0)).result as { data: ArrayBuffer }).data)[0], 255, 'no ink');
  await call('spotChannelOptions', a.created, 'Gold', { color: [200, 160, 40], solidity: 0.5 });
  const d = (await call('duplicateChannel', a.created)).result as Ch;
  assert.deepEqual(d.channels.map(c => [c.name, c.spot?.color]), [['Gold', [200, 160, 40]], ['Gold copy', [200, 160, 40]]]);
  assert.deepEqual(d.history.labels.slice(-3), ['New Spot Channel', 'Channel Options', 'Duplicate Channel']);
  assert.ok((await call('spotChannelOptions', a.created, 'x', { color: [0, 0, 0], solidity: 2 })).error);
});

test('layerMask reads the layer mask like channelMask and errors without one', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  assert.ok((await call('layerMask', 1, 0)).error);
  await call('addMask', 1, true);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 32, h: 64 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 1, 'mask', [0, 0, 0, 255]);
  const m = (await call('layerMask', 1, 0)).result as { w: number; data: ArrayBuffer };
  const px = new Uint8Array(m.data);
  assert.deepEqual([m.w, px[0], px[40]], [64, 0, 255]);
});

const calcOpts = (mode: string) => ({ mode, opacity: 1, scale: 1, offset: 0, mask: null });

test('applyImage previews inside a session and calculations writes a channel or the selection', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 50, 10, 255]);
  const src = { layer: null, channel: 'red', invert: true };
  for (let i = 0; i < 2; i++) assert.equal((await call('applyImage', 1, src, { ...calcOpts('normal'), preserve: true }, true)).error, undefined);
  const pe = await call('previewEnd', true);
  assert.equal(pe.error, undefined);
  const done = pe.result as { history: { labels: string[] } };
  assert.equal(done.history.labels.filter(l => l === 'Apply Image').length, 1);
  assert.deepEqual((await call('sample', 5, 5, 1, 1)).result, [55, 55, 55, 255]);
  const c = (await call('calculations', { layer: null, channel: 'red', invert: false }, { layer: null, channel: 'green', invert: false }, calcOpts('multiply'), 'channel')).result as { channels: { name: string }[] };
  assert.deepEqual(c.channels.map(x => x.name), ['Alpha 1']);
  const s = (await call('calculations', { layer: null, channel: 'gray', invert: false }, { layer: null, channel: 'alpha', invert: false }, calcOpts('normal'), 'selection')).result as { channels: unknown[]; selection: unknown };
  assert.equal(s.channels.length, 1);
  assert.ok(s.selection);
  assert.ok((await call('calculations', { layer: null, channel: 'rgb', invert: false }, src, calcOpts('normal'), 'channel')).error);
});

test('Apply Image reads another open document and a mask; Calculations can open a new document', async () => {
  type D = { key: string; docs: { key: string }[]; mode: { kind: string } | null; gray: boolean; history: { labels: string[] } };
  await call('init');
  await closeAll();
  const other = (await call('newDoc', 64, 64, 8, [0, 0, 0, 255])).result as D;
  const small = (await call('newDoc', 32, 32, 8, [0, 0, 0, 255])).result as D;
  const d = (await call('newDoc', 64, 64, 8, [255, 255, 255, 255])).result as D;
  const m = await rectLayer(1, 0, 0, 32, 64, [255, 255, 255, 255]);
  await call('setProps', m, { visible: false });
  const mask = { layer: m, channel: 'gray', invert: false };
  const r = await call('applyImage', 1, { doc: other.key, layer: null, channel: 'rgb', invert: false }, { ...calcOpts('normal'), mask, preserve: true });
  assert.equal(r.error, undefined);
  assert.deepEqual([(await call('sample', 5, 5, 1, 1)).result, (await call('sample', 50, 5, 1, 1)).result], [[0, 0, 0, 255], [255, 255, 255, 255]]);
  assert.equal((await call('applyImage', 1, { doc: small.key, layer: null, channel: 'rgb', invert: false }, { ...calcOpts('normal'), preserve: true })).error, 'The source document must have the same pixel size.');
  assert.equal((await call('applyImage', 1, { doc: 'gone', layer: null, channel: 'rgb', invert: false }, { ...calcOpts('normal'), preserve: true })).error, 'The source document is no longer open.');
  const add = await call('applyImage', 1, { layer: null, channel: 'rgb', invert: false }, { mode: 'add', opacity: 1, scale: 2, offset: 0, mask: null, preserve: true });
  assert.equal(add.error, undefined);
  assert.deepEqual((await call('sample', 50, 5, 1, 1)).result, [255, 255, 255, 255], '(255 + 255) / 2');
  const n = (await call('calculations', { layer: null, channel: 'red', invert: false }, { doc: other.key, layer: null, channel: 'red', invert: true }, calcOpts('multiply'), 'document')).result as D;
  assert.equal(n.docs.length, 4);
  assert.ok(n.gray || n.mode?.kind === 'gray');
  assert.deepEqual((await call('sample', 50, 5, 1, null)).result, [255, 255, 255, 255]);
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [0, 0, 0, 255]);
});

test('Auto-Align, Auto-Blend and Photomerge are one step each; Merge to HDR Pro opens a 32-bit tab', async () => {
  type D = { layers: { id: number; mask: unknown }[]; history: { labels: string[] }; depth: number; name: string; docs: unknown[] };
  await call('init');
  await closeAll();
  await call('newDoc', 64, 32, 8, null);
  const a = await rectLayer(1, 0, 0, 40, 32, [255, 0, 0, 255]);
  const b = await rectLayer(a, 24, 0, 40, 32, [0, 0, 255, 255]);
  assert.equal((await call('autoAlign', [a, b], false)).error, 'No layer could be aligned.');
  const blended = (await call('autoBlend', [a, b], false, true)).result as D;
  assert.ok(blended.layers.filter(l => l.id === a || l.id === b).every(l => l.mask));
  assert.equal(blended.history.labels.at(-1), 'Auto-Blend Layers');
  assert.equal((await call('photomerge', false)).error, 'No layer could be aligned.');
  const pm = (await call('photomerge', true)).result as D;
  assert.equal(pm.history.labels.at(-1), 'Photomerge');
  await closeAll();
  assert.match((await call('mergeHdr', 1)).error ?? '', /at least two exposures/);
  await call('newDoc', 300, 8, 8, [64, 64, 64, 255]);
  await call('newDoc', 300, 8, 8, [128, 128, 128, 255]);
  const hdr = (await call('mergeHdr', 1)).result as D;
  assert.equal(hdr.depth, 32);
  assert.equal(hdr.name, 'Untitled HDR');
  assert.equal(hdr.docs.length, 3);
  const [v] = (await call('sample', 290, 4, 1, null)).result as number[];
  assert.ok(Math.abs(v - 64) <= 1, `merged value ${v}`);
  // Chosen files instead of open documents, toned down to 8 bits.
  const hdrFile = (name: string, value: number) => new File([encodeHdr({ width: 40, height: 4, data: new Float32Array(40 * 4 * 4).map((_, i) => (i % 4 === 3 ? 1 : toLinear(value / 255))) })], name);
  assert.match((await call('mergeHdr', 1, [hdrFile('a.hdr', 64)])).error ?? '', /at least two exposures/);
  const params = { ...(defaultDestructive('hdr_toning').params as object), method: 'exposure_gamma', curve: [[0, 0], [255, 255]] };
  const toned = (await call('mergeHdr', 1, [hdrFile('dark.hdr', 64), hdrFile('bright.hdr', 128)], { depth: 8, params })).result as D;
  assert.equal(toned.depth, 8);
  assert.equal(toned.name, 'dark HDR');
  assert.equal(toned.docs.length, 4);
  const [tv] = (await call('sample', 20, 2, 1, null)).result as number[];
  assert.ok(Math.abs(tv - 64) <= 2, `toned value ${tv}`);
});

test('Auto-Align takes a projection and lens corrections; Photomerge a layout', async () => {
  type D = { history: { labels: string[] } };
  await call('init');
  await closeAll();
  await call('newDoc', 64, 32, 8, null);
  const a = await rectLayer(1, 0, 0, 40, 32, [255, 0, 0, 255]);
  const b = await rectLayer(a, 24, 0, 40, 32, [0, 0, 255, 255]);
  for (const p of ['collage', 'cylindrical', 'spherical']) assert.equal((await call('autoAlign', [a, b], p, true, true)).error, 'No layer could be aligned.');
  assert.match((await call('autoAlign', [a, b], 'fisheye')).error ?? '', /unknown projection/);
  const pm = (await call('photomerge', true, 'cylindrical', true, true)).result as D;
  assert.equal(pm.history.labels.at(-1), 'Photomerge');
});

test('Image > Mode: depth and grayscale conversions are one step each and show in the tab', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 50, 10, 255]);
  type I = { depth: number; gray: boolean; history: { labels: string[] }; docs: { active: boolean; mode: string; depth: number }[] };
  const d16 = (await call('convertDepth', 16)).result as I;
  assert.equal(d16.depth, 16);
  const g = (await call('setColorMode', { mode: 'gray' })).result as I;
  assert.equal(g.gray, true);
  assert.deepEqual(g.docs.filter(t => t.active).map(t => [t.mode, t.depth]), [['Gray', 16]]);
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [91, 91, 91, 255]);
  const same = (await call('setColorMode', { mode: 'gray' })).result as I;
  assert.deepEqual(same.history.labels.slice(-2), ['16 Bits/Channel', 'Grayscale']);
  const u = (await call('undo')).result as I;
  assert.equal(u.gray, false);
  const d32 = (await call('convertDepth', 32)).result as I;
  assert.deepEqual(d32.docs.filter(t => t.active).map(t => [t.mode, t.depth]), [['RGB', 32]]);
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [200, 50, 10, 255]);
  assert.match((await call('setColorMode', { mode: 'cmyk' })).error ?? '', /RGB or Grayscale only/);
});

test('an Exposure layer in a 32-bit document exports values above 1 to EXR', async () => {
  await call('init');
  await call('newDoc', 8, 8, 32, null);
  await call('command', 'fill', 1, 'pixels', [204, 204, 204, 255]);
  await call('newAdjustmentLayer', 1, { kind: 'exposure', params: { exposure: 1, offset: 0, gamma: 1 } }, 'Exposure');
  const { blob } = (await call('saveFormat', 'exr')).result as { blob: Blob };
  const img = await decodeExr(new Uint8Array(await blob.arrayBuffer()));
  const want = toLinear(0.8) * 2;
  assert.ok(Math.abs(img.data[0] - want) < 0.01, `linear red ${img.data[0]}, want ${want}`);
});

test('a multi-part EXR opens one layer per image part, the first part on top', async () => {
  const { attr, box, cat, chlist, comp, enc, exr, f32, i32 } = await import('./formats.exr.fixtures.ts');
  const part = (name: string, v: number) => ({ attrs: [chlist([['B', 2], ['G', 2], ['R', 2]]), comp(0), box(0, 0, 1, 0), attr('name', 'string', enc.encode(name)), attr('type', 'string', enc.encode('scanlineimage')), attr('chunkCount', 'int', i32(1))], chunks: [cat(i32(0, 24), f32(v, v, v, v, v, v))] });
  await call('init');
  const r = await call('openFile', new File([exr(0, [part('beauty', 1), part('diffuse', 0.2)]) as Uint8Array<ArrayBuffer>], 'passes.exr'));
  assert.equal(r.error, undefined);
  const doc = r.result as { layers: { name: string }[]; depth: number };
  assert.deepEqual(doc.layers.map(l => l.name), ['diffuse', 'beauty'], 'bottom-up: the first part on top');
  assert.deepEqual((await call('sample', 0, 0, 1, null)).result, [255, 255, 255, 255], 'the first part shows');
});

test('Save As TIFF keeps 16 bits, File Info and the profile; BMP and Targa are 8-bit flattened copies', async () => {
  const { readBmp, readTga, readTiff } = await import('./encoders.fixtures.ts');
  await call('init');
  await call('newDoc', 5, 3, 16, null);
  await call('command', 'fill', 1, 'pixels', [204, 102, 51, 255]);
  await call('setFileInfo', { title: 'T', author: 'Ann', description: 'D', keywords: [], copyright: '© C', copyright_url: '' });
  await call('assignProfile', 'Adobe RGB (1998)');
  const bytes = async (f: string) => new Uint8Array(await ((await call('saveFormat', f)).result as { blob: Blob }).blob.arrayBuffer());
  const t = readTiff(await bytes('tiff'));
  assert.deepEqual([t.w, t.h, t.c, t.bits, t.comp], [5, 3, 3, 16, 5]);
  assert.deepEqual([...t.data.subarray(0, 3)], [204 * 257, 102 * 257, 51 * 257]);
  const text = (tag: number) => new TextDecoder().decode((t.tags.get(tag) as Uint8Array).subarray(0, -1));
  assert.deepEqual([text(315), text(33432), text(270)], ['Ann', '© C', 'D']);
  assert.match(new TextDecoder().decode(t.tags.get(700) as Uint8Array), /<dc:rights>/);
  assert.ok((t.tags.get(34675) as Uint8Array | undefined)?.length! > 100, 'the assigned profile is embedded');
  const b = readBmp(await bytes('bmp'));
  assert.deepEqual([b.w, b.h, b.bpp, ...b.data.subarray(0, 3)], [5, 3, 24, 204, 102, 51]);
  const g = readTga(await bytes('tga'));
  assert.deepEqual([g.w, g.h, g.type, ...g.data.subarray(0, 3)], [5, 3, 10, 204, 102, 51]);
  await call('closeDoc');
  await call('newDoc', 4, 2, 32, null);
  await call('command', 'fill', 1, 'pixels', [255, 255, 255, 128]);
  const f = readTiff(await bytes('tiff'));
  assert.deepEqual([f.c, f.bits, f.tags.get(34675)], [4, 32, undefined], '32 bits: linear float RGBA, no profile');
  assert.ok(Math.abs(f.data[0] - 1) < 1e-4 && Math.abs(f.data[3] - 128 / 255) < 0.01, `float pixel ${[...f.data.subarray(0, 4)]}`);
});

test('Export As sizing: engine resample keeps color and alpha, canvas centers or crops, matte fills transparency', async () => {
  const { placeRgba, matteRgba, resampleRgba } = await import('./worker/helpers.ts');
  const solid = (w: number, h: number, p: number[]) => ({ w, h, data: new Uint8ClampedArray(Array.from({ length: w * h }, () => p).flat()) });
  for (const method of ['auto', 'nearest', 'bilinear', 'bicubic', 'lanczos3']) {
    const down = resampleRgba(solid(8, 6, [200, 40, 10, 255]), 4, 3, method);
    assert.deepEqual([down.w, down.h, ...down.data.subarray(0, 4)], [4, 3, 200, 40, 10, 255], method);
    const up = resampleRgba(solid(3, 3, [0, 0, 0, 0]), 7, 5, method);
    assert.deepEqual([up.w, up.h, Math.max(...up.data)], [7, 5, 0], `${method}: transparent stays transparent`);
  }
  const two = { w: 2, h: 1, data: new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255]) };
  const wide = placeRgba(two, 4, 3);
  assert.deepEqual([...wide.data.subarray((1 * 4 + 1) * 4, (1 * 4 + 3) * 4)], [1, 2, 3, 255, 4, 5, 6, 255], 'centered one row down, one column in');
  assert.equal(wide.data.reduce((a, b) => a + b, 0), 1 + 2 + 3 + 255 + 4 + 5 + 6 + 255, 'the rest is transparent');
  assert.deepEqual([...placeRgba(two, 1, 1).data], [1, 2, 3, 255], 'a smaller canvas crops around the center (an odd pixel rounds left)');
  const soft = { w: 2, h: 1, data: new Uint8ClampedArray([10, 20, 30, 128, 9, 9, 9, 0]) };
  assert.deepEqual([...matteRgba(soft, [255, 255, 255], false).data], [132, 137, 142, 255, 255, 255, 255, 255]);
  assert.deepEqual([...matteRgba(soft, [0, 0, 0], true).data], [5, 10, 15, 255, 9, 9, 9, 0], 'GIF/PNG-8 keep clear pixels clear');
  await call('init');
  await call('newDoc', 10, 6, 8, null);
  assert.deepEqual((await call('exportSize', {})).result, [10, 6]);
});

test('EXR export linearizes through the document profile: Adobe RGB green leaves the Rec. 709 gamut', async () => {
  await call('init');
  await call('newDoc', 8, 8, 32, null);
  await call('command', 'fill', 1, 'pixels', [0, 255, 0, 255]);
  await call('assignProfile', 'Adobe RGB (1998)');
  const exr = async () => decodeExr(new Uint8Array(await ((await call('saveFormat', 'exr')).result as { blob: Blob }).blob.arrayBuffer()));
  const g = await exr();
  assert.ok(g.data[0] < -0.2 && Math.abs(g.data[1] - 1) < 0.05, `linear Rec. 709 of Adobe RGB green: ${[...g.data.subarray(0, 3)]}`);
  await call('command', 'fill', 1, 'pixels', [204, 204, 204, 255]);
  const gray = (await exr()).data[0];
  // Adobe RGB gamma 563/256 at 0.8 (stored 204/255).
  assert.ok(Math.abs(gray - 0.8 ** (563 / 256)) < 0.004, `gray ${gray}`);
});

test('Highlight Compression measures the brightest value again after an edit', async () => {
  await call('init');
  await call('newDoc', 8, 8, 32, null);
  await call('command', 'fill', 1, 'pixels', [204, 204, 204, 255]);
  await call('select', { kind: 'rect', x: 4, y: 0, w: 4, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 1, 'pixels', [255, 255, 255, 255]);
  await call('selectCommand', 'deselect');
  const exposure = { kind: 'exposure', params: { exposure: 1, offset: 0, gamma: 1 } };
  await call('adjust', 1, exposure, 'Exposure');
  const hdr = { method: 'highlightCompression', exposure: 0, gamma: 1 };
  await call('setView', { hdr });
  const red = async () => new Uint8Array(((await call('displayTile', 0, 0, 0)).result as { data: ArrayBuffer }).data)[0];
  await call('adjust', 1, exposure, 'Exposure');
  const after = await red();
  await call('setView', { hdr });
  assert.equal(after, await red(), 'the same tone as a fresh Highlight Compression');
  await call('setView', { hdr: { method: 'exposureAndGamma', exposure: 0, gamma: 1 } });
});

test('32 -> 16 Bits/Channel with Merge and HDR Toning keeps values above 1 apart, one step', async () => {
  await call('init');
  await call('newDoc', 8, 8, 32, null);
  await call('command', 'fill', 1, 'pixels', [204, 204, 204, 255]);
  await call('select', { kind: 'rect', x: 4, y: 0, w: 4, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 1, 'pixels', [255, 255, 255, 255]);
  await call('selectCommand', 'deselect');
  type I = { depth: number; layers: unknown[]; history: { labels: string[] } };
  const added = (await call('newAdjustmentLayer', 1, { kind: 'exposure', params: { exposure: 1, offset: 0, gamma: 1 } }, 'Exposure')).result as I;
  const before = added.history.labels.length;
  const params = { method: 'highlight_compression', radius: 16, strength: 0.5, detail: 30, shadow: 0, highlight: 0, exposure: 0, gamma: 1, vibrance: 0, saturation: 0 };
  const r = (await call('convertDepth', 16, { merge: true, params })).result as I;
  assert.equal(r.depth, 16);
  assert.equal(r.layers.length, 1, 'merged in the same step');
  assert.equal(r.history.labels.length, before + 1);
  assert.deepEqual(r.history.labels.slice(-1), ['16 Bits/Channel']);
  const left = (await call('sample', 1, 1, 1, null)).result as number[];
  const right = (await call('sample', 6, 1, 1, null)).result as number[];
  assert.equal(right[0], 255, 'brightest value maps to white');
  assert.ok(left[0] < 250, `linear 1.2 vs 2.0 stay apart: ${left[0]} vs ${right[0]}`);
  const u = (await call('undo')).result as I;
  assert.equal(u.depth, 32);
  assert.equal(u.layers.length, 2);
});

test("32 -> 16 Bits/Channel with Don't Merge tones every pixel layer whole, one step", async () => {
  await call('init');
  await call('newDoc', 8, 8, 32, null);
  type I = { depth: number; layers: { id: number }[]; history: { labels: string[] } };
  const exposure = { kind: 'exposure', params: { exposure: 1, offset: 0, gamma: 1 } };
  const paint = async (id: number) => {
    await call('command', 'fill', id, 'pixels', [204, 204, 204, 255]);
    await call('select', { kind: 'rect', x: 4, y: 0, w: 4, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
    await call('command', 'fill', id, 'pixels', [255, 255, 255, 255]);
    await call('selectCommand', 'deselect');
    await call('adjust', id, exposure, 'Exposure');
  };
  await paint(1);
  const top = Math.max(...((await call('addLayer', 1)).result as I).layers.map(l => l.id));
  await paint(top);
  const before = ((await call('select', { kind: 'rect', x: 0, y: 0, w: 2, h: 2 }, 'new', false, 0, 'Rectangular Marquee')).result as I).history.labels.length;
  const params = { ...defaultDestructive('hdr_toning').params, method: 'highlight_compression' };
  const r = (await call('convertDepth', 16, { merge: false, params })).result as I;
  assert.equal(r.depth, 16);
  assert.equal(r.layers.length, 2, 'layers kept');
  assert.equal(r.history.labels.length, before + 1);
  const apart = async (what: string) => {
    const left = ((await call('sample', 1, 6, 1, null)).result as number[])[0];
    const right = ((await call('sample', 6, 6, 1, null)).result as number[])[0];
    assert.ok(left < right - 5, `${what}: 1.6 and 2.0 stay apart outside the selection: ${left} vs ${right}`);
  };
  await apart('top layer');
  await call('setProps', top, { visible: false });
  await apart('bottom layer');
});

test('32-bit Fill and Brush with Intensity paint above 1, 8-bit ignores it', async () => {
  await call('init');
  await call('newDoc', 64, 64, 32, null);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 16, h: 64 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', { source: 'solid', rgba: [255, 255, 255, 255], intensity: 1, mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  await call('select', { kind: 'rect', x: 16, y: 0, w: 16, h: 64 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', { source: 'solid', rgba: [255, 255, 255, 255], mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  await call('selectCommand', 'deselect');
  const stroke = { rgba: [255, 255, 255, 255], mode: 'normal', size: 20, hardness: 1, intensity: 1 };
  assert.equal((await call('strokeBegin', 1, 'pixels', stroke, 'Brush')).error, undefined);
  await call('strokeTo', Float64Array.from([48, 10, 1, 48, 54, 1]));
  await call('strokeEnd');
  await call('setView', { hdr: { method: 'exposureAndGamma', exposure: -1, gamma: 1 } });
  const d = new Uint8Array(((await call('displayTile', 0, 0, 0)).result as { data: ArrayBuffer }).data);
  const side = Math.sqrt(d.length / 4), red = (x: number, y: number) => d[(y * side + x) * 4];
  assert.ok(red(8, 32) > red(24, 32) + 20, `fill with Intensity 1 is brighter at -1 EV: ${red(8, 32)} vs ${red(24, 32)}`);
  assert.equal(red(48, 32), red(8, 32), 'brush with Intensity 1 matches the fill');
  // Intensity is exposure in linear light: +2 then -2 EV shows the picked color again.
  const orange = [232, 162, 58];
  await call('fillEx', 1, 'pixels', { source: 'solid', rgba: [...orange, 255], intensity: 2, mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  await call('strokeBegin', 1, 'pixels', { ...stroke, rgba: [...orange, 255], intensity: 2 }, 'Brush');
  await call('strokeTo', Float64Array.from([48, 10, 1, 48, 54, 1]));
  await call('strokeEnd');
  await call('setView', { hdr: { method: 'exposureAndGamma', exposure: 0, gamma: 1 } });
  await call('newAdjustmentLayer', 1, { kind: 'exposure', params: { exposure: -2, offset: 0, gamma: 1 } }, 'Exposure');
  const e = new Uint8Array(((await call('displayTile', 0, 0, 0)).result as { data: ArrayBuffer }).data);
  for (const x of [8, 48]) {
    const got = [...e.subarray((32 * side + x) * 4, (32 * side + x) * 4 + 3)];
    assert.ok(got.every((v, i) => Math.abs(v - orange[i]) <= 2), `x ${x}: ${got} vs ${orange}`);
  }
  await call('newDoc', 8, 8, 8, null);
  await call('fillEx', 1, 'pixels', { source: 'solid', rgba: [100, 100, 100, 255], intensity: 1, mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  assert.equal(((await call('sample', 2, 2, 1, null)).result as number[])[0], 100);
});

test('32-bit Gradient stops with Intensity paint above 1 in every method, 8-bit ignores it', async () => {
  const orange = [232, 162, 58] as const;
  const grad = (method: string) => ({
    stops: [{ position: 0, rgb: orange, midpoint: 0.5, intensity: 2 }, { position: 1, rgb: orange, midpoint: 0.5, intensity: 2 }],
    opacityStops: [], method, style: 'linear', start: { x: 0, y: 0 }, end: { x: 16, y: 0 }, reverse: false, dither: false, transparency: true, opacity: 1,
  });
  for (const method of ['classic', 'linear', 'perceptual']) {
    await call('init');
    await call('newDoc', 16, 16, 32, null);
    assert.equal((await call('gradient', 1, 'pixels', grad(method))).error, undefined);
    await call('newAdjustmentLayer', 1, { kind: 'exposure', params: { exposure: -2, offset: 0, gamma: 1 } }, 'Exposure');
    const d = new Uint8Array(((await call('displayTile', 0, 0, 0)).result as { data: ArrayBuffer }).data);
    const side = Math.sqrt(d.length / 4), got = [...d.subarray((8 * side + 8) * 4, (8 * side + 8) * 4 + 3)];
    assert.ok(got.every((v, i) => Math.abs(v - orange[i]) <= 2), `${method}: ${got} vs ${orange}`);
  }
  await call('newDoc', 16, 16, 8, null);
  await call('gradient', 1, 'pixels', grad('perceptual'));
  assert.deepEqual(((await call('sample', 8, 8, 1, null)).result as number[]).slice(0, 3), [...orange]);
});

test('Assign Profile previews live without a history step and restores the tag when it ends', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 50, 10, 255]);
  await call('assignProfile', 'sRGB IEC61966-2.1');
  type I = { profile: { name: string } | null; history: { labels: string[] } };
  const before = ((await call('assignProfile', 'sRGB IEC61966-2.1')).result as I).history.labels.length;
  const tile = async () => new Uint8Array(((await call('displayTile', 0, 0, 0)).result as { data: ArrayBuffer }).data)[0];
  const shown = await tile();
  const p = (await call('previewAssign', 'ProPhoto RGB', false)).result as I;
  assert.equal(p.profile?.name, 'ProPhoto RGB');
  assert.equal(p.history.labels.length, before, 'no history step');
  assert.notEqual(await tile(), shown, 'the display shows the numbers through the previewed profile');
  assert.equal(((await call('previewAssign', null, false)).result as I).profile, null, "Don't Color Manage previews untagged");
  const end = (await call('previewAssign', null, true)).result as I;
  assert.equal(end.profile?.name, 'sRGB IEC61966-2.1');
  assert.equal(await tile(), shown);
  assert.equal(end.history.labels.length, before);
});

test('Edit > Assign/Convert to Profile: tag only vs. new numbers, one step each', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 50, 10, 255]);
  type I = { profile: { name: string } | null; layers: unknown[]; history: { labels: string[] } };
  const list = (await call('iccProfiles')).result as { name: string; space: string }[];
  assert.ok(list.some(p => p.name === 'Adobe RGB (1998)' && p.space === 'rgb'));
  const a = (await call('assignProfile', 'Adobe RGB (1998)')).result as I;
  assert.equal(a.profile?.name, 'Adobe RGB (1998)');
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [200, 50, 10, 255]);
  const same = (await call('assignProfile', 'Adobe RGB (1998)')).result as I;
  assert.equal(same.history.labels.filter(l => l === 'Assign Profile').length, 1);
  await call('addLayer', 1);
  const opts = { intent: 'relativeColorimetric', blackPointCompensation: false, dither: false, flatten: true };
  const c = (await call('convertToProfile', 'sRGB IEC61966-2.1', opts)).result as I;
  assert.equal(c.profile?.name, 'sRGB IEC61966-2.1');
  assert.equal(c.layers.length, 1, 'flattened in the same step');
  assert.deepEqual(c.history.labels.slice(-1), ['Convert to Profile']);
  const px = (await call('sample', 5, 5, 1, null)).result as number[];
  assert.ok(Math.abs(px[0] - 232) <= 1 && Math.abs(px[1] - 46) <= 1 && px[2] <= 1, `got ${px}`);
  const u = (await call('undo')).result as I;
  assert.equal(u.profile?.name, 'Adobe RGB (1998)');
  assert.equal(((await call('assignProfile', null)).result as I).profile, null);
  assert.match((await call('loadProfile', new Uint8Array(8))).error ?? '', /./);
});

test('View > Proof Colors, Gamut Warning and Proof Setup change display tiles only, no history step', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  type I = { version: number; history: { labels: string[] }; view: { proofColors: boolean; gamutWarning: boolean; setup: { id: string } } };
  const before = (await call('command', 'fill', 1, 'pixels', [0, 0, 255, 255])).result as I;
  const tile = async () => new Uint8Array(((await call('displayTile', 0, 0, 0)).result as { data: ArrayBuffer }).data).slice(0, 3);
  assert.deepEqual([...await tile()], [0, 0, 255]);
  const on = (await call('setView', { setup: { id: 'workingCmyk', intent: 'relativeColorimetric', bpc: true, preserveNumbers: false, simulatePaper: false, simulateBlackInk: false }, proofColors: true })).result as I;
  assert.ok(on.version > before.version && on.view.proofColors && on.view.setup.id === 'workingCmyk');
  assert.deepEqual(on.history.labels, before.history.labels, 'no history step');
  const p = await tile();
  assert.ok(p[2] < 230 && p[0] > 20, `printed blue: ${p}`);
  assert.match((await call('displayProgram', 0, 0, 0, new BigUint64Array())).error ?? '', /CPU tiles/);
  await call('setView', { proofColors: false, gamutWarning: true });
  assert.deepEqual([...await tile()], [128, 128, 128], 'out of gamut');
  await call('setView', { gamutWarning: false });
  assert.deepEqual([...await tile()], [0, 0, 255]);
  assert.match((await call('setView', { setup: { id: 'custom', profile: 'No Such Profile', intent: 'relativeColorimetric', bpc: true, preserveNumbers: false, simulatePaper: false, simulateBlackInk: false }, proofColors: true })).error ?? '', /unknown proof profile/);
});

test('Color Settings: new documents get the working RGB, PSD saves embed it, open applies the policy', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: false, dither: false };
  await call('setColorSettings', s);
  type I = { profile: { name: string } | null; history: { labels: string[] } };
  const n = (await call('newDoc', 64, 64, 8, [200, 50, 10, 255])).result as I;
  assert.equal(n.profile?.name, 'sRGB IEC61966-2.1');
  assert.deepEqual(n.history.labels.filter(l => l === 'Assign Profile'), [], 'no history step');
  await call('assignProfile', 'Adobe RGB (1998)');
  const file = new File([((await call('savePsd')).result as { blob: Blob }).blob], 'tagged.psd');
  assert.deepEqual((await call('openProfileQuestion', file)).result, { embedded: 'Adobe RGB (1998)', action: 'keep', space: 'rgb' });
  assert.equal(((await call('openFile', file)).result as I).profile?.name, 'Adobe RGB (1998)');
  await call('setColorSettings', { ...s, askWhenOpening: true });
  assert.deepEqual((await call('openProfileQuestion', file)).result, { embedded: 'Adobe RGB (1998)', action: 'ask', space: 'rgb' });
  const c = (await call('openFile', file, 'convert')).result as I;
  assert.equal(c.profile?.name, 'sRGB IEC61966-2.1');
  const px = (await call('sample', 5, 5, 1, null)).result as number[];
  assert.ok(Math.abs(px[0] - 232) <= 1 && Math.abs(px[1] - 46) <= 1, `got ${px}`);
  assert.equal(((await call('openFile', file, 'discard')).result as I).profile, null);
  await call('setColorSettings', { ...s, rgbPolicy: 'off' });
  assert.equal(((await call('newDoc', 8, 8, 8, null)).result as I).profile, null);
  // The version bump reaches the app, so keyed reads stay in step with the shown document.
  const shown = (await call('setColorSettings', null)).result as { key: string; version: number };
  const read = (await call('documentSample', shown.key, 1, 1, 1, null)).result as { version: number };
  assert.equal(read.version, shown.version);
});

test('Image > Mode > CMYK Color separates with the working CMYK; RGB Color converts to the working RGB', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: true, dither: false };
  await call('setColorSettings', s);
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', [0, 0, 255, 255]);
  await call('addLayer', 1);
  type I = { mode: { kind: string } | null; profile: { name: string } | null; layers: unknown[]; history: { labels: string[] } };
  const c = (await call('setColorMode', { mode: 'cmyk' })).result as I;
  assert.equal(c.mode?.kind, 'cmyk');
  assert.equal(c.profile?.name, 'Coated Offset CMYK (analytic)');
  assert.equal(c.layers.length, 2, 'not flattened');
  assert.deepEqual(c.history.labels.slice(-1), ['CMYK Color']);
  const blue = (await call('sample', 5, 5, 1, null)).result as number[];
  assert.ok(blue[2] < 230 && blue[0] > 20, `printed blue: ${blue}`);
  assert.equal(((await call('cmykSeparation')).result as Float32Array).length, 17 ** 3 * 4);
  // Black channel of the printed blue: the plain formula would show max(r, g, b).
  const k = new Uint8Array(((await call('colorChannelMask', 'cmyk', 3, 0)).result as { data: ArrayBuffer }).data)[5 * 64 + 5];
  assert.ok(Math.abs(k - Math.max(...blue.slice(0, 3))) > 10, `black from the profile: ${k} vs ${blue}`);
  const u = (await call('undo')).result as I;
  assert.equal(u.mode, null);
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [0, 0, 255, 255]);
  await call('redo');
  const r = (await call('setColorMode', { mode: 'rgb' })).result as I;
  assert.equal(r.mode, null);
  assert.equal(r.profile?.name, 'sRGB IEC61966-2.1');
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, blue, 'back to RGB keeps the printed look');
  await call('setColorSettings', null);
  await call('newDoc', 64, 64, 8, [0, 0, 255, 255]);
  const off = (await call('setColorMode', { mode: 'cmyk' })).result as I;
  assert.equal(off.mode?.kind, 'cmyk');
  assert.equal(off.profile, null, 'color management off: untagged');
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, blue, 'color management off: separates through the default CMYK');
  assert.equal(((await call('cmykSeparation')).result as Float32Array).length, 17 ** 3 * 4);
});

test('Image > Mode > Lab Color reads a tagged document as sRGB numbers; RGB Color converts to the working RGB', async () => {
  await call('init');
  const s = { rgb: 'Adobe RGB (1998)', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: true, dither: false };
  type I = { mode: { kind: string } | null; profile: { name: string } | null; history: { labels: string[] } };
  const px = async () => (await call('sample', 5, 5, 1, null)).result as number[];
  await call('setColorSettings', s);
  await call('newDoc', 64, 64, 8, [100, 150, 50, 255]);
  await call('assignProfile', 'Adobe RGB (1998)');
  assert.equal((await call('labTable')).result, null, 'RGB document');
  const lr = await call('setColorMode', { mode: 'lab' });
  assert.equal(lr.error, undefined);
  const lab = lr.result as I;
  assert.equal(lab.mode?.kind, 'lab');
  assert.equal(lab.profile, null, 'Lab has no RGB tag');
  assert.deepEqual(lab.history.labels.slice(-1), ['Lab Color']);
  const srgb = await px();
  assert.ok(Math.abs(srgb[0] - 100) > 10 && Math.abs(srgb[2] - 50) > 10, `Adobe RGB as sRGB numbers: ${srgb}`);
  const t = (await call('labTable')).result as Float32Array;
  assert.equal(t.length, 17 ** 3 * 3);
  const l = new Uint8Array(((await call('colorChannelMask', 'lab', 0, 0)).result as { data: ArrayBuffer }).data)[5 * 64 + 5];
  assert.equal(l, inkGray('lab', 0, srgb[0], srgb[1], srgb[2], t));
  const back = (await call('setColorMode', { mode: 'rgb' })).result as I;
  assert.equal(back.mode, null);
  assert.equal(back.profile?.name, 'Adobe RGB (1998)');
  const rgb = await px();
  assert.ok(rgb.every((v, i) => Math.abs(v - [100, 150, 50, 255][i]) <= 2), `round trip: ${rgb}`);
  await call('newDoc', 64, 64, 8, [200, 50, 10, 255]);
  await call('setColorMode', { mode: 'gray' });
  const direct = await px();
  await call('undo');
  await call('setColorMode', { mode: 'lab' });
  const g = (await call('setColorMode', { mode: 'gray' })).result as I;
  assert.equal(g.profile?.name, 'Dot Gain 20%', 'Lab to Grayscale converts to the working Gray');
  const viaLab = await px();
  assert.ok(viaLab.every((v, i) => Math.abs(v - direct[i]) <= 2), `same gray as from RGB: ${viaLab} vs ${direct}`);
  await call('setColorSettings', null);
});

test('Duotone, Bitmap and Multichannel drop the profile; Grayscale from them tags the working Gray', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: true, dither: false };
  type I = { mode: { kind: string } | null; profile: { name: string } | null };
  await call('setColorSettings', s);
  await call('newDoc', 64, 64, 8, [200, 50, 10, 255]);
  assert.equal(((await call('setColorMode', { mode: 'gray' })).result as I).profile?.name, 'Dot Gain 20%');
  for (const spec of [{ mode: 'duotone', inks: [[0, 0, 0]] }, { mode: 'bitmap', method: 'threshold' }]) {
    const d = (await call('setColorMode', spec)).result as I;
    assert.equal(d.mode?.kind, spec.mode);
    assert.equal(d.profile, null, `${spec.mode} has no profile`);
    assert.ok((await call('assignProfile', 'Dot Gain 20%')).error, `${spec.mode} refuses a profile`);
    assert.equal(((await call('setColorMode', { mode: 'gray' })).result as I).profile?.name, 'Dot Gain 20%');
  }
  await call('setColorMode', { mode: 'rgb' });
  assert.equal(((await call('setColorMode', { mode: 'multichannel' })).result as I).profile, null);
  assert.equal(((await call('setColorMode', { mode: 'gray' })).result as I).profile?.name, 'Dot Gain 20%');
  await call('setColorSettings', null);
  await call('setColorMode', { mode: 'duotone', inks: [[0, 0, 0]] });
  assert.equal(((await call('setColorMode', { mode: 'gray' })).result as I).profile, null, 'color management off: untagged');
});

test('Image > Mode > Grayscale converts to the working Gray; RGB Color from Grayscale converts to the working RGB', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: true, dither: false };
  type I = { gray: boolean; mode: { kind: string } | null; profile: { name: string } | null; layers: unknown[]; history: { labels: string[] } };
  const px = async () => (await call('sample', 5, 5, 1, null)).result as number[];
  await call('setColorSettings', null);
  await call('newDoc', 64, 64, 8, [200, 50, 10, 255]);
  const plain = (await call('setColorMode', { mode: 'gray' })).result as I;
  assert.ok(plain.gray && plain.profile === null, 'color management off: luma only');
  const luma = await px();
  await call('setColorSettings', s);
  await call('newDoc', 64, 64, 8, [200, 50, 10, 255]);
  await call('addLayer', 1);
  const g = (await call('setColorMode', { mode: 'gray' })).result as I;
  assert.ok(g.gray && g.mode === null);
  assert.equal(g.profile?.name, 'Dot Gain 20%');
  assert.equal(g.layers.length, 2, 'not flattened');
  assert.deepEqual(g.history.labels.slice(-1), ['Grayscale']);
  const dg = await px();
  assert.ok(dg[0] === dg[1] && dg[1] === dg[2] && Math.abs(dg[0] - luma[0]) > 5, `gray from the profile: ${dg} vs luma ${luma}`);
  const u = (await call('undo')).result as I;
  assert.ok(!u.gray && u.profile?.name === 'sRGB IEC61966-2.1');
  assert.deepEqual(await px(), [200, 50, 10, 255]);
  await call('redo');
  const r = (await call('setColorMode', { mode: 'rgb' })).result as I;
  assert.ok(!r.gray && r.mode === null);
  assert.equal(r.profile?.name, 'sRGB IEC61966-2.1');
  const back = await px();
  assert.ok(back[0] === back[1] && back[1] === back[2] && Math.abs(back[0] - dg[0]) > 5, `rendered through Dot Gain 20%: ${back} vs ${dg}`);
  await call('newDoc', 64, 64, 8, [200, 50, 10, 255]);
  await call('setColorMode', { mode: 'cmyk' });
  const fromCmyk = (await call('setColorMode', { mode: 'gray' })).result as I;
  assert.ok(fromCmyk.gray && fromCmyk.mode === null);
  assert.equal(fromCmyk.profile?.name, 'Dot Gain 20%');
  // 32-bit documents keep the flag conversion, as with CMYK.
  await call('setColorSettings', null);
  await call('newDoc', 8, 8, 32, [200, 50, 10, 255]);
  await call('setColorMode', { mode: 'gray' });
  const hdrOff = await px();
  await call('setColorSettings', s);
  await call('newDoc', 8, 8, 32, [200, 50, 10, 255]);
  assert.ok(((await call('setColorMode', { mode: 'gray' })).result as I).gray);
  assert.deepEqual(await px(), hdrOff);
  await call('setColorSettings', null);
});

// A flat 8-bit Grayscale PSD (color mode 1, one raw channel) filled with `v`.
function grayPsd(w: number, h: number, v: number) {
  const b = new Uint8Array(26 + 12 + 2 + w * h).fill(v, 40);
  const d = new DataView(b.buffer);
  b.set(new TextEncoder().encode('8BPS'));
  d.setUint16(4, 1); d.setUint16(12, 1); d.setUint32(14, h); d.setUint32(18, w); d.setUint16(22, 8); d.setUint16(24, 1);
  return b;
}

// A v4 Gray display profile `name` with a pure gamma curve.
function grayIcc(name: string, gamma: number) {
  const s15 = (x: number) => { const v = new Uint8Array(4); new DataView(v.buffer).setInt32(0, Math.round(x * 65536)); return [...v]; };
  const text = [...name].flatMap(c => [0, c.charCodeAt(0)]);
  const tags: [string, number[]][] = [
    ['desc', [...new TextEncoder().encode('mluc'), 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 12, ...new TextEncoder().encode('enUS'), 0, 0, 0, text.length, 0, 0, 0, 28, ...text]],
    ['wtpt', [...new TextEncoder().encode('XYZ '), 0, 0, 0, 0, ...s15(0.9642), ...s15(1), ...s15(0.8249)]],
    ['kTRC', [...new TextEncoder().encode('para'), 0, 0, 0, 0, 0, 0, 0, 0, ...s15(gamma)]],
  ];
  const pad = (a: number[]) => [...a, ...Array((4 - a.length % 4) % 4).fill(0)];
  let off = 128 + 4 + 12 * tags.length;
  const table: number[] = [], data: number[] = [];
  for (const [sig, t] of tags) {
    table.push(...new TextEncoder().encode(sig), off >>> 24, (off >> 16) & 255, (off >> 8) & 255, off & 255, 0, 0, 0, t.length);
    data.push(...pad(t));
    off += pad(t).length;
  }
  const b = new Uint8Array(off);
  const d = new DataView(b.buffer);
  d.setUint32(0, off); d.setUint32(8, 0x04300000);
  b.set(new TextEncoder().encode('mntrGRAYXYZ '), 12);
  b.set(new TextEncoder().encode('acsp'), 36);
  d.setUint32(128, tags.length);
  b.set(table, 132);
  b.set(data, 132 + table.length);
  return b;
}

test('Grayscale PSD and PNG files open as Grayscale documents; a Gray profile follows the Gray policy', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: true, intent: 'relativeColorimetric', bpc: false, dither: false };
  type I = { gray: boolean; mode: { kind: string } | null; profile: { name: string } | null; warnings: string[]; history: { labels: string[] } };
  const open = async (b: Uint8Array, name: string, action?: string) => { const r = await call('openFile', new File([b as Uint8Array<ArrayBuffer>], name), action); assert.equal(r.error, undefined); return r.result as I; };
  const question = async (b: Uint8Array, name: string) => (await call('openProfileQuestion', new File([b as Uint8Array<ArrayBuffer>], name))).result;
  const px = async () => (await call('sample', 1, 1, 1, null)).result as number[];
  await call('setColorSettings', null);
  const plain = await open(grayPsd(4, 4, 90), 'g.psd');
  assert.ok(plain.gray && plain.mode === null && plain.profile === null, 'a Grayscale document, untagged');
  assert.deepEqual(plain.history.labels, [], 'no history step');
  assert.deepEqual(await px(), [90, 90, 90, 255], 'pixels unchanged');

  await call('setColorSettings', s);
  assert.deepEqual(await question(grayPsd(4, 4, 90), 'g.psd'), { embedded: null, action: 'ask', space: 'gray' });
  await call('setColorSettings', { ...s, grayPolicy: 'off' });
  assert.deepEqual(await question(grayPsd(4, 4, 90), 'g.psd'), { embedded: null, action: 'leave', space: 'gray' }, 'the Gray policy decides');
  await call('setColorSettings', s);
  assert.equal((await open(grayPsd(4, 4, 90), 'g.psd', 'assign')).profile?.name, 'Dot Gain 20%', 'assign uses the working Gray');

  const dg = psdWithIcc(grayPsd(4, 4, 90), grayIcc('Dot Gain 20%', 2.2));
  assert.deepEqual(await question(dg, 'g.psd'), { embedded: 'Dot Gain 20%', action: 'keep', space: 'gray' });
  const kept = await open(dg, 'g.psd');
  assert.ok(kept.gray && kept.profile?.name === 'Dot Gain 20%');

  const lin = psdWithIcc(grayPsd(4, 4, 90), grayIcc('Test Gray 1.0', 1));
  await call('setColorSettings', { ...s, askWhenOpening: true });
  assert.deepEqual(await question(lin, 'g.psd'), { embedded: 'Test Gray 1.0', action: 'ask', space: 'gray' });
  const conv = await open(lin, 'g.psd', 'convert');
  assert.ok(conv.gray && conv.profile?.name === 'Dot Gain 20%', `converted to the working Gray: ${conv.profile?.name}`);
  const c = await px();
  assert.ok(c[0] === c[1] && c[1] === c[2] && Math.abs(c[0] - 90) > 5, `new gray numbers: ${c}`);

  const rgbIcc = (() => { const e = new Engine(1, 1, 8); e.assign_profile('Adobe RGB (1998)', new Uint8Array()); const b = e.profile_icc(); e.free(); return b; })();
  await call('setColorSettings', s);
  const wrong = await open(psdWithIcc(grayPsd(4, 4, 90), rgbIcc), 'g.psd');
  assert.ok(wrong.gray && wrong.profile === null);
  assert.deepEqual(wrong.warnings, ['The embedded rgb profile "Adobe RGB (1998)" was ignored.']);

  // Node decodes every image to the fixed test bitmap; only the IHDR color type marks the PNG Grayscale.
  const png = (type: number) => {
    const ihdr = Uint8Array.of(0, 0, 0, 13, ...new TextEncoder().encode('IHDR'), 0, 0, 0, 4, 0, 0, 0, 2, 8, type, 0, 0, 0, 0, 0, 0, 0);
    new DataView(ihdr.buffer).setUint32(21, crc(ihdr.subarray(4, 21)));
    return concat([Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), ihdr, Uint8Array.of(0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82)]);
  };
  const gp = await open(png(0), 'g.png', 'leave');
  assert.ok(gp.gray && gp.profile === null);
  const tagged = await embedIcc(png(4), 'image/png', grayIcc('Dot Gain 20%', 2.2));
  assert.deepEqual(await question(tagged, 'g.png'), { embedded: 'Dot Gain 20%', action: 'keep', space: 'gray' });
  assert.equal((await open(tagged, 'g.png')).profile?.name, 'Dot Gain 20%');
  const rgbPng = await open(await embedIcc(png(6), 'image/png', grayIcc('Dot Gain 20%', 2.2)), 'c.png');
  assert.ok(!rgbPng.gray && rgbPng.profile === null);
  assert.deepEqual(rgbPng.warnings, ['The embedded gray profile "Dot Gain 20%" was ignored.']);
  await call('setColorSettings', null);
});

test('Image > Mode: Indexed Color flattens in one step, Color Table remaps, Duotone needs Grayscale', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 50, 10, 255]);
  await call('addLayer', 1);
  type I = { mode: { kind: string; table?: number[][] } | null; layers: unknown[]; history: { labels: string[] }; docs: { active: boolean; mode: string }[] };
  assert.match((await call('setColorMode', { mode: 'duotone', inks: [[0, 0, 0]] })).error ?? '', /Grayscale/);
  const spec = { mode: 'indexed', palette: 'exact', colors: 256, forced: 'none', transparency: false, dither: 'none', amount: 0.75 };
  const ix = (await call('setColorMode', spec)).result as I;
  assert.equal(ix.mode?.kind, 'indexed');
  assert.deepEqual(ix.mode?.table, [[200, 50, 10]]);
  assert.equal(ix.layers.length, 1, 'flattened');
  assert.deepEqual(ix.history.labels.slice(-1), ['Indexed Color']);
  assert.deepEqual(ix.docs.filter(t => t.active).map(t => t.mode), ['Index']);
  const ct = (await call('setColorTable', [[0, 0, 255]])).result as I;
  assert.deepEqual(ct.history.labels.slice(-1), ['Color Table']);
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [0, 0, 255, 255]);
  const back = (await call('setColorMode', { mode: 'rgb' })).result as I;
  assert.equal(back.mode, null);
});

test('Image > Mode > Indexed Color: Custom table as given, Previous reuses the last table, matte fills transparency', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 50, 10, 255]);
  type I = { mode: { kind: string; table?: number[][] } | null };
  const base = { mode: 'indexed', colors: 256, forced: 'web', transparency: true, dither: 'none', amount: 0.75 };
  const table = [[255, 0, 0], [0, 0, 0]];
  const ix = (await call('setColorMode', { ...base, palette: 'custom', table })).result as I;
  assert.deepEqual(ix.mode?.table, table, 'the custom table exactly');
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [255, 0, 0, 255]);
  assert.deepEqual((await call('previousColorTable')).result, table);
  await call('setColorMode', { mode: 'rgb' });
  await call('command', 'fill', 1, 'pixels', [10, 10, 200, 255]);
  const prev = (await call('setColorMode', { ...base, palette: 'previous' })).result as I;
  assert.deepEqual(prev.mode?.table, table, 'Previous reuses the last table');
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [0, 0, 0, 255]);
  await call('newDoc', 8, 8, 8, null);
  await call('command', 'fill', 1, 'pixels', [255, 0, 0, 128]);
  const matte = { ...base, palette: 'custom', table: [[0, 0, 0], [128, 0, 0], [255, 255, 255]], transparency: false, matte: [0, 0, 0] };
  await call('setColorMode', matte);
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [128, 0, 0, 255], 'half red over the black matte');
  assert.deepEqual((await call('previousColorTable')).result, matte.table);
});

test('Indexed Color: the live table of a palette is the table the conversion uses (Custom starts from it)', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 50, 10, 255]);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 1, 'pixels', [10, 90, 220, 255]);
  await call('selectCommand', 'deselect');
  const spec = { mode: 'indexed', palette: 'adaptive', colors: 8, forced: 'black_white', transparency: true, dither: 'none', amount: 0.75 };
  const live = (await call('indexedTable', spec)).result as number[][];
  assert.ok(live.length >= 4, `forced black and white plus the image colors: ${JSON.stringify(live)}`);
  const ix = (await call('setColorMode', spec)).result as { mode: { table: number[][] } };
  assert.deepEqual(live, ix.mode.table);
});

test('Image > Mode > Duotone: ink curves and overprint colors reach the mode; spelled-out defaults store as plain inks', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  await call('command', 'fill', 1, 'pixels', [128, 128, 128, 255]);
  await call('setColorMode', { mode: 'gray' });
  type I = { mode: { kind: string; inks?: number[][]; curves?: (number | null)[][]; overprints?: number[][] } | null; history: { labels: string[] } };
  const curve = [0, null, null, null, null, null, 20, null, null, null, null, null, 100];
  const ident = [0, null, null, null, null, null, null, null, null, null, null, null, 100];
  const spec = { mode: 'duotone', inks: [[255, 0, 0], [0, 0, 255]], curves: [curve, ident], overprints: [[0, 255, 0]] };
  const d = (await call('setColorMode', spec)).result as I;
  assert.deepEqual(d.mode, { kind: 'duotone', inks: spec.inks, curves: spec.curves, overprints: spec.overprints });
  assert.deepEqual(d.history.labels.slice(-1), ['Duotone']);
  const same = (await call('setColorMode', spec)).result as I;
  assert.equal(same.history.labels.length, d.history.labels.length, 'same curves and overprints: no step');
  const plain = (await call('setColorMode', { mode: 'duotone', inks: [[255, 0, 0], [0, 0, 255]], curves: [ident, ident], overprints: [[0, 0, 0]] })).result as I;
  assert.deepEqual(plain.mode, { kind: 'duotone', inks: [[255, 0, 0], [0, 0, 255]] });
  assert.match((await call('setColorMode', { ...spec, overprints: [[1, 1, 1], [2, 2, 2]] })).error ?? '', /overprint/);
});

test('Image > Mode > Bitmap: output resolution resamples in the same step; old method-only specs still work', async () => {
  await call('init');
  await call('newDoc', 40, 30, 8, null);
  await call('command', 'fill', 1, 'pixels', [128, 128, 128, 255]);
  await call('setColorMode', { mode: 'gray' });
  type I = { width: number; height: number; resolution: number; mode: { kind: string } | null; history: { labels: string[] } };
  const spec = { mode: 'bitmap', method: 'halftone', frequency: 8, unit: 'inch', angle: 45, shape: 'round', resolution: 144 };
  const b = (await call('setColorMode', spec)).result as I;
  assert.deepEqual([b.width, b.height, b.resolution, b.mode?.kind], [80, 60, 144, 'bitmap']);
  assert.deepEqual(b.history.labels.slice(-2), ['Grayscale', 'Bitmap']);
  const u = (await call('undo')).result as I;
  assert.deepEqual([u.width, u.resolution, u.mode], [40, 72, null]);
  const old = (await call('setColorMode', { mode: 'bitmap', method: 'diffusion' })).result as I;
  assert.deepEqual([old.width, old.mode?.kind], [40, 'bitmap']);
});

test('clearSelected only clears with a selection and labels the step', async () => {
  await call('init');
  const before = (await call('newDoc', 64, 64, 8, null)).result as { version: number };
  const noop = await call('clearSelected', 1, 'pixels');
  assert.equal((noop.result as { version: number }).version, before.version);
  await call('selectCommand', 'all');
  const cleared = await call('clearSelected', 1, 'pixels');
  assert.equal((cleared.result as { undoLabel: string }).undoLabel, 'Clear');
});

test('history lists every step and historyGoto jumps back and forward', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('addLayer', 0);
  await call('setProps', 1, { blend: 'multiply' });
  const back = (await call('historyGoto', 0)).result as { layers: unknown[]; history: { labels: string[]; current: number } };
  assert.deepEqual(back.history, { labels: ['New Layer', 'Blend Mode'], current: 0 });
  assert.equal(back.layers.length, 1);
  const fwd = (await call('historyGoto', 2)).result as { layers: { blend: string }[]; history: { current: number } };
  assert.equal(fwd.history.current, 2);
  assert.equal(fwd.layers[0].blend, 'multiply');
});

const tipParams = (tipId: number) => ({ rgba: [0, 0, 0, 255], mode: 'normal', size: 12, tip: 'sampled', tipId });
const alphaOf = (r: { result?: unknown }) => {
  const d = new Uint8Array((r.result as { data: ArrayBuffer }).data);
  let sum = 0;
  for (let i = 3; i < d.length; i += 4) sum += d[i];
  return { length: d.length, sum };
};

test('brushPreview renders RGBA8 of the requested size, also with no document open', async () => {
  await call('init');
  await call('closeDoc');
  const r = await call('brushPreview', { rgba: [0, 0, 0, 255], mode: 'normal', size: 10 }, 64, 32);
  assert.equal(r.error, undefined);
  const a = alphaOf(r);
  assert.equal(a.length, 64 * 32 * 4);
  assert.ok(a.sum > 0);
});

test('a registered tip paints in previews and strokes across documents until removed', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const t = await call('tipAdd', 3, 3, new Uint8Array(9).fill(255));
  const id = t.result as number;
  assert.equal(typeof id, 'number');
  assert.ok(alphaOf(await call('brushPreview', tipParams(id), 64, 32)).sum > 0);
  await call('newDoc', 64, 64, 8, null);
  const b = await call('strokeBegin', 1, 'pixels', tipParams(id), 'Brush');
  assert.equal(b.error, undefined);
  await call('strokeTo', Float64Array.from([10, 10, 1, 30, 30, 1]));
  await call('strokeEnd');
  await call('tipRemove', id);
  assert.ok((await call('brushPreview', tipParams(id), 64, 32)).error);
  assert.ok((await call('tipAdd', 0, 3, new Uint8Array(0))).error);
});

test('a registered pattern textures previews until removed', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const p = await call('patternAdd', 2, 2, Uint8Array.from([0, 255, 255, 0]), 1);
  const id = p.result as number;
  const tex = (patternId: number) => ({ rgba: [0, 0, 0, 255], mode: 'normal', size: 10, texture: { enabled: true, patternId, mode: 'multiply', depth: 1 } });
  const plain = alphaOf(await call('brushPreview', { rgba: [0, 0, 0, 255], mode: 'normal', size: 10 }, 64, 32)).sum;
  assert.ok(alphaOf(await call('brushPreview', tex(id), 64, 32)).sum < plain);
  await call('patternRemove', id);
  assert.ok((await call('brushPreview', tex(id), 64, 32)).error);
  assert.ok((await call('patternAdd', 2, 2, new Uint8Array(3), 1)).error);
});

const px = async (x: number, y: number) => (await call('sample', x, y, 1, 1)).result as number[];
const solid = (rgba: number[]) => ({ source: 'solid', rgba, mode: 'normal', opacity: 1, preserveTransparency: false });

test('fillEx paints a solid source under its own undo label', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  const r = await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill with Foreground Color');
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'Fill with Foreground Color');
  assert.deepEqual(await px(3, 3), [255, 0, 0, 255]);
});

test('fillEx pattern uses the worker pattern id and history needs a snapshot', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  const none = await call('fillEx', 1, 'pixels', { source: 'history', mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  assert.equal(none.error, 'Fill needs a pixel layer.');
  const id = (await call('patternAdd', 2, 2, Uint8Array.from([0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255]), 4)).result as number;
  await call('fillEx', 1, 'pixels', { source: 'pattern', patternId: id, mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  assert.deepEqual([await px(0, 0), await px(1, 0)], [[0, 0, 0, 255], [255, 255, 255, 255]]);
  const h = await call('fillEx', 1, 'pixels', { source: 'history', mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  assert.equal(h.error, undefined);
  assert.deepEqual(await px(0, 0), [255, 255, 255, 255]);
});

test('a preview session reruns from the same base, cancels without a step and commits as one', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill', true);
  await call('fillEx', 1, 'pixels', { ...solid([0, 0, 255, 255]), opacity: 0.5 }, 'Fill', true);
  assert.deepEqual(await px(1, 1), [128, 128, 255, 255]);
  const c = await call('previewEnd', false);
  assert.equal((c.result as { undoLabel: string | null }).undoLabel, null);
  assert.deepEqual(await px(1, 1), [255, 255, 255, 255]);
  await call('fillEx', 1, 'pixels', solid([0, 255, 0, 255]), 'Fill', true);
  const ok = await call('previewEnd', true);
  assert.deepEqual((ok.result as { history: { labels: string[] } }).history.labels, ['Fill']);
  assert.deepEqual(await px(1, 1), [0, 255, 0, 255]);
});

test('strokeSelection needs a selection and lands as Stroke', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  const p = { width: 2, rgba: [0, 0, 0, 255], location: 'inside', mode: 'normal', opacity: 1, preserveTransparency: false };
  assert.equal((await call('strokeSelection', 1, p)).error, 'Make a selection to stroke.');
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const r = await call('strokeSelection', 1, p);
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'Stroke');
  assert.deepEqual([await px(4, 4), await px(7, 7)], [[0, 0, 0, 255], [255, 255, 255, 255]]);
});

test('contentAwareFill fills the selection as one step and reports an empty result', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, [90, 90, 90, 255]);
  const args = (deselect: boolean, label: string) => [1, 4, 5, null, deselect, label];
  await call('select', { kind: 'rect', x: 24, y: 24, w: 16, h: 16 }, 'new', false, 0, 'Rectangular Marquee');
  const before = (await call('fillEx', 1, 'pixels', solid([0, 0, 0, 255]), 'Fill')).result as { selGen: number };
  const r = await call('contentAwareFill', ...args(true, 'Delete and Fill Selection'));
  const d = r.result as { undoLabel: string; selection: unknown; selGen: number };
  assert.equal(d.undoLabel, 'Delete and Fill Selection');
  assert.equal(d.selection, null);
  assert.notEqual(d.selGen, before.selGen, 'the ants redraw after the deselect');
  assert.deepEqual(await px(30, 30), [90, 90, 90, 255]);
  await call('newDoc', 16, 16, 8, [0, 0, 0, 0]);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const none = await call('contentAwareFill', ...args(false, 'Content-Aware Fill'));
  assert.equal(none.error, 'Content-Aware Fill produced no pixels.');
});

test('gradient renders a black to white row as one Gradient step', async () => {
  await call('init');
  await call('newDoc', 16, 4, 8, [255, 0, 0, 255]);
  const r = await call('gradient', 1, 'pixels', {
    stops: [{ position: 0, rgb: [0, 0, 0], midpoint: 0.5 }, { position: 1, rgb: [255, 255, 255], midpoint: 0.5 }],
    opacityStops: [], method: 'classic', style: 'linear', start: { x: 0, y: 2 }, end: { x: 16, y: 2 },
    reverse: false, dither: false, transparency: true, opacity: 1,
  });
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'Gradient');
  const row = await Promise.all(Array.from({ length: 16 }, (_, x) => px(x, 1)));
  assert.ok(row.every((p, i) => i === 0 || p[0] >= row[i - 1][0]));
  assert.ok(row[0][0] < 16 && row[15][0] > 239);
});

test('moveLayerBegin/Step/Commit previews from the same base and lands as one Move step', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveLayerStep', 3, 0);
  assert.deepEqual(await px(1, 5), [0, 0, 0, 0], 'the edge revealed by the shift is transparent');
  await call('moveLayerStep', 5, 5);
  assert.deepEqual(await px(7, 5), [255, 0, 0, 255], 'each step previews (5,5) from the pre-drag base, not (3,0)+(5,5)');
  const c = await call('moveLayerCommit');
  assert.equal((c.result as { undoLabel: string }).undoLabel, 'Move');
  assert.deepEqual(await px(5, 6), [255, 0, 0, 255]);
});

test('moveFloat returns the layer image, hides the layer until a step, and a release without a step restores it', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('moveLayerBegin', 1, false, 'Move');
  const f = (await call('moveFloat')).result as { image: { w: number; h: number; f: number }; data: ArrayBuffer };
  assert.deepEqual([f.image.w, f.image.h, f.image.f], [16, 16, 1]);
  assert.deepEqual([...new Uint8Array(f.data).slice(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [0, 0, 0, 0], 'the composite shows the layer hidden');
  const c = await call('moveLayerCommit');
  assert.equal((c.result as { undoLabel: string | null }).undoLabel, null);
  assert.deepEqual(await px(5, 5), [255, 0, 0, 255]);
});

test('moveFloat on a big layer caps the whole image and adds a sharp image of the view', async () => {
  await call('init');
  await call('newDoc', 4096, 2048, 8, [255, 0, 0, 255]);
  await call('moveLayerBegin', 1, false, 'Move');
  type Img = { image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer };
  const f = (await call('moveFloat', 1, [1000, 500, 400, 200])).result as Img & { over: Img | null };
  assert.deepEqual([f.image.w, f.image.h, f.image.f], [2048, 1024, 0.5]);
  assert.deepEqual([f.over!.image.x, f.over!.image.y, f.over!.image.w, f.over!.image.h, f.over!.image.f], [800, 400, 800, 400, 1]);
  assert.equal(f.over!.data.byteLength, 800 * 400 * 4);
  await call('moveLayerCancel');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('moveLayerBegin', 1, false, 'Move');
  assert.equal(((await call('moveFloat', 1, [0, 0, 16, 16])).result as { over: unknown }).over, null);
  await call('moveLayerCancel');
});

test('moveFloatPrepare: the press gets the same float, the layer shows until then, an edit or another view drops it', async () => {
  type Img = { image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer; pending?: boolean };
  const bytes = (f: Img) => [f.image.x, f.image.y, f.image.w, f.image.h, f.image.f, ...new Uint8Array(f.data)].join();
  const view = [0, 0, 64, 64];
  for (const shadow of [false, true]) {
    await call('init');
    await call('newDoc', 64, 64, 8, [255, 0, 0, 255]);
    const id = ((await call('layerFromBackground', 1, { name: 'L' })).result as { layers: LayerNode[] }).layers[0].id;
    if (shadow) await call('setLayerStyle', id, { ...emptyStyle(), drop_shadows: [defaultEffect('drop_shadows')] }, defaultBlending(), 1, null);
    await call('moveLayerBegin', id, false, 'Move');
    const ref = (await call('moveFloat', 0.5, view)).result as Img;
    await call('moveLayerCancel');
    assert.equal((await call('moveFloatPrepare', id, 0.5, view)).result, true);
    assert.deepEqual(await px(5, 5), [255, 0, 0, 255], 'the layer still shows after a prepare');
    await call('moveLayerBegin', id, false, 'Move');
    const got = (await call('moveFloat', 0.5, view)).result as Img;
    assert.equal(bytes(got), bytes(ref), shadow ? 'split float' : 'plain float');
    assert.deepEqual((await call('sample', 5, 5, 1, null)).result, [0, 0, 0, 0], 'the press hides the layer');
    await call('moveLayerCancel');
    // A prepare for another view, then a move: the next press builds its own float at the new position.
    await call('moveFloatPrepare', id, 0.5, [0, 0, 32, 32]);
    await call('moveLayerBegin', id, false, 'Move');
    await call('moveLayerStep', 4, 0);
    await call('moveLayerCommit');
    await call('moveFloatPrepare', id, 0.5, view);
    await call('moveLayerBegin', id, false, 'Move');
    const moved = (await call('moveFloat', 0.5, view)).result as Img;
    if (!shadow) assert.equal(moved.image.x, 4, 'the float starts at the moved position');
    assert.notEqual(bytes(moved), bytes(ref));
    await call('moveLayerCancel');
  }
});

test('moveFloatPrepare inside an open move does nothing and keeps the move open', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  const id = ((await call('layerFromBackground', 1, { name: 'L' })).result as { layers: LayerNode[] }).layers[0].id;
  await call('moveLayerBegin', id, false, 'Move');
  await call('moveLayerStep', 2, 0);
  assert.equal((await call('moveFloatPrepare', id, 1, [0, 0, 16, 16])).result, false);
  await call('moveLayerStep', 3, 0);
  assert.equal(((await call('moveLayerCommit')).result as { undoLabel: string }).undoLabel, 'Move');
  assert.deepEqual(await px(2, 5), [0, 0, 0, 0], 'one move of 3 px');
});

test('a floated move lands with its step as one Move', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveFloat');
  await call('moveLayerStep', 3, 0);
  assert.deepEqual(await px(1, 5), [0, 0, 0, 0]);
  assert.deepEqual(await px(5, 5), [255, 0, 0, 255]);
  assert.equal(((await call('moveLayerCommit')).result as { undoLabel: string }).undoLabel, 'Move');
});

test('panel refreshes during a floated move (thumbnails, navigator, histogram) leave the move session open', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveFloat');
  await call('layerThumbs', [1], 8);
  await call('navigatorThumb', 8);
  await call('histogram', 1);
  await call('moveLayerStep', 3, 0);
  assert.deepEqual(await px(1, 5), [0, 0, 0, 0]);
  assert.equal(((await call('moveLayerCommit')).result as { undoLabel: string }).undoLabel, 'Move');
});

test('moveFloat splits a styled layer under a visible layer: moved and above images, the document shows what is below', async () => {
  type Img = { image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer };
  const at = (m: Img, x: number, y: number) => [...new Uint8Array(m.data).slice(((y - m.image.y) * m.image.w + x - m.image.x) * 4, ((y - m.image.y) * m.image.w + x - m.image.x) * 4 + 4)];
  await call('init');
  const comp = async (x: number, y: number) => (await call('sample', x, y, 1, null)).result as number[];
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('addLayer', 1);
  await call('select', { kind: 'rect', x: 2, y: 2, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 2, 'pixels', [255, 0, 0, 255]);
  await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(1)] }, defaultBlending(), 1, null);
  await call('addLayer', 2);
  await call('select', { kind: 'rect', x: 10, y: 10, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 3, 'pixels', [0, 255, 0, 128]);
  await call('selectCommand', 'deselect');
  await call('moveLayerBegin', 2, false, 'Move');
  const f = (await call('moveFloat', 1, [0, 0, 16, 16])).result as Img & { over: Img | null; above: Img | null; layers: LayerNode[] };
  assert.deepEqual([f.image.x, f.image.y, f.image.w, f.image.h, f.image.f], [0, 0, 8, 8, 1], 'the layer with its effect reach');
  assert.deepEqual(at(f, 3, 3), [255, 0, 0, 255]);
  assert.deepEqual(at(f, 1, 3).slice(2), [255, 255], 'the moved image has its stroke');
  assert.ok(f.image.x + f.image.w <= 11, 'the layer above is not in the moved image');
  assert.equal(f.over, null);
  assert.equal((f as unknown as { pending: boolean }).pending, false, 'a small layer comes whole at once');
  assert.deepEqual(at(f.above!, 11, 11), [0, 255, 0, 128], 'the above image is straight alpha');
  assert.equal(at(f.above!, 3, 3)[3], 0);
  assert.ok(f.layers.every(n => n.visible), 'the Layers panel keeps its eyes');
  assert.deepEqual(await comp(3, 3), [255, 255, 255, 255], 'the document shows only the background');
  assert.deepEqual(await comp(11, 11), [255, 255, 255, 255]);
  assert.notEqual(((await call('moveLayerCommit')).result as { undoLabel: string | null }).undoLabel, 'Move');
  assert.deepEqual(await comp(3, 3), [255, 0, 0, 255]);
  assert.equal((await comp(11, 11))[1], 255);
});

test('a split moved image includes the layer and its effects outside the canvas', async () => {
  type Img = { image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer };
  const at = (m: Img, x: number, y: number) => [...new Uint8Array(m.data).slice(((y - m.image.y) * m.image.w + x - m.image.x) * 4, ((y - m.image.y) * m.image.w + x - m.image.x) * 4 + 4)];
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('addLayer', 1);
  await call('select', { kind: 'rect', x: 2, y: 2, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 2, 'pixels', [255, 0, 0, 255]);
  await call('selectCommand', 'deselect');
  await call('moveLayerBegin', 2, false, 'Move');
  await call('moveLayerStep', -4, 0);
  await call('moveLayerCommit');
  await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(1)] }, defaultBlending(), 1, null);
  await call('addLayer', 2);
  await call('moveLayerBegin', 2, false, 'Move');
  const f = (await call('moveFloat', 1, [0, 0, 16, 16])).result as Img & { above: Img | null };
  assert.ok(f.image.x <= -3, `the moved image starts left of the canvas: ${f.image.x}`);
  assert.deepEqual(at(f, -1, 3), [255, 0, 0, 255], 'pixels outside the canvas');
  assert.deepEqual(at(f, -3, 3).slice(2), [255, 255], 'the stroke outside the canvas');
  assert.deepEqual(at(f, 1, 3), [255, 0, 0, 255], 'pixels inside the canvas');
  const p = (await call('moveFloatPatch', [-3, 0, 4, 8], null)).result as { moved: Img };
  assert.deepEqual(at(p.moved, -1, 3), [255, 0, 0, 255], 'a patch outside the canvas');
  await call('moveLayerCancel');
  assert.deepEqual((await call('sample', 1, 3, 1, null)).result, [255, 0, 0, 255], 'the layer is back where it was');
});

const hugeOnTiny = async (depth: number) => {
  await call('init');
  await call('newDoc', 16, 16, depth, [255, 255, 255, 255]);
  await call('addLayer', 1);
  await call('command', 'fill', 2, 'pixels', [255, 0, 0, 255]);
  await call('transformBegin', 2, 'layer', 'Free Transform');
  await call('transformCommit', [200, 0, -1600, 0, 200, -1600, 0, 0, 1]);
  await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(1)] }, defaultBlending(), 1, null);
  await call('moveLayerBegin', 2, false, 'Move');
  const t = Date.now();
  const f = (await call('moveFloat', 1, [0, 0, 16, 16])).result as { image: { x: number; y: number; w: number; h: number } } | null;
  const ms = Date.now() - t;
  const p = (await call('moveFloatPatch', [-5000, -5000, 10000, 10000], null)).result as { moved: { image: { w: number; h: number } } | null };
  await call('moveLayerCancel');
  return { f, ms, p };
};

test('a split moved image of a layer far larger than a small canvas stays within one canvas around it', { timeout: 60000 }, async () => {
  const { f, p } = await hugeOnTiny(8);
  assert.ok(f, 'floats');
  assert.deepEqual([f.image.x, f.image.y, f.image.w, f.image.h], [-16, -16, 48, 48], 'one canvas size around the canvas');
  assert.ok(!p.moved || p.moved.image.w * p.moved.image.h <= 48 * 48, `patch ${p.moved?.image.w}x${p.moved?.image.h}`);
});

test('a split moved image whose off-canvas shifting would cost too much shows only the canvas', { timeout: 60000 }, async () => {
  const { f, ms } = await hugeOnTiny(32);
  assert.ok(f, 'floats');
  assert.deepEqual([f.image.x, f.image.y, f.image.w, f.image.h], [0, 0, 16, 16], 'canvas only');
  assert.ok(ms < 5000, `moveFloat took ${ms} ms`);
});

test('the Navigator and the Histogram show the floated layers while the document shows what is below', async () => {
  await call('init');
  await closeAll();
  const { key } = await res(call('newDoc', 16, 16, 8, [0, 0, 0, 255]));
  await call('addLayer', 1);
  await call('select', { kind: 'rect', x: 2, y: 2, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 2, 'pixels', [255, 0, 0, 255]);
  await call('selectCommand', 'deselect');
  for (const styled of [true, false]) {
    if (styled) await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(1)] }, defaultBlending(), 1, null);
    else await call('setLayerStyle', 2, null, defaultBlending(), 1, null);
    await call('moveLayerBegin', 2, false, 'Move');
    assert.ok((await call('moveFloat', 1, [0, 0, 16, 16])).result, `floats (styled ${styled})`);
    assert.deepEqual((await call('sample', 3, 3, 1, null)).result, [0, 0, 0, 255], 'the document shows what is below');
    const nav = (await call('navigatorThumb', 16)).result as { w: number; data: ArrayBuffer };
    assert.deepEqual([...new Uint8Array(nav.data).slice((3 * nav.w + 3) * 4, (3 * nav.w + 3) * 4 + 3)], [255, 0, 0], `navigator (styled ${styled})`);
    const h = ((await call('documentHistogram', key, null)).result as { histogram: Uint32Array }).histogram;
    assert.equal(h[256 + 255], 16, `histogram red (styled ${styled})`);
    assert.deepEqual((await call('sample', 3, 3, 1, null)).result, [0, 0, 0, 255], 'still floating');
    await call('moveLayerCancel');
  }
});

test('moveFloatPatch returns sharp images of the moved layer and the layers above over other rects', async () => {
  type Img = { image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer };
  await call('init');
  await call('newDoc', 4096, 2048, 8, [255, 0, 0, 255]);
  await call('addLayer', 1);
  await call('fillEx', 2, 'pixels', solid([0, 0, 255, 255]), 'Fill');
  await call('setProps', 2, { opacity: 0.5 });
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveFloat', 1, [1000, 500, 400, 200]);
  const p = (await call('moveFloatPatch', [3000, 1500, 400, 200], [3900, 1900, 400, 400])).result as { moved: Img; above: Img };
  assert.deepEqual([p.moved.image.x, p.moved.image.y, p.moved.image.w, p.moved.image.h, p.moved.image.f], [3000, 1500, 400, 200, 1]);
  assert.deepEqual([...new Uint8Array(p.moved.data).slice(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([p.above.image.x, p.above.image.y, p.above.image.w, p.above.image.h], [3900, 1900, 196, 148], 'clipped to the canvas');
  assert.deepEqual([...new Uint8Array(p.above.data).slice(0, 4)], [0, 0, 255, 128]);
  assert.deepEqual((await call('sample', 3100, 1600, 1, null)).result, [0, 0, 0, 0], 'the document still shows only what is below');
  await call('moveLayerStep', 1, 0);
  assert.equal((await call('moveFloatPatch', [0, 0, 10, 10], null)).result, null, 'no patch once a step landed');
  await call('moveLayerCancel');
});

test('moveFloatPatch on a plain floated layer lifts its hidden pixels at the sharp scale', async () => {
  type Img = { image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer };
  await call('init');
  await call('newDoc', 4096, 2048, 8, [0, 255, 0, 255]);
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveFloat', 1, [1000, 500, 400, 200]);
  const p = (await call('moveFloatPatch', [3000, 1500, 400, 200], null)).result as { moved: Img; above: null };
  assert.deepEqual([p.moved.image.x, p.moved.image.y, p.moved.image.w, p.moved.image.h, p.moved.image.f], [3000, 1500, 400, 200, 1]);
  assert.deepEqual([...new Uint8Array(p.moved.data).slice(0, 4)], [0, 255, 0, 255]);
  assert.equal(p.above, null);
  await call('moveLayerCancel');
});

test('moveFloat splits only when shadows blend exactly alone: black multiply yes, red multiply no', async () => {
  const shadow = (color: number[]) => ({ ...emptyStyle(), drop_shadows: [{ ...defaultEffect('drop_shadows'), color }] });
  for (const [color, split] of [[[0, 0, 0], true], [[255, 0, 0], false]] as const) {
    await call('init');
    await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
    await call('addLayer', 1);
    await call('fillEx', 2, 'pixels', solid([0, 0, 255, 255]), 'Fill');
    await call('setLayerStyle', 2, shadow([...color]), defaultBlending(), 1, null);
    await call('moveLayerBegin', 2, false, 'Move');
    assert.equal((await call('moveFloat', 1, [0, 0, 16, 16])).result !== null, split, `shadow ${color}`);
    await call('moveLayerCancel');
  }
});

test('moveFloatAhead renders the effect windows of the drop view one per call while the document stays as is', async () => {
  await call('init');
  // Big enough that the float starts with the view's images only (pending); the drop shows the layer's
  // corner, whose windows differ from the uniform inside the view already rendered.
  await call('newDoc', 4096, 2048, 8, [255, 255, 255, 255]);
  await call('addLayer', 1);
  await call('select', { kind: 'rect', x: 100, y: 100, w: 3800, h: 1800 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 2, 'pixels', [0, 0, 255, 255]);
  await call('selectCommand', 'deselect');
  await call('setLayerStyle', 2, { ...emptyStyle(), drop_shadows: [{ ...defaultEffect('drop_shadows'), color: [0, 0, 0] }] }, defaultBlending(), 1, null);
  await call('moveLayerBegin', 2, false, 'Move');
  assert.equal((await call('moveFloatAhead', [0, 0, 400, 300], -3600, -1700)).result, false, 'nothing before the float');
  assert.equal(((await call('moveFloat', 1, [0, 0, 400, 300])).result as { pending: boolean }).pending, true, 'floats with the view images');
  let rendered = 0;
  while ((await call('moveFloatAhead', [0, 0, 400, 300], -3600, -1700)).result === true) assert.ok(++rendered < 50, 'ends');
  assert.ok(rendered > 0, 'windows rendered ahead');
  assert.equal((await call('moveFloatAhead', [0, 0, 400, 300], -3600, -1700)).result, false, 'none left at that offset');
  assert.deepEqual((await call('sample', 300, 300, 1, null)).result, [255, 255, 255, 255], 'the document still shows what is below');
  await call('moveLayerStep', -3600, -1700);
  assert.equal((await call('moveFloatAhead', [0, 0, 400, 300], 0, 0)).result, false, 'nothing once a step landed');
  await call('moveLayerCancel');
});

test('moveFloat refuses a split when a visible layer clips onto the moved one behind a hidden clipped layer', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('addLayer', 1);
  await call('fillEx', 2, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('addLayer', 2);
  await call('addLayer', 3);
  await call('fillEx', 4, 'pixels', solid([0, 0, 255, 255]), 'Fill');
  await call('setProps', 3, { clipping: true, visible: false });
  await call('setProps', 4, { clipping: true });
  await call('moveLayerBegin', 2, false, 'Move');
  assert.equal((await call('moveFloat', 1, [0, 0, 16, 16])).result, null);
  await call('moveLayerCancel');
});

test('moveFloat refuses a layer under a visible adjustment layer and leaves the document as is', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('newAdjustmentLayer', 1, invertAdj, 'Invert');
  await call('moveLayerBegin', 1, false, 'Move');
  assert.equal((await call('moveFloat')).result, null);
  assert.deepEqual(await px(5, 5), [255, 0, 0, 255]);
  await call('moveLayerCancel');
});

test('moveFloat split on a big document: sharp images of the view first, whole-document images within 2 MP through the patch', async () => {
  type Img = { image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer };
  const box = (m: Img) => [m.image.x, m.image.y, m.image.w, m.image.h, m.image.f];
  await call('init');
  await call('newDoc', 4096, 2048, 8, [255, 0, 0, 255]);
  await call('addLayer', 1);
  await call('fillEx', 2, 'pixels', solid([0, 0, 255, 255]), 'Fill');
  await call('setProps', 2, { opacity: 0.5 });
  await call('moveLayerBegin', 1, false, 'Move');
  const f = (await call('moveFloat', 1, [1000, 500, 400, 200])).result as Img & { over: Img | null; above: Img & { over: Img | null }; pending: boolean };
  assert.equal(f.pending, true, 'the whole-document images follow');
  assert.deepEqual(box(f), [1000, 500, 400, 200, 1], 'the moved image is the sharp view');
  assert.equal(f.over, null);
  assert.deepEqual(box(f.above), [1000, 500, 400, 200, 1]);
  assert.deepEqual([...new Uint8Array(f.above.data).slice(0, 4)], [0, 0, 255, 128]);
  const p = (await call('moveFloatPatch', null, null, true)).result as { moved: Img & { over: unknown }; above: Img & { over: unknown } };
  assert.deepEqual(box(p.moved), [0, 0, 2048, 1024, 0.5]);
  assert.deepEqual([box(p.above), p.moved.over, p.above.over], [[0, 0, 2048, 1024, 0.5], null, null], 'no second sharp image');
  assert.deepEqual([...new Uint8Array(p.above.data).slice(0, 4)], [0, 0, 255, 128]);
  assert.deepEqual((await call('sample', 3100, 1600, 1, null)).result, [0, 0, 0, 0], 'the document still shows only what is below');
  await call('moveLayerCommit');
  assert.equal((await call('moveFloatPatch', null, null, true)).result, null, 'a late request after the drag ended gets nothing');
  assert.equal(((await call('sample', 3100, 1600, 1, null)).result as number[])[3], 255, 'the layers are back');
});

test('moveFloat on selected pixels clears them until a step; the release without a step restores them', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('select', { kind: 'rect', x: 2, y: 2, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('movePixelsBegin', 1, 'Move Selection', false);
  const f = (await call('moveFloat')).result as { image: { x: number; y: number; w: number; h: number } };
  assert.deepEqual([f.image.x, f.image.y, f.image.w, f.image.h], [2, 2, 4, 4]);
  assert.deepEqual(await px(3, 3), [0, 0, 0, 0]);
  assert.deepEqual(await px(8, 8), [255, 0, 0, 255]);
  assert.equal(((await call('movePixelsCommit')).result as { undoLabel: string | null }).undoLabel, 'Rectangular Marquee');
  assert.deepEqual(await px(3, 3), [255, 0, 0, 255]);
});

test('moveLayerCommit with a zero net offset makes no history step', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveLayerStep', 4, 4);
  await call('moveLayerStep', 0, 0);
  const c = await call('moveLayerCommit');
  assert.equal((c.result as { undoLabel: string | null }).undoLabel, null);
});

test('a move step or commit after another op auto-committed the session is a no-op, not an error', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveLayerStep', 3, 0);
  await call('addLayer', 0);
  for (const op of ['moveLayerStep', 'moveLayerCommit', 'movePixelsStep', 'movePixelsCommit']) {
    const r = await call(op, 2, 2);
    assert.equal(r.error, undefined, op);
  }
  const u = await call('undo');
  assert.equal((u.result as { redoLabel: string }).redoLabel, 'New Layer');
  assert.equal(((await call('undo')).result as { redoLabel: string }).redoLabel, 'Move');
});

test('moveLayerBegin duplicate=true adds a layer and commits as Move Copy even with no drag', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [0, 255, 0, 255]);
  const b = await call('moveLayerBegin', 1, true, 'Move Copy');
  const dupId = (b.result as { activeId: number }).activeId;
  assert.notEqual(dupId, 1);
  const c = await call('moveLayerCommit');
  const doc = c.result as { undoLabel: string; layers: unknown[] };
  assert.equal(doc.undoLabel, 'Move Copy');
  assert.equal(doc.layers.length, 2);
});

test('moveLayerCancel restores the pre-drag document with no history step', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveLayerStep', 8, 0);
  const c = await call('moveLayerCancel');
  assert.equal((c.result as { undoLabel: string | null }).undoLabel, null);
  assert.deepEqual(await px(1, 1), [255, 0, 0, 255]);
});

test('movePixels moves the selected pixels, leaves a hole and lands as one Move Selection step', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 16, h: 16 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('movePixelsBegin', 1, 'Move Selection');
  await call('movePixelsStep', 8, 8);
  assert.deepEqual(await px(9, 9), [255, 0, 0, 255], 'the moved pixels landed at the offset');
  assert.deepEqual(await px(1, 1), [0, 0, 0, 0], 'the source area is a hole');
  const c = await call('movePixelsCommit');
  assert.equal((c.result as { undoLabel: string }).undoLabel, 'Move Selection');
});

test('movePixels with copy keeps the source pixels and lands as one Move Selection Copy step', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('movePixelsBegin', 1, 'Move Selection Copy', true);
  await call('movePixelsStep', 8, 8);
  assert.deepEqual(await px(9, 9), [255, 0, 0, 255], 'the copy landed at the offset');
  assert.deepEqual(await px(1, 1), [255, 0, 0, 255], 'the source area is untouched');
  const c = await call('movePixelsCommit');
  assert.equal((c.result as { undoLabel: string }).undoLabel, 'Move Selection Copy');
});

test('hitTestLayer picks the topmost visible layer with a pixel under the point, or its top-level group', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  const { created: groupId } = (await call('addGroup', 0)).result as { created: number };
  await call('moveNode', 1, 0, 0);
  await call('addLayer', 0);
  assert.equal(await (await call('hitTestLayer', 2, 2, false)).result, 1);
  assert.equal(await (await call('hitTestLayer', 6, 6, false)).result, null);
  await call('moveNode', 1, groupId, 0);
  assert.equal((await call('hitTestLayer', 2, 2, false)).result, 1);
  assert.equal((await call('hitTestLayer', 2, 2, true)).result, groupId);
});

test('a sample at the edge of transparency averages only the visible color', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  await call('fillEx', 1, 'pixels', solid([0, 0, 255, 255]), 'Fill');
  await call('select', { kind: 'rect', x: 4, y: 0, w: 4, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('clearSelected', 1, 'pixels');
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  // 3x3 around (4, 4): three red pixels, six transparent ones.
  assert.deepEqual((await call('sample', 4, 4, 3, 1)).result, [255, 0, 0, 85]);
  assert.deepEqual((await call('sample', 4, 4, 3, null)).result, [255, 0, 0, 85]);
  assert.deepEqual((await call('sample', 7, 4, 1, 1)).result, [0, 0, 0, 0]);
});

test('layer pixel reads (Eyedropper current layer, Move auto-select, magnetic pen) see 16 and 32-bit layers as 8-bit', async () => {
  for (const depth of [8, 16, 32]) {
    await call('init');
    await call('newDoc', 8, 8, depth, null);
    await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
    await call('fillEx', 1, 'pixels', solid([200, 100, 50, 255]), 'Fill');
    assert.deepEqual((await call('sample', 2, 2, 1, 1)).result, [200, 100, 50, 255], `${depth}-bit sample`);
    assert.deepEqual((await call('sample', 6, 6, 1, 1)).result, [0, 0, 0, 0], `${depth}-bit empty sample`);
    assert.equal((await call('hitTestLayer', 6, 6, false)).result, null, `${depth}-bit hit test`);
    const [lum] = (await call('luminance', 1, [2, 2])).result as number[];
    assert.ok(Math.abs(lum - 124.5) < 1, `${depth}-bit luminance ${lum}`);
  }
});

test('snapTargets gives document bounds plus every other visible layer, excluding the moving one', async () => {
  await call('init');
  await call('newDoc', 100, 50, 8, null);
  await call('select', { kind: 'rect', x: 10, y: 10, w: 20, h: 20 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  const r = (await call('snapTargets', 1)).result as { x: number[]; y: number[] };
  assert.deepEqual(r.x, [0, 50, 100]);
  assert.deepEqual(r.y, [0, 25, 50]);
  const r2 = (await call('snapTargets', 0)).result as { x: number[]; y: number[] };
  assert.deepEqual(r2.x, [0, 50, 100, 10, 20, 30]);
  assert.deepEqual(r2.y, [0, 25, 50, 10, 20, 30]);
});

test('snapTargets adds guide positions on their own axis, and categories gate each target group', async () => {
  await call('init');
  await call('newDoc', 100, 50, 8, null);
  await call('addGuide', 'x', 40);
  await call('addGuide', 'y', 15);
  const withGuides = (await call('snapTargets', 0)).result as { x: number[]; y: number[] };
  assert.ok(withGuides.x.includes(40));
  assert.ok(withGuides.y.includes(15));
  const noGuides = (await call('snapTargets', 0, { guides: false })).result as { x: number[]; y: number[] };
  assert.ok(!noGuides.x.includes(40));
  assert.ok(!noGuides.y.includes(15));
  const noBounds = (await call('snapTargets', 0, { documentBounds: false, layers: false })).result as { x: number[]; y: number[] };
  assert.deepEqual(noBounds.x, [40]);
  assert.deepEqual(noBounds.y, [15]);
});

test('a locked-position layer fails moveLayerStep and the step is not left open', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  await call('setProps', 1, { locks: { position: true } });
  await call('moveLayerBegin', 1, false, 'Move');
  const s = await call('moveLayerStep', 3, 0);
  assert.equal(s.error, 'layer position is locked');
});

test('selectionAt reads the selection coverage at a point, 255 with no selection', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  assert.equal((await call('selectionAt', 3, 3)).result, 255);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  assert.equal((await call('selectionAt', 3, 3)).result, 255);
  assert.equal((await call('selectionAt', 8, 8)).result, 0);
  assert.equal((await call('selectionAt', -1, 3)).result, 0);
});

test('another op while a move is open commits the move first', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 0, 0, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('moveLayerBegin', 1, false, 'Move');
  await call('moveLayerStep', 3, 0);
  const u = await call('undo');
  assert.equal((u.result as { redoLabel: string }).redoLabel, 'Move');
  assert.deepEqual(await px(1, 5), [255, 0, 0, 255]);
});

test('a Move Copy duplicate gets a name no other layer has', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  await call('moveLayerBegin', 1, true, 'Move Copy');
  await call('moveLayerCommit');
  await call('moveLayerBegin', 1, true, 'Move Copy');
  const c = await call('moveLayerCommit');
  const names = (c.result as { layers: { name: string }[] }).layers.map(l => l.name);
  assert.equal(new Set(names).size, 3);
});

// A red 4 x 4 square at (2, 2) on layer 1 of a transparent 16 x 16 document, no selection.
async function redSquare() {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  await call('select', { kind: 'rect', x: 2, y: 2, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('selectCommand', 'deselect');
}
const translate = (dx: number, dy: number) => [1, 0, dx, 0, 1, dy, 0, 0, 1];
const RED = [255, 0, 0, 255], CLEAR = [0, 0, 0, 0];

test('a free transform session hides the layer, refines on request and commits one Free Transform step', async () => {
  await redSquare();
  const b = (await call('transformBegin', 1, 'layer', 'Free Transform')).result as { bounds: number[]; image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer };
  assert.deepEqual(b.bounds, [2, 2, 4, 4]);
  assert.deepEqual(b.image, { x: 2, y: 2, w: 4, h: 4, f: 1 });
  assert.deepEqual(Array.from(new Uint8Array(b.data).subarray(0, 4)), RED, 'the preview source holds the layer pixels');
  assert.deepEqual(await px(3, 3), CLEAR, 'the live document shows the layer without its pixels');
  await call('transformRefine', translate(8, 0));
  assert.deepEqual(await px(11, 3), RED);
  await call('transformUnrefine');
  assert.deepEqual(await px(11, 3), CLEAR);
  const c = await call('transformCommit', translate(8, 8));
  const doc = c.result as { undoLabel: string; history: { labels: string[] } };
  assert.equal(doc.undoLabel, 'Free Transform');
  assert.equal(doc.history.labels.filter(l => l === 'Free Transform').length, 1);
  assert.deepEqual([await px(11, 11), await px(3, 3)], [RED, CLEAR]);
  await call('undo');
  assert.deepEqual([await px(3, 3), await px(11, 11)], [RED, CLEAR]);
});

test('cancel and an unmodified commit restore the document with no history step', async () => {
  await redSquare();
  await call('transformBegin', 1, 'layer', 'Free Transform');
  await call('transformRefine', translate(5, 0));
  const c = await call('transformCancel');
  assert.equal((c.result as { undoLabel: string }).undoLabel, 'Deselect');
  assert.deepEqual(await px(3, 3), RED);
  await call('transformBegin', 1, 'layer', 'Free Transform');
  const n = await call('transformCommit', null);
  assert.equal((n.result as { undoLabel: string }).undoLabel, 'Deselect');
  assert.deepEqual(await px(3, 3), RED);
});

test('a session on selected pixels lifts them and moves them with the selection', async () => {
  await redSquare();
  await call('select', { kind: 'rect', x: 2, y: 2, w: 2, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  const b = (await call('transformBegin', 1, 'pixels', 'Free Transform')).result as { bounds: number[] };
  assert.deepEqual(b.bounds, [2, 2, 2, 4]);
  assert.deepEqual([await px(2, 3), await px(4, 3)], [CLEAR, RED]);
  await call('transformCommit', translate(10, 0));
  assert.deepEqual([await px(12, 3), await px(2, 3), await px(4, 3)], [RED, CLEAR, RED]);
  assert.equal((await call('selectionAt', 12, 3)).result, 255);
  assert.equal((await call('selectionAt', 2, 3)).result, 0);
});

test('Transform Selection needs a selection and transforms only the selection', async () => {
  await redSquare();
  assert.equal((await call('transformBegin', 1, 'selection', 'Transform Selection')).error, 'Make a selection first.');
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  const b = (await call('transformBegin', 1, 'selection', 'Transform Selection')).result as { image: unknown };
  assert.equal(b.image, null);
  const c = await call('transformCommit', [2, 0, 0, 0, 2, 0, 0, 0, 1]);
  assert.equal((c.result as { undoLabel: string }).undoLabel, 'Transform Selection');
  assert.equal((c.result as { selection: { bounds: number[] } }).selection.bounds.join(), '0,0,8,8');
  assert.deepEqual(await px(3, 3), RED);
});

test('another op during a transform session cancels it, tells the UI and late session calls do nothing', async () => {
  await redSquare();
  await call('transformBegin', 1, 'layer', 'Free Transform');
  await call('transformRefine', translate(8, 0));
  events.length = 0;
  const r = await call('addLayer', 1);
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'New Layer');
  const ev = events.filter(e => (e as { event: string }).event === 'transformCancelled') as { doc: { undoLabel: string } }[];
  assert.deepEqual(ev.map(e => e.doc.undoLabel), ['Deselect'], 'one event carrying the document after the cancel');
  assert.deepEqual(await px(3, 3), RED);
  for (const op of ['transformRefine', 'transformUnrefine'] as const) {
    const late = await call(op, translate(8, 0));
    assert.equal(late.error, undefined, op);
  }
  assert.equal((await call('transformCommit', translate(8, 0))).error, 'The transform was cancelled.', 'a late commit is reported, not recorded');
  assert.deepEqual([await px(3, 3), await px(11, 3)], [RED, CLEAR]);
  assert.equal((await call('transformCancel')).error, undefined);
  assert.equal(events.filter(e => (e as { event: string }).event === 'transformCancelled').length, 1, 'an explicit cancel is not reported back');
});

test('rotateExact is a single step under the given label', async () => {
  await redSquare();
  const r = await call('rotateExact', 1, 'flipH', 'Flip Horizontal');
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'Flip Horizontal');
});

test('transformAgain replays a normalized transform on the layer tight bounds as one Transform Again step', async () => {
  await redSquare();
  // Scale 2 about the centre of the unit square.
  const n = [2, 0, -0.5, 0, 2, -0.5, 0, 0, 1];
  const a = await call('transformAgain', 1, n, 'nearest');
  assert.equal((a.result as { undoLabel: string }).undoLabel, 'Transform Again');
  assert.deepEqual([await px(0, 0), await px(7, 7), await px(8, 8)], [RED, RED, CLEAR]);
  assert.equal((await call('transformAgain', 1, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'bicubic')).error, 'Transform Again changed nothing.');
  await call('addLayer', 1);
  assert.equal((await call('transformAgain', 2, n, 'bicubic')).error, 'Transform Again changed nothing.');
  assert.equal(((await call('undo')).result as { undoLabel: string }).undoLabel, 'Transform Again');
});

// The identity mesh of a rect, moved by (dx, dy), as the engine's mesh JSON.
const meshMoved = (x: number, y: number, w: number, h: number, dx: number, dy: number) => {
  const m = identityMesh({ x, y, w, h });
  return engineMesh({ ...m, points: m.points.map(([px, py]) => [px + dx, py + dy]) });
};

test('a warp session refines and commits a mesh as one Warp step', async () => {
  await redSquare();
  await call('transformBegin', 1, 'layer', 'Warp');
  assert.deepEqual(await px(3, 3), CLEAR);
  await call('transformRefine', meshMoved(2, 2, 4, 4, 8, 0));
  assert.deepEqual([await px(11, 3), await px(3, 3)], [RED, CLEAR]);
  await call('transformUnrefine');
  assert.deepEqual(await px(11, 3), CLEAR);
  const c = await call('transformCommit', meshMoved(2, 2, 4, 4, 8, 8));
  const doc = c.result as { undoLabel: string; history: { labels: string[] } };
  assert.equal(doc.undoLabel, 'Warp');
  assert.equal(doc.history.labels.filter(l => l === 'Warp').length, 1);
  assert.deepEqual([await px(11, 11), await px(3, 3)], [RED, CLEAR]);
  await call('undo');
  assert.deepEqual([await px(3, 3), await px(11, 11)], [RED, CLEAR]);
});

test('switching a session to warp bakes a pending matrix and labels the step Free Transform and Warp', async () => {
  await redSquare();
  await call('transformBegin', 1, 'layer', 'Free Transform');
  const w = (await call('transformWarp', translate(8, 0))).result as { bounds: number[]; image: { x: number; y: number; w: number; h: number; f: number }; data: ArrayBuffer };
  assert.deepEqual(w.bounds, [10, 2, 4, 4], 'the warp source is the transformed layer');
  assert.deepEqual(w.image, { x: 10, y: 2, w: 4, h: 4, f: 1 });
  assert.deepEqual(Array.from(new Uint8Array(w.data).subarray(0, 4)), RED);
  assert.deepEqual([await px(11, 3), await px(3, 3)], [CLEAR, CLEAR], 'the live document hides the warp source');
  await call('transformRefine', meshMoved(10, 2, 4, 4, 0, 8));
  assert.deepEqual(await px(11, 11), RED, 'the mesh applies on top of the baked matrix');
  const c = await call('transformCommit', null);
  assert.equal((c.result as { undoLabel: string }).undoLabel, 'Free Transform and Warp', 'an unmodified mesh still commits the matrix');
  assert.deepEqual([await px(11, 3), await px(11, 11), await px(3, 3)], [RED, CLEAR, CLEAR]);
  assert.equal(((await call('undo')).result as { undoLabel: string }).undoLabel, 'Deselect');
  assert.deepEqual(await px(3, 3), RED);
});

test('switching an unmodified session to warp commits as Warp, and an unmodified warp commits nothing', async () => {
  await redSquare();
  await call('transformBegin', 1, 'layer', 'Free Transform');
  assert.deepEqual(((await call('transformWarp', null)).result as { bounds: number[] }).bounds, [2, 2, 4, 4]);
  const c = await call('transformCommit', meshMoved(2, 2, 4, 4, 8, 0));
  assert.equal((c.result as { undoLabel: string }).undoLabel, 'Warp');
  await call('transformBegin', 1, 'layer', 'Warp');
  const n = await call('transformCommit', null);
  assert.equal((n.result as { undoLabel: string }).undoLabel, 'Warp', 'no second step');
  assert.equal((n.result as { history: { labels: string[] } }).history.labels.filter(l => l === 'Warp').length, 1);
});

test('warp refuses the selection outline and selected pixels, and the session stays open', async () => {
  await redSquare();
  await call('select', { kind: 'rect', x: 2, y: 2, w: 2, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  for (const kind of ['selection', 'pixels']) {
    await call('transformBegin', 1, kind, 'Free Transform');
    const r = await call('transformWarp', null);
    assert.match(r.error ?? '', /warp/i, kind);
    assert.equal((await call('transformRefine', meshMoved(2, 2, 4, 4, 8, 0))).error !== undefined, true, `${kind}: a mesh is refused`);
    assert.equal((await call('transformCancel')).error, undefined, `${kind}: the session is still open`);
  }
  assert.equal((await call('transformWarp', null)).error, 'The transform was cancelled.');
});

type Doc = { width: number; height: number; resolution: number; undoLabel: string | null; history: { labels: string[] }; selection: { bounds: number[] | null } | null };
const docOf = (r: { result?: unknown }) => r.result as Doc;
const count = (d: Doc, label: string) => d.history.labels.filter(l => l === label).length;

// Every pixel of the canvas, row-major, through the composite sampler.
async function pixels(w: number, h: number) {
  const out: number[][] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.push(await px(x, y));
  return out;
}

// redSquare on a white Background: a full-canvas layer, so Reveal All can find the old canvas again.
async function redOnWhite() {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('select', { kind: 'rect', x: 2, y: 2, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('selectCommand', 'deselect');
}

test('Image > Crop needs a selection and crops to it as one Crop step', async () => {
  await redSquare();
  const refused = await call('cropToSelection');
  assert.equal(refused.error, 'Make a selection to crop to.');
  await call('select', { kind: 'rect', x: 2, y: 2, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  const d = docOf(await call('cropToSelection'));
  assert.deepEqual([d.width, d.height, d.undoLabel, count(d, 'Crop')], [4, 4, 'Crop', 1]);
  assert.deepEqual(d.selection?.bounds, [0, 0, 4, 4], 'the selection moves with the crop');
  assert.deepEqual([await px(0, 0), await px(3, 3)], [RED, RED]);
  const u = docOf(await call('undo'));
  assert.deepEqual([u.width, u.height], [16, 16]);
});

test('Reveal All after Image > Crop restores the original size and pixels, then is a no-op', async () => {
  await redOnWhite();
  const before = await pixels(16, 16);
  await call('select', { kind: 'rect', x: 2, y: 2, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('cropToSelection');
  const d = docOf(await call('revealAll'));
  assert.deepEqual([d.width, d.height, d.undoLabel, count(d, 'Reveal All')], [16, 16, 'Reveal All', 1]);
  assert.deepEqual(await pixels(16, 16), before);
  const again = docOf(await call('revealAll'));
  assert.equal(count(again, 'Reveal All'), 1, 'no step when nothing is outside the canvas');
});

test('Trim transparent and pixel-colour modes give the expected size as one Trim step', async () => {
  await redSquare();
  const t = docOf(await call('trim', 'transparent', true, true, true, true));
  assert.deepEqual([t.width, t.height, t.undoLabel, count(t, 'Trim')], [4, 4, 'Trim', 1]);
  assert.deepEqual(await px(0, 0), RED);
  const n = docOf(await call('trim', 'transparent', true, true, true, true));
  assert.equal(count(n, 'Trim'), 1, 'a trim that changes nothing makes no step');
  await call('undo');
  const r = docOf(await call('trim', 'transparent', true, true, true, false));
  assert.deepEqual([r.width, r.height], [14, 4], 'a side left off keeps the canvas edge');
  await redOnWhite();
  for (const mode of ['topLeftPixel', 'bottomRightPixel']) {
    const c = docOf(await call('trim', mode, true, true, true, true));
    assert.deepEqual([c.width, c.height], [4, 4], mode);
    await call('undo');
  }
});

test('canvas rotations and flips are one step each under their menu label', async () => {
  await redSquare();
  const labels = { '180': '180°', cw: '90° Clockwise', ccw: '90° Counter Clockwise', flipH: 'Flip Canvas Horizontal', flipV: 'Flip Canvas Vertical' };
  for (const [kind, label] of Object.entries(labels)) {
    const d = docOf(await call('rotateCanvas', kind));
    assert.deepEqual([d.undoLabel, count(d, label)], [label, 1], kind);
  }
});

test('rotating the canvas 90 CW then CCW restores identical pixels', async () => {
  await call('init');
  await call('newDoc', 8, 4, 8, null);
  await call('select', { kind: 'rect', x: 1, y: 0, w: 2, h: 1 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('selectCommand', 'deselect');
  const before = await pixels(8, 4);
  const cw = docOf(await call('rotateCanvas', 'cw'));
  assert.deepEqual([cw.width, cw.height], [4, 8]);
  assert.deepEqual([await px(3, 1), await px(3, 2), await px(0, 1)], [RED, RED, CLEAR], '(x, y) goes to (H-1-y, x)');
  const ccw = docOf(await call('rotateCanvas', 'ccw'));
  assert.deepEqual([ccw.width, ccw.height], [8, 4]);
  assert.deepEqual(await pixels(8, 4), before);
});

test('Canvas Size anchors the old pixels, fills the new area of the Background, and undoes', async () => {
  await call('init');
  await call('newDoc', 100, 50, 8, [255, 0, 0, 255]);
  const d = docOf(await call('canvasSize', 120, 50, -1, 0, [1, 1, 1, 1]));
  assert.deepEqual([d.width, d.height, d.undoLabel, count(d, 'Canvas Size')], [120, 50, 'Canvas Size', 1]);
  assert.deepEqual([await px(0, 0), await px(110, 10)], [RED, [255, 255, 255, 255]]);
  assert.equal(count(docOf(await call('canvasSize', 120, 50, 0, 0, null)), 'Canvas Size'), 1, 'unchanged makes no step');
  const u = docOf(await call('undo'));
  assert.deepEqual([u.width, u.height], [100, 50]);
});

test('Image Size resamples in one step, re-renders text layers, sets resolution, and undoes', async () => {
  await call('init');
  await call('newDoc', 200, 100, 8, null);
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  const { newText } = await import('./shell/typesession.ts');
  const opts = { family: 'Noto Sans', style: 'Regular', size: 28, color: [0, 0, 0] as [number, number, number], alignment: 'left' as const, orientation: 'horizontal' as const };
  const t0 = newText(opts, { type: 'point' }, [10, 60]);
  const id = ((await call('typeBegin', { text: t0, above: 0 })).result as { id: number }).id;
  await call('typeUpdate', { ...t0, text: 'Hi', runs: [{ ...t0.runs[0], length: 2 }], paragraphs: [{ ...t0.paragraphs[0], length: 2 }] }, 'Hi');
  await call('typeCommit');
  // Rightmost x with ink on a few rows through the glyphs (y scales with the canvas).
  const extent = async (w: number, k: number) => {
    let right = 0;
    for (let x = 0; x < w; x++) for (const y of [45, 50, 55]) if (((await call('sample', x, y * k, 1, null)).result as number[])[3] > 0) right = x;
    return right;
  };
  const before = await extent(200, 1);
  assert.ok(before > 10);
  const d = docOf(await call('imageSize', 400, 200, 'bicubic', true, 144));
  assert.deepEqual([d.width, d.height, d.undoLabel, count(d, 'Image Size')], [400, 200, 'Image Size', 1]);
  assert.equal(d.resolution, 144);
  const after = await extent(400, 2);
  assert.ok(after > before * 1.8 && after < before * 2.2, `${before} -> ${after}`);
  const u = docOf(await call('undo'));
  assert.deepEqual([u.width, u.height, u.resolution], [200, 100, 72]);
  // Resolution alone keeps the pixel size of text (the point size drops).
  const r = docOf(await call('imageSize', 200, 100, 'bicubic', true, 144));
  assert.deepEqual([r.width, r.resolution, r.undoLabel, count(r, 'Image Size')], [200, 144, 'Image Size', 1]);
  assert.ok(Math.abs(await extent(200, 1) - before) <= 2, `${before} -> ${await extent(200, 1)}`);
  assert.equal(docOf(await call('undo')).resolution, 72);
});

test('arbitrary canvas rotation is one Rotate Canvas step, a full turn makes none, a bad angle is reported', async () => {
  await redSquare();
  const d = docOf(await call('rotateCanvasArbitrary', 30, 'bicubic'));
  assert.deepEqual([d.undoLabel, count(d, 'Rotate Canvas')], ['Rotate Canvas', 1]);
  assert.ok(d.width > 16 && d.height > 16);
  const n = docOf(await call('rotateCanvasArbitrary', 360, 'bilinear'));
  assert.equal(count(n, 'Rotate Canvas'), 1);
  const bad = await call('rotateCanvasArbitrary', Number.NaN, 'bicubic');
  assert.equal(bad.error, 'angle must be finite');
  assert.equal(count(docOf(await call('undo')), 'Rotate Canvas'), 1, 'the refused call left no step behind');
});

test('the crop tool commits one Crop step; Delete Cropped Pixels decides what Reveal All can bring back', async () => {
  await redOnWhite();
  const before = await pixels(16, 16);
  const kept = docOf(await call('cropTool', 1.5, 1.5, 6, 6, 0, false));
  assert.deepEqual([kept.width, kept.height, kept.undoLabel, count(kept, 'Crop')], [7, 7, 'Crop', 1], 'the rect rounds out');
  assert.deepEqual([await px(0, 0), await px(1, 1)], [[255, 255, 255, 255], RED]);
  const back = docOf(await call('revealAll'));
  assert.deepEqual([back.width, back.height], [16, 16]);
  assert.deepEqual(await pixels(16, 16), before, 'hidden pixels were kept');
  await call('undo');
  await call('undo');
  const cut = docOf(await call('cropTool', 1.5, 1.5, 6, 6, 0, true));
  assert.deepEqual([cut.width, cut.height, count(cut, 'Crop')], [7, 7, 1]);
  const none = docOf(await call('revealAll'));
  assert.deepEqual([none.width, none.height, count(none, 'Reveal All')], [7, 7, 0], 'deleted pixels are gone');
  const u = docOf(await call('undo'));
  assert.deepEqual([u.width, u.height], [16, 16]);
  assert.deepEqual(await pixels(16, 16), before);
  const same = docOf(await call('cropTool', 0, 0, 16, 16, 0, true));
  assert.equal(same.undoLabel, u.undoLabel, 'the untouched canvas makes no step');
});

test('a straightened crop rotates by -angle and crops the mapped bbox in the same Crop step', async () => {
  await call('init');
  await call('newDoc', 100, 50, 8, [255, 255, 255, 255]);
  const d = docOf(await call('cropTool', 10, 10, 50, 20, 10, true));
  assert.deepEqual([d.width, d.height], croppedSize({ x: 10, y: 10, w: 50, h: 20 }, 10, 100, 50), 'the readout matches the engine');
  assert.deepEqual([d.width, d.height, d.undoLabel, count(d, 'Crop')], [53, 29, 'Crop', 1]);
  const u = docOf(await call('undo'));
  assert.deepEqual([u.width, u.height], [100, 50]);
  assert.notEqual(u.undoLabel, 'Crop');
  assert.equal((await call('cropTool', 0, 0, 10, 10, Number.NaN, true)).error, 'angle must be finite');
});

test('perspective crop is one Perspective Crop step; a collinear quad is refused and changes nothing', async () => {
  await redSquare();
  await call('select', { kind: 'rect', x: 0, y: 0, w: 3, h: 3 }, 'new', false, 0, 'Rectangular Marquee');
  const bad = await call('perspectiveCrop', [0, 0, 5, 0, 10, 0, 15, 0], 4, 4);
  assert.equal(bad.error, 'Those four corners are degenerate; move one and try again.');
  const same = docOf(await call('undo'));
  assert.deepEqual([same.width, same.height, count(same, 'Perspective Crop')], [16, 16, 0]);
  await call('redo');
  assert.deepEqual(await px(3, 3), RED, 'pixels untouched');
  const d = docOf(await call('perspectiveCrop', [2, 2, 6, 2, 6, 6, 2, 6], 4, 4));
  assert.deepEqual([d.width, d.height, d.undoLabel, count(d, 'Perspective Crop')], [4, 4, 'Perspective Crop', 1]);
  assert.equal(d.selection, null, 'the selection is cleared');
  const c = await px(1, 1);
  assert.ok(c.every((v, i) => Math.abs(v - RED[i]) <= 1), `${c}`);
});

// Layer styles (B9): an opaque 30x30 red square at (20, 20) on layer 2 over a white Background.
async function styledDoc() {
  await call('init');
  await call('newDoc', 80, 80, 8, [255, 255, 255, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('addLayer', 1);
  await call('select', { kind: 'rect', x: 20, y: 20, w: 30, h: 30 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 2, 'pixels', [255, 0, 0, 255]);
  await call('selectCommand', 'deselect');
}
type DocWithStyles = {
  layers: { id: number; name: string; style: LayerStyle | null; blend: string; opacity: number; fill: number; blending: { knockout: string } }[];
  globalLight: { angle: number; altitude: number };
};
type StyledDoc = DocWithStyles & { undoLabel: string; history: { labels: string[] } };
const layer = (d: unknown, id: number) => (d as DocWithStyles).layers.find(l => l.id === id)!;
const blueStroke = (size: number) => ({ ...defaultEffect('strokes'), size, fill: { type: 'solid', color: [0, 0, 255] } });
const samples = (points: number[][]) => Promise.all(points.map(([x, y]) => call('sample', x, y, 1, null).then(r => r.result as number[])));

test('paste layer style deep-copies onto several layers and never carries blending options', async () => {
  await styledDoc();
  await call('addLayer', 2);
  const style = { ...emptyStyle(), strokes: [blueStroke(3)] };
  await call('setLayerStyle', 2, style, { ...defaultBlending(), knockout: 'shallow' }, 0.5, null);
  await call('copyLayerStyle', 2);
  const p = await call('pasteLayerStyle', [1, 3]);
  assert.equal((p.result as StyledDoc).undoLabel, 'Paste Layer Style');
  for (const id of [1, 3]) {
    assert.deepEqual(layer(p.result, id).style, layer(p.result, 2).style);
    assert.equal(layer(p.result, id).blending.knockout, 'none');
    assert.equal(layer(p.result, id).fill, 1);
  }
  const s = await call('scaleEffects', 1, 200);
  assert.equal((s.result as StyledDoc).undoLabel, 'Scale Effects');
  assert.equal(layer(s.result, 1).style!.scale, 2);
  assert.equal(layer(s.result, 3).style!.scale, 1, 'the other pasted copy is untouched');
  const c = await call('clearLayerStyle', [3]);
  assert.equal(layer(c.result, 3).style, null);
  assert.equal((c.result as StyledDoc).undoLabel, 'Clear Layer Style');
});

test('scale 200 % renders stroke 3 like stroke 6 at 100 %', async () => {
  const render = async (size: number, percent: number) => {
    await styledDoc();
    await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(size)] }, defaultBlending(), 1, null);
    await call('scaleEffects', 2, percent);
    return samples([[13, 35], [14, 35], [15, 35], [19, 35], [35, 13], [56, 56]]);
  };
  const a = await render(3, 200);
  const b = await render(6, 100);
  assert.deepEqual(a, b);
  assert.deepEqual(a.slice(0, 3), [[255, 255, 255, 255], [0, 0, 255, 255], [0, 0, 255, 255]]);
});

test('Create Layers makes one layer per behind plane and keeps the flattened result', async () => {
  await styledDoc();
  const style = {
    ...emptyStyle(), strokes: [blueStroke(2)],
    drop_shadows: [defaultEffect('drop_shadows'), { ...defaultEffect('drop_shadows'), angle: 30, use_global_light: false }],
    outer_glow: defaultEffect('outer_glow'),
  };
  await call('setLayerStyle', 2, style, defaultBlending(), 0.7, null);
  const points = [[10, 10], [18, 30], [30, 30], [52, 40], [55, 55], [60, 60], [45, 18], [53, 16]];
  const before = await samples(points);
  const r = await call('createLayersFromStyle', 2);
  const d = r.result as StyledDoc & { created: number[] };
  assert.equal(d.undoLabel, 'Create Layers');
  assert.deepEqual(d.created.map(id => layer(d, id).name), ["Layer 1's Drop Shadow", "Layer 1's Drop Shadow 2", "Layer 1's Outer Glow"]);
  assert.equal(layer(d, 2).style, null);
  assert.equal(layer(d, 2).fill, 1);
  const after = await samples(points);
  before.forEach((p, i) => p.forEach((v, k) => assert.ok(Math.abs(v - after[i][k]) <= 1, `point ${points[i]} channel ${k}: ${v} vs ${after[i][k]}`)));
});

test('the Layer Style dialog previews and commits one step; global light and hide all', async () => {
  await styledDoc();
  const style = { ...emptyStyle(), drop_shadows: [defaultEffect('drop_shadows')] };
  await call('setLayerStyle', 2, style, defaultBlending(), 1, { angle: 400, altitude: 120 }, true);
  await call('setLayerStyle', 2, { ...style, scale: 2 }, defaultBlending(), 1, { angle: -30, altitude: 40 }, true);
  const d = (await call('previewEnd', true)).result as StyledDoc;
  assert.equal(d.undoLabel, 'Layer Style');
  assert.equal(d.history.labels.filter(l => l === 'Layer Style').length, 1);
  assert.deepEqual(d.globalLight, { angle: 330, altitude: 40 });
  assert.equal(layer(d, 2).style!.scale, 2);
  const g = await call('setGlobalLight', { angle: 725, altitude: -5 });
  assert.deepEqual((g.result as StyledDoc).globalLight, { angle: 5, altitude: 0 });
  assert.equal((g.result as StyledDoc).undoLabel, 'Global Light');
  const h = await call('hideAllEffects');
  assert.equal(layer(h.result, 2).style!.enabled, false);
  assert.equal((h.result as StyledDoc).undoLabel, 'Hide All Effects');
  // Cancel restores.
  await call('setLayerStyle', 2, emptyStyle(), defaultBlending(), 0.2, null, true);
  const c = await call('previewEnd', false);
  assert.equal(layer(c.result, 2).style!.drop_shadows.length, 1);
  assert.equal(layer(c.result, 2).fill, 1);
});

test('style commands on a fully locked layer fail naming the reason, with no step', async () => {
  await styledDoc();
  await call('setLayerStyle', 2, emptyStyle(), defaultBlending(), 1, null);
  const locked = await call('setProps', 2, { locks: { transparency: true, pixels: true, position: true } });
  const steps = (locked.result as StyledDoc).history.labels.length;
  const r = await call('setLayerStyle', 2, emptyStyle(), defaultBlending(), 1, null);
  assert.match(r.error!, /fully locked/);
  const m = await call('dragLayerStyle', 2, 1, false);
  assert.match(m.error!, /fully locked/);
  const d = (await call('hideAllEffects')).result as StyledDoc;
  assert.equal(d.history.labels.length, steps + 1, 'only Hide All Effects added a step');
});

test('dragging effects moves them, Alt copies them', async () => {
  await styledDoc();
  await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(2)] }, defaultBlending(), 1, null);
  const c = await call('dragLayerStyle', 2, 1, true);
  assert.equal((c.result as StyledDoc).undoLabel, 'Copy Layer Style');
  assert.ok(layer(c.result, 1).style && layer(c.result, 2).style);
  await call('clearLayerStyle', [1]);
  const m = await call('dragLayerStyle', 2, 1, false);
  assert.equal((m.result as StyledDoc).undoLabel, 'Move Layer Style');
  assert.ok(layer(m.result, 1).style);
  assert.equal(layer(m.result, 2).style, null);
});

// ---------- smart objects (docs/M3.md section 6) ----------

// Any image file decodes to this 4 x 2 image: red top row, blue bottom row (Node has no image decoder).
const PLACED = new Uint8ClampedArray([...Array(4).fill([255, 0, 0, 255]).flat(), ...Array(4).fill([0, 0, 255, 255]).flat()]);
Object.assign(globalThis, {
  createImageBitmap: async () => ({ width: 4, height: 2, close() {} }),
  OffscreenCanvas: class {
    width: number; height: number;
    constructor(w: number, h: number) { this.width = w; this.height = h; }
    getContext() {
      return { drawImage() {}, getImageData: (_x: number, _y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < Math.min(h, 2); y++) data.set(PLACED.subarray(y * 16, y * 16 + 16), y * w * 4);
        return { data };
      } };
    }
  },
});
type SmartDoc = { layers: { id: number; name: string; kind: string; smart?: { link: { type: string; id?: string }; source: { blob: number | null }; source_size: number[]; transform: number[]; warp?: unknown } }[]; undoLabel: string; created: number; history: { labels: string[] }; parents: string[] };
const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], 'photo.png');
const pixelAt = async (x: number, y: number, id: number | null = null) => (await call('sample', x, y, 1, id)).result as number[];

test('Place Embedded of a PNG makes one centred smart layer in one undo step', async () => {
  await call('init');
  await call('newDoc', 10, 10, 8, [255, 255, 255, 255]);
  const r = (await call('placeSmart', 1, png(), false)).result as SmartDoc;
  assert.equal(r.undoLabel, 'Place Embedded');
  const n = r.layers.find(l => l.id === r.created)!;
  assert.equal(n.kind, 'smart');
  assert.equal(n.name, 'photo');
  assert.deepEqual(n.smart!.source_size, [4, 2]);
  assert.deepEqual(n.smart!.transform, [1, 0, 3, 0, 1, 4, 0, 0, 1]);
  assert.equal(n.smart!.link.type, 'embedded');
  assert.deepEqual(await pixelAt(3, 4), [255, 0, 0, 255]);
  assert.deepEqual(await pixelAt(6, 5), [0, 0, 255, 255]);
  assert.deepEqual(await pixelAt(2, 4), [255, 255, 255, 255]);
  const ex = (await call('exportContents', r.created)).result as { name: string; blob: Blob };
  assert.equal(ex.name, 'photo.png');
  assert.deepEqual(new Uint8Array(await ex.blob.arrayBuffer()), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), 'the placed bytes, unmodified');
  const u = (await call('undo')).result as SmartDoc;
  assert.equal(u.layers.length, 1);
});

test('a placement larger than the canvas fits down, never up', async () => {
  await call('init');
  await call('newDoc', 2, 2, 8, null);
  const r = (await call('placeSmart', 1, png(), false)).result as SmartDoc;
  assert.deepEqual(r.layers.find(l => l.id === r.created)!.smart!.transform, [0.5, 0, 0, 0, 0.5, 1, 0, 0, 1], "a half-pixel centre offset rounds");
  const l = await call('placeSmart', 1, png(), true, null);
  assert.match(l.error!, /file picker/);
});

test('Package: the PSD keeps its links, each linked file is copied once, unreadable ones are named', async () => {
  await call('init');
  await call('newDoc', 10, 10, 8, [255, 255, 255, 255]);
  const h = { name: 'photo.png', getFile: async () => png() };
  await call('placeSmart', 1, png(), true, h);
  await call('placeSmart', 1, png(), true, h);
  await call('placeSmart', 1, png(), false);
  await call('placeSmart', 1, new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], 'gone.png'), true, { name: 'gone.png', getFile: () => Promise.reject(new Error('moved')) });
  const r = await call('packageFiles');
  assert.equal(r.error, undefined);
  const p = r.result as { psd: { blob: Blob }; links: { name: string; blob: Blob }[]; missing: string[] };
  assert.deepEqual(p.links.map(l => l.name), ['photo.png']);
  assert.deepEqual(new Uint8Array(await p.links[0].blob.arrayBuffer()), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  assert.deepEqual(p.missing, ['gone.png']);
  assert.equal(p.psd.blob.type, 'image/vnd.adobe.photoshop');
  const back = (await call('openFile', new File([p.psd.blob], 'pkg.psd'))).result as SmartDoc;
  assert.equal(back.layers.filter(l => l.smart?.link.type === 'linked').length, 3, 'the links stay linked');
});

test('Print with Photobaer Manages Colors converts the printed pixels to the printer profile', async () => {
  await call('init');
  await call('newDoc', 4, 4, 8, [200, 60, 30, 255]);
  const r = await call('printPixels', null, { profile: 'Adobe RGB (1998)', intent: 'relativeColorimetric', bpc: true });
  assert.equal(r.error, undefined);
  const p = r.result as { data: Uint8ClampedArray; w: number; h: number };
  assert.deepEqual([p.w, p.h], [4, 4]);
  await call('convertToProfile', 'Adobe RGB (1998)', { intent: 'relativeColorimetric', blackPointCompensation: true, dither: false, flatten: false });
  const want = await pixelAt(1, 1);
  assert.notDeepEqual(want, [200, 60, 30, 255], 'the profiles differ');
  assert.deepEqual([...p.data.subarray(20, 24)], want, 'the same numbers as Convert to Profile');
});

test('Convert to Smart Object, Edit Contents, change, close writes back to the parent', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, [255, 255, 255, 255]);
  const a = (await call('addLayer', 1)).result as SmartDoc;
  await call('select', { kind: 'rect', x: 2, y: 2, w: 3, h: 2 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', a.created, 'pixels', [0, 128, 0, 255]);
  await call('selectCommand', 'deselect');
  const c = (await call('convertToSmart', [a.created])).result as SmartDoc;
  assert.equal(c.undoLabel, 'Convert to Smart Object');
  const s = c.layers.find(l => l.id === c.created)!;
  assert.equal(s.name, 'Layer 1');
  assert.deepEqual(s.smart!.source_size, [3, 2]);
  assert.notEqual(s.smart!.source.blob, null, 'the source bytes are a PSB');
  const copy = (await call('duplicateNode', c.created)).result as SmartDoc;
  const opened = (await call('editContents', c.created)).result as SmartDoc;
  assert.deepEqual(opened.parents, ['Untitled']);
  assert.deepEqual(await pixelAt(0, 0), [0, 128, 0, 255]);
  await call('command', 'fill', opened.layers[0].id, 'pixels', [200, 0, 0, 255]);
  const back = (await call('smartEditClose')).result as SmartDoc;
  assert.deepEqual(back.parents, []);
  assert.equal(back.undoLabel, 'Update Smart Object Contents');
  assert.deepEqual(await pixelAt(3, 3), [200, 0, 0, 255], 'the parent shows the edited contents');
  assert.deepEqual(await pixelAt(3, 3, copy.created), [200, 0, 0, 255], 'a layer sharing the source updates too');
  await call('undo');
  assert.deepEqual(await pixelAt(3, 3), [0, 128, 0, 255], 'the parent history kept its steps');
});

test('a command stamped with the parent document is refused once Edit Contents replaced it', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, [255, 255, 255, 255]);
  const a = (await call('addLayer', 1)).result as SmartDoc;
  await call('command', 'fill', a.created, 'pixels', [0, 128, 0, 255]);
  const c = (await call('convertToSmart', [a.created])).result as SmartDoc & { docId: number };
  const opening = call('editContents', c.created);
  const late = callAt(c.docId, 'command', 'fill', 1, 'pixels', [255, 0, 0, 255]);
  const opened = (await opening).result as SmartDoc & { docId: number };
  assert.match((await late).error ?? '', /document changed/);
  assert.deepEqual(await pixelAt(0, 0), [0, 128, 0, 255], 'the nested document is untouched');
  const ok = await callAt(opened.docId, 'command', 'fill', opened.layers[0].id, 'pixels', [255, 0, 0, 255]);
  assert.equal(ok.error, undefined);
  await call('smartEditClose', 'discard');
});

test('font calls are app scope and are not refused after the document changes', async () => {
  await call('init');
  const old = (await call('newDoc', 8, 8, 8, [255, 255, 255, 255])).result as { docId: number };
  await call('newDoc', 8, 8, 8, [255, 255, 255, 255]);
  const bytes = readFileSync(new URL('../public/fonts/NotoSans-Bold.ttf', import.meta.url));
  const added = await callAt(old.docId, 'fontAdd', bytes, 'bundled');
  assert.equal(added.error, undefined);
  assert.deepEqual((added.result as { family: string; style: string }[]).map(f => [f.family, f.style]), [['Noto Sans', 'Bold']]);
  const fam = await callAt(old.docId, 'fontFamilies');
  assert.ok((fam.result as string[]).includes('Noto Sans'));
  assert.deepEqual((await call('fontMissing', [['Noto Sans', 'Regular'], ['Helvetica', 'Bold']])).result, [['Helvetica', 'Bold']]);
  const up = await call('fontUpload', 'x.txt', new Uint8Array([1, 2, 3]));
  assert.match(up.error ?? '', /not a supported font/);
  const big = await call('fontUpload', 'huge.ttf', new Uint8Array((64 << 20) + 1));
  assert.match(big.error ?? '', /64 MB/, 'refused before the bytes reach the engine');
  assert.match((await callAt(old.docId, 'command', 'fill', 1, 'pixels', [0, 0, 0, 255])).error ?? '', /document changed/);
});

test('Edit Contents save returns export warnings and writes back only when accepted; close can discard', async () => {
  const src = new Engine(4, 4, 8);
  src.set_tile_rgba8(1, 0, 0, new Uint8Array(256 * 256 * 4).fill(200));
  const pat = src.blob_add(new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]));
  src.set_document_m3(JSON.stringify({ patterns: [{ id: 'pat-1', name: 'P', width: 2, height: 2, blob: Number(pat) }] }));
  const psb = exportPsd(src, { psb: true }).bytes;
  src.free();
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  const p = (await call('placeSmart', 1, new File([psb], 'src.psb'), false)).result as SmartDoc;
  const opened = (await call('editContents', p.created)).result as SmartDoc & { warnings: string[] };
  assert.deepEqual(opened.warnings, []);
  const overlay = defaultEffect('pattern_overlays', 'pat-1');
  await call('setLayerStyle', opened.layers[0].id, { ...emptyStyle(), pattern_overlays: [overlay, overlay] }, defaultBlending(), 1, null);
  const warn = 'only the first pattern overlay is stored in PSD';
  const asked = (await call('smartEditSave')).result as SmartDoc & { warnings: string[]; written: boolean };
  assert.deepEqual([asked.written, asked.warnings.includes(warn)], [false, true]);
  const closing = (await call('smartEditClose')).result as SmartDoc & { warnings: string[]; closed: boolean };
  assert.deepEqual([closing.closed, closing.warnings.includes(warn), closing.parents], [false, true, ['Untitled']]);
  const saved = (await call('smartEditSave', true)).result as SmartDoc & { written: boolean };
  assert.equal(saved.written, true);
  await call('command', 'fill', opened.layers[0].id, 'pixels', [0, 0, 255, 255]);
  const back = (await call('smartEditClose', 'discard')).result as SmartDoc & { closed: boolean };
  assert.deepEqual([back.closed, back.parents, back.undoLabel], [true, [], 'Update Smart Object Contents']);
});

test('two layers convert to a smart object named Group', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  const a = (await call('addLayer', 1)).result as SmartDoc;
  const c = (await call('convertToSmart', [1, a.created])).result as SmartDoc;
  assert.equal(c.layers.length, 1);
  assert.equal(c.layers[0].name, 'Group');
});

test('via copy, rasterize, stack mode and relink refusals', async () => {
  await call('init');
  await call('newDoc', 10, 10, 8, null);
  const p = (await call('placeSmart', 1, png(), false)).result as SmartDoc;
  const v = (await call('smartViaCopy', p.created)).result as SmartDoc;
  assert.equal(v.undoLabel, 'New Smart Object via Copy');
  const [x, y] = [p.created, v.created].map(id => v.layers.find(l => l.id === id)!.smart!.link.id);
  assert.notEqual(x, y);
  const m = (await call('setStackMode', p.created, 'median')).result as SmartDoc;
  assert.equal(m.undoLabel, 'Stack Mode');
  const r = (await call('rasterizeSmart', v.created, 'Rasterize')).result as SmartDoc;
  assert.equal(r.layers.find(l => l.id === v.created)!.kind, 'pixel');
  assert.match((await call('convertToEmbedded', p.created)).error!, /already embedded/);
  assert.match((await call('updateModified', null)).error!, /no linked smart objects/);
  assert.match((await call('editContents', 1)).error!, /smart object/);
});

test('a placed smart object survives an autosave restore with its source', async () => {
  await call('init');
  await call('newDoc', 10, 10, 8, null);
  const p = (await call('placeSmart', 1, png(), false)).result as SmartDoc;
  const { manifest, tiles, e } = await restored();
  const n = manifest.layers.find((l: { id: number }) => l.id === p.created);
  assert.equal(n.kind, 'smart');
  assert.equal(tiles.get(n.smart.source.blob)!.byteLength, 7, 'the source bytes come back');
  e.free();
});

test('a warp on a smart object starts from its current look and commits one Warp step', async () => {
  await call('init');
  await call('newDoc', 10, 10, 8, null);
  const p = (await call('placeSmart', 1, png(), false)).result as SmartDoc;
  const b = (await call('transformBegin', p.created, 'layer', 'Warp', 2048, true)).result as { bounds: number[]; mesh: { points: [number, number][]; cols: number } };
  assert.deepEqual(b.bounds, [3, 4, 4, 2]);
  assert.equal(b.mesh.cols, 1);
  assert.deepEqual(b.mesh.points[0], [3, 4]);
  assert.deepEqual(b.mesh.points[15], [7, 6]);
  const moved = { ...b.mesh, points: b.mesh.points.map(([x, y]) => [x + 2, y] as [number, number]), columnStops: [0, 1], rowStops: [0, 1], rows: 1 };
  const c = (await call('transformCommit', JSON.stringify(moved))).result as SmartDoc;
  assert.equal(c.undoLabel, 'Warp');
  assert.ok(c.layers.find(l => l.id === p.created)!.smart!.warp, 'the mesh is stored on the smart object');
  assert.deepEqual(await pixelAt(5, 4), [255, 0, 0, 255]);
  assert.deepEqual(await pixelAt(3, 4), [0, 0, 0, 0]);
});

// ---------- smart filters (docs/M3.md section 7) ----------

type FilterDoc = { undoLabel: string; layers: { id: number; kind: string; smart?: { source: { blob: number | null }; filters: { id: number; filter: { kind: string }; enabled: boolean; opacity: number; blend: string }[] } }[] };
const filtersOf = (d: FilterDoc, id: number) => d.layers.find(l => l.id === id)!.smart!.filters;

test('Convert for Smart Filters keeps the layer id and refuses a smart object', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 200, 200, 255]);
  const c = (await call('convertForSmartFilters', 1)).result as FilterDoc;
  assert.equal(c.undoLabel, 'Convert for Smart Filters');
  const n = c.layers[0];
  assert.equal(n.id, 1);
  assert.equal(n.kind, 'smart');
  assert.notEqual(n.smart!.source.blob, null, 'the source bytes are a PSB');
  assert.match((await call('convertForSmartFilters', 1)).error!, /already a smart object/);
});

test('hosted commands on a smart object add filters; the Smart Filter ops undo under their labels', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  await call('command', 'fill', 1, 'pixels', [200, 200, 200, 255]);
  await call('convertForSmartFilters', 1);
  const a = (await call('adjust', 1, { kind: 'invert', params: {} }, 'Invert')).result as FilterDoc;
  assert.equal(a.undoLabel, 'Invert');
  assert.deepEqual(filtersOf(a, 1).map(f => f.filter.kind), ['invert']);
  assert.deepEqual(await pixelAt(3, 3), [55, 55, 55, 255]);
  const i = (await call('command', 'invert', 1, 'pixels')).result as FilterDoc;
  assert.equal(filtersOf(i, 1).length, 2, 'Ctrl+I appends a filter too');
  assert.deepEqual(await pixelAt(3, 3), [200, 200, 200, 255]);
  const b = (await call('addSmartFilter', 1, { kind: 'gaussian_blur', params: { radius: 2 } }, 'Gaussian Blur')).result as FilterDoc;
  assert.equal(b.undoLabel, 'Gaussian Blur');
  const fid = filtersOf(b, 1)[0].id;
  const o = (await call('setSmartFilter', 1, fid, { opacity: 0.5 }, 'Smart Filter')).result as FilterDoc;
  assert.equal(o.undoLabel, 'Smart Filter');
  assert.equal(filtersOf(o, 1)[0].opacity, 0.5);
  const t = (await call('smartFilterCommand', 1, 'toggle', 'Disable Smart Filters')).result as FilterDoc;
  assert.equal(t.undoLabel, 'Disable Smart Filters');
  assert.ok(filtersOf(t, 1).every(f => !f.enabled));
  assert.deepEqual(await pixelAt(3, 3), [200, 200, 200, 255]);
  assert.match((await call('smartFilterCommand', 1, 'deleteMasks', 'Delete Filter Mask')).error!, /no filter mask/);
  const c = (await call('smartFilterCommand', 1, 'clear', 'Clear Smart Filters')).result as FilterDoc;
  assert.deepEqual(filtersOf(c, 1), []);
  await call('undo');
  const u = (await call('undo')).result as FilterDoc;
  assert.ok(filtersOf(u, 1).every(f => f.enabled), 'undo restores the enabled stack');
});

test('a preset pattern copies into the document once and a pattern fill renders it', async () => {
  await call('init');
  await call('newDoc', 4, 4, 8, [128, 128, 128, 255]);
  const preset = { id: 'builtin.pattern.check', name: 'Check', width: 2, height: 2, channels: 1, data: Uint8Array.from([0, 255, 255, 0]) };
  const a = (await call('addDocumentPattern', preset)).result as { patterns: { id: string; name: string }[] };
  assert.deepEqual(a.patterns, [{ id: preset.id, name: 'Check' }]);
  const b = (await call('addDocumentPattern', preset)).result as { patterns: { id: string; name: string }[] };
  assert.deepEqual(b.patterns, a.patterns, 'a second pick reuses the id');
  const px = (await call('patternPixels', preset.id)).result as { width: number; height: number; data: ArrayBuffer };
  assert.deepEqual([px.width, px.height, ...new Uint8Array(px.data).slice(0, 8)], [2, 2, 0, 0, 0, 255, 255, 255, 255, 255]);
  const content = { type: 'pattern', pattern_id: preset.id, scale: 1, angle: 0, linked: true, offset: [0, 0] };
  const r = (await call('newFillLayer', 1, content, 'Pattern Fill', 'Pattern Fill')).result as { patterns: unknown[] };
  assert.equal(r.patterns.length, 1);
  assert.deepEqual([await pixelAt(0, 0), await pixelAt(1, 0)], [[0, 0, 0, 255], [255, 255, 255, 255]]);
  await call('undo');
  await call('undo');
  const again = (await call('newFillLayer', 1, content, 'Pattern Fill', 'Pattern Fill'));
  assert.equal(again.error, undefined, 'an undo that dropped the copy re-adds it on use');
  assert.match((await call('addDocumentPattern', { ...preset, data: new Uint8Array(3) })).error!, /pattern/);
});

test('a preset picked during a Layer Style preview survives the preview reruns and the commit', async () => {
  await call('init');
  await call('newDoc', 4, 4, 8, [128, 128, 128, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  const preset = { id: 'builtin.pattern.dot', name: 'Dot', width: 1, height: 1, channels: 4, data: Uint8Array.from([9, 8, 7, 255]) };
  await call('setLayerStyle', 1, emptyStyle(), defaultBlending(), 1, null, true);
  await call('addDocumentPattern', preset);
  const overlay = { ...defaultEffect('pattern_overlays', preset.id), present: true, enabled: true };
  const p = await call('setLayerStyle', 1, { ...emptyStyle(), pattern_overlays: [overlay] }, defaultBlending(), 1, null, true);
  assert.equal(p.error, undefined);
  const done = (await call('previewEnd', true)).result as { undoLabel: string; patterns: { id: string }[] };
  assert.deepEqual([done.undoLabel, done.patterns.map(x => x.id)], ['Layer Style', [preset.id]]);
  assert.deepEqual(await pixelAt(1, 1), [9, 8, 7, 255]);
});

test('Paths panel ops: Save Path names Path 1 then Path 2, vectorMask edits only the mask, undo labels', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const sq = (a: number, b: number) => ({
    fill_rule: 'nonzero', subpaths: [{ closed: true, op: 'combine', points: [[a, a], [b, a], [b, b], [a, b]].map(([x, y]) => [x, y, x, y, x, y]) }],
  });
  type Info = { paths: { id: number; name: string; work: boolean }[]; history: { labels: string[] }; layers: any[]; created?: number };
  const names = (r: { result?: unknown }) => (r.result as Info).paths.map(p => [p.name, p.work]);
  const work = (await call('setPath', 'document', 0, sq(1, 5), 'Make Work Path')).result as Info & { edited: number };
  await call('savePath', work.edited);
  const w2 = (await call('setPath', 'document', 0, sq(2, 6), 'Make Work Path')).result as Info & { edited: number };
  const saved = await call('savePath', w2.edited);
  assert.deepEqual(names(saved), [['Path 1', false], ['Path 2', false]]);

  const shape = (await call('convertPathToShape', 'document', w2.edited, [255, 0, 0])).result as Info;
  const sid = shape.created!;
  assert.equal(shape.layers.at(-1).name, 'Shape');
  assert.deepEqual(shape.layers.at(-1).shape.fill, { type: 'solid', color: [255, 0, 0] });
  const vm = { path: sq(0, 4), enabled: true, linked: true, inverted: false, density: 1, feather: 0 };
  const e = await call('setVectorMask', sid, vm);
  assert.equal(e.error, undefined, String(e.error));
  const r = (await call('setPath', 'vectorMask', sid, sq(3, 7), 'Edit Path')).result as Info;
  const n = r.layers.find(l => l.id === sid);
  assert.deepEqual(n.shape.path, sq(2, 6));
  assert.deepEqual(n.vector_mask.path, sq(3, 7));

  const sel = await call('makeSelectionFromPath', 'document', work.edited, 'new');
  assert.ok((sel.result as { selection: unknown }).selection);
  const labels = (await call('makeWorkPath')).result as Info;
  assert.deepEqual(labels.history.labels.slice(-6), ['Save Path', 'Convert Path to Shape', 'Vector Mask', 'Edit Path', 'Make Selection from Path', 'Make Work Path from Selection']);
});

test('artboards: first at (0,0) with the document size, moving one moves its layers and guides', async () => {
  await call('init');
  await call('newDoc', 64, 40, 8, null);
  type Info = { layers: any[]; guides: { id: number; pos: number }[]; width: number; created: number; history: { labels: string[] } };
  const a = (await call('newArtboard', 'Artboard 1', 64, 40, { type: 'white' })).result as Info;
  const ab = a.layers.find(l => l.id === a.created);
  assert.deepEqual(ab.artboard.rect, [0, 0, 64, 40]);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', true, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', { source: 'solid', rgba: [255, 0, 0, 255], mode: 'normal', opacity: 1, preserveTransparency: false }, 'Fill');
  await call('moveNode', 1, a.created, 0);
  const g = (await call('addGuide', 'x', 20, a.created)).result as Info & { created: number };
  await call('moveLayerBegin', a.created, false, 'Move');
  await call('moveLayerStep', 10, 0);
  const m = (await call('moveLayerCommit')).result as Info;
  assert.deepEqual(m.layers.find(l => l.id === a.created).artboard.rect, [10, 0, 74, 40]);
  assert.equal(m.guides.find(x => x.id === g.created)!.pos, 30);
  assert.deepEqual((await call('movingBounds', 1)).result, [14, 4, 8, 8]);
  assert.equal(m.width, 74, 'the canvas grows to cover the artboard');
  const second = (await call('newArtboard', 'Artboard 2', 20, 20, { type: 'white' })).result as Info;
  assert.equal(second.layers.find(l => l.id === second.created).artboard.rect[0], 174);
});

test('shape tools: Shape Layer, live edits, transforms keep or drop live, Shape Path and Fill Shape', async () => {
  await call('init');
  await call('newDoc', 200, 120, 8, null);
  type Info = { layers: any[]; paths: { work: boolean; path: { subpaths: { points: number[][] }[] } }[]; history: { labels: string[] }; created: number };
  const live = { type: 'rectangle', bounds: [10, 10, 110, 70], radii: [0, 0, 0, 0] };
  const fill = { type: 'solid', color: [255, 0, 0] };
  const a = (await call('newShape', { name: 'Rectangle', live, fill, stroke: null })).result as Info;
  const s = a.layers.at(-1);
  assert.equal(s.name, 'Rectangle');
  assert.deepEqual(s.shape.live, live);
  const radii = { ...live, radii: [20, 20, 20, 20] };
  const b = (await call('setShapes', [{ id: a.created, shape: { live: radii, fill, stroke: null } }], 'Corner Radius')).result as Info;
  assert.equal(b.layers.at(-1).shape.path.subpaths[0].points.length, 8);
  await call('transformBegin', a.created, 'layer', 'Free Transform');
  const c = (await call('transformCommit', [2, 0, -10, 0, 2, -10, 0, 0, 1])).result as Info;
  assert.deepEqual(c.layers.at(-1).shape.live.bounds, [10, 10, 210, 130], 'scale 200 % keeps live');
  const k = Math.cos(Math.PI / 18), n = Math.sin(Math.PI / 18);
  await call('transformBegin', a.created, 'layer', 'Free Transform');
  const d = (await call('transformCommit', [k, -n, 0, n, k, 0, 0, 0, 1])).result as Info;
  assert.equal(d.layers.at(-1).shape.live, null, 'rotate 10 degrees drops live');
  const p = (await call('shapePath', { type: 'ellipse', bounds: [0, 0, 20, 10] })).result as Info;
  assert.equal(p.paths.find(x => x.work)!.path.subpaths[0].points.length, 4);
  const h = (await call('fillShape', 1, { live: { type: 'rectangle', bounds: [150, 80, 160, 90], radii: [0, 0, 0, 0] }, fill: [0, 0, 255, 255], stroke: null })).result as Info;
  assert.deepEqual((await call('sample', 155, 85, 1, 1)).result, [0, 0, 255, 255]);
  assert.deepEqual(h.history.labels.slice(-6), ['Shape Layer', 'Corner Radius', 'Free Transform', 'Free Transform', 'Shape Path', 'Fill Shape']);
});

test('Combine Shapes, Pathfinder and Merge Shape Components are one undo step each', async () => {
  await call('init');
  await call('newDoc', 40, 20, 8, null);
  type Info = { layers: any[]; history: { labels: string[] }; created: number };
  const sq = (x: number) => ({ fill_rule: 'nonzero', subpaths: [{ closed: true, op: 'combine', points: [[x, 0, x, 0, x, 0], [x + 10, 0, x + 10, 0, x + 10, 0], [x + 10, 10, x + 10, 10, x + 10, 10], [x, 10, x, 10, x, 10]] }] });
  const red = { type: 'solid', color: [255, 0, 0] }, blue = { type: 'solid', color: [0, 0, 255] };
  const a = ((await call('newShape', { name: 'A', live: { type: 'rectangle', bounds: [0, 0, 10, 10], radii: [0, 0, 0, 0] }, fill: red, stroke: null })).result as Info).created;
  const b = ((await call('newShape', { name: 'B', path: sq(5), fill: blue, stroke: null })).result as Info).created;
  const u = (await call('combineShapes', [b, a], 'unite')).result as Info;
  assert.equal(u.created, a);
  assert.deepEqual(u.layers.map(l => l.name), ['Layer 1', 'A']);
  assert.equal(u.layers[1].shape.live, null);
  assert.deepEqual(u.layers[1].shape.fill, red, 'the bottom layer keeps its fill');
  assert.equal(u.history.labels.at(-1), 'Unite Shapes');
  const undone = (await call('undo')).result as Info;
  assert.deepEqual(undone.layers.map(l => l.name), ['Layer 1', 'A', 'B']);
  assert.match((await call('combineShapes', [a], 'unite')).error!, /two or more shape layers/);
  const two = { fill_rule: 'nonzero', subpaths: [...sq(0).subpaths, ...sq(5).subpaths] };
  const c = ((await call('newShape', { name: 'C', path: two, fill: red, stroke: null })).result as Info).created;
  const p = (await call('pathfinder', c, 'exclude')).result as Info;
  assert.equal(p.history.labels.at(-1), 'Exclude Overlapping Shapes');
  assert.equal(p.layers.at(-1).shape.path.subpaths.length, 2);
  const m = (await call('mergeShapeComponents', [c])).result as Info;
  assert.equal(m.history.labels.at(-1), 'Merge Shape Components');
});

test('vector mask edits, Rasterize Shape / Vector Mask, and Paste Shape Attributes on two layers', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  type Info = { layers: any[]; history: { labels: string[] }; created: number };
  const fill = { type: 'solid', color: [255, 0, 0] };
  const a = ((await call('newShape', { name: 'A', live: { type: 'ellipse', bounds: [4, 4, 40, 40] }, fill, stroke: null })).result as Info).created;
  const b = ((await call('newShape', { name: 'B', live: { type: 'ellipse', bounds: [20, 20, 60, 60] }, fill, stroke: null })).result as Info).created;
  const doc = [[0, 0, 0, 0, 0, 0], [64, 0, 64, 0, 64, 0], [64, 64, 64, 64, 64, 64], [0, 64, 0, 64, 0, 64]];
  const mask = { path: { fill_rule: 'nonzero', subpaths: [{ closed: true, op: 'combine', points: doc }] }, enabled: true, linked: true, inverted: true, density: 1, feather: 0 };
  const h = (await call('vectorMaskEdit', [{ id: a, mask }, { id: b, mask }], 'Hide All')).result as Info;
  assert.equal(h.history.labels.at(-1), 'Hide All', 'one step over both layers');
  assert.deepEqual(h.layers.find(l => l.id === b).vector_mask, mask);
  const r = (await call('rasterizeLayers', 'vectorMask', [a])).result as Info;
  assert.equal(r.history.labels.at(-1), 'Rasterize Vector Mask');
  const ra = r.layers.find(l => l.id === a);
  assert.equal(ra.vector_mask, null);
  assert.ok(ra.mask);
  const s = (await call('rasterizeLayers', 'shape', [a])).result as Info;
  assert.equal(s.layers.find(l => l.id === a).kind, 'pixel');
  assert.equal(s.history.labels.at(-1), 'Rasterize Shape');
  assert.match((await call('rasterizeLayers', 'shape', [a])).error!, /is not a shape layer/);
  const named = (await call('rasterizeLayers', 'vectorMask', [b], 'Rasterize Type Layer')).result as Info;
  assert.equal(named.history.labels.at(-1), 'Rasterize Type Layer', 'a passed label names the step');
  const stroke = { enabled: true, width: 3, align: 'center', cap: 'butt', join: 'miter', miter_limit: 4, dash: [], dash_offset: 0, content: { type: 'solid', color: [0, 0, 255] }, opacity: 1, blend: 'normal' };
  const c = ((await call('newShape', { name: 'C', live: { type: 'ellipse', bounds: [1, 1, 9, 9] }, fill, stroke: null })).result as Info).created;
  const p = (await call('setShapes', [b, c].map(id => ({ id, shape: { live: s.layers.find(l => l.id === id)?.shape?.live ?? { type: 'ellipse', bounds: [1, 1, 9, 9] }, fill, stroke } })), 'Paste Shape Attributes')).result as Info;
  assert.deepEqual([b, c].map(id => p.layers.find(l => l.id === id).shape.stroke.width), [3, 3]);
  assert.equal(p.history.labels.at(-1), 'Paste Shape Attributes');
});

test('layerCode writes a plain shape layer as SVG and CSS', async () => {
  await call('init');
  await call('newDoc', 200, 120, 8, null);
  type Info = { created: number };
  const id = ((await call('newShape', { name: 'R', live: { type: 'rectangle', bounds: [10, 10, 110, 70], radii: [0, 0, 0, 0] }, fill: { type: 'solid', color: [255, 0, 0] }, stroke: null })).result as Info).created;
  const svg = (await call('layerCode', id, 'svg')).result as { text: string; rasterFallback: boolean };
  assert.equal(svg.rasterFallback, false);
  assert.match(svg.text, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="100" height="60" viewBox="10 10 100 60"><path d="M 10 10 C /);
  assert.match(svg.text, / fill="rgb\(255, 0, 0\)" /);
  const css = (await call('layerCode', id, 'css')).result as { text: string };
  assert.match(css.text, /^\.photobaer-layer \{\n {2}position: absolute;\n {2}left: 10px;\n {2}top: 10px;\n {2}width: 100px;\n {2}height: 60px;\n/);
});

test('a type edit session: New Type Layer, one Edit Type Layer on commit, empty commit and cancel remove the layer', async () => {
  await call('init');
  await call('newDoc', 200, 100, 8, null);
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  const { newText } = await import('./shell/typesession.ts');
  type Info = { history: { labels: string[] }; layers: { id: number; name: string; kind: string; text?: { text: string } }[] };
  type Begun = { id: number; layout: string; doc: Info };
  const opts = { family: 'Noto Sans', style: 'Regular', size: 28, color: [0, 0, 0] as [number, number, number], alignment: 'left' as const, orientation: 'horizontal' as const };
  const t0 = newText(opts, { type: 'point' }, [10, 60]);
  const b = (await call('typeBegin', { text: t0, above: 0 })).result as Begun;
  assert.deepEqual(b.doc.history.labels.slice(-1), ['New Type Layer']);
  assert.equal(JSON.parse(b.layout).lines.length, 1, 'an empty layer has one caret line');
  const t1 = { ...t0, text: 'Hi', runs: [{ ...t0.runs[0], length: 2 }], paragraphs: [{ ...t0.paragraphs[0], length: 2 }] };
  const u = (await call('typeUpdate', t1, 'Hi')).result as { layout: string; doc: Info };
  assert.equal(JSON.parse(u.layout).lines[0].glyphs.length, 2);
  const c = (await call('typeCommit')).result as Info;
  assert.deepEqual(c.history.labels.slice(-2), ['New Type Layer', 'Edit Type Layer']);
  const layer = c.layers.find(l => l.id === b.id)!;
  assert.deepEqual([layer.kind, layer.name, layer.text?.text], ['text', 'Hi', 'Hi']);

  // An unchanged existing layer commits without a step; an empty commit deletes it.
  await call('typeBegin', { id: b.id });
  assert.equal(((await call('typeCommit')).result as Info).history.labels.length, c.history.labels.length);
  await call('typeBegin', { id: b.id });
  await call('typeUpdate', { ...t1, text: 'Ho' }, 'Ho', true);
  await call('typeUpdate', t1, 'Hi', false);
  const back = (await call('typeCommit')).result as Info;
  assert.equal(back.history.labels.length, c.history.labels.length, 'edits undone back to the start record no step');
  assert.equal(back.layers.find(l => l.id === b.id)?.text?.text, 'Hi');
  await call('typeBegin', { id: b.id });
  await call('typeUpdate', t0, '');
  const e = (await call('typeCommit')).result as Info;
  assert.equal(e.layers.some(l => l.id === b.id), false);
  assert.equal(e.history.labels.at(-1), 'Edit Type Layer');

  // Cancel on a new layer removes it with a Cancel Type Edit step.
  const n = (await call('typeBegin', { text: t0, above: 0 })).result as Begun;
  await call('typeUpdate', t1, 'Hi');
  const x = (await call('typeCancel')).result as Info;
  assert.equal(x.layers.some(l => l.id === n.id), false);
  assert.deepEqual(x.history.labels.slice(-2), ['New Type Layer', 'Cancel Type Edit']);

  // Any other op commits an open session first and reports it.
  const m = (await call('typeBegin', { text: t0, above: 0 })).result as Begun;
  await call('typeUpdate', t1, 'Hi');
  const before = events.length;
  const r = (await call('addLayer', 0)).result as Info;
  assert.ok(r.history.labels.includes('Edit Type Layer'));
  assert.ok(r.layers.some(l => l.id === m.id));
  assert.ok(events.slice(before).some(ev => (ev as { event: string }).event === 'typeCommitted'));
});

test('panel reads right after a new type layer keep its session open', async () => {
  await call('init');
  await call('newDoc', 200, 100, 8, [255, 255, 255, 255]);
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  const { newText } = await import('./shell/typesession.ts');
  const t0 = newText({ family: 'Noto Sans', style: 'Regular', size: 28, color: [0, 0, 0], alignment: 'left', orientation: 'horizontal' }, { type: 'point' }, [10, 60]);
  const { id } = (await call('typeBegin', { text: t0, above: 0 })).result as { id: number };
  const before = events.length;
  for (const [op, ...args] of [['layerThumbs', [id], 26], ['navigatorThumb', 64], ['histogram', 0]] as [string, ...unknown[]][]) await call(op, ...args);
  assert.equal(events.slice(before).some(ev => (ev as { event: string }).event === 'typeCommitted'), false);
  const t1 = { ...t0, text: 'Hi', runs: [{ ...t0.runs[0], length: 2 }], paragraphs: [{ ...t0.paragraphs[0], length: 2 }] };
  await call('typeUpdate', t1, 'Hi');
  const c = (await call('typeCommit')).result as { layers: { id: number; text?: { text: string } }[] };
  assert.equal(c.layers.find(l => l.id === id)?.text?.text, 'Hi');
});

test('a type mask commit makes the text coverage the selection and removes the temporary layer', async () => {
  await call('init');
  await call('newDoc', 200, 100, 8, null);
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  const { newText } = await import('./shell/typesession.ts');
  type Info = { history: { labels: string[] }; layers: { id: number }[]; selection: { bounds: number[] | null } | null };
  const opts = { family: 'Noto Sans', style: 'Regular', size: 28, color: [0, 0, 0] as [number, number, number], alignment: 'left' as const, orientation: 'horizontal' as const };
  const t0 = newText(opts, { type: 'point' }, [10, 60]);
  const t1 = { ...t0, text: 'Hi', runs: [{ ...t0.runs[0], length: 2 }], paragraphs: [{ ...t0.paragraphs[0], length: 2 }] };
  const b = (await call('typeBegin', { text: t0, above: 0, mask: true })).result as { id: number; doc: Info };
  assert.equal(b.doc.layers.length, 2, 'the temporary layer exists while typing');
  await call('typeUpdate', t1, 'Hi');
  const c = (await call('typeCommit')).result as Info;
  assert.equal(c.layers.length, 1);
  assert.equal(c.history.labels.at(-1), 'Type Mask');
  const [x, y, w, h] = c.selection!.bounds!;
  assert.ok(x >= 10 && w > 15 && y > 30 && y + h <= 62, `text-sized bounds ${c.selection!.bounds}`);

  // Whitespace-only mask text has no outline: nothing is recorded and the worker stays usable.
  await call('typeBegin', { text: t0, above: 0, mask: true });
  await call('typeUpdate', { ...t0, text: ' ', runs: [{ ...t0.runs[0], length: 1 }], paragraphs: [{ ...t0.paragraphs[0], length: 1 }] }, ' ');
  const ws = await call('addLayer', 0);
  assert.equal(ws.error, undefined);
  assert.equal((ws.result as Info).layers.length, 2, 'the temporary mask layer is gone, one new layer');
  const del = (await call('deleteNode', (ws.result as { created: number }).created)).result as Info;

  // Empty mask text records nothing.
  const n = del.history.labels.length;
  await call('typeBegin', { text: t0, above: 0, mask: true });
  const e = (await call('typeCommit')).result as Info;
  assert.equal(e.history.labels.length, n);
  assert.equal(e.layers.length, 1);
});

test('type commands: conversions keep the text in place, work path, convert to shape, set many and update all are one step each', async () => {
  await call('init');
  await call('newDoc', 300, 200, 8, null);
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  const { newText } = await import('./shell/typesession.ts');
  type Node = { id: number; name: string; kind: string; opacity: number; text?: { shape: { type: string; box?: number[] }; runs: { size: number }[] } };
  type Info = { history: { labels: string[] }; layers: Node[]; paths: { work: boolean }[] };
  type Layout = { transform: number[]; lines: { x: number; y: number; width: number }[] };
  const opts = { family: 'Noto Sans', style: 'Regular', size: 28, color: [200, 0, 0] as [number, number, number], alignment: 'center' as const, orientation: 'horizontal' as const };
  const make = async (shape: object, s: string) => {
    const t0 = newText(opts, shape, [20, 30]);
    const id = ((await call('typeBegin', { text: t0, above: 0 })).result as { id: number }).id;
    await call('typeUpdate', { ...t0, text: s, runs: [{ ...t0.runs[0], length: s.length }], paragraphs: [{ ...t0.paragraphs[0], length: s.length }] }, s);
    await call('typeCommit');
    return id;
  };
  const anchor = async (id: number) => {
    const l = JSON.parse((await call('typeLayout', id)).result as string) as Layout, n = l.lines[0], m = l.transform;
    const x = n.x + n.width / 2, y = n.y;
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  };
  const box = await make({ type: 'paragraph', box: [0, 0, 200, 80] }, 'Hello there');
  const before = await anchor(box);
  const p = (await call('typeConvert', [box], 'point')).result as Info;
  assert.equal(p.history.labels.at(-1), 'Convert to Point Text');
  assert.equal(p.layers.find(l => l.id === box)!.text!.shape.type, 'point');
  const after = await anchor(box);
  assert.ok(Math.abs(after[0] - before[0]) < 0.01 && Math.abs(after[1] - before[1]) < 0.01, `${before} -> ${after}`);
  const q = (await call('typeConvert', [box], 'paragraph')).result as Info;
  assert.equal(q.history.labels.at(-1), 'Convert to Paragraph Text');
  assert.equal(q.layers.find(l => l.id === box)!.text!.shape.type, 'paragraph');

  const w = (await call('typeWorkPath', box)).result as Info;
  assert.equal(w.history.labels.at(-1), 'Create Work Path');
  assert.ok(w.paths.some(x => x.work));

  const two = await make({ type: 'point' }, 'Two');
  const n0 = q.history.labels.length;
  const cur = (w.layers.find(l => l.id === box)!.text)!;
  const big = (t: typeof cur) => ({ ...t, runs: t.runs.map(r => ({ ...r, size: 40 })) });
  const twoText = ((await call('typeBegin', { id: two })).result as { doc: Info }).doc.layers.find(l => l.id === two)!.text!;
  await call('typeCancel');
  const m = (await call('typeSetMany', [[box, big(cur)], [two, big(twoText)]], 'Font Size')).result as Info;
  assert.equal(m.history.labels.at(-1), 'Font Size');
  assert.deepEqual([box, two].map(id => m.layers.find(l => l.id === id)!.text!.runs[0].size), [40, 40]);

  const u = (await call('typeRenderAll')).result as Info;
  assert.equal(u.history.labels.at(-1), 'Update All Text Layers');
  const s = (await call('typeToShape', [two])).result as Info;
  assert.equal(s.history.labels.at(-1), 'Convert to Shape');
  const shape = s.layers.find(l => l.id === two)!;
  assert.deepEqual([shape.kind, shape.name], ['shape', 'Two']);
  assert.ok(s.history.labels.length > n0);
});

test('glyphCells is app scope: it survives newDoc/closeDoc and rasterizes an ASCII range', async () => {
  await call('init');
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  await call('newDoc', 64, 64, 8, null);
  await call('closeDoc');
  type Cells = { missing: boolean; size: number; cells: { gid: number; cp: number | null; name: string }[]; data: ArrayBuffer };
  const r = await call('glyphCells', 'Noto Sans', 'Regular', { from: 32, to: 126 });
  const c = r.result as Cells;
  assert.equal(c.missing, false);
  assert.equal(c.size, 30);
  assert.ok(c.cells.some(cell => cell.cp === 65 && cell.name === 'A'));
  assert.equal(c.data.byteLength, c.cells.length * 900);
});

test('text styles, Insert Glyph and missing-font replacement land as one step each through typeSetMany', async () => {
  await call('init');
  await call('newDoc', 300, 200, 8, null);
  for (const f of ['NotoSans-Regular', 'NotoSans-Bold', 'NotoSerif-Regular']) await call('fontAdd', readFileSync(new URL(`../public/fonts/${f}.ttf`, import.meta.url)), 'bundled');
  const { newText } = await import('./shell/typesession.ts');
  const { newStyle, appendText, substituteFonts } = await import('./shell/typecommands.ts');
  type Run = { family: string; style: string; size: number; length: number };
  type Text = { text: string; runs: Run[]; paragraphs: Run[] };
  type Info = { history: { labels: string[] }; layers: { id: number; text?: Text }[] };
  const make = async (family: string, style: string, size: number, s: string) => {
    const t0 = newText({ family, style, size, color: [0, 0, 0], alignment: 'left', orientation: 'horizontal' }, { type: 'point' }, [20, 60]);
    const id = ((await call('typeBegin', { text: t0, above: 0 })).result as { id: number }).id;
    await call('typeUpdate', { ...t0, text: s, runs: [{ ...t0.runs[0], length: s.length }], paragraphs: [{ ...t0.paragraphs[0], length: s.length }] }, s);
    return ((await call('typeCommit')).result as Info).layers.find(l => l.id === id)!.text! as Text & { id?: never };
  };
  const src = await make('Noto Sans', 'Bold', 40, 'Src');
  const a = await make('Noto Sans', 'Regular', 20, 'One'), b = await make('Noto Sans', 'Regular', 20, 'Two');
  const info = (await call('typeRenderAll')).result as Info;
  const [ia, ib] = info.layers.filter(l => l.text && ['One', 'Two'].includes(l.text.text)).map(l => l.id);

  // A character style saved from run 0 applies to every run of both layers in one step.
  const st = newStyle([], 'character', 'Head', src.runs[0] as never, src.paragraphs[0] as never);
  const put = (t: Text) => ({ ...t, runs: t.runs.map(r => ({ ...r, ...st.character, length: r.length })) });
  const n0 = info.history.labels.length;
  const s = (await call('typeSetMany', [[ia, put(a)], [ib, put(b)]], 'Apply Head')).result as Info;
  assert.deepEqual(s.history.labels.slice(n0), ['Apply Head']);
  assert.deepEqual([ia, ib].map(id => { const r = s.layers.find(l => l.id === id)!.text!.runs[0]; return [r.style, r.size]; }), [['Bold', 40], ['Bold', 40]]);

  // Insert Glyph with no session grows the text at its end.
  const one = s.layers.find(l => l.id === ia)!.text!;
  const g = (await call('typeSetMany', [[ia, appendText(one as never, 'é')]], 'Insert Glyph')).result as Info;
  assert.equal(g.history.labels.at(-1), 'Insert Glyph');
  const grown = g.layers.find(l => l.id === ia)!.text!;
  assert.deepEqual([grown.text, grown.runs.at(-1)!.length, grown.paragraphs.at(-1)!.length], ['Oneé', 4, 4]);

  // A layer set in a missing face re-renders in the replacement face.
  const m = await make('Missing Sans', 'Regular', 28, 'Hello');
  const mid = ((await call('typeRenderAll')).result as Info).layers.find(l => l.text?.text === 'Hello')!.id;
  assert.deepEqual((await call('fontMissing', [['Missing Sans', 'Regular']])).result, [['Missing Sans', 'Regular']]);
  const ink = async (id: number) => { const row = []; for (let x = 20; x < 110; x++) row.push(((await call('sample', x, 50, 1, id)).result as number[])[3]); return row.join(); };
  await make('Noto Serif', 'Regular', 28, 'Hello');
  const sid = ((await call('typeRenderAll')).result as Info).layers.find(l => l.text?.text === 'Hello' && l.text.runs[0].family === 'Noto Serif')!.id;
  const w0 = await ink(mid);
  const r = (await call('typeSetMany', [[mid, substituteFonts(m as never, [{ source: { family: 'Missing Sans', style: 'Regular' }, target: { family: 'Noto Serif', style: 'Regular' } }])]], 'Resolve Missing Fonts')).result as Info;
  assert.equal(r.history.labels.at(-1), 'Resolve Missing Fonts');
  assert.equal(r.layers.find(l => l.id === mid)!.text!.runs[0].family, 'Noto Serif');
  const w1 = await ink(mid);
  assert.notEqual(w1, w0, 'the fallback face pixels are gone');
  assert.equal(w1, await ink(sid));
});

test('applyFilter runs a registry filter as one step, previews in a session, and Fade mixes it back', async () => {
  await call('init');
  const schema = (await call('filterSchema')).result as { id: string; label: string }[];
  assert.ok(schema.some(s => s.id === 'gaussian_blur' && s.label === 'Gaussian Blur'));
  await call('newDoc', 8, 8, 8, [200, 100, 50, 255]);
  const none = await call('fade', 1, { opacity: 50, mode: 'normal' });
  assert.equal(none.error, 'There is nothing to fade.');
  await call('applyFilter', 1, 'pixels', { kind: 'stylize.solarize', params: {} }, 'Solarize', true, [0, 0, 4, 4], 1);
  assert.deepEqual(await px(1, 1), [110, 200, 100, 255], 'the preview filters inside the view rect');
  assert.deepEqual(await px(6, 6), [200, 100, 50, 255], 'and leaves the rest');
  await call('previewEnd', false);
  const r = await call('applyFilter', 1, 'pixels', { kind: 'stylize.solarize', params: {} }, 'Solarize');
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'Solarize');
  assert.deepEqual(await px(6, 6), [110, 200, 100, 255]);
  const f = await call('fade', 1, { opacity: 50, mode: 'normal' });
  assert.equal((f.result as { undoLabel: string }).undoLabel, 'Fade');
  const [red, green, blue] = await px(6, 6);
  assert.ok(Math.abs(red! - 155) <= 1 && Math.abs(green! - 150) <= 1 && Math.abs(blue! - 75) <= 1, `half faded, got ${[red, green, blue]}`);
});

test('moving a large layer stays fast while undo snapshots grow the wasm heap', () => {
  const e = new Engine(4000, 3000, 8);
  const id = e.add_layer('L', 0);
  e.fill(id, 'pixels', 255, 255, 255, 255);
  let ms = 0;
  for (let i = 0; i < 4; i++) {
    e.snapshot();
    const t0 = performance.now();
    e.offset_layer(id, 60, 40);
    ms = performance.now() - t0;
  }
  e.free();
  assert.ok(ms < 200, `4th move took ${Math.round(ms)} ms`);
});

type Thumb = { id: number; key: string; w: number; h: number; data: ArrayBuffer };
const thumbs = async (ids: number[], size: number) => (await call('layerThumbs', ids, size)).result as Thumb[];

test('layerThumbs renders the layer over the whole canvas; the key changes only with the layer', async () => {
  await call('init');
  await call('newDoc', 200, 100, 8, null);
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  const [a] = await thumbs([1], 26);
  assert.deepEqual([a.w, a.h, a.data.byteLength], [26, 13, 26 * 13 * 4]);
  assert.deepEqual([...new Uint8Array(a.data, (6 * 26 + 13) * 4, 4)], [255, 0, 0, 255]);
  assert.equal((await thumbs([1], 26))[0].key, a.key);
  await call('fillEx', 1, 'pixels', solid([0, 0, 255, 255]), 'Fill');
  assert.notEqual((await thumbs([1], 26))[0].key, a.key);
});

test('layerThumbs keys change when a smart object is moved or a type layer is edited', async () => {
  await call('init');
  await call('newDoc', 200, 100, 8, [255, 255, 255, 255]);
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  const s = ((await call('placeSmart', 1, png(), false)).result as { created: number }).created;
  const k1 = (await thumbs([s], 26))[0].key;
  await call('moveLayerBegin', s, false, 'Move');
  await call('moveLayerStep', 5, 0);
  await call('moveLayerCommit');
  assert.notEqual((await thumbs([s], 26))[0].key, k1);

  const { newText } = await import('./shell/typesession.ts');
  const opts = { family: 'Noto Sans', style: 'Regular', size: 28, color: [0, 0, 0] as [number, number, number], alignment: 'left' as const, orientation: 'horizontal' as const };
  const t0 = newText(opts, { type: 'point' }, [10, 60]);
  const id = ((await call('typeBegin', { text: t0, above: 0 })).result as { id: number }).id;
  const t1 = { ...t0, text: 'Hi', runs: [{ ...t0.runs[0], length: 2 }], paragraphs: [{ ...t0.paragraphs[0], length: 2 }] };
  await call('typeUpdate', t1, 'Hi');
  await call('typeCommit');
  const k2 = (await thumbs([id], 26))[0];
  assert.ok(new Uint8Array(k2.data).some(v => v), 'the text layer renders pixels');
  await call('typeBegin', { id });
  await call('typeUpdate', { ...t1, text: 'Ho' }, 'Ho');
  await call('typeCommit');
  assert.notEqual((await thumbs([id], 26))[0].key, k2.key);
});

test('layerThumbs timing: one 8000x6000 layer at size 52', async () => {
  await call('init');
  await call('newDoc', 8000, 6000, 8, null);
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  const t = performance.now();
  const [a] = await thumbs([1], 52);
  console.log(`layerThumbs 8000x6000 size 52: ${(performance.now() - t).toFixed(1)} ms`);
  assert.deepEqual([a.w, a.h], [52, 39]);
});

type Clip = { w: number; h: number; data: ArrayBuffer };
type Pasted = { created: number; undoLabel: string; selection: unknown; layers: { id: number; name: string; mask: unknown }[] };
const at1 = async (x: number, y: number, id: number | null) => (await call('sample', x, y, 1, id)).result as number[];

test('Color Settings > Desaturate Monitor Colors changes only the display, for every document', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'off', grayPolicy: 'off', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: true, dither: false, desaturateOn: true, desaturateBy: 50 };
  const shown = async () => [...new Uint8Array(((await call('displayTile', 0, 0, 0)).result as { data: ArrayBuffer }).data).subarray(0, 3)];
  await call('newDoc', 8, 8, 8, [255, 0, 0, 255]);
  await call('setColorSettings', s);
  assert.deepEqual(await shown(), [166, 38, 38], 'an open document');
  await call('newDoc', 8, 8, 8, [255, 0, 0, 255]);
  assert.deepEqual(await shown(), [166, 38, 38], 'a new document');
  assert.deepEqual((await call('sample', 1, 1, 1, null)).result, [255, 0, 0, 255], 'the numbers stay');
  await call('setColorSettings', { ...s, desaturateOn: false });
  assert.deepEqual(await shown(), [255, 0, 0]);
  await call('setColorSettings', null);
});

test('a loaded profile works as the working RGB space', async () => {
  await call('init');
  const e = new Engine(4, 4, 8);
  e.assign_profile('Display P3', new Uint8Array());
  const q3 = e.pixels_profile_icc().slice();
  e.free();
  const at = q3.findIndex((v, i) => v === 0 && q3[i + 1] === 0x50 && q3[i + 2] === 0 && q3[i + 3] === 0x33);
  q3[at + 1] = 0x51;
  assert.equal(((await call('loadProfile', q3)).result as { name: string }).name, 'Display Q3');
  const s = { rgb: 'Display Q3', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: true, dither: false };
  await call('setColorSettings', s);
  const d = await call('newDoc', 8, 8, 8, null);
  assert.equal(d.error, undefined);
  assert.equal((d.result as { profile: { name: string } | null }).profile?.name, 'Display Q3');
  await call('setColorMode', { mode: 'gray' });
  const back = (await call('setColorMode', { mode: 'rgb' })).result as { profile: { name: string } | null };
  assert.equal(back.profile?.name, 'Display Q3', 'RGB Color converts to the loaded working space');
  await call('setColorSettings', null);
});

test('Paste into a document with another profile converts the pixels; the same profile keeps them', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: true, dither: false };
  await call('setColorSettings', s);
  await call('newDoc', 16, 16, 8, [100, 150, 50, 255]);
  await call('convertToProfile', 'Adobe RGB (1998)', { intent: 'relativeColorimetric', blackPointCompensation: true, dither: false, flatten: false });
  const adobe = await at1(5, 5, null);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('copy', 1, false, false);
  const same = (await call('paste', 1, 'inPlace', null)).result as Pasted;
  assert.deepEqual(await at1(1, 1, same.created), adobe, 'same profile: unchanged');
  await call('newDoc', 16, 16, 8, null);
  const p = (await call('paste', 1, 'inPlace', null)).result as Pasted;
  const got = await at1(1, 1, p.created);
  assert.ok(got.slice(0, 3).every((v, i) => Math.abs(v - [100, 150, 50][i]) <= 1), `back to the sRGB numbers: ${got} (Adobe RGB ${adobe})`);
  await call('setColorSettings', null);
});

test('Paste asks on a profile mismatch when the Color Settings say so; copies carry the profile of tagged documents only', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, askWhenPasting: true, intent: 'relativeColorimetric', bpc: true, dither: false };
  await call('setColorSettings', s);
  await call('newDoc', 16, 16, 8, [100, 150, 50, 255]);
  await call('assignProfile', 'Adobe RGB (1998)');
  const c = (await call('copy', 1, false, false)).result as { clip: { icc?: Uint8Array } };
  assert.ok(c.clip.icc && c.clip.icc.length > 0, 'the system clipboard PNG gets the profile');
  await call('newDoc', 16, 16, 8, null);
  const q = (await call('paste', 1, 'inPlace', null)).result as { pasted: boolean; ask?: { source: string; doc: string } };
  assert.deepEqual([q.pasted, q.ask], [false, { source: 'Adobe RGB (1998)', doc: 'sRGB IEC61966-2.1' }]);
  const kept = (await call('paste', 1, 'inPlace', null, 'keep')).result as Pasted;
  assert.deepEqual((await at1(1, 1, kept.created)).slice(0, 3), [100, 150, 50], "Don't Convert keeps the numbers");
  await call('setColorSettings', { ...s, rgbPolicy: 'off' });
  await call('newDoc', 16, 16, 8, [1, 2, 3, 255]);
  assert.equal(((await call('copy', 1, false, false)).result as { clip: { icc?: Uint8Array } }).clip.icc, undefined, 'untagged');
  await call('setColorSettings', null);
});

test('Copy then Paste adds a layer above with the pixels centred; Paste in Place keeps the origin', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const c = (await call('copy', 1, false, false)).result as { clip: Clip; undoLabel: string };
  assert.deepEqual([c.clip.w, c.clip.h, c.undoLabel], [8, 8, 'Rectangular Marquee']);
  const p = (await call('paste', 1, 'paste', null)).result as Pasted;
  assert.deepEqual([p.undoLabel, p.layers.length, p.layers.at(-1)!.id, p.layers.at(-1)!.name], ['Paste', 2, p.created, 'Layer 2']);
  assert.deepEqual((await call('movingBounds', p.created)).result, [28, 28, 8, 8]);
  assert.deepEqual(await at1(28, 28, p.created), RED);
  assert.deepEqual(await at1(27, 28, p.created), [0, 0, 0, 0]);
  const q = (await call('paste', p.created, 'inPlace', null)).result as Pasted;
  assert.deepEqual((await call('movingBounds', q.created)).result, [4, 4, 8, 8]);
  assert.equal(q.layers.at(-1)!.id, q.created);
});

test('Cut clears the selected pixels in one Cut step that undo restores', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const r = (await call('copy', 1, false, true)).result as { clip: Clip; history: { labels: string[] } };
  assert.deepEqual(r.history.labels, ['Fill', 'Rectangular Marquee', 'Cut']);
  assert.deepEqual([r.clip.w, r.clip.h, new Uint8Array(r.clip.data).slice(0, 4).join()], [8, 8, RED.join()]);
  assert.equal((await at1(5, 5, 1))[3], 0);
  assert.deepEqual(await at1(20, 20, 1), RED);
  await call('undo');
  assert.deepEqual(await at1(5, 5, 1), RED);
});

test('Copy multiplies by a feathered selection and refuses non-pixel layers and empty areas', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 10, y: 10, w: 20, h: 20 }, 'new', false, 5, 'Rectangular Marquee');
  const c = (await call('copy', 1, false, false)).result as { clip: Clip };
  const a = new Uint8Array(c.clip.data).filter((_, i) => i % 4 === 3);
  assert.ok(a.some(v => v > 0 && v < 255), 'partial alpha at the feathered edge');
  assert.equal(a[Math.floor(c.clip.h / 2) * c.clip.w + Math.floor(c.clip.w / 2)], 255);
  const grp = (await call('addGroup', 1)).result as { created: number };
  assert.match((await call('copy', grp.created, false, false)).error ?? '', /pixel layer/);
  const l = (await call('addLayer', 1)).result as { created: number };
  assert.match((await call('copy', l.created, false, false)).error ?? '', /empty/);
});

test('Copy Merged takes the visible composite; Copy without a selection takes the layer content', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  const l = (await call('addLayer', 1)).result as { created: number };
  await call('select', { kind: 'rect', x: 0, y: 0, w: 32, h: 64 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', l.created, 'pixels', [0, 0, 255, 255]);
  await call('selectCommand', 'deselect');
  const m = ((await call('copy', l.created, true, false)).result as { clip: Clip }).clip;
  const d = new Uint8Array(m.data);
  assert.deepEqual([m.w, m.h, d.slice(0, 4).join(), d.slice(40 * 4, 40 * 4 + 4).join()], [64, 64, '0,0,255,255', RED.join()]);
  const own = ((await call('copy', l.created, false, false)).result as { clip: Clip }).clip;
  assert.deepEqual([own.w, own.h], [32, 64]);
});

test('Paste Into masks the new layer to the selection and deselects', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('copy', 1, false, false);
  await call('select', { kind: 'rect', x: 22, y: 22, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  const p = (await call('paste', 1, 'into', null)).result as Pasted;
  assert.deepEqual([p.undoLabel, p.selection, !!p.layers.at(-1)!.mask], ['Paste Into', null, true]);
  assert.deepEqual((await call('movingBounds', p.created)).result, [20, 20, 8, 8]);
  await call('setProps', 1, { visible: false });
  assert.equal((await at1(21, 21, null))[3], 0, 'masked outside the selection');
  assert.deepEqual(await at1(23, 23, null), RED);
  assert.deepEqual(await at1(21, 21, p.created), RED);
});

test('Paste Outside masks the new layer to the inverted selection and deselects', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('copy', 1, false, false);
  await call('selectCommand', 'deselect');
  assert.match((await call('paste', 1, 'outside', null)).error ?? '', /selection/);
  await call('select', { kind: 'rect', x: 22, y: 22, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  const p = (await call('paste', 1, 'outside', null)).result as Pasted;
  assert.deepEqual([p.undoLabel, p.selection, !!p.layers.at(-1)!.mask], ['Paste Outside', null, true]);
  assert.deepEqual((await call('movingBounds', p.created)).result, [20, 20, 8, 8]);
  await call('setProps', 1, { visible: false });
  assert.deepEqual(await at1(21, 21, null), RED, 'shown outside the selection');
  assert.equal((await at1(23, 23, null))[3], 0, 'hidden inside the selection');
});

type HistDoc = { undoLabel: string | null; redoLabel: string | null; toggleRedo: boolean; hasClipboard: boolean; dirty: boolean; history: { labels: string[]; current: number } };

test('Toggle Last State undoes, then redoes its own undo; any other history change makes it undo again', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  assert.equal(((await call('toggleLastState')).result as HistDoc).undoLabel, null, 'nothing to toggle');
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const a = (await call('toggleLastState')).result as HistDoc;
  assert.deepEqual([a.undoLabel, a.redoLabel, a.toggleRedo], ['Fill', 'Rectangular Marquee', true]);
  const b = (await call('toggleLastState')).result as HistDoc;
  assert.deepEqual([b.undoLabel, b.redoLabel, b.toggleRedo], ['Rectangular Marquee', null, false]);
  const c = (await call('toggleLastState')).result as HistDoc;
  assert.deepEqual([c.undoLabel, c.toggleRedo], ['Fill', true]);
  const n = (await call('command', 'fill', 1, 'pixels', [0, 0, 255, 255])).result as HistDoc;
  assert.deepEqual([n.history.labels, n.toggleRedo], [['Fill', 'Fill'], false], 'a new step drops the redo and the toggle');
  const d = (await call('toggleLastState')).result as HistDoc;
  assert.deepEqual([d.history.current, d.redoLabel], [1, 'Fill'], 'after a new step it undoes');
  await call('undo');
  const e = (await call('toggleLastState')).result as HistDoc;
  assert.equal(e.history.current, 0, 'after a plain undo it undoes again');
});

test('Purge Histories drops every undo and redo step and keeps the document state; Purge Clipboard empties the copy buffer', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const cp = (await call('copy', 1, false, false)).result as HistDoc;
  assert.equal(cp.hasClipboard, true);
  await call('undo');
  const h = (await call('purge', 'histories')).result as HistDoc;
  assert.deepEqual([h.undoLabel, h.redoLabel, h.history.labels, h.hasClipboard, h.dirty], [null, null, [], true, true]);
  assert.deepEqual(await at1(30, 30, 1), RED);
  const c = (await call('purge', 'clipboard')).result as HistDoc;
  assert.equal(c.hasClipboard, false);
  assert.equal(((await call('paste', 1, 'paste', null)).result as { pasted: boolean }).pasted, false);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('copy', 1, false, false);
  const all = (await call('purge', 'all')).result as HistDoc;
  assert.deepEqual([all.history.labels, all.hasClipboard], [[], false]);
});

test('Define Brush Preset samples the merged image in the selection bounds as darkness = opacity', async () => {
  await call('init');
  await call('newDoc', 64, 32, 8, [255, 255, 255, 255]);
  await rectLayer(1, 10, 10, 4, 4, [0, 0, 0, 255]);
  type Tip = { tip: { width: number; height: number; alpha: Uint8Array } };
  const whole = ((await call('brushTipSample')).result as Tip).tip;
  assert.deepEqual([whole.width, whole.height, whole.alpha.length], [64, 32, 64 * 32]);
  await call('select', { kind: 'rect', x: 8, y: 8, w: 16, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const r = (await call('brushTipSample')).result as Tip & HistDoc;
  assert.deepEqual([r.tip.width, r.tip.height], [16, 8]);
  assert.deepEqual([r.tip.alpha[2 * 16 + 2], r.tip.alpha[0]], [255, 0], 'black is opaque, white transparent');
  assert.equal(r.undoLabel, 'Rectangular Marquee', 'no history step');
});

test('Define Pattern samples a rectangular selection and refuses a feathered one', async () => {
  await call('init');
  await call('newDoc', 64, 32, 8, [255, 255, 255, 255]);
  await rectLayer(1, 10, 10, 4, 4, [255, 0, 0, 255]);
  type Pat = { pattern: { width: number; height: number; data: Uint8Array }; selectionRect: boolean };
  const whole = ((await call('patternSample')).result as Pat).pattern;
  assert.deepEqual([whole.width, whole.height, whole.data.length], [64, 32, 64 * 32 * 4]);
  const s = (await call('select', { kind: 'rect', x: 8, y: 8, w: 16, h: 8 }, 'new', false, 0, 'Rectangular Marquee')).result as Pat;
  assert.equal(s.selectionRect, true);
  const r = (await call('patternSample')).result as Pat;
  assert.deepEqual([r.pattern.width, r.pattern.height, Array.from(r.pattern.data.slice((2 * 16 + 2) * 4, (2 * 16 + 3) * 4))], [16, 8, [255, 0, 0, 255]]);
  const f = (await call('select', { kind: 'rect', x: 8, y: 8, w: 16, h: 8 }, 'new', false, 3, 'Rectangular Marquee')).result as Pat;
  assert.equal(f.selectionRect, false);
  assert.match((await call('patternSample')).error ?? '', /rectangular/);
});

test('Layer via Copy adds the selected pixels in place as one step and leaves the clipboard alone', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('copy', 1, false, false);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const v = (await call('layerViaCopy', 1)).result as Pasted;
  assert.deepEqual([v.undoLabel, v.layers.length, v.layers.at(-1)!.id, v.layers.at(-1)!.name], ['Layer via Copy', 2, v.created, 'Layer 2']);
  assert.deepEqual((await call('movingBounds', v.created)).result, [4, 4, 8, 8]);
  const p = (await call('paste', 1, 'inPlace', null)).result as Pasted;
  assert.deepEqual((await call('movingBounds', p.created)).result, [0, 0, 4, 4]);
  await call('undo');
  assert.equal(((await call('undo')).result as Pasted).layers.length, 1);
});

test('Paste of an external image keeps its full size; one sized like the internal clipboard pastes the internal one', async () => {
  const psd = (w: number, h: number, rgba: number[]) => {
    const src = new Engine(w, h, 8);
    for (let tx = 0; tx < Math.ceil(w / 256); tx++) for (let ty = 0; ty < Math.ceil(h / 256); ty++) {
      const t = new Uint8Array(256 * 256 * 4);
      for (let i = 0; i < t.length; i += 4) t.set(rgba, i);
      src.set_tile_rgba8(1, tx, ty, t);
    }
    try { return exportPsd(src).bytes; } finally { src.free(); }
  };
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const big = (await call('paste', 1, 'paste', psd(300, 200, [0, 255, 0, 255]))).result as Pasted;
  assert.deepEqual((await call('movingBounds', big.created)).result, [-118, -68, 300, 200]);
  assert.deepEqual(await at1(0, 0, big.created), [0, 255, 0, 255]);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('copy', 1, false, false);
  const same = (await call('paste', 1, 'inPlace', psd(8, 8, [0, 0, 255, 255]))).result as Pasted;
  assert.deepEqual((await call('movingBounds', same.created)).result, [4, 4, 8, 8]);
  assert.deepEqual(await at1(4, 4, same.created), RED);
});

type Tab = { key: string; docId: number; width: number; parents: string[]; layers: { id: number }[]; undoLabel: string | null; redoLabel: string | null; docs: { key: string; name: string; active: boolean }[]; created: number };
const res = async (p: Promise<{ result?: unknown; error?: string }>) => { const r = await p; assert.equal(r.error, undefined); return r.result as Tab; };
const activeKeys = (t: Tab) => t.docs.filter(d => d.active).map(d => d.key);
// Closes every open tab so the document tab tests see only their own documents.
async function closeAll() {
  for (let i = 0; i < 1000 && (await call('closeDoc')).result; i++);
}

test('new documents open as tabs; the newest is active and the others stay open', async () => {
  await call('init');
  await closeAll();
  const a = await res(call('newDoc', 16, 16, 8, null));
  const b = await res(call('newDoc', 32, 16, 8, null));
  assert.notEqual(a.key, b.key);
  assert.deepEqual(b.docs.map(d => d.key), [a.key, b.key]);
  assert.deepEqual(activeKeys(b), [b.key]);
  assert.equal(b.width, 32);
});

test('documentDisplayTile reads an inactive document without switching or settling active sessions', async () => {
  await call('init');
  await closeAll();
  const red = await res(call('newDoc', 12, 10, 8, [255, 0, 0, 255]));
  const blue = await res(call('newDoc', 8, 6, 8, [0, 0, 255, 255]));
  const read = (await call('documentDisplayTile', red.key, 0, 0, 0)).result as {
    key: string; version: number; width: number; height: number; depth: number; maxLevel: number; data: ArrayBuffer | null;
  };
  assert.deepEqual({ key: read.key, width: read.width, height: read.height, depth: read.depth }, { key: red.key, width: 12, height: 10, depth: 8 });
  assert.equal(typeof read.version, 'number');
  assert.equal(typeof read.maxLevel, 'number');
  assert.deepEqual([...new Uint8Array(read.data!).subarray(0, 4)], [255, 0, 0, 255]);

  const tip = (await call('tipAdd', 3, 3, new Uint8Array(9).fill(255))).result as number;
  assert.equal((await call('strokeBegin', 1, 'pixels', tipParams(tip), 'Brush')).error, undefined);
  assert.equal((await call('documentDisplayTile', red.key, 0, 0, 0)).error, undefined);
  assert.equal((await call('strokeTo', Float64Array.from([4, 4, 1]))).error, undefined, 'the background read leaves the stroke open');
  const stroked = await res(call('strokeEnd'));
  assert.equal(stroked.key, blue.key);
  assert.equal(stroked.undoLabel, 'Brush');

  assert.equal((await call('fillEx', 1, 'pixels', solid([0, 255, 0, 255]), 'Fill', true)).error, undefined);
  assert.equal((await call('documentDisplayTile', red.key, 0, 0, 0)).error, undefined);
  assert.equal((await call('fillEx', 1, 'pixels', solid([255, 255, 0, 255]), 'Fill', true)).error, undefined, 'the background read leaves the preview open');
  const cancelled = await res(call('previewEnd', false));
  assert.equal(cancelled.key, blue.key);
  assert.equal(cancelled.undoLabel, 'Brush');

  for (const tile of [[-1, 0, 0], [0, -1, 0], [0, 0, -1]]) {
    const activeTile = await call('displayTile', ...tile);
    const backgroundTile = await call('documentDisplayTile', red.key, ...tile);
    assert.equal(!!backgroundTile.error, !!activeTile.error, `validation matches displayTile for ${tile.join('/')}`);
    if (!activeTile.error) {
      assert.equal((activeTile.result as { data: ArrayBuffer | null }).data, null);
      assert.equal((backgroundTile.result as { data: ArrayBuffer | null }).data, null);
    }
  }
  await res(call('closeDoc', red.key));
  assert.match((await call('documentDisplayTile', red.key, 0, 0, 0)).error ?? '', /no longer open/i);
});

test('keyed inspection reads inactive native pixels without switching or settling active sessions', async () => {
  await call('init');
  await closeAll();
  const red = await res(call('newDoc', 12, 10, 8, [255, 0, 0, 255]));
  const blue = await res(call('newDoc', 8, 6, 8, [0, 0, 255, 255]));
  const histogram = (await call('documentHistogram', red.key, null)).result as { key: string; version: number; histogram: Uint32Array };
  assert.equal(histogram.key, red.key);
  assert.equal(histogram.histogram.length, 1024);
  assert.equal(histogram.histogram[256 + 255], 120);
  assert.equal(histogram.histogram[512], 120);
  assert.equal(histogram.histogram[768], 120);
  const sample = (await call('documentSample', red.key, 4, 4, 3, null)).result as { key: string; version: number; color: number[] };
  assert.deepEqual(sample.color, [255, 0, 0, 255]);

  const tip = (await call('tipAdd', 3, 3, new Uint8Array(9).fill(255))).result as number;
  assert.equal((await call('strokeBegin', 1, 'pixels', tipParams(tip), 'Brush')).error, undefined);
  assert.equal((await call('documentHistogram', red.key, null)).error, undefined);
  assert.equal((await call('documentSample', red.key, 4, 4, 1, null)).error, undefined);
  assert.equal((await call('strokeTo', Float64Array.from([4, 4, 1]))).error, undefined);
  const stroked = await res(call('strokeEnd'));
  assert.equal(stroked.key, blue.key);
  assert.equal(stroked.undoLabel, 'Brush');

  assert.equal((await call('fillEx', 1, 'pixels', solid([0, 255, 0, 255]), 'Fill', true)).error, undefined);
  assert.equal((await call('documentHistogram', red.key, null)).error, undefined);
  assert.equal((await call('documentSample', red.key, 4, 4, 5, null)).error, undefined);
  const cancelled = await res(call('previewEnd', false));
  assert.equal(cancelled.key, blue.key);
  assert.equal(cancelled.undoLabel, 'Brush');

  assert.match((await call('documentSample', red.key, NaN, 0, 1, null)).error ?? '', /coordinate/i);
  assert.match((await call('documentSample', red.key, 0, 0, 7, null)).error ?? '', /sample size/i);
  assert.match((await call('documentHistogram', red.key, 9999)).error ?? '', /pixel layer/i);
  await res(call('closeDoc', red.key));
  assert.match((await call('documentHistogram', red.key, null)).error ?? '', /no longer open/i);
  assert.match((await call('documentSample', red.key, 0, 0, 1, null)).error ?? '', /no longer open/i);
});

test('switchDoc keeps each document its own layers and undo/redo history, with a new docId each time', async () => {
  await call('init');
  await closeAll();
  const a0 = await res(call('newDoc', 16, 16, 8, null));
  await res(call('addLayer', 0));
  const b0 = await res(call('newDoc', 32, 32, 8, null));
  await res(call('addLayer', 0));
  const b1 = await res(call('addLayer', 0));
  const a1 = await res(call('switchDoc', a0.key));
  assert.equal(a1.key, a0.key);
  assert.deepEqual(activeKeys(a1), [a0.key]);
  assert.equal(a1.width, 16);
  assert.equal(a1.layers.length, 2);
  assert.equal(a1.undoLabel, 'New Layer');
  assert.ok(a1.docId > b1.docId);
  const a2 = await res(call('undo'));
  assert.equal(a2.layers.length, 1);
  assert.equal(a2.redoLabel, 'New Layer');
  const b2 = await res(call('switchDoc', b0.key));
  assert.ok(b2.docId > a2.docId);
  assert.equal(b2.layers.length, 3);
  assert.equal(b2.redoLabel, null);
  await res(call('undo'));
  const a3 = await res(call('switchDoc', a0.key));
  assert.ok(a3.docId > b2.docId);
  assert.equal(a3.layers.length, 1);
  assert.equal(a3.redoLabel, 'New Layer');
  assert.equal((await res(call('redo'))).layers.length, 2);
  const b3 = await res(call('switchDoc', b0.key));
  assert.equal(b3.layers.length, 2);
  assert.equal(b3.redoLabel, 'New Layer');
  const again = await res(call('switchDoc', b0.key));
  assert.ok(again.docId > b3.docId, 'even a switch to the active document renumbers it');
  assert.match((await callAt(b3.docId, 'addLayer', 0)).error ?? '', /document changed/);
  assert.ok((await call('switchDoc', 'nope')).error);
});

test('closeDoc activates the right neighbour, else the left one; closing the last gives no document', async () => {
  await call('init');
  await closeAll();
  const a = await res(call('newDoc', 8, 8, 8, null));
  const b = await res(call('newDoc', 8, 8, 8, null));
  const c = await res(call('newDoc', 8, 8, 8, null));
  await res(call('switchDoc', b.key));
  const r1 = await res(call('closeDoc'));
  assert.deepEqual(r1.docs.map(d => d.key), [a.key, c.key]);
  assert.deepEqual(activeKeys(r1), [c.key]);
  const r2 = await res(call('closeDoc', a.key));
  assert.deepEqual(r2.docs.map(d => d.key), [c.key]);
  assert.equal(r2.key, c.key);
  assert.equal(r2.docId, r1.docId, 'closing another tab keeps the active document id');
  const d = await res(call('newDoc', 8, 8, 8, null));
  const r3 = await res(call('closeDoc', d.key));
  assert.deepEqual(activeKeys(r3), [c.key], 'the rightmost tab closes to its left neighbour');
  assert.equal((await call('closeDoc')).result, null);
  assert.equal((await call('closeDoc')).result, null);
  assert.ok((await call('closeDoc', c.key)).error);
});

test('switching documents commits an open move session on the document it belongs to', async () => {
  await call('init');
  await closeAll();
  const a = await res(call('newDoc', 16, 16, 8, [255, 0, 0, 255]));
  await call('layerFromBackground', 1, { name: 'Background' });
  const b = await res(call('newDoc', 16, 16, 8, null));
  await res(call('switchDoc', a.key));
  await res(call('moveLayerBegin', 1, false, 'Move'));
  await res(call('moveLayerStep', 3, 0));
  const sb = await res(call('switchDoc', b.key));
  assert.equal(sb.undoLabel, null, 'the move never lands on the other document');
  const sa = await res(call('switchDoc', a.key));
  assert.equal(sa.undoLabel, 'Move');
});

test('Edit Contents stays open in its tab across switches', async () => {
  await call('init');
  await closeAll();
  const a = await res(call('newDoc', 8, 8, 8, [255, 255, 255, 255]));
  const l = await res(call('addLayer', 1));
  await res(call('command', 'fill', l.created, 'pixels', [0, 128, 0, 255]));
  const c = await res(call('convertToSmart', [l.created]));
  await res(call('editContents', c.created));
  const b = await res(call('newDoc', 8, 8, 8, null));
  assert.deepEqual(b.parents, []);
  assert.deepEqual(b.docs.map(d => d.name), ['Untitled', 'Untitled']);
  const back = await res(call('switchDoc', a.key));
  assert.deepEqual(back.parents, ['Untitled']);
  const closed = await res(call('smartEditClose', 'discard'));
  assert.deepEqual(closed.parents, []);
  assert.equal(closed.undoLabel, 'Convert to Smart Object');
});

test('moveDoc reorders tabs and keeps the active document and its layers', async () => {
  await call('init');
  await closeAll();
  const a = await res(call('newDoc', 8, 8, 8, null));
  const b = await res(call('newDoc', 16, 8, 8, null));
  const c = await res(call('newDoc', 24, 8, 8, null));
  await res(call('switchDoc', b.key));
  const m = await res(call('moveDoc', c.key, 0));
  assert.deepEqual(m.docs.map(d => d.key), [c.key, a.key, b.key]);
  assert.equal(m.key, b.key);
  assert.equal(m.width, 16);
  const end = await res(call('moveDoc', c.key, 9));
  assert.deepEqual(end.docs.map(d => d.key), [a.key, b.key, c.key]);
  assert.deepEqual(activeKeys(end), [b.key]);
  const next = await res(call('closeDoc'));
  assert.equal(next.key, c.key);
  assert.ok((await call('moveDoc', 'nope', 0)).error);
});

test('a failing open or new document keeps every tab and the active one', async () => {
  await call('init');
  await closeAll();
  const a = await res(call('newDoc', 8, 8, 8, null));
  const b = await res(call('newDoc', 8, 8, 8, null));
  await res(call('switchDoc', a.key));
  assert.ok((await call('openFile', new File([new Uint8Array([1, 2, 3])], 'bad.psd'))).error);
  assert.ok((await call('newDoc', 0, 0, 8, null)).error);
  const now = await res(call('redo'));
  assert.deepEqual(now.docs.map(d => d.key), [a.key, b.key]);
  assert.equal(now.key, a.key);
});

type DirtyTab = Omit<Tab, 'docs'> & { dirty: boolean; docs: { key: string; name: string; active: boolean; dirty: boolean }[] };
const dirtyOf = async (op: string, ...args: unknown[]) => (await res(call(op, ...args))) as DirtyTab;

test('dirty: new and opened documents are clean; a history step dirties; undo to the saved state cleans again', async () => {
  await call('init');
  await closeAll();
  const n = await dirtyOf('newDoc', 16, 16, 8, null);
  assert.equal(n.dirty, false);
  assert.equal((await dirtyOf('addLayer', 0)).dirty, true);
  assert.equal((await dirtyOf('undo')).dirty, false);
  assert.equal((await dirtyOf('redo')).dirty, true);
  await dirtyOf('undo');
  await dirtyOf('addLayer', 0);
  assert.equal((await dirtyOf('undo')).dirty, false, 'undo of the one new step is the original state');
  await dirtyOf('redo');
  const { blob } = (await call('savePsd')).result as { blob: Blob };
  const o = await dirtyOf('openFile', new File([blob], 'x.psd'));
  assert.equal(o.dirty, false);
  assert.equal(o.docs.find(d => d.active)!.dirty, false);
});

test('openFile with an Import PDF mode and bit depth converts before the first step: clean, no undo steps', async () => {
  await call('init');
  await closeAll();
  await dirtyOf('newDoc', 16, 16, 8, null);
  const { blob } = (await call('savePsd')).result as { blob: Blob };
  type I = DirtyTab & { depth: number; resolution: number; mode: { kind: string } | null; gray: boolean; history: { labels: string[] } };
  const o = (await res(call('openFile', new File([blob], 'page.psd'), undefined, 150, { mode: 'cmyk', depth: 16 }))) as I;
  assert.deepEqual([o.mode?.kind, o.depth, o.resolution], ['cmyk', 16, 150]);
  assert.deepEqual([o.dirty, o.undoLabel, o.history.labels.length], [false, null, 0]);
  const g = (await res(call('openFile', new File([blob], 'gray.psd'), undefined, 72, { mode: 'gray', depth: 8 }))) as I;
  assert.deepEqual([g.gray, g.depth, g.dirty, g.undoLabel], [true, 8, false, null]);
});

test('dirty: savePsd cleans the document, export does not, saveEnd(false) restores', async () => {
  await call('init');
  await closeAll();
  await dirtyOf('newDoc', 16, 16, 8, null);
  await dirtyOf('addLayer', 0);
  await call('exportImage', 'image/png');
  assert.equal((await dirtyOf('saveEnd', true)).dirty, true, 'export leaves it dirty');
  await call('savePsd');
  assert.equal((await dirtyOf('saveEnd', true)).dirty, false);
  const edited = await dirtyOf('addLayer', 0);
  assert.equal(edited.dirty, true);
  await call('savePsd');
  assert.equal((await dirtyOf('saveEnd', true)).dirty, false);
  assert.equal((await dirtyOf('undo')).dirty, true, 'one step before the saved state');
  assert.equal((await dirtyOf('redo')).dirty, false, 'back to exactly the saved state');
  await dirtyOf('addLayer', 0);
  await call('savePsd');
  assert.equal((await dirtyOf('saveEnd', false)).dirty, true, 'a cancelled picker puts the previous state back');
});

test('dirty: a background tab keeps its own flag across switches', async () => {
  await call('init');
  await closeAll();
  const a = await dirtyOf('newDoc', 8, 8, 8, null);
  await dirtyOf('addLayer', 0);
  const b = await dirtyOf('newDoc', 8, 8, 8, null);
  assert.deepEqual(b.docs.map(d => d.dirty), [true, false]);
  const a2 = await dirtyOf('switchDoc', a.key);
  assert.equal(a2.dirty, true);
  assert.deepEqual(a2.docs.map(d => d.dirty), [true, false]);
  await dirtyOf('undo');
  const b2 = await dirtyOf('switchDoc', b.key);
  assert.deepEqual(b2.docs.map(d => d.dirty), [false, false]);
});

// Tile files per autosave folder, by object identity of their data (a rewrite replaces it).
async function tileFiles() {
  const docs = await (await root.getDirectoryHandle('autosave')).getDirectoryHandle('docs');
  return new Map([...docs.entries].map(([k, d]) => [k, new Map([...(d as FakeDir).entries].map(([n, f]) => [n, (f as { data: Uint8Array }).data]))]));
}

test('autosave keeps every tab: switching writes no tiles, an edit rewrites only its own document, a closed tab leaves after the next commit', async () => {
  await call('init');
  await closeAll();
  const a = await res(call('newDoc', 300, 16, 8, [255, 0, 0, 255]));
  const b = await res(call('newDoc', 16, 300, 8, [0, 0, 255, 255]));
  await settle();
  const before = await tileFiles();
  assert.deepEqual([...before.keys()].sort(), [a.key, b.key].sort());
  assert.ok(before.get(a.key)!.size > 0 && before.get(b.key)!.size > 0);
  await res(call('switchDoc', a.key));
  await settle();
  const switched = await tileFiles();
  for (const k of [a.key, b.key]) assert.deepEqual(switched.get(k), before.get(k), 'switching rewrites no tile');
  const session = (await (await Autosave.fromRoot(root as unknown as FileSystemDirectoryHandle)).load())!;
  assert.equal(session.active, a.key);
  assert.deepEqual(session.docs.map(d => d.key), [a.key, b.key]);
  assert.equal((await call('command', 'fill', 1, 'pixels', [0, 255, 0, 255])).error, undefined);
  await new Promise(r => setTimeout(r, 1300));
  const edited = await tileFiles();
  assert.deepEqual(edited.get(b.key), before.get(b.key), 'the background tab is not rewritten');
  assert.ok([...edited.get(a.key)!].some(([n, d]) => before.get(a.key)!.get(n) !== d), 'the edited tab wrote new tiles');
  await res(call('closeDoc', b.key));
  await settle();
  assert.deepEqual([...(await tileFiles()).keys()], [a.key]);
  assert.deepEqual((await (await Autosave.fromRoot(root as unknown as FileSystemDirectoryHandle)).load())!.docs.map(d => d.key), [a.key]);
});

test('removing a tip after Edit Contents closed in a tab that was switched away and back skips the freed contents engine', async () => {
  await call('init');
  await closeAll();
  const a = await res(call('newDoc', 8, 8, 8, [255, 255, 255, 255]));
  const l = await res(call('addLayer', 1));
  await call('command', 'fill', l.created, 'pixels', [0, 128, 0, 255]);
  const c = await res(call('convertToSmart', [l.created]));
  await res(call('editContents', c.created));
  const id = (await call('tipAdd', 3, 3, new Uint8Array(9).fill(255))).result as number;
  const b = await res(call('newDoc', 8, 8, 8, null));
  await res(call('switchDoc', a.key));
  await res(call('smartEditClose', 'discard'));
  assert.equal((await call('tipRemove', id)).error, undefined);
  assert.ok((await call('brushPreview', tipParams(id), 64, 32)).error, 'the tip is gone');
  await res(call('switchDoc', b.key));
});

test('Layer via Cut moves the selected pixels to a new layer and clears only the selection, one step', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  const v = (await call('layerViaCut', 1)).result as Pasted;
  assert.deepEqual([v.undoLabel, v.layers.length, v.layers.at(-1)!.id], ['Layer via Cut', 2, v.created]);
  assert.deepEqual((await call('movingBounds', v.created)).result, [4, 4, 8, 8]);
  assert.deepEqual(await at1(5, 5, v.created), RED);
  assert.deepEqual(await at1(5, 5, 1), CLEAR);
  assert.deepEqual(await at1(20, 20, 1), RED);
  const u = (await call('undo')).result as Pasted;
  assert.equal(u.layers.length, 1);
  assert.deepEqual(await at1(5, 5, 1), RED);
});

test('on the Background, Layer via Cut and moving or transforming selected pixels leave the background color', async () => {
  const BLUE = [0, 0, 255, 255];
  const start = async () => {
    await call('init');
    await call('newDoc', 64, 64, 8, [255, 0, 0, 255]);
    await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  };
  await start();
  assert.equal((await call('layerViaCut', 1, [0, 0, 255])).error, undefined);
  assert.deepEqual([await at1(5, 5, 1), await at1(20, 20, 1)], [BLUE, RED]);
  await start();
  await res(call('movePixelsBegin', 1, 'Move Selection', false, [0, 0, 255]));
  await res(call('movePixelsStep', 20, 0));
  await res(call('movePixelsCommit'));
  assert.deepEqual([await at1(5, 5, 1), await at1(25, 5, 1)], [BLUE, RED]);
  await start();
  await res(call('transformBegin', 1, 'pixels', 'Free Transform', 2048, false, [0, 0, 255]));
  await res(call('transformCommit', [1, 0, 20, 0, 1, 0, 0, 0, 1]));
  assert.deepEqual([await at1(5, 5, 1), await at1(25, 5, 1)], [BLUE, RED]);
});

test('Layer via Cut without a selection errors and adds no step', async () => {
  await call('init');
  const n = (await call('newDoc', 64, 64, 8, null)).result as { version: number; undoLabel: string | null };
  assert.ok((await call('layerViaCut', 1)).error);
  assert.equal(((await call('undo')).result as { undoLabel: string | null }).undoLabel, n.undoLabel);
});

test('deleteHiddenLayers removes hidden layers and groups anywhere in one step; undo restores them', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const a = ((await call('addLayer', 1)).result as { created: number }).created;
  const g = ((await call('addGroup', a)).result as { created: number }).created;
  const inner = ((await call('addLayer', g)).result as { created: number }).created;
  await call('moveNode', inner, g, 0);
  const b = ((await call('addLayer', g)).result as { created: number }).created;
  await call('moveNode', b, g, 1);
  await call('setProps', a, { visible: false });
  await call('setProps', b, { visible: false });
  const ids = (l: { id: number; children?: unknown[] }[]): number[] => l.flatMap(x => [x.id, ...ids((x.children ?? []) as { id: number; children?: unknown[] }[])]);
  const r = (await call('deleteHiddenLayers')).result as Pasted;
  assert.equal(r.undoLabel, 'Delete Hidden Layers');
  assert.deepEqual(ids(r.layers), [1, g, inner]);
  const u = (await call('undo')).result as Pasted;
  assert.deepEqual(ids(u.layers).sort(), [1, a, g, inner, b].sort());
});

test('deleteHiddenLayers without hidden layers adds no step', async () => {
  await call('init');
  const n = (await call('newDoc', 64, 64, 8, null)).result as { undoLabel: string | null };
  const r = (await call('deleteHiddenLayers')).result as { undoLabel: string | null };
  assert.equal(r.undoLabel, n.undoLabel);
});

test('every tab reports its mode and depth', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  const d = (await call('newDoc', 32, 32, 16, null)).result as { docs: { mode: string; depth: number }[] };
  assert.deepEqual(d.docs.slice(-2).map(t => [t.mode, t.depth]), [['RGB', 8], ['RGB', 16]]);
});

test('a proofed tab names its proof: (RGB/8/CMYK)', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  type T = { docs: { active: boolean; proof: string | null }[] };
  const proof = (r: unknown) => (r as T).docs.find(t => t.active)!.proof;
  assert.equal(proof((await call('setView', { proofColors: false })).result), null);
  assert.equal(proof((await call('setView', { proofColors: true })).result), 'CMYK');
  const custom = { id: 'custom', profile: 'Adobe RGB (1998)', intent: 'relativeColorimetric', bpc: true, preserveNumbers: false, simulatePaper: false, simulateBlackInk: false };
  assert.equal(proof((await call('setView', { setup: custom })).result), 'Adobe RGB (1998)');
  const before = (await call('newDoc', 32, 32, 8, null)).result as T;
  assert.deepEqual(before.docs.slice(-2).map(t => t.proof), ['Adobe RGB (1998)', null], 'per tab');
  await call('setView', { proofColors: false });
});

type Named = DirtyTab & { name: string };
test('setDocName renames the tab without a history step and keeps the dirty state', async () => {
  await call('init');
  await closeAll();
  await dirtyOf('newDoc', 8, 8, 8, null);
  const r = await dirtyOf('setDocName', 'photo') as Named;
  assert.equal(r.name, 'photo');
  assert.equal(r.docs.find(d => d.active)!.name, 'photo');
  assert.equal(r.dirty, false);
  assert.equal(r.undoLabel, null);
  await dirtyOf('addLayer', 0);
  const d = await dirtyOf('setDocName', 'other');
  assert.equal(d.dirty, true);
  assert.equal(d.undoLabel, 'New Layer');
});

test('revertDoc replaces the active tab with the file under a new key at the same place: same name, history cleared, clean', async () => {
  await call('init');
  await closeAll();
  const n = await dirtyOf('newDoc', 8, 8, 8, null);
  const { blob } = (await call('savePsd')).result as { blob: Blob };
  await call('saveEnd', true);
  await dirtyOf('addLayer', 0);
  const edited = await dirtyOf('addLayer', 0);
  assert.equal(edited.layers.length, 3);
  await dirtyOf('newDoc', 8, 8, 8, null);
  await dirtyOf('switchDoc', n.key);
  assert.ok((await call('revertDoc', new File([blob], 'x.psd'), 'other')).error, 'another tab became active');
  const r = (await res(call('revertDoc', new File([blob], 'x.psd'), n.key))) as Named & { warnings: string[] };
  assert.notEqual(r.key, n.key, 'a new key: the autosave folder of the old key holds other pixels under the same tile ids');
  assert.equal(r.docs[0].key, r.key);
  assert.ok(!r.docs.some(d => d.key === n.key));
  assert.equal(r.docs.length, 2);
  assert.equal(r.name, 'Untitled');
  assert.equal(r.layers.length, 1);
  assert.equal(r.dirty, false);
  assert.equal(r.undoLabel, null);
  assert.notEqual(r.docId, edited.docId);
  assert.deepEqual(r.warnings, []);
  assert.ok((await call('revertDoc', new File([new Uint8Array([1, 2, 3])], 'bad.psd'), r.key)).error);
  const after = await dirtyOf('addLayer', 0);
  assert.equal(after.layers.length, 2, 'a failed revert keeps the reverted document');
  // A rasterized SVG reverts at the resolution its Rasterize dialog chose.
  const ppi = (await res(call('revertDoc', new File([blob], 'x.psd'), after.key, 150))) as Named & { resolution: number };
  assert.equal(ppi.resolution, 150);
});

test('saveEnd(false) restores only the tab whose save it ends; a save under Edit Contents changes nothing', async () => {
  await call('init');
  await closeAll();
  const a = await dirtyOf('newDoc', 8, 8, 8, null);
  await dirtyOf('addLayer', 0);
  await call('savePsd');
  await dirtyOf('saveEnd', true);
  await dirtyOf('addLayer', 0);
  await call('savePsd');
  const b = await dirtyOf('newDoc', 8, 8, 8, null);
  assert.equal((await dirtyOf('saveEnd', false)).dirty, false, 'B keeps its own clean state');
  assert.equal((await dirtyOf('switchDoc', a.key)).dirty, true, "A's failed save leaves A dirty");
  await call('savePsd');
  assert.equal((await dirtyOf('saveEnd', true)).dirty, false);
  await call('command', 'fill', 1, 'pixels', [0, 128, 0, 255]);
  const c = (await call('convertToSmart', [1])).result as SmartDoc;
  await call('savePsd');
  await dirtyOf('saveEnd', true);
  const opened = await dirtyOf('editContents', c.created);
  assert.equal(opened.dirty, false);
  await call('savePsd');
  assert.equal((await dirtyOf('saveEnd', false)).dirty, false, 'a nested save leaves the outer state as it was');
  await call('smartEditClose', 'discard');
  void b;
});

test('navigatorThumb returns the flattened composite at the long side, keeping the aspect', async () => {
  await call('init');
  await call('newDoc', 1000, 500, 8, null);
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  const r = (await call('navigatorThumb', 200)).result as { w: number; h: number; data: ArrayBuffer };
  assert.deepEqual([r.w, r.h, r.data.byteLength], [200, 100, 200 * 100 * 4]);
  assert.deepEqual([...new Uint8Array(r.data, (50 * 200 + 100) * 4, 4)], [255, 0, 0, 255]);
  await call('newDoc', 60, 40, 8, [0, 255, 0, 255]);
  const s = (await call('navigatorThumb', 200)).result as { w: number; h: number };
  assert.deepEqual([s.w, s.h], [60, 40]);
});

test('a Filter Gallery smart filter keeps its stack and pixels through an autosave restore', async () => {
  await call('init');
  await call('newDoc', 24, 24, 8, [40, 160, 220, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('convertForSmartFilters', 1);
  const stack = [
    { kind: 'gallery.texture.grain', enabled: true, params: { intensity: 60, contrast: 50, grainType: 'speckle' } },
    { kind: 'gallery.artistic.cutout', enabled: false, params: { levels: 3, edgeSimplicity: 4, edgeFidelity: 2 } },
  ];
  const d = (await call('applyFilter', 1, 'pixels', { kind: 'gallery.filter_gallery', params: { stack, seed: 7 } }, 'Filter Gallery')).result as FilterDoc & { layers: { smart?: { filters: { filter: { params: { stack: unknown } } }[] } }[] };
  const before = await Promise.all([[3, 4], [17, 9], [20, 20]].map(([x, y]) => pixelAt(x, y)));
  assert.deepEqual(filtersOf(d, 1).map(f => f.filter.kind), ['gallery.filter_gallery']);
  const { manifest, e } = await restored();
  assert.deepEqual(manifest.layers.find((l: { id: number }) => l.id === 1).smart.filters[0].filter.params.stack, stack);
  const t = e.flatten_tile_rgba8(0, 0)!;
  const at = ([x, y]: number[]) => [...t.subarray((y * 256 + x) * 4, (y * 256 + x) * 4 + 4)];
  assert.deepEqual([[3, 4], [17, 9], [20, 20]].map(at), before, 'the restored smart filter renders the same pixels');
  e.free();
});

test('Liquify commits one step, then a smart filter that re-edits and survives an autosave restore', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('select', { kind: 'rect', x: 0, y: 0, w: 16, h: 32 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('selectCommand', 'deselect');
  const brush = { tool: 'forwardWarp', size: 24, density: 50, pressure: 100, rate: 80, mode: 'revert' };
  const warp = [{ op: 'begin', brush, x: 10, y: 16 }, { op: 'to', x: 16, y: 16 }, { op: 'to', x: 22, y: 16 }, { op: 'end' }];
  const v = (await call('liquifyBegin', 1, 64, 4, null)).result as { w: number; h: number; scale: number; cols: number; disp: Float32Array };
  assert.deepEqual([v.w, v.h, v.scale, v.cols], [32, 32, 1, 9]);
  assert.ok(v.disp.every(n => n === 0));
  const after = (await call('liquifyEdit', 1, warp, true)).result as { data: ArrayBuffer; disp: Float32Array };
  assert.deepEqual([...new Uint8Array(after.data, (16 * 32 + 18) * 4, 4)], [255, 0, 0, 255], 'the preview shows red pushed right');
  const d = (await call('liquifyCommit', 1, null)).result as FilterDoc;
  assert.equal(d.undoLabel, 'Liquify');
  assert.deepEqual(await pixelAt(18, 16), [255, 0, 0, 255]);
  await call('undo');
  assert.deepEqual(await pixelAt(18, 16), [255, 255, 255, 255]);

  await call('convertForSmartFilters', 1);
  await call('liquifyBegin', 1, 64, 4, null);
  await call('liquifyEdit', 1, warp, false);
  const s = (await call('liquifyCommit', 1, null)).result as FilterDoc;
  const [f] = filtersOf(s, 1);
  assert.equal(f.filter.kind, 'liquify');
  await call('liquifyBegin', 1, 64, 8, f.id);
  await call('liquifyEdit', 1, [{ op: 'begin', brush: { ...brush, tool: 'bloat' }, x: 8, y: 8 }, { op: 'end' }], false);
  const s2 = (await call('liquifyCommit', 1, f.id)).result as FilterDoc;
  assert.deepEqual(filtersOf(s2, 1).map(f => f.filter.kind), ['liquify'], 're-editing replaces the mesh in place');
  const pts = [[18, 16], [8, 8], [25, 3]];
  const before = await Promise.all(pts.map(([x, y]) => pixelAt(x, y)));
  assert.deepEqual(before[0], [255, 0, 0, 255]);
  const { manifest, e } = await restored();
  const mesh = manifest.layers.find((l: { id: number }) => l.id === 1).smart.filters[0].filter.params.mesh;
  assert.ok(manifest.blobs.includes(mesh), 'the mesh blob is saved');
  const t = e.flatten_tile_rgba8(0, 0)!;
  const at = ([x, y]: number[]) => [...t.subarray((y * 256 + x) * 4, (y * 256 + x) * 4 + 4)];
  assert.deepEqual(pts.map(at), before, 'the restored smart filter renders the same pixels');
  e.free();
});

test('Face-Aware Liquify: the face field warps the preview, clears with null and commits as one Liquify step', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 16, h: 32 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('selectCommand', 'deselect');
  const v = (await call('liquifyBegin', 1, 64, 4, null)).result as { cols: number; rows: number };
  const shift = new Float32Array(v.cols * v.rows * 2).map((_, i) => (i % 2 ? 0 : -6));
  const red = (r: { data: ArrayBuffer }) => [...new Uint8Array(r.data, (16 * 32 + 18) * 4, 4)];
  assert.deepEqual(red((await call('liquifyEdit', 1, [{ op: 'face', disp: shift }], false)).result as { data: ArrayBuffer }), [255, 0, 0, 255], 'red pushed right');
  assert.deepEqual(red((await call('liquifyEdit', 1, [{ op: 'face', disp: null }], false)).result as { data: ArrayBuffer }), [255, 255, 255, 255], 'cleared');
  assert.match((await call('liquifyEdit', 1, [{ op: 'face', disp: new Float32Array(3) }], false)).error ?? '', /does not match/);
  await call('liquifyEdit', 1, [{ op: 'face', disp: shift }], false);
  const d = (await call('liquifyCommit', 1, null)).result as FilterDoc;
  assert.equal(d.undoLabel, 'Liquify');
  assert.deepEqual(await pixelAt(18, 16), [255, 0, 0, 255]);
});

test('Face-Aware Liquify: a smart filter keeps its face state and re-editing takes the field back out of the mesh', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 16, h: 32 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('selectCommand', 'deselect');
  await call('convertForSmartFilters', 1);
  const v = (await call('liquifyBegin', 1, 64, 4, null)).result as { cols: number; rows: number; spacing: number };
  const shift = new Float32Array(v.cols * v.rows * 2).map((_, i) => (i % 2 ? 0 : -6));
  await call('liquifyEdit', 1, [{ op: 'face', disp: shift }], false);
  const state = { cols: v.cols, rows: v.rows, spacing: v.spacing, faces: [{ chin: [1.5, 2] }], settings: [{ smile: 40, eyeSize: [10, 0] }] };
  const s = (await call('liquifyCommit', 1, null, state)).result as FilterDoc;
  const [f] = filtersOf(s, 1);
  assert.deepEqual((f.filter as { params?: { face?: unknown } }).params?.face, state, 'the filter keeps the face state');
  const again = (await call('liquifyBegin', 1, 64, 4, f.id)).result as { face: unknown };
  assert.deepEqual(again.face, state, 're-editing gets it back');
  const red = (r: { data: ArrayBuffer }) => [...new Uint8Array(r.data, (16 * 32 + 18) * 4, 4)];
  assert.deepEqual(red((await call('liquifyEdit', 1, [{ op: 'face', disp: shift, baked: true }], false)).result as { data: ArrayBuffer }), [255, 0, 0, 255], 'unchanged until a slider moves');
  assert.deepEqual(red((await call('liquifyEdit', 1, [{ op: 'face', disp: null }], false)).result as { data: ArrayBuffer }), [255, 255, 255, 255], 'the field alone moved the red');
  await call('liquifyEnd');
  const plain = (await call('liquifyBegin', 1, 64, 4, null)).result as { face: unknown };
  assert.equal(plain.face, null);
  await call('liquifyEnd');
});

test('Puppet Warp and Perspective Warp preview over the whole document and commit one step; a smart object gets the smart filter', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 16, h: 32 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  await call('selectCommand', 'deselect');
  const mesh = (await call('puppetMesh', 1, 'normal', 2)).result as { cols: number; rows: number; step: number };
  assert.ok(mesh.cols > 0 && mesh.rows > 0 && mesh.step > 0);
  const rest = { mesh, pins: [{ x: 8, y: 16, tx: 8, ty: 16, rotation: 0, fixed: false, depth: 0 }], mode: 'normal', density: 'normal', expansion: 2 };
  const geo = (await call('puppetGeometry', rest)).result as { rest: number[]; deformed: number[]; triangles: number[] };
  assert.ok(geo.triangles.length > 0 && geo.triangles.length % 3 === 0);
  assert.deepEqual(geo.deformed, geo.rest, 'nothing moved: the mesh is at rest');
  const rig = { ...rest, pins: [{ ...rest.pins[0], tx: 18 }] };
  const puppet = { kind: 'puppet_warp', params: { rig } };
  await call('applyFilter', 1, 'pixels', puppet, 'Puppet Warp', true, [], 0.5);
  await call('applyFilter', 1, 'pixels', puppet, 'Puppet Warp', true, [], 1);
  const d = (await call('previewEnd', true)).result as FilterDoc;
  assert.equal(d.undoLabel, 'Puppet Warp');
  assert.deepEqual(await pixelAt(20, 16), [255, 0, 0, 255], 'one pin moves the layer by 10 px');
  await call('undo');
  assert.deepEqual(await pixelAt(20, 16), [255, 255, 255, 255]);

  const sq = [[0, 0], [32, 0], [32, 32], [0, 32]];
  const persp = { kind: 'perspective_warp', params: { state: { layout: sq, current: sq.map(([x, y]) => [x + 10, y]), quads: [[0, 1, 2, 3]] } } };
  await call('applyFilter', 1, 'pixels', persp, 'Perspective Warp', true, [], 1);
  const p = (await call('previewEnd', true)).result as FilterDoc;
  assert.equal(p.undoLabel, 'Perspective Warp');
  assert.deepEqual(await pixelAt(20, 16), [255, 0, 0, 255], 'the plane moved 10 px right');
  await call('undo');

  await call('convertForSmartFilters', 1);
  const s = (await call('applyFilter', 1, 'pixels', puppet, 'Puppet Warp')).result as FilterDoc;
  assert.deepEqual(filtersOf(s, 1).map(f => f.filter.kind), ['puppet_warp']);
  assert.deepEqual(await pixelAt(20, 16), [255, 0, 0, 255], 'the smart filter renders the warp');
});

test('Content-Aware Scale previews over the whole document and commits one step that halves the layer width', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  const scale = { kind: 'content_aware_scale', params: { width: 50, height: 100, amount: 100, protectSkinTones: false } };
  await call('applyFilter', 1, 'pixels', scale, 'Content-Aware Scale', true, [], 0.5);
  await call('applyFilter', 1, 'pixels', scale, 'Content-Aware Scale', true, [], 1);
  const d = (await call('previewEnd', true)).result as FilterDoc;
  assert.equal(d.undoLabel, 'Content-Aware Scale');
  assert.deepEqual((await call('movingBounds', 1)).result, [0, 0, 16, 32]);
  await call('undo');
  assert.deepEqual((await call('movingBounds', 1)).result, [0, 0, 32, 32]);
});

test('Vanishing Point commits one "Vanishing Point" step with dabs and one "Vanishing Point Planes" step without', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 16, h: 32 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill');
  const d0 = (await call('selectCommand', 'deselect')).result as { history: { labels: string[] } };
  const v = (await call('vpBegin', 1, 64, null)).result as { w: number; h: number; scale: number; planes: unknown[]; state: unknown };
  assert.deepEqual([v.w, v.h, v.scale, v.planes, v.state], [32, 32, 1, [], null]);
  const planes = [{ id: 'p1', corners: [[0, 0], [32, 0], [32, 32], [0, 32]] }];
  const dab = { planeId: 'p1', from: [0.25, 0.5], to: [0.75, 0.5], radius: 0.125, opacity: 1, hardness: 1 };
  const state = { planes, stamps: [dab], gridSize: 10, brushHardness: 100, brushOpacity: 100 };
  const prev = new Uint8Array((await call('vpPreview', state)).result as ArrayBuffer);
  assert.deepEqual([...prev.subarray((16 * 32 + 24) * 4, (16 * 32 + 24) * 4 + 4)], [255, 0, 0, 255], 'the preview clones red into the right half');
  const steps = (d: { history: { labels: string[] } }) => d.history.labels.length;
  const d = (await call('vpCommit', 1, null, state)).result as FilterDoc & { history: { labels: string[] } };
  assert.equal(d.undoLabel, 'Vanishing Point');
  assert.equal(steps(d), steps(d0) + 1);
  assert.deepEqual(await pixelAt(24, 16), [255, 0, 0, 255]);
  assert.deepEqual(((await call('vpBegin', 1, 64, null)).result as { planes: unknown[] }).planes, planes, 'the planes are saved with the step');
  await call('vpEnd');
  await call('undo');
  assert.deepEqual(await pixelAt(24, 16), [255, 255, 255, 255]);
  assert.deepEqual(((await call('vpBegin', 1, 64, null)).result as { planes: unknown[] }).planes, [], 'undo restores the planes too');
  const p = (await call('vpCommit', 1, null, { ...state, stamps: [] })).result as FilterDoc & { history: { labels: string[] } };
  assert.equal(p.undoLabel, 'Vanishing Point Planes');
  assert.equal(steps(p), steps(d0) + 1);
  assert.deepEqual(await pixelAt(24, 16), [255, 255, 255, 255], 'a planes-only step paints nothing');
  assert.deepEqual(((await call('vpBegin', 1, 64, null)).result as { planes: unknown[] }).planes, planes);
  await call('vpEnd');
});

test('an action records steps with layer references and replays them on another document', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('addLayer', 1, 'Old');
  events.length = 0;
  await call('recordStart');
  const a = await call('addLayer', 1, 'Glow');
  const glow = (a.result as { created: number }).created;
  await call('layerThumbs', [glow], 16);
  await call('setProps', glow, { opacity: 0.5 });
  await call('command', 'fill', glow, 'pixels', [10, 200, 30, 255]);
  await call('setProps', 1, { visible: false });
  await call('recordStop');
  await call('addLayer', 1);
  const steps = events.filter(e => (e as { event: string }).event === 'actionStep').map(e => (e as { step: import('./actions.ts').ActionStep }).step);
  assert.deepEqual(steps.map(s => s.label), ['New Layer', 'Opacity', 'Fill', 'Hide Layer'], 'reads and calls after stop are not recorded');
  assert.deepEqual(steps[1].calls, [{ op: 'setProps', args: [{ $L: { c: 0 } }, { opacity: 0.5 }] }]);
  assert.deepEqual(steps[3].calls[0].args[0], { $L: { n: 'Background' } });

  // Another document: Background exists, "Old" does not.
  await call('newDoc', 32, 32, 8, [0, 0, 0, 255]);
  const r = await call('playAction', steps, null);
  assert.equal(r.error, undefined);
  const layers = (r.result as { layers: { name: string; opacity: number; visible: boolean }[] }).layers;
  assert.deepEqual(layers.map(l => [l.name, l.opacity, l.visible]), [['Background', 1, false], ['Glow', 0.5, true]]);
  assert.deepEqual((await call('sample', 5, 5, 1, (r.result as { layers: { id: number }[] }).layers[1].id)).result, [10, 200, 30, 255]);
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'Hide Layer');

  const bad = await call('playAction', [{ id: 'x', label: 'Delete Old', enabled: true, calls: [{ op: 'deleteNode', args: [{ $L: { n: 'Nope' } }] }] }], null);
  assert.match(bad.error!, /^Delete Old: There is no layer named "Nope"/);
});

test('recording: undo after a redo takes back nothing more from the action', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  events.length = 0;
  await call('recordStart');
  await call('addGuide', 'x', 5);
  await call('addGuide', 'x', 10);
  await call('undo');
  await call('redo');
  await call('undo');
  await call('recordStop');
  // The redone step was never re-recorded, so its second undo removes no action step.
  assert.deepEqual(events.map(e => (e as { event: string }).event), ['actionStep', 'actionStep', 'actionUndo']);
  // A step recorded after redos is taken back by the first undo; the redone ones below it are not.
  events.length = 0;
  await call('recordStart');
  await call('addGuide', 'y', 3);
  await call('addGuide', 'y', 4);
  await call('undo');
  await call('undo');
  await call('redo');
  await call('redo');
  await call('addGuide', 'y', 5);
  await call('undo');
  const after = events.map(e => (e as { event: string }).event);
  await call('undo');
  await call('recordStop');
  assert.deepEqual(after, ['actionStep', 'actionStep', 'actionUndo', 'actionUndo', 'actionStep', 'actionUndo']);
  assert.equal(events.length, after.length);
});

test('recording: guide ids replay by place on another document; undo while recording takes the step back', async () => {
  await call('init');
  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('addGuide', 'x', 5);
  const g = (r: { result?: unknown }) => (r.result as { guides: { id: number; pos: number }[] }).guides;
  const second = g(await call('addGuide', 'x', 10)).at(-1)!.id;
  events.length = 0;
  await call('recordStart');
  await call('moveGuide', second, 20);
  await call('setProps', 1, { visible: false });
  await call('undo');
  await call('recordStop');
  assert.deepEqual(events.map(e => (e as { event: string }).event), ['actionStep', 'actionStep', 'actionUndo']);
  const step = (events[0] as { step: import('./actions.ts').ActionStep }).step;
  // A live preview's calls stay buffered until it ends: undo drops them without taking back a sent step.
  const lay = ((await call('addLayer', 1, 'L')).result as { created: number }).created;
  await call('recordStart');
  events.length = 0;
  await call('fillEx', lay, 'pixels', solid([255, 0, 0, 255]), 'Fill', true);
  await call('undo');
  await call('recordStop');
  assert.deepEqual(events, []);
  assert.deepEqual(step.calls[0].args, [{ $O: { k: 'guide', i: 1 } }, 20]);

  await call('newDoc', 32, 32, 8, [255, 255, 255, 255]);
  await call('deleteGuide', g(await call('addGuide', 'y', 3))[0].id);
  await call('addGuide', 'x', 1);
  await call('addGuide', 'x', 2);
  const r = await call('playAction', [step], null);
  assert.equal(r.error, undefined);
  assert.deepEqual(g(r).map(x => x.pos), [1, 20]);
  await call('newDoc', 8, 8, 8, null);
  assert.match((await call('playAction', [step], null)).error!, /no guide number 2/);
});

test('playAction refuses calls that are not edits', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, null);
  for (const op of ['closeDoc', 'savePsd', 'documentDisplayTile', 'documentHistogram', 'documentSample', 'fontUpload', 'toString', 'constructor']) {
    const r = await call('playAction', [{ id: 'x', label: 'Bad', enabled: true, calls: [{ op, args: [] }] }], null);
    assert.match(r.error!, /cannot run in an action/, op);
  }
});

test('recording: a cancelled preview leaves no calls behind, a committed preview is one step', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  events.length = 0;
  await call('recordStart');
  await call('fillEx', 1, 'pixels', solid([255, 0, 0, 255]), 'Fill', true);
  await call('setProps', 1, { opacity: 0.5 });
  await call('fillEx', 1, 'pixels', solid([0, 0, 255, 255]), 'Fill', true);
  await call('fillEx', 1, 'pixels', solid([0, 255, 0, 255]), 'Fill', true);
  await call('previewEnd', true);
  await call('recordStop');
  const steps = events.filter(e => (e as { event: string }).event === 'actionStep').map(e => (e as { step: import('./actions.ts').ActionStep }).step);
  assert.deepEqual(steps.map(s => [s.label, s.calls.map(c => c.op)]), [['Opacity', ['setProps']], ['Fill', ['fillEx', 'fillEx', 'previewEnd']]]);
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  const r = await call('playAction', steps, null);
  assert.equal(r.error, undefined);
  assert.deepEqual((await call('sample', 2, 2, 1, 1)).result, [0, 255, 0, 255]);
  assert.equal((r.result as { undoLabel: string }).undoLabel, 'Fill');
});

const ids = (l: { id: number; children?: unknown[] }[]): number[] => l.flatMap(x => [x.id, ...ids((x.children ?? []) as { id: number; children?: unknown[] }[])]);
const probe = [[10, 10], [18, 30], [21, 21], [30, 30], [49, 49], [52, 40], [60, 60]];

test('Delete All Empty Layers removes empty pixel layers and groups left empty in one step', async () => {
  await styledDoc();
  const empty = ((await call('addLayer', 2)).result as { created: number }).created;
  const g = ((await call('addGroup', empty)).result as { created: number }).created;
  const inner = ((await call('addLayer', g)).result as { created: number }).created;
  await call('moveNode', inner, g, 0);
  const r = (await call('deleteEmptyLayers')).result as Pasted;
  assert.equal(r.undoLabel, 'Delete All Empty Layers');
  assert.deepEqual(ids(r.layers), [1, 2]);
  const again = await call('deleteEmptyLayers');
  assert.equal(again.error, 'There were no empty layers.');
});

test('Flatten All Layer Effects bakes effects into pixels and keeps name, opacity and blend mode', async () => {
  await styledDoc();
  await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(3)] }, defaultBlending(), 1, null);
  await call('setProps', 2, { name: 'Red', opacity: 0.5, blend: 'multiply' });
  const before = await samples(probe);
  const r = (await call('flattenAllLayerEffects')).result as StyledDoc;
  assert.equal(r.undoLabel, 'Flatten All Layer Effects');
  const n = (r.layers as unknown as LayerNode[])[1];
  assert.deepEqual([n.kind, n.name, n.opacity, n.blend, n.style], ['pixel', 'Red', 0.5, 'multiply', null]);
  assert.deepEqual(await samples(probe), before);
  assert.equal((await call('flattenAllLayerEffects')).error, 'No layer has an effect to flatten.');
});

test('Flatten All Masks applies layer masks and keeps the layer style', async () => {
  await styledDoc();
  await call('addMask', 2, false);
  await call('select', { kind: 'rect', x: 20, y: 20, w: 15, h: 30 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 2, 'mask', [255, 255, 255, 255]);
  await call('selectCommand', 'deselect');
  await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(3)] }, defaultBlending(), 0.5, null);
  const before = await samples(probe);
  const r = (await call('flattenAllMasks')).result as StyledDoc;
  assert.equal((r.layers as unknown as LayerNode[])[1].fill, 0.5);
  assert.equal(r.undoLabel, 'Flatten All Masks');
  const n = (r.layers as unknown as LayerNode[])[1];
  assert.equal(n.mask, null);
  assert.notEqual(n.style, null);
  assert.deepEqual(await samples(probe), before);
  assert.equal((await pixelAt(40, 40, n.id))[3], 0);
  assert.equal((await call('flattenAllMasks')).error, 'No layer has a mask to apply.');
});

test('Load Files into Stack opens one new document with a layer per file, first file at the bottom', async () => {
  await call('init');
  const file = (n: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], n);
  const r = (await call('loadStack', [file('a.png'), file('b.jpg')], false, false)).result as SmartDoc & { width: number; height: number };
  assert.deepEqual(r.layers.map(l => [l.name, l.kind]), [['a', 'pixel'], ['b', 'pixel']]);
  assert.equal(r.undoLabel, null);
  assert.deepEqual(await pixelAt(0, 0), [255, 0, 0, 255]);
  assert.deepEqual(await pixelAt(3, 1), [0, 0, 255, 255]);
  const s = (await call('loadStack', [file('a.png'), file('b.jpg')], false, true)).result as SmartDoc;
  assert.deepEqual(s.layers.map(l => [l.name, l.kind]), [['a', 'smart']]);
});

test('File Info is one undoable step, saved into the PSD and read back on open', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  const i = { title: 'T', author: 'A', description: 'D', keywords: ['k'], copyright: '© C', copyright_url: 'https://x' };
  const set = await call('setFileInfo', i);
  assert.equal(set.error, undefined);
  const r = set.result as { undoLabel: string; history: { labels: string[] } };
  assert.equal(r.undoLabel, 'File Info');
  assert.deepEqual((await call('fileInfo')).result, i);
  const same = (await call('setFileInfo', i)).result as { history: { labels: string[] } };
  assert.equal(same.history.labels.length, r.history.labels.length, 'no step when nothing changed');
  const { blob } = (await call('savePsd')).result as { blob: Blob };
  await call('saveEnd', true);
  await call('openFile', new File([blob], 'info.psd'));
  assert.deepEqual((await call('fileInfo')).result, i);
  await call('closeDoc');
  await call('undo');
  assert.equal((await call('fileInfo')).result, null);
  await call('setFileInfo', i);
  await call('setFileInfo', { title: '', author: '', description: '', keywords: [], copyright: '', copyright_url: '' });
  assert.equal((await call('fileInfo')).result, null, 'empty fields remove the File Info');
});

test('a file with File Info over the limits opens with its File Info shortened to the limits and a warning', async () => {
  const { embedInfo } = await import('./app/fileInfo.ts');
  const psd = exportPsd(new Engine(4, 2, 8)).bytes;
  const info = { title: 'T', author: '', description: '', copyright: '', copyright_url: '' };
  const big = embedInfo(psd, 'image/vnd.adobe.photoshop', { ...info, keywords: Array.from({ length: 1001 }, (_, i) => `k${i}`) });
  await call('init');
  const r = await call('openFile', new File([big as Uint8Array<ArrayBuffer>], 'big.psd'));
  assert.equal(r.error, undefined);
  assert.ok((r.result as { warnings: string[] }).warnings.includes('File Info values over the limits were shortened.'));
  const kept = (await call('fileInfo')).result as { title: string; keywords: string[] };
  assert.deepEqual([kept.title, kept.keywords.length, kept.keywords[999]], ['T', 1000, 'k999']);
  const fits = embedInfo(psd, 'image/vnd.adobe.photoshop', { ...info, keywords: ['a'] });
  const ok = await call('openFile', new File([fits as Uint8Array<ArrayBuffer>], 'fits.psd'));
  assert.ok(!(ok.result as { warnings: string[] }).warnings.some(w => w.includes('File Info')));
});

test('Variables: Apply Data Set sets visibility and type text in one step, and Data Sets as Files leaves the document alone', async () => {
  await call('init');
  await call('newDoc', 200, 100, 8, [255, 255, 255, 255]);
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  const { newText } = await import('./shell/typesession.ts');
  type Info = { undoLabel: string; history: { labels: string[] }; layers: { id: number; visible: boolean; kind: string; text?: { text: string } }[] };
  const t0 = newText({ family: 'Noto Sans', style: 'Regular', size: 28, color: [0, 0, 0], alignment: 'left', orientation: 'horizontal' }, { type: 'point' }, [10, 60]);
  const t1 = { ...t0, text: 'Hi', runs: [{ ...t0.runs[0], length: 2 }], paragraphs: [{ ...t0.paragraphs[0], length: 2 }] };
  const { id } = (await call('typeBegin', { text: t0, above: 0 })).result as { id: number };
  await call('typeUpdate', t1, 'Hi');
  const bg = ((await call('typeCommit')).result as Info).layers.find(l => l.kind !== 'text')!.id;
  const m = {
    variables: [{ kind: 'visibility', name: 'bg', layer: bg }, { kind: 'text', name: 'title', layer: id }, { kind: 'text', name: 'bad', layer: bg }],
    data_sets: [{ name: 'One', values: { bg: 'hidden', title: 'Grüße 😀', bad: 'x' } }, { name: 'Two', values: { bg: 'true', title: 'B' } }],
    active: null,
  };
  const sv = await call('setVariables', m, 'Define Variables');
  assert.equal(sv.error, undefined);
  assert.equal((sv.result as Info).undoLabel, 'Define Variables');
  const r = (await call('applyDataSet', 'One')).result as { doc: Info; errors: string[] };
  assert.equal(r.doc.undoLabel, 'Apply Data Set');
  assert.equal(r.errors.length, 1);
  assert.equal(r.doc.layers.find(l => l.id === bg)!.visible, false);
  assert.equal(r.doc.layers.find(l => l.id === id)!.text!.text, 'Grüße 😀');
  assert.equal((r.doc.layers.find(l => l.id === id) as unknown as { name: string }).name, 'Grüße 😀', 'the type layer is renamed to its text');
  assert.equal(((await call('variables')).result as { active: string }).active, 'One');
  const ex = await call('exportDataSets', 'psd', 1);
  assert.equal(ex.error, undefined);
  const psd = ex.result as { name: string; blob: Blob }[];
  assert.deepEqual(psd.map(f => [f.name, f.blob.type]), [['One', 'image/vnd.adobe.photoshop'], ['Two', 'image/vnd.adobe.photoshop']]);
  const saved = (await call('savePsd')).result as { warnings: string[] };
  await call('saveEnd', false);
  assert.ok(!saved.warnings.some(w => w.includes('variables')), 'variables and data sets are stored in PSD');
  const back = await call('openFile', new File([psd[1].blob], 'two.psd'));
  const backDoc = back.result as Info;
  assert.equal(backDoc.layers.find(l => l.kind === 'text')!.text!.text, 'B', 'the second file has the second set');
  const kept = (await call('variables')).result as { variables: { name: string; layer: number }[]; data_sets: unknown[]; active: string };
  assert.deepEqual([kept.data_sets.length, kept.active], [2, 'Two'], 'the data sets come back from the PSD');
  assert.equal(kept.variables.find(v => v.name === 'title')!.layer, backDoc.layers.find(l => l.kind === 'text')!.id, 'bindings follow the new layer ids');
  await call('closeDoc');
  const now = ((await call('undo')).result as Info);
  assert.equal(now.layers.find(l => l.id === id)!.text!.text, 'Hi', 'one undo restores the text');
  assert.equal(now.layers.find(l => l.id === bg)!.visible, true);
  await call('setVariables', { variables: [], data_sets: [], active: null }, 'Define Variables');
  assert.ok(!((await call('savePsd')).result as { warnings: string[] }).warnings.some(w => w.includes('variables')), 'an empty model is removed');
  await call('saveEnd', false);
});

test('Variables: Pixel Replacement fits, aligns and clears the layer, reports a missing image, and survives a PSD round trip', async () => {
  await call('init');
  await call('newDoc', 20, 10, 8, null);
  const L = ((await call('addLayer', 0, 'Photo')).result as { created: number }).created;
  const opts = (method: string, align: number[]) => ({
    variables: [{ kind: 'pixels', name: 'photo', layer: L, pixels: { method, align, clip: false } }],
    data_sets: [{ name: 'Cat', values: { photo: 'C:\\pics\\Cat.png' } }, { name: 'Dog', values: { photo: 'dog.png' } }], active: null,
  });
  assert.equal((await call('setVariables', opts('fit', [0.5, 0.5]), 'Define Variables')).error, undefined);
  // The faked decoder turns any file into 4 x 2 pixels: a red top row over a blue bottom row.
  assert.deepEqual((await call('loadVariableImages', [{ name: 'cat.png', bytes: new Uint8Array([1, 2, 3]) }])).result, ['cat.png']);
  const fit = (await call('applyDataSet', 'Cat')).result as { doc: { undoLabel: string }; errors: string[] };
  assert.deepEqual([fit.doc.undoLabel, fit.errors], ['Apply Data Set', []]);
  assert.deepEqual(await pixelAt(10, 1, L), [255, 0, 0, 255], 'an empty layer takes the canvas as its bounds; Fit scales 4 x 2 to 20 x 10');
  assert.deepEqual(await pixelAt(10, 8, L), [0, 0, 255, 255]);
  await call('setVariables', opts('as_is', [1, 1]), 'Define Variables');
  const asIs = await call('applyDataSet', 'Cat');
  assert.deepEqual([asIs.error, (asIs.result as { errors: string[] } | undefined)?.errors], [undefined, []]);
  assert.deepEqual(await pixelAt(17, 8, L), [255, 0, 0, 255], 'As Is keeps 4 x 2 at the bottom right of the old bounds');
  assert.deepEqual(await pixelAt(17, 9, L), [0, 0, 255, 255]);
  assert.deepEqual(await pixelAt(2, 2, L), [0, 0, 0, 0], 'the old pixels are cleared');
  const dog = (await call('applyDataSet', 'Dog')).result as { errors: string[] };
  assert.match(dog.errors[0], /dog\.png" is not loaded/);
  assert.deepEqual(await pixelAt(17, 8, L), [255, 0, 0, 255], 'a missing image leaves the layer alone');
  const files = (await call('exportDataSets', 'psd', 1)).result as { name: string; blob: Blob }[];
  const opened = (await call('openFile', new File([files[0].blob], 'cat.psd'))).result as { layers: { id: number; name: string }[] };
  const m = (await call('variables')).result as { variables: { layer: number; pixels: unknown }[]; data_sets: unknown[] };
  assert.equal(m.variables[0].layer, opened.layers.find(l => l.name === 'Photo')!.id);
  assert.deepEqual(m.variables[0].pixels, { method: 'as_is', align: [1, 1], clip: false, box: [0, 0, 20, 10] });
  assert.equal(m.data_sets.length, 2);
  await call('closeDoc');
});

// Decodes byte 0 x byte 1 pixels of the solid color in bytes 2-4, or the shared 4 x 2 image for any other file.
async function withSizedDecoder(run: () => Promise<void>) {
  const g0 = globalThis as unknown as Record<string, unknown>, keep = { c: g0.createImageBitmap, o: g0.OffscreenCanvas };
  const sized = (b: Uint8Array) => b.length === 5 && b[0] !== 0x89;
  let last: Uint8Array | null = null;
  Object.assign(globalThis, {
    createImageBitmap: async (blob: Blob) => { last = new Uint8Array(await blob.arrayBuffer()); return sized(last) ? { width: last[0], height: last[1], close() {} } : (keep.c as (b: Blob) => Promise<unknown>)(blob); },
    OffscreenCanvas: class {
      width: number; height: number;
      constructor(w: number, h: number) { this.width = w; this.height = h; }
      getContext() {
        const b = last!, inner = new (keep.o as new (w: number, h: number) => { getContext(): { getImageData(x: number, y: number, w: number, h: number): unknown } })(this.width, this.height).getContext();
        return { drawImage() {}, getImageData: (x: number, y: number, w: number, h: number) =>
          sized(b) ? { data: new Uint8ClampedArray(w * h * 4).map((_, i) => [b[2], b[3], b[4], 255][i % 4]) } : inner.getImageData(x, y, w, h) };
      }
    },
  });
  try { await run(); } finally { Object.assign(globalThis, { createImageBitmap: keep.c, OffscreenCanvas: keep.o }); }
}

test('Variables: Pixel Replacement places every data set in the box of the first applied one, kept in undo, the manifest and PSD', () => withSizedDecoder(async () => {
  await call('init');
  await call('newDoc', 40, 20, 8, null);
  const L = ((await call('addLayer', 0, 'Photo')).result as { created: number }).created;
  const model = (pixels: object) => ({ variables: [{ kind: 'pixels', name: 'photo', layer: L, pixels }],
    data_sets: [{ name: 'Wide', values: { photo: 'wide.png' } }, { name: 'Tall', values: { photo: 'tall.png' } }], active: null });
  await call('setVariables', model({ method: 'fit', align: [0.5, 0.5], clip: false }), 'Define Variables');
  await call('loadVariableImages', [{ name: 'wide.png', bytes: new Uint8Array([8, 2, 255, 0, 0]) }, { name: 'tall.png', bytes: new Uint8Array([2, 4, 0, 255, 0]) }]);
  const grid = async () => { const out: number[][] = []; for (let y = 0; y < 20; y++) for (let x = 0; x < 40; x++) out.push(await pixelAt(x, y, L)); return out; };
  const files = async () => Promise.all(((await call('exportDataSets', 'psd', 1)).result as { blob: Blob }[]).map(async f => [...new Uint8Array(await f.blob.arrayBuffer())]));
  const box = async () => ((await call('variables')).result as { variables: { pixels: { box?: number[] } }[] }).variables[0].pixels.box;
  const before = await files();
  assert.deepEqual(((await call('applyDataSet', 'Wide')).result as { errors: string[] }).errors, []);
  assert.deepEqual(await box(), [0, 0, 40, 20], 'the empty layer stores the canvas as its box');
  assert.deepEqual([await pixelAt(20, 4, L), await pixelAt(20, 5, L)], [[0, 0, 0, 0], [255, 0, 0, 255]], 'Fit puts the 8 x 2 image as 40 x 10 in the middle');
  assert.ok((await files()).every((f, i) => f.length === before[i].length && f.every((v, j) => v === before[i][j])), 'Data Sets as Files ignores the shown set');
  await call('applyDataSet', 'Tall');
  const afterWide = await grid();
  await call('undo');
  await call('undo');
  assert.equal(await box(), undefined, 'undo removes the box with the step that stored it');
  await call('applyDataSet', 'Tall');
  assert.deepEqual(afterWide, await grid(), 'the second set lands as if it were the first');
  assert.deepEqual(await pixelAt(15, 0, L), [0, 255, 0, 255], 'Fit puts the 2 x 4 image as 10 x 20 in the canvas box');
  const saved = ((await call('savePsd')).result as { blob: Blob }).blob;
  await call('saveEnd', false);
  const opened = (await call('openFile', new File([saved], 'boxed.psd'))).result as { warnings?: string[] };
  assert.ok(!(opened.warnings ?? []).some(w => w.includes('variables')), JSON.stringify(opened.warnings));
  assert.deepEqual(await box(), [0, 0, 40, 20], 'Save As PSD and open keep the box');
  await call('closeDoc');
  await call('closeDoc');
}));

test('Variables: Pixel Replacement refuses a scaled image over the transform limit and replacement images over 1 GB', () => withSizedDecoder(async () => {
  await call('init');
  await call('newDoc', 20, 10, 8, null);
  const L = ((await call('addLayer', 0, 'Photo')).result as { created: number }).created;
  await call('setVariables', { variables: [{ kind: 'pixels', name: 'photo', layer: L, pixels: { method: 'fill', align: [0, 0], clip: true, box: [0, 0, 100000, 100000] } }],
    data_sets: [{ name: 'A', values: { photo: 'strip.png' } }], active: null }, 'Define Variables');
  await call('loadVariableImages', [{ name: 'strip.png', bytes: new Uint8Array([1, 255, 9, 9, 9]) }]);
  assert.deepEqual(((await call('applyDataSet', 'A')).result as { errors: string[] }).errors, ['"strip.png": The scaled replacement image is too large.']);
  assert.deepEqual(await pixelAt(0, 0, L), [0, 0, 0, 0], 'the layer is left alone');
  await call('closeDoc');
  // Byte lengths only: the sizes are counted, never read.
  const fake = (n: number) => ({ byteLength: n }) as Uint8Array;
  const names = async () => (await call('variableImageNames')).result as string[];
  assert.equal((await call('loadVariableImages', [{ name: 'big1.png', bytes: fake(2 ** 29) }, { name: 'big2.png', bytes: fake(2 ** 29 - 1000) }])).error, undefined);
  const over = await call('loadVariableImages', [{ name: 'BIG1.png', bytes: fake(2 ** 29 - 10) }, { name: 'x1.png', bytes: fake(4) }, { name: 'x2.png', bytes: fake(2000) }, { name: 'x3.png', bytes: fake(1) }]);
  assert.equal(over.error, 'The replacement images are limited to 1 GB in total.');
  const loaded = await names();
  assert.deepEqual(['big1.png', 'x1.png', 'x2.png', 'x3.png'].map(n => [n, loaded.includes(n)]), [['big1.png', true], ['x1.png', true], ['x2.png', false], ['x3.png', false]]);
  assert.equal((await call('loadVariableImages', ['big1.png', 'big2.png', 'x1.png'].map(name => ({ name, bytes: new Uint8Array(1) })))).error, undefined, 'a replaced image counts its new size only');
}));

test('M9 tools: annotations are one undoable step, Straighten Layer levels pixels, New Frame and artboard at a rect', async () => {
  await call('init');
  await call('newDoc', 100, 80, 8, [255, 255, 255, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  type Info = { undoLabel: string; width: number; history: { labels: string[] }; annotations: { notes: unknown[]; samplers: number[][] }; layers: { id: number; kind: string; name: string; children?: { id: number }[]; vector_mask?: { path: { subpaths: unknown[] } } | null; artboard?: { rect: number[] } | null }[] };
  const a = { notes: [{ id: 1, x: 5, y: 6, author: '', color: [255, 220, 80], text: 'hi' }], slices: [], counts: [], samplers: [[10, 10]] };
  const r = (await call('setAnnotations', a, 'New Note')).result as Info;
  assert.equal(r.undoLabel, 'New Note');
  assert.deepEqual(r.annotations.samplers, [[10, 10]]);
  const n = r.history.labels.length;
  assert.equal(((await call('setAnnotations', a, 'New Note')).result as Info).history.labels.length, n, 'an unchanged model adds no step');
  assert.equal(((await call('undo')).result as Info).annotations.notes.length, 0, 'undo removes the note');
  const bg = r.layers[0].id;
  // Rotating the opaque background about the canvas center leaves its corner transparent.
  const line = (await call('straightenLayer', bg, Math.atan2(10, 80) * 180 / Math.PI)).result as Info;
  assert.equal(line.undoLabel, 'Straighten Layer');
  assert.ok(((await call('sample', 0, 0, 1, bg)).result as number[])[3] < 255, 'the corner turned transparent');
  const bad = await call('straightenLayer', bg, Number.NaN);
  assert.ok(bad.error, 'a NaN angle is refused');
  const f = (await call('newFrame', { x: 10, y: 10, w: 30, h: 20 }, 'ellipse', bg)).result as Info & { created: number };
  assert.equal(f.undoLabel, 'New Frame Layer');
  const frame = f.layers.find(l => l.id === f.created)!;
  assert.equal(frame.kind, 'group');
  assert.equal(frame.vector_mask!.path.subpaths.length, 1);
  const top = ((await call('addLayer', f.created)).result as Info & { created: number }).created;
  const g = (await call('newFrame', { x: 0, y: 0, w: 20, h: 20 }, 'rectangle', top, true)).result as Info & { created: number };
  assert.deepEqual(g.layers.find(l => l.id === g.created)!.children!.map(c => c.id), [top], 'the layer becomes the frame content');
  assert.equal(g.history.labels.at(-1), 'New Frame Layer', 'one step');
  const ab = (await call('newArtboardAt', 'Artboard 1', [120, 10, 220, 90], { type: 'white' })).result as Info & { created: number };
  assert.equal(ab.undoLabel, 'New Artboard');
  assert.deepEqual(ab.layers.find(l => l.id === ab.created)!.artboard!.rect, [120, 10, 220, 90]);
  assert.equal(ab.width, 220, 'the canvas grows to hold the artboard');
});

test('R25 Analysis: a measurement scale alone persists; Place Scale Marker adds a bar and text group in one step', async () => {
  await call('init');
  await call('newDoc', 200, 100, 8, [255, 255, 255, 255]);
  await call('fontAdd', readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)), 'bundled');
  type Info = { undoLabel: string; history: { labels: string[] }; annotations: { scale?: { pixels: number; logical: number; units: string } }; layers: { id: number; kind: string; name: string; children?: { kind: string }[] }[] };
  const scale = { pixels: 50, logical: 1, units: 'cm' };
  const s = (await call('setAnnotations', { notes: [], slices: [], counts: [], samplers: [], scale }, 'Set Measurement Scale')).result as Info;
  assert.deepEqual(s.annotations.scale, scale, 'a scale without marks is kept');
  const { newText } = await import('./shell/typesession.ts');
  const t0 = newText({ family: 'Noto Sans', style: 'Regular', size: 12, color: [0, 0, 0], alignment: 'left', orientation: 'horizontal' }, { type: 'point' }, [10, 80]);
  const text = { ...t0, text: '1 cm', runs: [{ ...t0.runs[0], length: 4 }], paragraphs: [{ ...t0.paragraphs[0], length: 4 }] };
  const before = s.history.labels.length;
  const m = (await call('placeScaleMarker', { x: 10, y: 85, w: 50, h: 4 }, [0, 0, 0], text)).result as Info & { created: number };
  assert.equal(m.undoLabel, 'Place Scale Marker');
  assert.equal(m.history.labels.length, before + 1, 'one step');
  const g = m.layers.find(l => l.id === m.created)!;
  assert.deepEqual([g.kind, g.children!.map(c => c.kind)], ['group', ['shape', 'text']]);
  assert.equal(((await call('sample', 30, 86, 1, null)).result as number[])[0], 0, 'the bar is painted');
  const u = (await call('undo')).result as Info;
  assert.equal(u.layers.some(l => l.kind === 'group'), false, 'undo removes the marker');
});

test('convertColor: RGB to the working CMYK and Gray and back; Grayscale documents use their own Gray profile', async () => {
  await call('init');
  const s = { rgb: 'sRGB IEC61966-2.1', cmyk: 'Coated Offset CMYK (analytic)', gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded', askWhenOpening: false, askWhenMissing: false, intent: 'relativeColorimetric', bpc: true, dither: false };
  await call('setColorSettings', s);
  await call('newDoc', 8, 8, 8, null);
  const conv = async (v: number[], from: string, to: string) => (await call('convertColor', v, from, to)).result as number[];
  const cmyk = await conv([0, 0, 1], 'rgb', 'cmyk');
  assert.equal(cmyk.length, 4);
  assert.ok(cmyk[0] > 0.5 && cmyk[2] < 0.1, `blue as ink: ${cmyk}`);
  const mid = [0.5, 0.4, 0.3], back = await conv(await conv(mid, 'rgb', 'cmyk'), 'cmyk', 'rgb');
  assert.ok(back.every((v, i) => Math.abs(v - mid[i]) < 0.02), `round trip ${back}`);
  const [white] = await conv([1, 1, 1], 'rgb', 'gray'), [black] = await conv([0, 0, 0], 'rgb', 'gray');
  assert.ok(white > 0.99 && black < 0.01, `${white} ${black}`);
  // Dot Gain 20% value 0.5 is Y 0.3, lighter than sRGB 0.5 (Y 0.214): that gray needs a lower value.
  const [g] = await conv([0.5, 0.5, 0.5], 'rgb', 'gray');
  assert.ok(g > 0.3 && g < 0.5, `mid gray value ${g}`);
  const [rg] = await conv([g], 'gray', 'rgb');
  assert.ok(Math.abs(rg - 0.5) < 0.01, `back ${rg}`);
  assert.match((await call('convertColor', [0, 0], 'rgb', 'cmyk')).error ?? '', /multiple of 3/);
  await call('setColorMode', { mode: 'gray' });
  await call('assignProfile', 'Gray Gamma 2.2');
  const [own] = await conv([0.5, 0.5, 0.5], 'rgb', 'gray');
  assert.ok(Math.abs(own - 0.2140 ** (1 / 2.2)) < 0.01, `document Gray Gamma 2.2: ${own}`);
});

test('layersBounds unions the content bounds of the given layers, null when none has pixels', async () => {
  await call('init');
  await call('newDoc', 64, 64, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  await call('select', { kind: 'rect', x: 4, y: 4, w: 8, h: 8 }, 'new', false, 0, 'Rectangular Marquee');
  await call('copy', 1, false, false);
  const a = (await call('paste', 1, 'inPlace', null)).result as Pasted;
  await call('select', { kind: 'rect', x: 40, y: 30, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('copy', 1, false, false);
  const b = (await call('paste', a.created, 'inPlace', null)).result as Pasted;
  assert.deepEqual((await call('layersBounds', [a.created])).result, [4, 4, 8, 8]);
  assert.deepEqual((await call('layersBounds', [a.created, b.created])).result, [4, 4, 40, 30]);
  const empty = (await call('addLayer', b.created)).result as { created: number };
  assert.equal((await call('layersBounds', [empty.created])).result, null);
  assert.equal((await call('layersBounds', [])).result, null);
});

test('Select Subject selects a distinct subject in one step; a flat or empty layer adds none', async () => {
  type D = { history: { labels: string[] }; selection: { bounds: number[] | null } | null; layers: { id: number }[] };
  await call('init');
  await call('newDoc', 160, 120, 8, [120, 140, 110, 255]);
  await call('select', { kind: 'ellipse', x: 90, y: 30, w: 50, h: 50 }, 'new', false, 0, 'Elliptical Marquee');
  await call('command', 'fill', 1, 'pixels', [200, 60, 50, 255]);
  const before = ((await call('selectCommand', 'deselect')).result as D).history.labels.length;
  const r = (await call('selectSubject', 1)).result as D;
  assert.equal(r.history.labels.length, before + 1);
  assert.equal(r.history.labels.at(-1), 'Select Subject');
  const b = r.selection!.bounds!;
  [90, 30, 50, 50].forEach((v, i) => assert.ok(Math.abs(b[i] - v) <= 2, `bounds ${b.join()}`));
  const u = (await call('undo')).result as D;
  assert.equal(u.selection, null);

  const flat = (await call('newDoc', 160, 120, 8, [128, 128, 128, 255])).result as D;
  await call('select', { kind: 'rect', x: 10, y: 10, w: 20, h: 20 }, 'new', false, 0, 'Rectangular Marquee');
  const kept = (await call('selectSubject', flat.layers[0].id)).result as D;
  assert.equal(kept.history.labels.length, 1, 'no step for a flat layer');
  assert.deepEqual(kept.selection!.bounds, [10, 10, 20, 20]);
  const top = Math.max(...((await call('addLayer', flat.layers[0].id)).result as D).layers.map(l => l.id));
  const added = ((await call('selectSubject', top)).result as D).history.labels.length;
  assert.equal(added, 2, 'no step for an empty layer');
  const shown = ((await call('setProps', top, { visible: false })).result as D).history.labels.length;
  const hidden = await call('selectSubject', top);
  assert.ok(hidden.error, 'a hidden layer is an error');
  assert.equal(((await call('selectCommand', 'inverse')).result as D).history.labels.length, shown + 1, 'the failed call left no open step');
});

test('a camera value cut across an emoji keeps the File Info; a lone surrogate is rejected by the engine', () => {
  const v = '1'.repeat(999) + '\u{1F600}' + 'x';
  const keep = (cut: string) => {
    const e = new Engine(1, 1, 8);
    try { e.set_document_vector(JSON.stringify({ ...JSON.parse(e.vector_json()), info: normInfo({ ...emptyInfo(), camera: { Make: cut } }) })); } finally { e.free(); }
  };
  assert.throws(() => keep(v.slice(0, 1000)), 'a lone high surrogate is rejected');
  const cut = cutValue(v);
  assert.ok(cut.length <= 1000 && cut === '1'.repeat(999));
  keep(cut);
});

test('aiSample gives a region at the model size; selectFromMask selects from a model mask in one unrecorded step', async () => {
  type D = { history: { labels: string[] }; selection: { bounds: number[] | null } | null };
  await call('init');
  await call('newDoc', 160, 120, 8, [120, 140, 110, 255]);
  await call('select', { kind: 'ellipse', x: 90, y: 30, w: 50, h: 50 }, 'new', false, 0, 'Elliptical Marquee');
  await call('command', 'fill', 1, 'pixels', [200, 60, 50, 255]);
  const before = ((await call('selectCommand', 'deselect')).result as D).history.labels.length;
  const s = (await call('aiSample', 1, false, [0, 0, 160, 120], 16)).result as { data: ArrayBuffer; w: number; h: number };
  assert.deepEqual([s.data.byteLength, s.w, s.h], [16 * 16 * 4, 16, 16]);
  const px = (x: number, y: number) => [...new Uint8Array(s.data, (y * 16 + x) * 4, 4)];
  assert.deepEqual(px(11, 7), [200, 60, 50, 255], 'inside the disc');
  assert.deepEqual(px(1, 1), [120, 140, 110, 255], 'background');
  const mask = Uint8Array.from({ length: 256 }, (_, i) => (new Uint8Array(s.data)[i * 4] > 160 ? 255 : 0));

  events.length = 0;
  await call('recordStart');
  const r = (await call('selectFromMask', 1, false, mask, 16, [0, 0, 160, 120], 'new', 'Select Subject')).result as D;
  await call('recordStop');
  assert.equal(events.filter(e => (e as { event: string }).event === 'actionStep').length, 0, 'the UI records a menu step instead');
  assert.deepEqual(r.history.labels.slice(before), ['Select Subject']);
  const b = r.selection!.bounds!;
  [90, 30, 50, 50].forEach((v, i) => assert.ok(Math.abs(b[i] - v) <= 3, `bounds ${b.join()}`));

  const kept = (await call('selectFromMask', 1, false, new Uint8Array(256), 16, [0, 0, 160, 120], 'new', 'Select Subject')).result as D;
  assert.equal(kept.history.labels.length, before + 1, 'an empty mask adds no step');
  assert.deepEqual(kept.selection!.bounds, b, 'and keeps the selection');
  assert.ok((await call('selectFromMask', 1, false, mask, 16, [200, 0, 10, 10], 'new', 'Select Subject')).error, 'a region off the canvas is an error');
  assert.ok((await call('aiSample', 1, false, [0, 0, 160, 120], 5000)).error, 'a model size over 4096 is an error');
});

test('Focus Area: auto values, the working-size preview, a recorded Focus Area step, and the New Document output', async () => {
  type D = { docId: number; width: number; history: { labels: string[] }; selection: { bounds: number[] | null } | null; layers: { id: number; mask: unknown }[] };
  await call('init');
  await call('newDoc', 128, 64, 8, [200, 200, 200, 255]);
  // Sharp 2 px stripes on the left half, flat grey on the right.
  for (let x = 0; x < 64; x += 4) {
    await call('select', { kind: 'rect', x, y: 0, w: 2, h: 64 }, 'new', false, 0, 'Rectangular Marquee');
    await call('fillEx', 1, 'pixels', solid([20, 20, 20, 255]), 'Fill');
  }
  const before = ((await call('selectCommand', 'deselect')).result as D).history.labels.length;
  const [range, noise] = (await call('focusAuto', 1)).result as [number, number];
  assert.ok(range > 0 && range < 7.5 && noise >= 0 && noise <= 1, `auto ${range} ${noise}`);
  const im = (await call('focusImage', 1)).result as { w: number; h: number; data: ArrayBuffer };
  assert.deepEqual([im.w, im.h, im.data.byteLength], [128, 64, 128 * 64 * 4]);
  const p = (await call('focusPreview', 1, range, noise, null)).result as { w: number; h: number; data: ArrayBuffer };
  const m = new Uint8Array(p.data);
  assert.deepEqual([p.w, p.h, m.length, m[32 * 128 + 20], m[32 * 128 + 110]], [128, 64, 128 * 64, 255, 0]);

  events.length = 0;
  await call('recordStart');
  const r = (await call('focusArea', 1, range, noise, null, false)).result as D;
  await call('recordStop');
  assert.deepEqual(r.history.labels.slice(before), ['Focus Area']);
  const steps = events.filter(e => (e as { event: string }).event === 'actionStep') as { step: { calls: { op: string }[] } }[];
  assert.deepEqual(steps.map(s => s.step.calls.map(c => c.op)), [['focusArea']], 'recorded as one step');
  const b = r.selection!.bounds!;
  [0, 0, 64, 64].forEach((v, i) => assert.ok(Math.abs(b[i] - v) <= 4, `bounds ${b.join()}`));
  const kept = (await call('focusArea', 1, range, noise, new Uint8Array(128 * 64), false)).result as D;
  assert.equal(kept.history.labels.length, before + 1, 'removing everything adds no step');
  assert.deepEqual(kept.selection!.bounds, b, 'and keeps the selection');
  assert.ok((await call('focusPreview', 1, range, noise, new Uint8Array(7))).error, 'edits must have the working size');
  const odd = await call('focusArea', 1, range, noise, new Uint8Array(7), false);
  assert.ok(!odd.error, `edits recorded on a document of another size are ignored: ${odd.error}`);
  assert.deepEqual((odd.result as D).selection!.bounds, b);

  const nd = (await call('focusToDocument', 1, true)).result as D;
  assert.notEqual(nd.docId, r.docId, 'a new document is active');
  assert.equal(nd.width, 128);
  assert.ok(nd.layers.find(l => l.id === 1)!.mask, 'its layer has the selection as mask');
});

test('Remove Background: the subject mask becomes the layer mask in one step and the Background is renamed', async () => {
  type D = { history: { labels: string[] }; selection: unknown; layers: { id: number; name: string; mask: unknown }[] };
  await call('init');
  await call('newDoc', 64, 64, 8, [230, 230, 230, 255]);
  await call('setProps', 1, { name: 'Background' }, 'Rename');
  const before = ((await call('selectCommand', 'deselect')).result as D).history.labels.length;
  const empty = (await call('removeBackground', 1, new Uint8Array(16), 4)).result as D;
  assert.equal(empty.history.labels.length, before, 'no subject: no step');
  const mask = Uint8Array.from({ length: 16 }, (_, i) => (i === 5 || i === 6 || i === 9 || i === 10 ? 255 : 0));
  const r = (await call('removeBackground', 1, mask, 4)).result as D;
  assert.deepEqual(r.history.labels.slice(before), ['Remove Background']);
  const l = r.layers.find(n => n.id === 1)!;
  assert.equal(l.name, 'Layer 0');
  assert.ok(l.mask, 'masked');
  assert.equal(r.selection, null, 'the selection went into the mask');
  assert.ok((await call('removeBackground', 1, mask, 4)).error, 'a layer with a mask is refused');
});

test('Select and Mask: working-size image and preview, one recorded step per output, new layers hide the source', async () => {
  type L = { id: number; visible: boolean; mask: unknown };
  type D = { docId: number; history: { labels: string[] }; selection: { bounds: number[] | null } | null; layers: L[]; created?: number };
  await call('init');
  // Blue with gold from column 40; the selection starts 4 px inside the gold.
  await call('newDoc', 96, 32, 8, [30, 40, 200, 255]);
  await call('layerFromBackground', 1, { name: 'Background' });
  await call('select', { kind: 'rect', x: 40, y: 0, w: 56, h: 32 }, 'new', false, 0, 'Rectangular Marquee');
  await call('fillEx', 1, 'pixels', solid([220, 180, 40, 255]), 'Fill');
  const before = ((await call('select', { kind: 'rect', x: 44, y: 0, w: 52, h: 32 }, 'new', false, 0, 'Rectangular Marquee')).result as D).history.labels.length;
  const im = (await call('refineImage', 1, false)).result as { w: number; h: number; data: ArrayBuffer; sel: ArrayBuffer };
  assert.deepEqual([im.w, im.h, im.data.byteLength, new Uint8Array(im.sel)[16 * 96 + 42], new Uint8Array(im.sel)[16 * 96 + 50]], [96, 32, 96 * 32 * 4, 0, 255]);
  const s = { radius: 8, smart_radius: false, smooth: 0, feather: 0, contrast: 0, shift_edge: 0 };
  const base = { invert: false, clear: false };
  const p = (await call('refinePreview', 1, false, s, base, null)).result as { w: number; h: number; alpha: ArrayBuffer; band: ArrayBuffer };
  assert.ok(new Uint8Array(p.alpha)[16 * 96 + 41] > 240, 'the gold column next to the old edge is in');
  assert.deepEqual([new Uint8Array(p.band)[16 * 96 + 44], new Uint8Array(p.band)[16 * 96 + 5]], [255, 0]);
  assert.ok((await call('refinePreview', 1, false, { ...s, radius: 300 }, base, null)).error, 'Radius is 0..250');
  assert.equal(new Uint8Array((im as unknown as { alpha: ArrayBuffer }).alpha)[5], 255, 'the layer alpha for On Layers');
  const modes = await call('refinePreview', 1, false, { ...s, object_aware: true, hair: true }, base, null);
  assert.ok(!modes.error, `Refine Mode and Refine Hair: ${modes.error}`);
  // Select Subject in the workspace: a 2 x 1 mask whose right half is the subject replaces the selection.
  const subj = (await call('refinePreview', 1, false, s, { ...base, subject: { data: Uint8Array.of(0, 255), w: 2, h: 1 } }, null)).result as { alpha: ArrayBuffer };
  assert.deepEqual([new Uint8Array(subj.alpha)[16 * 96 + 10], new Uint8Array(subj.alpha)[16 * 96 + 90]], [0, 255]);
  assert.equal((await call('refineSubject', 1)).error, undefined);

  events.length = 0;
  await call('recordStart');
  const r = (await call('selectAndMask', 1, false, s, base, null, 'selection', false, 100)).result as D;
  await call('recordStop');
  assert.deepEqual(r.history.labels.slice(before), ['Select and Mask']);
  const steps = events.filter(e => (e as { event: string }).event === 'actionStep') as { step: { calls: { op: string }[] } }[];
  assert.deepEqual(steps.map(st => st.step.calls.map(c => c.op)), [['selectAndMask']], 'recorded as one step');
  assert.equal(r.selection!.bounds![0], 40, 'the selection snapped to the gold edge');
  await call('undo');
  const odd = await call('selectAndMask', 1, false, s, base, new Uint8Array(7), 'selection', false, 100);
  assert.ok(!odd.error, `edits recorded on a document of another size are ignored: ${odd.error}`);
  assert.equal((odd.result as D).selection!.bounds![0], 40);
  await call('undo');

  const lm = (await call('selectAndMask', 1, false, s, base, null, 'layerMask', false, 100)).result as D;
  assert.deepEqual(lm.history.labels.slice(before), ['Select and Mask']);
  assert.ok(lm.layers.find(l => l.id === 1)!.mask, 'Layer Mask output');
  assert.equal(lm.selection, null);
  await call('undo');

  const nl = (await call('selectAndMask', 1, false, s, base, null, 'newLayerMask', true, 100)).result as D;
  assert.deepEqual(nl.history.labels.slice(before), ['Select and Mask'], 'one step with Decontaminate Colors');
  const made = nl.layers.find(l => l.id === nl.created)!;
  assert.ok(made.mask, 'New Layer with Layer Mask');
  assert.equal(nl.layers.find(l => l.id === 1)!.visible, false, 'the source layer is hidden');
  await call('undo');

  const plain = (await call('selectAndMask', 1, false, s, base, null, 'newLayer', false, 100)).result as D;
  assert.equal(plain.layers.find(l => l.id === plain.created)!.mask, null, 'New Layer carries the selection in its pixels');
  await call('undo');

  const nd = (await call('selectAndMask', 1, false, s, base, null, 'selection', false, 100)).result as D;
  const doc2 = (await call('focusToDocument', 1, false, 100)).result as D;
  assert.notEqual(doc2.docId, nd.docId, 'New Document with Decontaminate Colors');
  assert.equal(doc2.layers.length, 1);
});

test('Pixel Aspect Ratio is one undoable document step that marks the document dirty', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  const set = (await call('setPixelAspectRatio', 1.46)).result as { pixelAspect: number; undoLabel: string; dirty: boolean; history: { labels: string[] } };
  assert.equal(set.pixelAspect, 1.46);
  assert.equal(set.undoLabel, 'Pixel Aspect Ratio');
  assert.equal(set.dirty, true);
  const same = (await call('setPixelAspectRatio', 1.46)).result as { history: { labels: string[] } };
  assert.equal(same.history.labels.length, set.history.labels.length, 'no step when nothing changed');
  assert.ok((await call('setPixelAspectRatio', 20)).error, 'out of range');
  assert.equal(((await call('undo')).result as { pixelAspect: number }).pixelAspect, 1);
});

type BgDoc = { layers: LayerNode[]; undoLabel: string; history: { labels: string[] } };
const bgDoc = (r: { result?: unknown; error?: string }) => { assert.equal(r.error, undefined); return r.result as BgDoc; };

test('a new document with opaque contents has a Background; Layer from Background converts it in one step', async () => {
  await call('init');
  const d = bgDoc(await call('newDoc', 16, 16, 8, [255, 255, 255, 255]));
  assert.deepEqual([d.layers[0].name, d.layers[0].background, d.layers[0].locks], ['Background', true, { transparency: true, pixels: false, position: true }]);
  assert.match((await call('setProps', 1, { opacity: 0.5 })).error!, /Background/);
  const steps = d.history.labels.length;
  const c = bgDoc(await call('layerFromBackground', 1, { name: 'Layer 0', color: 'red', blend: 'multiply', opacity: 0.5 }));
  const l = c.layers[0];
  assert.deepEqual([l.name, l.background, l.color, l.blend, l.opacity, l.locks.transparency, l.locks.position], ['Layer 0', undefined, 'red', 'multiply', 0.5, false, false]);
  assert.deepEqual([c.undoLabel, c.history.labels.length], ['Layer From Background', steps + 1]);
  const u = bgDoc(await call('undo'));
  assert.deepEqual([u.layers[0].name, u.layers[0].background], ['Background', true]);
});

test('Background from Layer moves the layer down, fills transparency with the color, and is refused twice', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  const id = (bgDoc(await call('addLayer', 1)) as BgDoc & { created: number }).created;
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', id, 'pixels', RED);
  await call('selectCommand', 'deselect');
  const d = bgDoc(await call('backgroundFromLayer', id, [0, 0, 255]));
  assert.deepEqual([d.layers[0].id, d.layers[0].name, d.layers[0].background, d.undoLabel], [id, 'Background', true, 'Background From Layer']);
  assert.deepEqual(await at1(1, 1, id), RED);
  assert.deepEqual(await at1(10, 10, id), [0, 0, 255, 255]);
  assert.match((await call('backgroundFromLayer', 1, [0, 0, 0])).error!, /already has a Background/);
});

test('with a Background: arrange and moves stay above it, Clear paints the background color, flatten and merge keep it', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('addLayer', 1);
  await call('addLayer', 2);
  const a = bgDoc(await call('arrangeNodes', [3], 'back'));
  assert.deepEqual(a.layers.map(n => n.id), [1, 3, 2], 'Send to Back stops above the Background');
  assert.deepEqual(bgDoc(await call('arrangeNodes', [1, 2], 'front')).layers.map(n => n.id), [1, 3, 2], 'the Background stays put');
  assert.match((await call('moveNode', 2, 0, 0)).error!, /below the Background/);
  assert.match((await call('moveNode', 1, 0, 2)).error!, /Background/);
  await call('select', { kind: 'rect', x: 0, y: 0, w: 4, h: 4 }, 'new', false, 0, 'Rectangular Marquee');
  bgDoc(await call('clearSelected', 1, 'pixels', [0, 255, 0]));
  assert.deepEqual(await at1(1, 1, 1), [0, 255, 0, 255]);
  await call('selectCommand', 'deselect');
  const m = bgDoc(await call('mergeNodes', [], 'visible'));
  assert.deepEqual([m.layers.length, m.layers[0].name, m.layers[0].background], [1, 'Background', true]);
  await call('addLayer', m.layers[0].id);
  const f = bgDoc(await call('mergeNodes', [], 'flatten'));
  assert.deepEqual([f.layers.length, f.layers[0].name, f.layers[0].background], [1, 'Background', true]);
});

test('Canvas Size leaves the new area transparent without a Background, and the Background survives an autosave restore', async () => {
  await call('init');
  await call('newDoc', 10, 10, 8, null);
  await call('command', 'fill', 1, 'pixels', RED);
  bgDoc(await call('canvasSize', 20, 10, -1, 0, null));
  assert.deepEqual(await px(15, 5), CLEAR);
  await call('newDoc', 10, 10, 8, [10, 20, 30, 255]);
  const { manifest, e } = await restored();
  assert.equal(manifest.layers[0].background, true);
  assert.equal(e.background_id(), 1);
});

test('crop past the canvas, Rotate Canvas, Perspective Crop and an Offset filter fill the Background with the background color', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  const c = bgDoc(await call('cropTool', -4, -4, 24, 24, 0, true, [0, 0, 255]));
  assert.equal(c.undoLabel, 'Crop');
  assert.deepEqual([await at1(0, 0, 1), await at1(10, 10, 1)], [[0, 0, 255, 255], [255, 255, 255, 255]]);
  bgDoc(await call('rotateCanvasArbitrary', 30, 'bicubic', [0, 255, 0]));
  assert.deepEqual(await at1(0, 0, 1), [0, 255, 0, 255]);
  bgDoc(await call('perspectiveCrop', [-8, -8, 40, -8, 40, 40, -8, 40], 20, 20, [255, 0, 0]));
  assert.deepEqual(await at1(0, 0, 1), RED);
  const offset = { kind: 'other.offset', params: { horizontal: 5, vertical: 0, undefinedAreas: 'setToBackground' } };
  bgDoc(await call('applyFilter', 1, 'pixels', offset, 'Offset', false, [], 1, [0, 0, 255]));
  assert.deepEqual(await at1(0, 10, 1), [0, 0, 255, 255]);
});

test('an opaque raster file opens as the Background, one with transparency as Layer 0', async () => {
  await call('init');
  const o = bgDoc(await call('openFile', png()));
  assert.deepEqual([o.layers.length, o.layers[0].name, o.layers[0].background], [1, 'Background', true]);
  PLACED[3] = 128;
  try {
    const t = bgDoc(await call('openFile', png()));
    assert.deepEqual([t.layers[0].name, t.layers[0].background, t.layers[0].locks.transparency], ['Layer 0', undefined, false]);
  } finally {
    PLACED[3] = 255;
  }
});

test('Image > Duplicate with merged layers only keeps the source Background as a Background', async () => {
  await call('init');
  await call('newDoc', 8, 8, 8, [255, 255, 255, 255]);
  const a = (bgDoc(await call('addLayer', 1)) as BgDoc & { created: number }).created;
  await call('command', 'fill', a, 'pixels', RED);
  const d = bgDoc(await call('duplicateDoc', 'copy', true));
  assert.deepEqual([d.layers.length, d.layers[0].name, d.layers[0].background], [1, 'Background', true]);
});

test('Delete All Empty Layers keeps locked layers, clipping bases and the last layer', async () => {
  await styledDoc();
  const add = async (above: number) => ((await call('addLayer', above)).result as { created: number }).created;
  const locked = await add(2), base = await add(locked), clipped = await add(base), plain = await add(clipped);
  await call('setProps', locked, { locks: { position: true } });
  await call('setProps', clipped, { clipping: true });
  const r = (await call('deleteEmptyLayers')).result as Pasted;
  assert.deepEqual(ids(r.layers), [1, 2, locked, base]);
  assert.ok(!ids(r.layers).includes(plain));
  // Only empty layers: the bottom one stays.
  await call('init');
  await call('newDoc', 16, 16, 8, null);
  const second = ((await call('addLayer', 1)).result as { created: number }).created;
  const one = (await call('deleteEmptyLayers')).result as Pasted;
  assert.deepEqual(ids(one.layers), [1]);
  assert.ok(!ids(one.layers).includes(second));
});

test('Flatten All Layer Effects keeps the layer mask, color label and link group', async () => {
  await styledDoc();
  await call('addMask', 2, false);
  await call('select', { kind: 'rect', x: 20, y: 20, w: 15, h: 30 }, 'new', false, 0, 'Rectangular Marquee');
  await call('command', 'fill', 2, 'mask', [255, 255, 255, 255]);
  await call('selectCommand', 'deselect');
  await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(3)] }, defaultBlending(), 1, null);
  await call('setProps', 2, { color: 'red', link: 7 });
  const before = await samples([[21, 21], [30, 30], [10, 10]]);
  const r = (await call('flattenAllLayerEffects')).result as { layers: LayerNode[] };
  const n = r.layers[1]!;
  assert.deepEqual([n.kind, n.style, n.color, n.link], ['pixel', null, 'red', 7]);
  assert.deepEqual([n.mask?.enabled, n.mask?.default], [true, 0]);
  assert.deepEqual(await samples([[21, 21], [30, 30], [10, 10]]), before);
  assert.equal((await pixelAt(40, 40, n.id))[3], 0, 'outside the mask is still hidden');
});

test('Flatten All Layer Effects keeps a disabled vector mask', async () => {
  await styledDoc();
  const vm = { path: { subpaths: [], fill_rule: 'nonzero' }, enabled: false, linked: true, inverted: false, density: 1, feather: 0 };
  assert.equal((await call('setVectorMask', 2, vm)).error, undefined);
  await call('setLayerStyle', 2, { ...emptyStyle(), strokes: [blueStroke(3)] }, defaultBlending(), 1, null);
  const r = (await call('flattenAllLayerEffects')).result as { layers: LayerNode[] };
  assert.equal(r.layers[1]!.vector_mask?.enabled, false);
});

test('Load Files into Stack centers each file and Statistics reduces the stack to one pixel layer', () => withSizedDecoder(async () => {
  await call('init');
  const file = (n: string, b: number[]) => new File([new Uint8Array(b)], n);
  const big = file('big.png', [8, 8, 200, 0, 0]), small = file('small.png', [4, 2, 0, 0, 100]);
  const r = (await call('loadStack', [big, small], false, false)).result as SmartDoc & { width: number; height: number };
  assert.deepEqual([r.width, r.height], [8, 8]);
  const top = r.layers[1]!.id;
  assert.deepEqual(await pixelAt(0, 0, top), [0, 0, 0, 0]);
  assert.deepEqual(await pixelAt(2, 3, top), [0, 0, 100, 255]);
  const s = (await call('statisticsStack', [big, small], 'mean')).result as SmartDoc & { width: number };
  assert.deepEqual(s.layers.map(l => [l.name, l.kind]), [['Mean', 'pixel']]);
  assert.deepEqual(await pixelAt(0, 0), [200, 0, 0, 255]);
  assert.deepEqual(await pixelAt(2, 3), [100, 0, 50, 255]);
  assert.equal((await call('statisticsStack', [big], 'average')).error, 'Unknown stack mode average.');
}));

test('revertSteps undoes the steps and leaves no redo entries', async () => {
  await call('init');
  await call('newDoc', 16, 16, 8, [255, 255, 255, 255]);
  await call('imageSize', 8, 8, 'bicubic', true, null);
  const r = (await call('revertSteps', 1)).result as { width: number; history: { labels: string[] } };
  assert.equal(r.width, 16);
  assert.deepEqual(r.history.labels, []);
});

test('Flatten All Masks leaves the mask of a smart object layer', async () => {
  await styledDoc();
  const smart = ((await call('convertToSmart', [2])).result as { created: number }).created;
  await call('addMask', smart, false);
  assert.equal((await call('flattenAllMasks')).error, 'No layer has a mask to apply.');
  assert.notEqual(((await call('addLayer', smart)).result as { layers: LayerNode[] }).layers.find(l => l.id === smart)?.mask, null);
});
