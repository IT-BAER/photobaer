// Edit > Color Settings: working spaces, color management policies and conversion options, kept per browser.
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { loadedProfileNames } from './profileStore.ts';

export type Policy = 'off' | 'preserveEmbedded' | 'convertToWorking';
export type Intent = 'perceptual' | 'relativeColorimetric' | 'saturation' | 'absoluteColorimetric';

export interface ColorSettings {
  rgb: string;
  cmyk: string;
  gray: string;
  rgbPolicy: Policy;
  grayPolicy: Policy;
  askWhenOpening: boolean;
  askWhenMissing: boolean;
  askWhenPasting: boolean;
  intent: Intent;
  bpc: boolean;
  dither: boolean;
  // Advanced Controls: Desaturate Monitor Colors By `desaturateBy` % (display only).
  desaturateOn: boolean;
  desaturateBy: number;
  // Blend RGB Colors Using Gamma `blendGamma` (1.00 to 2.20; 1.00 is linear light).
  blendGammaOn: boolean;
  blendGamma: number;
}

// The engine's built-in profiles by space.
export const RGB_SPACES = ['sRGB IEC61966-2.1', 'Adobe RGB (1998)', 'Apple RGB', 'ColorMatch RGB', 'Display P3', 'ProPhoto RGB', 'Rec. 2020'];
const SWOP3 = 'U.S. SWOP Coated Grade 3 (CGATS TR 003)';
const SWOP5 = 'U.S. SWOP Coated Grade 5 (CGATS TR 005)';
export const CMYK_SPACES = ['Coated Offset CMYK (analytic)', 'Uncoated Offset CMYK (analytic)', SWOP3, SWOP5];
export const GRAY_SPACES = ['Gray Gamma 2.2', 'Gray Gamma 1.8', 'Dot Gain 15%', 'Dot Gain 20%', 'Dot Gain 25%', 'Dot Gain 30%'];
// Display text takes `space` (RGB or Gray) in the Convert policy.
export const POLICIES: [Policy, MessageDescriptor][] = [
  ['off', msg`Off`], ['preserveEmbedded', msg`Preserve Embedded Profiles`], ['convertToWorking', msg({ message: 'Convert to Working {space}' })],
];
export const INTENTS: [Intent, MessageDescriptor][] = [
  ['perceptual', msg`Perceptual`], ['relativeColorimetric', msg`Relative Colorimetric`], ['saturation', msg`Saturation`], ['absoluteColorimetric', msg`Absolute Colorimetric`],
];

const base: ColorSettings = {
  rgb: RGB_SPACES[0], cmyk: CMYK_SPACES[0], gray: 'Dot Gain 20%', rgbPolicy: 'preserveEmbedded', grayPolicy: 'preserveEmbedded',
  askWhenOpening: false, askWhenMissing: false, askWhenPasting: false, intent: 'relativeColorimetric', bpc: true, dither: true,
  desaturateOn: false, desaturateBy: 20, blendGammaOn: false, blendGamma: 1,
};

const prepress: ColorSettings = { ...base, rgb: 'Adobe RGB (1998)', cmyk: SWOP5, askWhenOpening: true, askWhenMissing: true, askWhenPasting: true };

