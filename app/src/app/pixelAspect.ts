// View > Pixel Aspect Ratio: the presets and the user's custom ratios (kept across sessions).
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';

export interface CustomAspect { name: string; ratio: number }
export const PAR_MIN = 0.1;
export const PAR_MAX = 10;
export const MAX_ASPECT_NAME = 64;

export const PAR_PRESETS: [number, MessageDescriptor][] = [
  [1, msg`Square`], [0.91, msg`D1/DV NTSC (0.91)`], [1.09, msg`D1/DV PAL (1.09)`], [1.21, msg`D1/DV NTSC Widescreen (1.21)`],
  [1.33, msg`HDV 1080/DVCPRO HD 720 (1.33)`], [1.46, msg`D1/DV PAL Widescreen (1.46)`], [2, msg`Anamorphic 2:1 (2)`], [1.5, msg`DVCPRO HD 1080 (1.5)`],
];

const STORE_KEY = 'photobaer:pixelAspects';
const valid = (name: string, ratio: number) => name.length > 0 && name.length <= MAX_ASPECT_NAME && Number.isFinite(ratio) && ratio >= PAR_MIN && ratio <= PAR_MAX;

// The menu entry to check for a document ratio: an exact custom one, else the preset it rounds to
// (files carry the exact video values, e.g. 10/11 for D1/DV NTSC); null for any other ratio.
export function aspectChoice(ratio: number, custom: readonly CustomAspect[]): { custom: string } | { preset: number } | null {
  const c = custom.find(a => Math.abs(a.ratio - ratio) < 1e-9);
  if (c) return { custom: c.name };
  const p = PAR_PRESETS.find(([r]) => Math.abs(r - ratio) < 0.011);
  return p ? { preset: p[0] } : null;
}

export function parseCustomAspects(raw: string | null): CustomAspect[] {
  try {
    const v = raw ? JSON.parse(raw) as unknown : [];
    if (!Array.isArray(v)) return [];
    const out: CustomAspect[] = [];
    for (const a of v) {
      if (a && typeof a === 'object' && typeof a.name === 'string' && typeof a.ratio === 'number' && valid(a.name, a.ratio) && !out.some(o => o.name === a.name)) out.push({ name: a.name, ratio: a.ratio });
    }
    return out;
  } catch { return []; }
}

export function addCustomAspect(list: readonly CustomAspect[], name: string, ratio: number): CustomAspect[] {
  const clean = name.trim();
  if (!valid(clean, ratio)) throw new Error(`invalid pixel aspect ratio ${clean}: ${ratio}`);
  return [...list.filter(a => a.name !== clean), { name: clean, ratio }];
}

export const deleteCustomAspect = (list: readonly CustomAspect[], name: string) => list.filter(a => a.name !== name);

export function loadCustomAspects(): CustomAspect[] {
  try { return parseCustomAspects(globalThis.localStorage?.getItem(STORE_KEY) ?? null); } catch { return []; }
}
export function saveCustomAspects(list: readonly CustomAspect[]) {
  try { globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(list)); } catch { /* session-only */ }
}
