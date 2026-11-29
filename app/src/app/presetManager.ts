// Edit > Presets: one model over every stored preset type for the Preset Manager and Export/Import Presets.
// Each adapter mutation computes the next list and commits it in one store write; a failed write keeps the old list.
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { i18n } from '../i18n/index.ts';
import { ABR_LIMITS, parsePat, type AbrResult } from '../brushes/abr.ts';
import { BLEND_MODES, CONTROLS, computedTip, defaultDynamics, type BrushPreset, type PatternRecord, type Tip, type TipRecord } from '../brushes/preset.ts';
import { PRESET_CAP, type BrushLibrary } from '../brushes/store.ts';
import { defaultNoise, type Gradient } from '../gradients/gradient.ts';
import { BUILTIN_GRADIENTS, type GradientLibrary, type GradientPreset } from '../gradients/presets.ts';
import { defaultBlending, emptyStyle, MAX_INSTANCES, type SavedStyle, type StyleLibrary } from '../layerStyle.ts';
import type { Rgb } from '../shell/color.ts';
import { BUILTIN_SHAPES, parseCsh, type CustomShape, type ShapeLibrary } from '../shell/customShapes.ts';
import { parseAco, parseAse, swatchEvents, writeAco, type Swatch, type SwatchStore } from '../shell/swatches.ts';
import type { VectorPath } from '../worker/types.ts';
import { exportToolPresets, importToolPresets, renameToolPreset, deleteToolPreset, reorderToolPresets, MAX_TOOL_PRESETS, type ToolPresetLibrary } from './toolPresets.ts';

export const PRESET_KINDS = ['brushes', 'swatches', 'gradients', 'styles', 'patterns', 'shapes', 'tools'] as const;
export type PresetKind = typeof PRESET_KINDS[number];
export const KIND_LABEL: Record<PresetKind, MessageDescriptor> = {
  brushes: msg`Brushes`, swatches: msg`Swatches`, gradients: msg`Gradients`, styles: msg`Styles`, patterns: msg`Patterns`,
  shapes: msg`Custom Shapes`, tools: msg`Tools`,
};
export const BUNDLE_FORMAT = 'photobaer-presets';
export const BUNDLE_VERSION = 1;
export const BUNDLE_EXT = 'pbpresets';
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
const MAX_ITEMS = 10000;
const MAX_NAME = 255;

export type Preview = { rgb: Rgb } | { gradient: GradientPreset } | { tip: Tip } | { path: VectorPath } | { pattern: PatternRecord };
/** `locked`: cannot be renamed or deleted (built-in); `fixed`: keeps its place in the order. */
export interface PresetEntry { id: string; name: string; locked: boolean; fixed: boolean; preview?: Preview }
export interface LoadResult { added: number; warnings: string[] }
export interface SavedFile { name: string; type: string; bytes: Uint8Array }

export interface PresetAdapter {
  kind: PresetKind;
  /** The store keeps an order the user can change. */
  ordered: boolean;
  /** Native file extensions Load… reads besides the preset bundle. */
  loads: string[];
  list(): PresetEntry[];
  rename(id: string, name: string): Promise<void>;
  remove(ids: string[]): Promise<void>;
  /** The movable entries in their new order. */
  reorder(ids: string[]): Promise<void>;
  exportSection(ids: string[]): unknown;
  /** Validates a bundle section without changing anything; the result appends it. */
  stage(section: unknown): () => Promise<number>;
  load(ext: string, bytes: Uint8Array): Promise<LoadResult>;
  save?(ids: string[]): SavedFile;
}

export interface PresetSources {
  brushes: BrushLibrary | null;
  swatches: SwatchStore | null;
  gradients: GradientLibrary;
  styles: StyleLibrary;
  shapes: ShapeLibrary;
  tools: { get(): ToolPresetLibrary; set(next: ToolPresetLibrary): void };
  abr(bytes: Uint8Array): Promise<AbrResult>;
  /** Called after every committed change so open panels refresh. */
  changed(): void;
}

