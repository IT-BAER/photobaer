// The filter registry schema from the engine (docs/M5.md section 1): menu entries, dialog fields, defaults.
import type { FieldSpec } from '../adjustments.ts';
import type { ParamValue } from './lastFilter.ts';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { engineLabel } from './labels.ts';
import { hexToRgb } from '../shell/color.ts';

export interface FilterParam {
  key: string; label: string;
  kind: 'number' | 'int' | 'percent' | 'angle' | 'select' | 'bool' | 'blob' | 'text' | 'seed' | 'point' | 'kernel' | 'curve' | 'color' | 'lights' | 'path' | 'pins' | 'paths' | 'stack' | 'rig' | 'quads' | 'stamps' | 'faces' | 'lens' | 'constraints';
  min: number; max: number; step: number; unit: string; default: ParamValue | null; choices?: string[];
}
export interface FilterSpec {
  id: string; label: string; group: string; params: FilterParam[];
  exec: 'point' | 'local' | 'global'; alpha: 'kept' | 'processed'; preview: boolean; rgb_only: boolean; editor?: 'adjustment';
  // On Photoshop's 32-bit filter list.
  hdr: boolean;
  // The output can leave the source rect (a scale or warp): the preview covers the whole layer.
  whole?: boolean;
}

// Filter menu submenus in reference order; registry groups not listed here (adjust) stay out of the menu.
export const GROUPS: [string, MessageDescriptor][] = [
  ['blur', msg`Blur`], ['blurGallery', msg`Blur Gallery`], ['distort', msg`Distort`], ['noise', msg`Noise`], ['pixelate', msg`Pixelate`],
  ['render', msg`Render`], ['sharpen', msg`Sharpen`], ['stylize', msg`Stylize`], ['video', msg`Video`], ['other', msg`Other`],
];

let specs: FilterSpec[] = [];
export const setSchema = (s: FilterSpec[]) => { specs = s; };
export const schema = () => specs;
export const specOf = (id: string) => specs.find(s => s.id === id);

// Blob, text, seed and color params are carried in the filter but never shown.
export const visibleParams = (s: FilterSpec) => s.params.filter(p => p.kind !== 'blob' && p.kind !== 'text' && p.kind !== 'seed' && p.kind !== 'color');
// A filter missing from the 32-bit list is disabled in 32-bit documents.
export const filterOff = (s: FilterSpec, depth?: number) => depth === 32 && !s.hdr;
// Filter menu item: English id (shortcuts, WebMCP paths) and the label in the UI language.
export const menuId = (s: FilterSpec) => `${s.label}${visibleParams(s).length ? '…' : ''}`;
export const menuLabel = (s: FilterSpec) => `${engineLabel(s.label)}${visibleParams(s).length ? '…' : ''}`;

// Color params (`foreground`, `background`) take the current colors as #rrggbb.
let colors = () => ({ foreground: '#000000', background: '#ffffff' });
export const setColorSource = (f: typeof colors) => { colors = f; };
// The current background color, for what an op adds to or uncovers on the Background layer.
export const backgroundRgb = (): [number, number, number] => hexToRgb(colors().background) ?? [255, 255, 255];

// Seed params get a fresh random seed per dialog open.
export function defaults(s: FilterSpec): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {};
  for (const p of s.params) {
    if (p.kind === 'seed') out[p.key] = p.min + Math.floor(Math.random() * (p.max - p.min + 1));
    else if (p.kind === 'color') out[p.key] = colors()[p.key as 'foreground' | 'background'] ?? p.default ?? '#000000';
    else if (p.default !== null) out[p.key] = p.default;
  }
  return out;
}

const words = (c: string) => c.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, m => m.toUpperCase());
const withUnit = (p: FilterParam) => (p.unit ? `${p.label} (${p.unit})` : p.label);

// A point param is two fields, its x and y as fractions of the layer bounds; a kernel is 25 fields, row by
// row; a curve, lights, paths, pins, a gallery stack, a rig and quads have no fields (the dialog or the canvas overlay edits them).
export function fieldSpecs(s: FilterSpec): FieldSpec[] {
  return visibleParams(s).flatMap((p): FieldSpec[] => {
    if (p.kind === 'bool') return [{ type: 'checkbox', label: p.label, path: p.key }];
    if (p.kind === 'select') return [{ type: 'select', label: p.label, path: p.key, options: (p.choices ?? []).map(c => [c, words(c)]) }];
    if (p.kind === 'curve' || p.kind === 'lights' || p.kind === 'path' || p.kind === 'paths' || p.kind === 'pins' || p.kind === 'stack' || p.kind === 'rig' || p.kind === 'quads' || p.kind === 'stamps' || p.kind === 'faces' || p.kind === 'lens' || p.kind === 'constraints') return [];
    if (p.kind === 'kernel') return Array.from({ length: 25 }, (_, i) => ({ type: 'number', label: `${engineLabel(p.label)} ${Math.floor(i / 5) + 1},${(i % 5) + 1}`, path: `${p.key}.${i}`, min: p.min, max: p.max, step: p.step }));
    if (p.kind === 'point') return (['x', 'y'] as const).map(k => ({ type: 'number', label: `${engineLabel(p.label)} ${k.toUpperCase()}`, path: `${p.key}.${k}`, min: p.min, max: p.max, step: p.step }));
    return [{ type: 'number', label: withUnit(p), path: p.key, min: p.min, max: p.max, step: p.step }];
  });
}

// A live preview over more than 512 x 512 visible px runs on a proxy at this scale (docs/M5.md section 2).
export const previewScale = (w: number, h: number) => Math.min(1, Math.sqrt(262144 / Math.max(1, w * h)));
