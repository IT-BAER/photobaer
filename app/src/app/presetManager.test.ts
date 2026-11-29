import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUNDLE_FORMAT, BUNDLE_VERSION, MAX_BUNDLE_BYTES, dropOrder, exportBundle, importBundle, loadFile, moveSelection, presetAdapters, saveSet,
  type PresetAdapter, type PresetKind, type PresetSources,
} from './presetManager.ts';
import { BrushLibrary, MemoryStore } from '../brushes/store.ts';
import { computedTip, defaultDynamics, type BrushPreset } from '../brushes/preset.ts';
import { W, pattSection } from '../brushes/abrWriter.testutil.ts';
import { parseAco, writeAco, type Swatch, type SwatchStore } from '../shell/swatches.ts';
import { GradientLibrary, BUILTIN_GRADIENTS } from '../gradients/presets.ts';
import { StyleLibrary, emptyStyle, defaultBlending } from '../layerStyle.ts';
import { ShapeLibrary, BUILTIN_SHAPES } from '../shell/customShapes.ts';
import { snapshotToolPreset, addToolPreset, type ToolPresetLibrary } from './toolPresets.ts';

const storage = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }; };
const user = (id: string, name = id): BrushPreset => ({ id, name, tip: computedTip({ diameter: 5 }), dynamics: defaultDynamics() });
const swatchStore = (list: Swatch[]): SwatchStore & { saves: number } => ({ saves: 0, async list() { return list; }, async save(next) { this.saves++; list = next; } });
const pat = (name: string, v: number) => {
  const body = pattSection([{ id: name, name, mode: 1, w: 1, h: 1, compression: 0, planes: [[v]] }]).subarray(4);
  return new W().bytes(new TextEncoder().encode('8BPT')).u16(1).u32(1).bytes(body).out();
};

async function setup() {
  const brushes = await BrushLibrary.open(new MemoryStore());
  let tools: ToolPresetLibrary = { version: 1, presets: [] };
  for (const name of ['Big brush', 'Small brush']) tools = addToolPreset(tools, snapshotToolPreset(name, 'brush', {}, null));
  const styles = new StyleLibrary(storage());
  styles.save('Shadow', emptyStyle(), defaultBlending());
  const gradients = new GradientLibrary(storage());
  gradients.add(BUILTIN_GRADIENTS[3].gradient, 'Warm');
  const shapes = new ShapeLibrary(storage());
  shapes.append([{ ...BUILTIN_SHAPES[0], id: 'mine', name: 'My Arrow' }]);
  const swatches = swatchStore([{ name: 'Red', rgb: [255, 0, 0] }, { name: 'Green', rgb: [0, 255, 0] }, { name: 'Blue', rgb: [0, 0, 255] }]);
  let changed = 0;
  const sources: PresetSources = {
    brushes, swatches, gradients, styles, shapes,
    tools: { get: () => tools, set: next => { tools = next; } },
    abr: async () => ({ presets: [user('abr-1', 'From ABR')], tips: [], patterns: [], report: { version: 6, warnings: ['w'], skipped: [] } }),
    changed: () => { changed++; },
  };
  const adapters = await presetAdapters(sources);
  return { adapters, brushes, swatches, gradients, styles, shapes, tools: () => tools, changed: () => changed };
}
const names = (a: PresetAdapter) => a.list().map(e => e.name);
const ids = (a: PresetAdapter) => a.list().map(e => e.id);

test('brushes: built-ins listed fixed, rename, delete several, reorder user presets, load .abr', async () => {
  const s = await setup(), a = s.adapters.brushes!;
  s.brushes.save(user('u1', 'One')); s.brushes.save(user('u2', 'Two'));
  const builtins = a.list().filter(e => e.fixed).length;
  assert.ok(builtins > 0);
  await a.rename('u1', 'Uno');
  await a.rename('builtin.hard-round', 'Hard');
  assert.deepEqual(names(a).slice(-2), ['Uno', 'Two']);
  assert.equal(a.list()[0].name, 'Hard');
  await a.reorder(['u2', 'u1']);
  assert.deepEqual(ids(a).slice(-2), ['u2', 'u1']);
  await a.remove(['u2', 'builtin.soft-round']);
  assert.equal(ids(a).includes('u2'), false);
  assert.equal(ids(a).includes('builtin.soft-round'), false);
  const r = await loadFile(a, 'set.abr', new Uint8Array([1]));
  assert.equal(r.added, 1);
  assert.deepEqual(r.warnings, ['w']);
  assert.equal(names(a).at(-1), 'From ABR');
  assert.ok(s.changed() >= 5);
});

test('patterns: built-ins locked, user patterns load from .pat, rename and delete', async () => {
  const s = await setup(), a = s.adapters.patterns!;
  const first = a.list()[0];
  assert.equal(first.locked, true);
  await assert.rejects(a.rename(first.id, 'x'), /built-in/i);
  const r = await loadFile(a, 'p.pat', pat('Dots', 7));
  assert.equal(r.added, 1);
  const mine = a.list().at(-1)!;
  assert.equal(mine.name, 'Dots');
  await a.rename(mine.id, 'Spots');
  assert.equal(a.list().at(-1)!.name, 'Spots');
  await a.remove([mine.id]);
  assert.equal(a.list().some(e => e.id === mine.id), false);
  assert.equal(a.ordered, false);
});