/** What the dialogs read on open; the swatch store is opened by the dialog itself. */
export type PresetSourceProvider = () => Omit<PresetSources, 'swatches'>;

// -- validation helpers ----------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fail = (what: string): never => { throw new Error(what); };
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const intIn = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const isRgb = (v: unknown): v is Rgb => Array.isArray(v) && v.length === 3 && v.every(c => intIn(c, 0, 255));
const fresh = (prefix: string) => `${prefix}${crypto.randomUUID()}`;

function cleanName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!name) fail(t`A preset name cannot be empty.`);
  if (name.length > MAX_NAME) { const max = MAX_NAME; fail(t`A preset name must be ${max} characters or fewer.`); }
  return name;
}

function list(v: unknown, max = MAX_ITEMS): unknown[] {
  if (!Array.isArray(v)) return fail(t`The section is not a list.`);
  if (v.length > max) fail(t`The section holds too many presets (${max} at most).`);
  return v;
}

/** `name`, or `name (2)`, `name (3)`… when taken; the result is added to `taken`. */
export function uniqueName(name: string, taken: Set<string>): string {
  let out = name;
  for (let n = 2; taken.has(out); n++) { const tail = ` (${n})`; out = `${name.slice(0, MAX_NAME - tail.length)}${tail}`; }
  taken.add(out);
  return out;
}

// Takes `def`'s shape: missing keys keep the default, a value of another type throws.
function conform<T>(def: T, v: unknown, nullable: Record<string, (v: unknown) => unknown> = {}, key = ''): T {
  if (key in nullable) return (v === null ? null : nullable[key](v)) as T;
  if (def === null) return (v === null ? null : fail(t`${key} has the wrong type.`)) as T;
  if (Array.isArray(def)) {
    if (!Array.isArray(v) || v.length !== def.length) fail(t`${key} has the wrong length.`);
    return def.map((d, i) => conform(d, (v as unknown[])[i], nullable, key)) as T;
  }
  if (isRecord(def)) {
    if (!isRecord(v)) fail(t`${key} must be an object.`);
    const out: Record<string, unknown> = {};
    for (const [k, d] of Object.entries(def)) out[k] = (v as Record<string, unknown>)[k] === undefined ? structuredClone(d) : conform(d, (v as Record<string, unknown>)[k], nullable, k);
    return out as T;
  }
  if (typeof v !== typeof def || (typeof v === 'number' && !Number.isFinite(v))) fail(t`${key} has the wrong type.`);
  return v as T;
}

const enumWalk = (v: unknown, key = ''): void => {
  if (key === 'control' && !(CONTROLS as readonly unknown[]).includes(v)) fail(t`Unknown brush control.`);
  if (key === 'mode' && !(BLEND_MODES as readonly unknown[]).includes(v)) fail(t`Unknown blend mode.`);
  if (Array.isArray(v)) v.forEach(x => enumWalk(x));
  else if (isRecord(v)) for (const [k, x] of Object.entries(v)) enumWalk(x, k);
};

const b64 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
function unb64(v: unknown, length: number): Uint8Array {
  let out: Uint8Array | null = null;
  try { if (typeof v === 'string') out = Uint8Array.from(atob(v), c => c.charCodeAt(0)); } catch { /* reported below */ }
  if (!out || out.length !== length) fail(t`Image data does not match its size.`);
  return out!;
}

function parseTip(v: unknown): Tip {
  if (!isRecord(v)) return fail(t`A brush tip is invalid.`);
  const geometry = conform(computedTip() as Tip & { profile: string }, { ...v, kind: 'computed', profile: 'round' });
  if (v.kind === 'computed' && (v.profile === 'round' || v.profile === 'square')) return { ...geometry, kind: 'computed', profile: v.profile };
  if (v.kind === 'sampled' && typeof v.tipRef === 'string' && v.tipRef.length <= MAX_NAME) {
    const { profile: _p, ...rest } = geometry as Tip & { profile: string };
    return { ...rest, kind: 'sampled', tipRef: v.tipRef };
  }
  return fail(t`A brush tip is invalid.`);
}