// `name` is compared and stays English; `label` is the shown name. `legacy` presets are the older
// Photoshop settings listed under More Options.
export const COLOR_PRESETS: { name: string; label: MessageDescriptor; description: MessageDescriptor; settings: ColorSettings; legacy?: true }[] = [
  {
    name: 'North America General Purpose 2',
    label: msg`North America General Purpose 2`,
    description: msg`General-purpose settings for screen and print. sRGB working space; embedded profiles are kept and mismatches are handled without asking.`,
    settings: base,
  },
  {
    name: 'North America Prepress 2',
    label: msg`North America Prepress 2`,
    description: msg`Print production. The wider Adobe RGB working space keeps colors a press can print but sRGB cannot, and every mismatch is asked about.`,
    settings: { ...base, rgb: 'Adobe RGB (1998)', rgbPolicy: 'convertToWorking', grayPolicy: 'convertToWorking', askWhenOpening: true, askWhenMissing: true, askWhenPasting: true },
  },
  {
    name: 'North America Web/Internet',
    label: msg`North America Web/Internet`,
    description: msg`Everything ends up as sRGB, because an untagged image on the web is assumed to be sRGB. Gray is gamma 2.2 for the same reason.`,
    settings: { ...base, gray: 'Gray Gamma 2.2', rgbPolicy: 'convertToWorking', grayPolicy: 'convertToWorking' },
  },
  {
    name: 'Monitor Color',
    label: msg`Monitor Color`,
    description: msg`Color management off: document numbers go to the display unchanged. For screen work without an ICC workflow.`,
    settings: { ...base, gray: 'Gray Gamma 2.2', rgbPolicy: 'off', grayPolicy: 'off' },
  },
  {
    name: 'Emulate Photoshop 4',
    label: msg`Emulate Photoshop 4`,
    description: msg`Photoshop 4 behavior: color management off and Gray Gamma 1.8. sRGB stands in for Photoshop 4's monitor RGB, and U.S. SWOP Coated Grade 5 for its built-in SWOP CMYK.`,
    settings: { ...base, cmyk: SWOP5, gray: 'Gray Gamma 1.8', rgbPolicy: 'off', grayPolicy: 'off' },
    legacy: true,
  },
  {
    name: 'Photoshop 5 Default Spaces',
    label: msg`Photoshop 5 Default Spaces`,
    description: msg`The working spaces of Photoshop 5: sRGB and Gray Gamma 2.2; mismatches are asked about when opening. U.S. SWOP Coated Grade 5 stands in for Photoshop 5's default CMYK.`,
    settings: { ...base, cmyk: SWOP5, gray: 'Gray Gamma 2.2', askWhenOpening: true },
    legacy: true,
  },
  {
    name: 'U.S. Prepress Defaults',
    label: msg`U.S. Prepress Defaults`,
    description: msg`Prepress in the United States: Adobe RGB, U.S. SWOP Coated Grade 5 and Dot Gain 20%. Embedded profiles are kept, and mismatches and missing profiles are asked about.`,
    settings: prepress,
    legacy: true,
  },
  {
    name: 'Web Graphics Defaults',
    label: msg`Web Graphics Defaults`,
    description: msg`Content for the web: sRGB and Gray Gamma 2.2, embedded profiles are kept. CMYK is U.S. SWOP Coated Grade 5.`,
    settings: { ...base, cmyk: SWOP5, gray: 'Gray Gamma 2.2' },
    legacy: true,
  },
  {
    name: 'Europe Prepress Defaults',
    label: msg`Europe Prepress Defaults`,
    description: msg`Prepress in Europe: Adobe RGB and Dot Gain 15%, mismatches and missing profiles are asked about. Euroscale Coated is not available; U.S. SWOP Coated Grade 3 is the closest CMYK profile here.`,
    settings: { ...prepress, cmyk: SWOP3, gray: 'Dot Gain 15%' },
    legacy: true,
  },
  {
    name: 'Japan Prepress Defaults',
    label: msg`Japan Prepress Defaults`,
    description: msg`Prepress in Japan: Adobe RGB, Dot Gain 15% and the Perceptual intent, mismatches and missing profiles are asked about. Japan Standard CMYK is not available; U.S. SWOP Coated Grade 3 is the closest CMYK profile here.`,
    settings: { ...prepress, cmyk: SWOP3, gray: 'Dot Gain 15%', intent: 'perceptual' },
    legacy: true,
  },
  {
    name: 'Color Management Off',
    label: msg`Color Management Off`,
    description: msg`Color management off: document numbers are kept and go to the display unchanged. sRGB stands in for monitor RGB; CMYK is U.S. SWOP Coated Grade 5.`,
    settings: { ...base, cmyk: SWOP5, gray: 'Gray Gamma 2.2', rgbPolicy: 'off', grayPolicy: 'off' },
    legacy: true,
  },
];

export const DEFAULT_COLOR_SETTINGS = COLOR_PRESETS[0].settings;

// The preset `s` equals, else 'Custom'.
export function matchPreset(s: ColorSettings): string {
  const keys = Object.keys(base) as (keyof ColorSettings)[];
  return COLOR_PRESETS.find(p => keys.every(k => p.settings[k] === s[k]))?.name ?? 'Custom';
}