test('swatches: rename, delete, reorder are one save each; load .aco appends; Save Set writes .aco', async () => {
  const s = await setup(), a = s.adapters.swatches!;
  await a.rename('1', 'Lime');
  await a.reorder(['2', '0', '1']);
  assert.deepEqual(names(a), ['Blue', 'Red', 'Lime']);
  await a.remove(['0', '2']);
  assert.deepEqual(names(a), ['Red']);
  assert.equal(s.swatches.saves, 3);
  const r = await loadFile(a, 'more.ACO', writeAco([{ name: 'Red', rgb: [250, 0, 0] }]));
  assert.equal(r.added, 1);
  assert.deepEqual(names(a), ['Red', 'Red (2)']);
  const file = saveSet(a, ['1']);
  assert.equal(file.name, 'Swatches.aco');
  assert.deepEqual(parseAco(file.bytes).swatches, [{ name: 'Red (2)', rgb: [250, 0, 0] }]);
});

test('swatches: a failed save leaves the list unchanged', async () => {
  const s = await setup(), a = s.adapters.swatches!;
  s.swatches.save = async () => { throw new Error('quota'); };
  await assert.rejects(a.remove(['0']), /quota/);
  assert.deepEqual(names(a), ['Red', 'Green', 'Blue']);
});

test('gradients, styles, shapes: built-ins locked, user items rename, reorder, delete', async () => {
  const s = await setup();
  const g = s.adapters.gradients!;
  await assert.rejects(g.rename(BUILTIN_GRADIENTS[0].id, 'x'), /built-in/i);
  await assert.rejects(g.remove([BUILTIN_GRADIENTS[0].id]), /built-in/i);
  s.gradients.add(BUILTIN_GRADIENTS[4].gradient, 'Cool');
  const [warm, cool] = s.gradients.user();
  await g.reorder([cool.id, warm.id]);
  await g.rename(warm.id, 'Hot');
  assert.deepEqual(s.gradients.user().map(p => p.name), ['Cool', 'Hot']);
  await g.remove([cool.id]);
  assert.deepEqual(s.gradients.user().map(p => p.name), ['Hot']);

  const st = s.adapters.styles!;
  s.styles.save('Glow', emptyStyle(), defaultBlending());
  await st.reorder([...ids(st)].reverse());
  assert.deepEqual(names(st), ['Glow', 'Shadow']);
  await st.rename(ids(st)[0], 'Halo');
  await st.remove([ids(st)[1]]);
  assert.deepEqual(s.styles.list().map(x => x.name), ['Halo']);

  const sh = s.adapters.shapes!;
  await assert.rejects(sh.rename(BUILTIN_SHAPES[0].id, 'x'), /built-in/i);
  await sh.rename('mine', 'Pointer');
  assert.deepEqual(s.shapes.user().map(x => x.name), ['Pointer']);
  await sh.remove(['mine']);
  assert.deepEqual(s.shapes.user(), []);
});

test('tools: rename, reorder, delete through the tool preset library; Save Set and Load use its JSON', async () => {
  const s = await setup(), a = s.adapters.tools!;
  const [big, small] = ids(a);
  await a.rename(big, 'Huge brush');
  await a.reorder([small, big]);
  assert.deepEqual(names(a), ['Small brush', 'Huge brush']);
  const file = saveSet(a, [small]);
  assert.equal(file.name, 'Tool Presets.json');
  const r = await loadFile(a, file.name, file.bytes);
  assert.equal(r.added, 1);
  assert.deepEqual(names(a), ['Small brush', 'Huge brush', 'Small brush (2)']);
  await a.remove([big, small]);
  assert.deepEqual(names(a), ['Small brush (2)']);
  await assert.rejects(a.rename(ids(a)[0], ''), /empty/);
});