function parseBrush(v: unknown): BrushPreset {
  if (!isRecord(v) || typeof v.id !== 'string' || v.id.length > MAX_NAME) return fail(t`A brush preset is invalid.`);
  const dynamics = conform(defaultDynamics(), v.dynamics, {
    tip: parseTip,
    patternRef: x => (typeof x === 'string' && x.length <= MAX_NAME ? x : fail(t`A texture reference is invalid.`)),
  });
  enumWalk(dynamics);
  const out: BrushPreset = { id: v.id, name: cleanName(v.name), tip: parseTip(v.tip), dynamics };
  if (typeof v.group === 'string') out.group = v.group.slice(0, MAX_NAME);
  if (isRecord(v.captured)) {
    const c = v.captured;
    out.captured = {
      ...(finite(c.opacity) ? { opacity: c.opacity } : {}), ...(finite(c.flow) ? { flow: c.flow } : {}),
      ...((BLEND_MODES as readonly unknown[]).includes(c.mode) ? { mode: c.mode as BrushPreset['dynamics']['texture']['mode'] } : {}),
      ...(isRgb(c.color) ? { color: c.color } : {}),
    };
  }
  if (isRecord(v.tipMeta)) out.tipMeta = structuredClone(v.tipMeta);
  return out;
}

function parseTipRecord(v: unknown): TipRecord {
  if (!isRecord(v) || typeof v.id !== 'string' || v.id.length > MAX_NAME || !intIn(v.width, 1, ABR_LIMITS.tipSide) || !intIn(v.height, 1, ABR_LIMITS.tipSide)) return fail(t`A brush tip image is invalid.`);
  return { id: v.id, name: typeof v.name === 'string' ? v.name.slice(0, MAX_NAME) : v.id, width: v.width, height: v.height, alpha: unb64(v.alpha, v.width * v.height) };
}

function parsePattern(v: unknown): PatternRecord {
  if (!isRecord(v) || typeof v.id !== 'string' || v.id.length > MAX_NAME || !intIn(v.width, 1, ABR_LIMITS.patternSide) || !intIn(v.height, 1, ABR_LIMITS.patternSide) || (v.channels !== 1 && v.channels !== 4)) {
    return fail(t`A pattern is invalid.`);
  }
  return { id: v.id, name: cleanName(v.name), width: v.width, height: v.height, channels: v.channels, data: unb64(v.data, v.width * v.height * v.channels) };
}
const patternOut = (p: PatternRecord) => ({ id: p.id, name: p.name, width: p.width, height: p.height, channels: p.channels, data: b64(p.data) });

function parseGradient(v: unknown): GradientPreset {
  if (!isRecord(v) || !isRecord(v.gradient)) return fail(t`A gradient is invalid.`);
  const g = v.gradient;
  const stops = list(g.stops, 1000).map(s => {
    if (!isRecord(s) || !finite(s.position) || !finite(s.midpoint) || !isRgb(s.color) || (s.intensity !== undefined && !finite(s.intensity))) fail(t`A gradient color stop is invalid.`);
    const r = s as Record<string, unknown>;
    return { position: r.position as number, midpoint: r.midpoint as number, color: [...r.color as Rgb] as Rgb, ...(r.intensity !== undefined ? { intensity: r.intensity as number } : {}) };
  });
  const opacityStops = list(g.opacityStops, 1000).map(s => {
    if (!isRecord(s) || !finite(s.position) || !finite(s.midpoint) || !finite(s.opacity)) fail(t`A gradient opacity stop is invalid.`);
    const r = s as Record<string, number>;
    return { position: r.position, opacity: r.opacity, midpoint: r.midpoint };
  });
  if ((g.kind !== 'solid' && g.kind !== 'noise') || !['perceptual', 'linear', 'classic'].includes(g.interpolation as string)) fail(t`A gradient is invalid.`);
  const gradient: Gradient = { kind: g.kind as Gradient['kind'], interpolation: g.interpolation as Gradient['interpolation'], stops, opacityStops };
  if (g.noise !== undefined) gradient.noise = conform(defaultNoise(), g.noise);
  const swatches = v.swatches === 'fgToBg' || v.swatches === 'fgToTransparent' ? { swatches: v.swatches as GradientPreset['swatches'] } : {};
  return { id: '', name: cleanName(v.name), group: 'Custom', gradient, ...swatches };
}