// Stored JSON as settings; a field that is missing or invalid takes the default. `loaded` names the
// user's loaded profiles by space, which are working spaces as well.
export function parseColorSettings(json: string | null, loaded: { rgb?: string[]; cmyk?: string[]; gray?: string[] } = {}): ColorSettings {
  let v: Record<string, unknown> = {};
  try { v = JSON.parse(json ?? '{}') ?? {}; } catch { /* default */ }
  const d = DEFAULT_COLOR_SETTINGS;
  const pick = <T>(k: keyof ColorSettings, ok: (x: unknown) => boolean) => (ok(v[k]) ? v[k] : d[k]) as T;
  const policy = (x: unknown) => POLICIES.some(([p]) => p === x);
  const bool = (x: unknown) => typeof x === 'boolean';
  return {
    rgb: pick('rgb', x => [...RGB_SPACES, ...loaded.rgb ?? []].includes(x as string)),
    cmyk: pick('cmyk', x => [...CMYK_SPACES, ...loaded.cmyk ?? []].includes(x as string)),
    gray: pick('gray', x => [...GRAY_SPACES, ...loaded.gray ?? []].includes(x as string)),
    rgbPolicy: pick('rgbPolicy', policy),
    grayPolicy: pick('grayPolicy', policy),
    askWhenOpening: pick('askWhenOpening', bool),
    askWhenMissing: pick('askWhenMissing', bool),
    askWhenPasting: pick('askWhenPasting', bool),
    intent: pick('intent', x => INTENTS.some(([i]) => i === x)),
    bpc: pick('bpc', bool),
    dither: pick('dither', bool),
    desaturateOn: pick('desaturateOn', bool),
    desaturateBy: pick('desaturateBy', x => typeof x === 'number' && x >= 1 && x <= 100),
    blendGammaOn: pick('blendGammaOn', bool),
    blendGamma: pick('blendGamma', x => typeof x === 'number' && x >= 1 && x <= 2.2),
  };
}

const KEY = 'photobaer.colorSettings';

export function loadColorSettings(): ColorSettings {
  try { return parseColorSettings(localStorage.getItem(KEY), loadedProfileNames()); } catch { return DEFAULT_COLOR_SETTINGS; }
}

export function saveColorSettings(s: ColorSettings) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* not stored this time */ }
}

// What pasting colors tagged `source` into a document tagged `doc` (null: untagged) does under `s`, by the
// document's (`space`) policy: numbers are kept when either side is not color managed or the policy is Off,
// otherwise they convert, or the Paste Profile Mismatch dialog decides (`ask` false: the policy does).
export function pasteAction(s: ColorSettings, source: string | null, doc: string | null, ask = true, space: 'rgb' | 'gray' = 'rgb'): 'keep' | 'convert' | 'ask' {
  if (source === null || doc === null || source === doc) return 'keep';
  if ((space === 'gray' ? s.grayPolicy : s.rgbPolicy) === 'off') return 'keep';
  return ask && s.askWhenPasting ? 'ask' : 'convert';
}

// keep: tag the embedded profile; convert: to the working space; discard: untagged; leave: no profile,
// stays untagged; ask: the Profile Mismatch or Missing Profile dialog decides.
export type OpenAction = 'keep' | 'convert' | 'discard' | 'leave' | 'assign';

// What opening an RGB or Gray (`space`) file with profile `embedded` (null: none) does under `s`;
// `ask` false skips the dialogs (agent opens) and lets the policy decide.
export function openAction(s: ColorSettings, embedded: string | null, ask = true, space: 'rgb' | 'gray' = 'rgb'): OpenAction | 'ask' {
  const policy = space === 'gray' ? s.grayPolicy : s.rgbPolicy;
  if (embedded === null) return ask && s.askWhenMissing && policy !== 'off' ? 'ask' : 'leave';
  if (embedded === s[space]) return 'keep';
  if (policy === 'off') return 'discard';
  if (ask && s.askWhenOpening) return 'ask';
  return policy === 'preserveEmbedded' ? 'keep' : 'convert';
}