test('export bundle round-trips every type; import appends and suffixes clashing names', async () => {
  const s = await setup();
  s.brushes.save({ ...user('tex', 'Textured'), tip: { ...computedTip(), kind: 'sampled', tipRef: 'tip1' } });
  s.brushes.import({ presets: [], tips: [{ id: 'tip1', name: 't', width: 2, height: 1, alpha: new Uint8Array([3, 200]) }], patterns: [] });
  const text = exportBundle(s.adapters, ['brushes', 'swatches', 'gradients', 'styles', 'patterns', 'shapes', 'tools']);
  const file = JSON.parse(text);
  assert.equal(file.format, BUNDLE_FORMAT);
  assert.equal(file.version, BUNDLE_VERSION);
  assert.equal(file.presets.patterns.length, s.adapters.patterns!.list().length);

  const t = await setup();
  const before = Object.fromEntries(Object.entries(t.adapters).map(([k, a]) => [k, a!.list().length]));
  const counts = await importBundle(t.adapters, text);
  assert.equal(counts.swatches, 3);
  assert.deepEqual(names(t.adapters.swatches!).slice(3), ['Red (2)', 'Green (2)', 'Blue (2)']);
  assert.deepEqual(t.styles.list().map(x => x.name), ['Shadow', 'Shadow (2)']);
  assert.deepEqual(names(t.adapters.tools!).slice(2), ['Big brush (2)', 'Small brush (2)']);
  assert.ok(t.gradients.user().some(g => g.name === 'Warm (2)'));
  assert.ok(t.gradients.user().some(g => g.name === `${BUILTIN_GRADIENTS[0].name} (2)`));
  assert.ok(t.shapes.user().some(x => x.name === 'My Arrow (2)'));
  for (const [k, n] of Object.entries(before)) if (k !== 'patterns') assert.ok(t.adapters[k as PresetKind]!.list().length > n, k);
  const tex = t.brushes.list().find(p => p.name === 'Textured')!;
  assert.equal(tex.tip.kind, 'sampled');
  assert.deepEqual([...t.brushes.tip(tex.tip.kind === 'sampled' ? tex.tip.tipRef : '')!.alpha], [3, 200]);
  // Identical built-in patterns are shared, not duplicated.
  assert.equal(counts.patterns, 0);
});

test('import of selected types only; Load of a bundle takes its own type', async () => {
  const s = await setup();
  const text = exportBundle(s.adapters, ['swatches', 'styles']);
  const t = await setup();
  const counts = await importBundle(t.adapters, text, ['styles']);
  assert.deepEqual(counts, { styles: 1 });
  assert.equal(names(t.adapters.swatches!).length, 3);
  const r = await loadFile(t.adapters.swatches!, 'all.pbpresets', new TextEncoder().encode(text));
  assert.equal(r.added, 3);
  await assert.rejects(loadFile(t.adapters.shapes!, 'all.pbpresets', new TextEncoder().encode(text)), /no Custom Shapes/);
});

test('a bad bundle is rejected with a clear message and changes nothing', async () => {
  const s = await setup();
  const good = JSON.parse(exportBundle(s.adapters, ['swatches', 'styles', 'tools']));
  const t = await setup();
  const snapshot = () => Object.fromEntries(Object.entries(t.adapters).map(([k, a]) => [k, JSON.stringify(a!.list())]));
  const before = snapshot();
  const bad: [string, RegExp][] = [
    ['not json', /not valid JSON/],
    [JSON.stringify({ ...good, format: 'other' }), /not a preset file/],
    [JSON.stringify({ ...good, version: 99 }), /version 99/],
    [JSON.stringify({ ...good, presets: { ...good.presets, contours: [] } }), /unknown preset type/i],
    [JSON.stringify({ ...good, presets: { ...good.presets, styles: [{ name: 'x', style: 5, blending: {} }] } }), /Styles/],
    [JSON.stringify({ ...good, presets: { ...good.presets, swatches: [{ name: 'x', rgb: [999, 0, 0] }] } }), /Swatches/],
    [JSON.stringify({ ...good, presets: { ...good.presets, tools: [{ id: 'a', name: 'x', tool: 'nope', options: {}, brushPresetId: null }] } }), /Tools/],
    [JSON.stringify({ ...good, presets: { brushes: { presets: [], tips: [{ id: 't', name: 't', width: 2, height: 2, alpha: 'AAA=' }], patterns: [] } } }), /Brushes/],
  ];
  for (const [text, message] of bad) await assert.rejects(importBundle(t.adapters, text), message, text.slice(0, 60));
  await assert.rejects(importBundle(t.adapters, JSON.stringify(good), undefined, 100), /too large/);
  assert.ok(MAX_BUNDLE_BYTES >= 64 * 1024 * 1024);
  assert.deepEqual(snapshot(), before);
  assert.equal(t.swatches.saves, 0);
});

test('Save Set without a native writer produces a one-type bundle', async () => {
  const s = await setup();
  const file = saveSet(s.adapters.styles!, s.adapters.styles!.list().map(e => e.id));
  assert.equal(file.name, 'Styles.pbpresets');
  const t = await setup();
  assert.equal((await loadFile(t.adapters.styles!, file.name, file.bytes)).added, 1);
});

test('move and drop keep fixed entries in place and move the selection as a block', () => {
  const e = (id: string, fixed = false) => ({ id, name: id, locked: fixed, fixed });
  const list = [e('b1', true), e('a'), e('b'), e('c'), e('d')];
  assert.deepEqual(moveSelection(list, new Set(['c', 'd']), -1), ['a', 'c', 'd', 'b']);
  assert.deepEqual(moveSelection(list, new Set(['a']), -1), null);
  assert.deepEqual(moveSelection(list, new Set(['a', 'c']), 1), ['b', 'a', 'd', 'c']);
  assert.deepEqual(dropOrder(list, new Set(['d', 'a']), 'c'), ['b', 'a', 'd', 'c']);
  assert.deepEqual(dropOrder(list, new Set(['a']), null), ['b', 'c', 'd', 'a']);
});