function parseStyle(v: unknown): SavedStyle {
  if (!isRecord(v) || !isRecord(v.style)) return fail(t`A style is invalid.`);
  const style: Record<string, unknown> = emptyStyle() as unknown as Record<string, unknown>;
  for (const [k, def] of Object.entries(style)) {
    const x = v.style[k];
    if (x === undefined) continue;
    if (Array.isArray(def)) { if (!Array.isArray(x) || x.length > MAX_INSTANCES || !x.every(isRecord)) fail(t`A style effect is invalid.`); }
    else if (def === null) { if (x !== null && !isRecord(x)) fail(t`A style effect is invalid.`); }
    else if (typeof x !== typeof def || (typeof x === 'number' && !Number.isFinite(x))) fail(t`A style is invalid.`);
    style[k] = structuredClone(x);
  }
  return { id: '', name: cleanName(v.name), style: style as unknown as SavedStyle['style'], blending: conform(defaultBlending(), v.blending ?? {}) };
}

function parsePath(v: unknown): VectorPath {
  if (!isRecord(v) || (v.fill_rule !== 'nonzero' && v.fill_rule !== 'evenodd')) return fail(t`A shape path is invalid.`);
  const subpaths = list(v.subpaths, 10000).map(s => {
    if (!isRecord(s) || typeof s.closed !== 'boolean' || typeof s.op !== 'string') return fail(t`A shape path is invalid.`);
    const points = list(s.points, 100000).map(p => (Array.isArray(p) && p.length === 6 && p.every(finite) ? [...p] : fail(t`A shape path is invalid.`)));
    return { closed: s.closed, op: s.op, points } as VectorPath['subpaths'][number];
  });
  return { fill_rule: v.fill_rule, subpaths };
}

function parseSwatch(v: unknown): Swatch {
  if (!isRecord(v) || typeof v.name !== 'string' || v.name.length > MAX_NAME || !isRgb(v.rgb)) return fail(t`A swatch is invalid.`);
  return { name: v.name, rgb: [...v.rgb] as Rgb };
}

// -- list-backed adapters ---------------------------------------------------------------------------

interface ListSpec<T> {
  kind: PresetKind; loads?: string[]; builtins?: T[];
  user(): T[]; write(next: T[]): Promise<void> | void;
  id(item: T, index: number): string; name(item: T): string; withName(item: T, name: string): T; renew(item: T): T;
  preview?(item: T): Preview; exportItem(item: T): unknown; parse(v: unknown): T;
  load?(ext: string, bytes: Uint8Array): { items: T[]; warnings: string[] };
  save?(items: T[]): SavedFile;
}

function listAdapter<T>(spec: ListSpec<T>, changed: () => void): PresetAdapter {
  const builtins = spec.builtins ?? [];
  const builtinIds = new Set(builtins.map((b, i) => spec.id(b, i)));
  const all = () => [...builtins, ...spec.user()];
  const locked = (ids: string[]) => { if (ids.some(id => builtinIds.has(id))) fail(t`Built-in presets cannot be renamed or deleted.`); };
  const commit = async (next: T[]) => { await spec.write(next); changed(); };
  const append = async (items: T[]) => {
    const cur = spec.user();
    if (cur.length + items.length > MAX_ITEMS) { const max = MAX_ITEMS; fail(t`The library is limited to ${max} presets.`); }
    const taken = new Set(all().map(spec.name));
    await commit([...cur, ...items.map(x => spec.withName(spec.renew(x), uniqueName(spec.name(x), taken)))]);
    return items.length;
  };
  return {
    kind: spec.kind, ordered: true, loads: spec.loads ?? [],
    list: () => [
      ...builtins.map((b, i) => ({ id: spec.id(b, i), name: spec.name(b), locked: true, fixed: true, preview: spec.preview?.(b) })),
      ...spec.user().map((u, i) => ({ id: spec.id(u, i), name: spec.name(u), locked: false, fixed: false, preview: spec.preview?.(u) })),
    ],
    async rename(id, value) {
      locked([id]);
      const name = cleanName(value), cur = spec.user();
      const i = cur.findIndex((u, k) => spec.id(u, k) === id);
      if (i < 0) fail(t`That preset no longer exists.`);
      await commit(cur.map((u, k) => (k === i ? spec.withName(u, name) : u)));
    },
    async remove(ids) {
      locked(ids);
      const gone = new Set(ids);
      await commit(spec.user().filter((u, k) => !gone.has(spec.id(u, k))));
    },
    async reorder(ids) {
      const cur = spec.user(), rank = new Map(ids.map((id, i) => [id, i]));
      const keyed = cur.map((u, k) => ({ u, r: rank.get(spec.id(u, k)) ?? -1 }));
      await commit(keyed.sort((a, b) => a.r - b.r).map(x => x.u));
    },
    exportSection: ids => { const want = new Set(ids); return all().filter((x, i) => want.has(spec.id(x, i < builtins.length ? i : i - builtins.length))).map(spec.exportItem); },
    stage(section) {
      const items = list(section).map(spec.parse);
      if (spec.user().length + items.length > MAX_ITEMS) { const max = MAX_ITEMS; fail(t`The library is limited to ${max} presets.`); }
      return () => append(items);
    },
    async load(ext, bytes) {
      const r = spec.load?.(ext, bytes) ?? fail(t`This file type cannot be loaded here.`);
      return { added: r.items.length ? await append(r.items) : 0, warnings: r.warnings };
    },
    save: spec.save && (ids => { const want = new Set(ids); return spec.save!(all().filter((x, i) => want.has(spec.id(x, i < builtins.length ? i : i - builtins.length)))); }),
  };
}

async function swatchAdapter(store: SwatchStore, changed: () => void): Promise<PresetAdapter> {
  let cache = [...await store.list()];
  return listAdapter<Swatch>({
    kind: 'swatches', loads: ['aco', 'ase'],
    user: () => cache,
    async write(next) { await store.save(next); cache = next; swatchEvents.dispatchEvent(new Event('change')); },
    id: (_, i) => String(i), name: s => s.name, withName: (s, name) => ({ ...s, name }), renew: s => ({ ...s }),
    preview: s => ({ rgb: s.rgb }), exportItem: s => s, parse: parseSwatch,
    load: (ext, bytes) => { const r = ext === 'ase' ? parseAse(bytes) : parseAco(bytes); return { items: r.swatches, warnings: r.warnings }; },
    save: items => ({ name: 'Swatches.aco', type: 'application/octet-stream', bytes: writeAco(items) }),
  }, changed);
}

function brushAdapter(lib: BrushLibrary, abr: PresetSources['abr'], changed: () => void): PresetAdapter {
  const add = (set: { presets: BrushPreset[]; tips: TipRecord[]; patterns: PatternRecord[] }) => {
    const taken = new Set(lib.list().map(p => p.name));
    const r = lib.import({ ...set, presets: set.presets.map(p => ({ ...p, name: uniqueName(p.name, taken) })) });
    changed();
    return r;
  };
  return {
    kind: 'brushes', ordered: true, loads: ['abr'],
    list: () => lib.list().map(p => ({ id: p.id, name: p.name, locked: false, fixed: lib.isBuiltin(p.id), preview: { tip: p.tip } })),
    async rename(id, value) {
      const name = cleanName(value), p = lib.list().find(x => x.id === id) ?? fail(t`That preset no longer exists.`);
      lib.save({ ...p, name });
      changed();
    },
    async remove(ids) { for (const id of ids) lib.delete(id); changed(); },
    async reorder(ids) { lib.reorder(ids); changed(); },
    exportSection(ids) {
      const want = new Set(ids), presets = lib.list().filter(p => want.has(p.id));
      const tipRefs = new Set<string>(), patRefs = new Set<string>();
      for (const p of presets) {
        if (p.tip.kind === 'sampled') tipRefs.add(p.tip.tipRef);
        const dual = p.dynamics.dualBrush.tip;
        if (dual?.kind === 'sampled') tipRefs.add(dual.tipRef);
        if (p.dynamics.texture.patternRef !== null) patRefs.add(p.dynamics.texture.patternRef);
      }
      return {
        presets,
        tips: [...tipRefs].flatMap(id => lib.tip(id) ?? []).map(x => ({ id: x.id, name: x.name, width: x.width, height: x.height, alpha: b64(x.alpha) })),
        patterns: [...patRefs].flatMap(id => lib.pattern(id) ?? []).map(patternOut),
      };
    },
    stage(section) {
      if (!isRecord(section)) fail(t`The section is invalid.`);
      const s = section as Record<string, unknown>;
      const set = { presets: list(s.presets, PRESET_CAP).map(parseBrush), tips: list(s.tips ?? [], PRESET_CAP).map(parseTipRecord), patterns: list(s.patterns ?? []).map(parsePattern) };
      if (lib.list().length + set.presets.length > PRESET_CAP) { const max = PRESET_CAP; fail(t`The library is limited to ${max} presets.`); }
      return async () => add(set).added;
    },
    async load(ext, bytes) {
      if (ext !== 'abr') fail(t`This file type cannot be loaded here.`);
      const r = await abr(bytes);
      const { added, warnings } = add(r);
      return { added, warnings: [...r.report.warnings, ...warnings] };
    },
  };
}

function patternAdapter(lib: BrushLibrary, changed: () => void): PresetAdapter {
  const all = () => lib.patterns().flatMap(({ id }) => lib.pattern(id) ?? []);
  const userOnly = (ids: string[]) => { if (ids.some(id => lib.isBuiltinPattern(id))) fail(t`Built-in presets cannot be renamed or deleted.`); };
  const add = (patterns: PatternRecord[]) => {
    const before = lib.patterns().length, taken = new Set(lib.patterns().map(p => p.name));
    const same = (p: PatternRecord, q = lib.pattern(p.id)) => !!q && q.width === p.width && q.height === p.height && q.channels === p.channels && q.data.every((v, i) => v === p.data[i]);
    lib.import({ presets: [], tips: [], patterns: patterns.map(p => ({ ...p, name: same(p) ? p.name : uniqueName(p.name, taken) })) });
    changed();
    return lib.patterns().length - before;
  };
  return {
    kind: 'patterns', ordered: false, loads: ['pat'],
    list: () => all().map(p => ({ id: p.id, name: p.name, locked: lib.isBuiltinPattern(p.id), fixed: true, preview: { pattern: p } })),
    async rename(id, value) {
      userOnly([id]);
      if (!lib.renamePattern(id, cleanName(value))) fail(t`That preset no longer exists.`);
      changed();
    },
    async remove(ids) { userOnly(ids); lib.deletePatterns(ids); changed(); },
    async reorder() { fail(t`Patterns keep their order.`); },
    exportSection: ids => { const want = new Set(ids); return all().filter(p => want.has(p.id)).map(patternOut); },
    stage(section) { const patterns = list(section).map(parsePattern); return async () => add(patterns); },
    async load(ext, bytes) {
      if (ext !== 'pat') fail(t`This file type cannot be loaded here.`);
      const r = parsePat(bytes);
      return { added: r.patterns.length ? add(r.patterns) : 0, warnings: r.warnings };
    },
  };
}

function toolAdapter(src: PresetSources['tools'], changed: () => void): PresetAdapter {
  const commit = (next: ToolPresetLibrary) => { src.set(next); changed(); };
  const json = (presets: unknown) => JSON.stringify({ version: 1, presets });
  const merge = (text: string) => { const before = src.get().presets.length, next = importToolPresets(src.get(), text); return { next, added: next.presets.length - before }; };
  return {
    kind: 'tools', ordered: true, loads: ['json'],
    list: () => src.get().presets.map(p => ({ id: p.id, name: p.name, locked: false, fixed: false })),
    async rename(id, name) { commit(renameToolPreset(src.get(), id, name)); },
    async remove(ids) { commit(ids.reduce(deleteToolPreset, src.get())); },
    async reorder(ids) { commit(reorderToolPresets(src.get(), ids)); },
    exportSection: ids => { const want = new Set(ids); return src.get().presets.filter(p => want.has(p.id)); },
    stage(section) {
      const text = json(list(section, MAX_TOOL_PRESETS));
      merge(text);
      return async () => { const r = merge(text); commit(r.next); return r.added; };
    },
    async load(ext, bytes) {
      if (ext !== 'json') fail(t`This file type cannot be loaded here.`);
      const r = merge(new TextDecoder().decode(bytes));
      commit(r.next);
      return { added: r.added, warnings: [] };
    },
    save: ids => ({ name: 'Tool Presets.json', type: 'application/json', bytes: new TextEncoder().encode(exportToolPresets({ version: 1, presets: src.get().presets.filter(p => ids.includes(p.id)) })) }),
  };
}

/** Adapters for every type whose store is available (brushes and patterns need the brush library). */
export async function presetAdapters(src: PresetSources): Promise<Partial<Record<PresetKind, PresetAdapter>>> {
  const { changed } = src;
  return {
    ...(src.brushes ? { brushes: brushAdapter(src.brushes, src.abr, changed), patterns: patternAdapter(src.brushes, changed) } : {}),
    ...(src.swatches ? { swatches: await swatchAdapter(src.swatches, changed) } : {}),
    gradients: listAdapter<GradientPreset>({
      kind: 'gradients', builtins: BUILTIN_GRADIENTS,
      user: () => src.gradients.user(), write: next => src.gradients.setUser(next),
      id: g => g.id, name: g => g.name, withName: (g, name) => ({ ...g, name }), renew: g => ({ ...g, id: fresh('user.'), group: 'Custom' }),
      preview: g => ({ gradient: g }), exportItem: g => g, parse: parseGradient,
    }, changed),
    styles: listAdapter<SavedStyle>({
      kind: 'styles',
      user: () => src.styles.list(), write: next => src.styles.replace(next),
      id: s => s.id, name: s => s.name, withName: (s, name) => ({ ...s, name }), renew: s => ({ ...s, id: crypto.randomUUID() }),
      exportItem: s => s, parse: parseStyle,
    }, changed),
    shapes: listAdapter<CustomShape>({
      kind: 'shapes', loads: ['csh'], builtins: BUILTIN_SHAPES,
      user: () => src.shapes.user(), write: next => src.shapes.setUser(next),
      id: s => s.id, name: s => s.name, withName: (s, name) => ({ ...s, name }), renew: s => ({ ...s, id: fresh('user.') }),
      preview: s => ({ path: s.path }), exportItem: s => s,
      parse: v => (isRecord(v) ? { id: '', name: cleanName(v.name), path: parsePath(v.path) } : fail(t`A custom shape is invalid.`)),
      load: (_, bytes) => { const r = parseCsh(bytes); return { items: r.shapes, warnings: r.warnings }; },
    }, changed),
    tools: toolAdapter(src.tools, changed),
  };
}

// -- bundle, Load…, Save Set…, ordering --------------------------------------------------------------

const kindLabel = (kind: PresetKind) => i18n._(KIND_LABEL[kind]);

/** One versioned JSON file with every preset of `kinds` (binary data as base64). */
export function exportBundle(adapters: Partial<Record<PresetKind, PresetAdapter>>, kinds: readonly PresetKind[], only?: string[]): string {
  const presets: Partial<Record<PresetKind, unknown>> = {};
  for (const kind of kinds) {
    const a = adapters[kind];
    if (a) presets[kind] = a.exportSection(only ?? a.list().map(e => e.id));
  }
  return JSON.stringify({ format: BUNDLE_FORMAT, version: BUNDLE_VERSION, presets });
}

/** Validates every selected section first; only a fully valid file is merged (appended, clashing names suffixed). */
export async function importBundle(adapters: Partial<Record<PresetKind, PresetAdapter>>, text: string, kinds?: readonly PresetKind[], limit = MAX_BUNDLE_BYTES): Promise<Partial<Record<PresetKind, number>>> {
  if (text.length > limit) fail(t`The preset file is too large.`);
  let file: unknown;
  try { file = JSON.parse(text); } catch { fail(t`The preset file is not valid JSON.`); }
  if (!isRecord(file) || file.format !== BUNDLE_FORMAT || !isRecord(file.presets)) return fail(t`This is not a preset file.`);
  if (file.version !== BUNDLE_VERSION) { const version = String(file.version); fail(t`Preset file version ${version} is not supported.`); }
  const staged: [PresetKind, () => Promise<number>][] = [];
  for (const [key, section] of Object.entries(file.presets as Record<string, unknown>)) {
    if (!(PRESET_KINDS as readonly string[]).includes(key)) fail(t`The preset file holds an unknown preset type: ${key}`);
    const kind = key as PresetKind, label = kindLabel(kind);
    if (kinds && !kinds.includes(kind)) continue;
    const a = adapters[kind] ?? fail(t`${label}: the library is not available.`);
    try { staged.push([kind, a.stage(section)]); } catch (e) { const reason = (e as Error).message; fail(t`${label}: ${reason}`); }
  }
  const counts: Partial<Record<PresetKind, number>> = {};
  for (const [kind, commit] of staged) counts[kind] = await commit();
  return counts;
}

const extOf = (name: string) => name.slice(name.lastIndexOf('.') + 1).toLowerCase();

/** Load…: a native file of the adapter's type, or that type's section of a preset bundle. */
export async function loadFile(a: PresetAdapter, fileName: string, bytes: Uint8Array): Promise<LoadResult> {
  const ext = extOf(fileName);
  if (ext === BUNDLE_EXT) {
    const label = kindLabel(a.kind);
    const text = new TextDecoder().decode(bytes);
    const counts = await importBundle({ [a.kind]: a }, text, [a.kind]);
    if (counts[a.kind] === undefined) fail(t`The file holds no ${label} presets.`);
    return { added: counts[a.kind]!, warnings: [] };
  }
  if (!a.loads.includes(ext)) fail(t`This file type cannot be loaded here.`);
  return a.load(ext, bytes);
}

/** Save Set…: the native format where photobaer writes one, otherwise a bundle with only this type. */
export function saveSet(a: PresetAdapter, ids: string[]): SavedFile {
  if (a.save) return a.save(ids);
  const name = `${i18n._(KIND_LABEL[a.kind])}.${BUNDLE_EXT}`;
  return { name, type: 'application/json', bytes: new TextEncoder().encode(exportBundle({ [a.kind]: a }, [a.kind], ids)) };
}

/** The movable ids after moving the selection one step (-1 up, 1 down), or null when nothing moves. */
export function moveSelection(entries: PresetEntry[], selected: Set<string>, dir: -1 | 1): string[] | null {
  const order = entries.filter(e => !e.fixed).map(e => e.id);
  let moved = false;
  const swap = (i: number, j: number) => { [order[i], order[j]] = [order[j], order[i]]; moved = true; };
  if (dir < 0) { for (let i = 1; i < order.length; i++) if (selected.has(order[i]) && !selected.has(order[i - 1])) swap(i, i - 1); }
  else for (let i = order.length - 2; i >= 0; i--) if (selected.has(order[i]) && !selected.has(order[i + 1])) swap(i, i + 1);
  return moved ? order : null;
}

/** The movable ids with the selection moved as a block before `before` (null: to the end). */
export function dropOrder(entries: PresetEntry[], selected: Set<string>, before: string | null): string[] {
  const movable = entries.filter(e => !e.fixed).map(e => e.id);
  const block = movable.filter(id => selected.has(id)), rest = movable.filter(id => !selected.has(id));
  const at = before === null ? -1 : rest.indexOf(before);
  return at < 0 ? [...rest, ...block] : [...rest.slice(0, at), ...block, ...rest.slice(at)];
}
