// Photoshop's scripting document object model for ExtendScript (.jsx) and UXP (.psjs) scripts, over the editor ops
// a script may call. Every member reads the active DocInfo or runs one request through `host`, synchronously
// (script.worker.ts blocks on the page's answer); docs/scripting.md lists what maps to what.
import type { DocInfo, LayerNode } from '../worker/types.ts';
import { affine, normalize, type Mat3 } from '../transform/matrix.ts';
import { spliceText } from './findReplace.ts';
import { newText } from '../shell/typesession.ts';
import type { TextJson } from '../psd/text.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type V = any;

// One synchronous request to the page: `document`, `call` (an op), `alert`, `confirm`, `prompt`, `save`, `download`,
// `close`, `activate`, `newDoc`, `openFile`, `readFile`, `openDialog`, `saveDialog`, `folderDialog`, `listFolder`,
// `writeFile`, `saveTo`, `activeLayer`, `setActiveLayer`, `colors`, `setColors`, `actionTree`, `doAction`, `historyGoto`.
export interface ScriptHost { request(kind: string, op?: string | null, args?: unknown[]): unknown }
export type Flavor = 'es' | 'uxp';

export class NotSupported extends Error {
  constructor(what: string) { super(`not supported in photobaer: ${what}`); this.name = 'NotSupported'; }
}

// ---------- enums ----------

const BLENDS = ['normal', 'dissolve', 'darken', 'multiply', 'color burn', 'linear burn', 'darker color', 'lighten', 'screen',
  'color dodge', 'linear dodge', 'lighter color', 'overlay', 'soft light', 'hard light', 'vivid light', 'linear light', 'pin light',
  'hard mix', 'difference', 'exclusion', 'subtract', 'divide', 'hue', 'saturation', 'color', 'luminosity', 'pass through', 'behind', 'clear'];
const blendName = (b: string) => b === 'color' ? 'COLORBLEND' : b.replace(/ /g, '').toUpperCase();
const camel = (b: string) => b.replace(/ (\w)/g, (_, c: string) => c.toUpperCase());

const KINDS: [string, string, string][] = [
  // [ES/UXP enum name, UXP value, engine kind or adjustment kind]
  ['NORMAL', 'pixel', 'pixel'], ['TEXT', 'text', 'text'], ['SOLIDFILL', 'solidColor', 'solid'], ['GRADIENTFILL', 'gradientFill', 'gradient'],
  ['PATTERNFILL', 'pattern', 'pattern'], ['SMARTOBJECT', 'smartObject', 'smart'], ['BRIGHTNESSCONTRAST', 'brightnessContrast', 'brightness_contrast'],
  ['LEVELS', 'levels', 'levels'], ['CURVES', 'curves', 'curves'], ['EXPOSURE', 'exposure', 'exposure'], ['VIBRANCE', 'vibrance', 'vibrance'],
  ['HUESATURATION', 'hueSaturation', 'hue_saturation'], ['COLORBALANCE', 'colorBalance', 'color_balance'], ['BLACKANDWHITE', 'blackAndWhite', 'black_white'],
  ['PHOTOFILTER', 'photoFilter', 'photo_filter'], ['CHANNELMIXER', 'channelMixer', 'channel_mixer'], ['COLORLOOKUP', 'colorLookup', 'color_lookup'],
  ['INVERSION', 'inversion', 'invert'], ['POSTERIZE', 'posterize', 'posterize'], ['THRESHOLD', 'threshold', 'threshold'],
  ['GRADIENTMAP', 'gradientMap', 'gradient_map'], ['SELECTIVECOLOR', 'selectiveColor', 'selective_color'], ['GROUP', 'group', 'group'],
  ['VIDEO', 'video', 'video'], ['LAYER3D', 'layer3D', 'layer3D'],
];

const ENUM_NAMES: Record<string, string> = {
  BlendMode: BLENDS.filter(b => b !== 'behind' && b !== 'clear').map(blendName).join(' '),
  ColorBlendMode: BLENDS.filter(b => b !== 'pass through').map(blendName).join(' '),
  LayerKind: KINDS.map(k => k[0]).join(' '),
  SaveOptions: 'DONOTSAVECHANGES PROMPTTOSAVECHANGES SAVECHANGES',
  ResampleMethod: 'NONE NEARESTNEIGHBOR BILINEAR BICUBIC BICUBICSHARPER BICUBICSMOOTHER BICUBICAUTOMATIC AUTOMATIC PRESERVEDETAILS DEEPUPSCALE',
  Units: 'PIXELS INCHES CM MM POINTS PICAS PERCENT',
  TypeUnits: 'PIXELS POINTS MM',
  DialogModes: 'ALL ERROR NO',
  ElementPlacement: 'INSIDE PLACEINSIDE PLACEATBEGINNING PLACEATEND PLACEBEFORE PLACEAFTER',
  AnchorPosition: 'TOPLEFT TOPCENTER TOPRIGHT MIDDLELEFT MIDDLECENTER MIDDLERIGHT BOTTOMLEFT BOTTOMCENTER BOTTOMRIGHT',
  DocumentMode: 'BITMAP CMYK DUOTONE GRAYSCALE INDEXEDCOLOR LAB MULTICHANNEL RGB',
  ChangeMode: 'BITMAP CMYK GRAYSCALE INDEXEDCOLOR LAB MULTICHANNEL RGB',
  NewDocumentMode: 'BITMAP CMYK GRAYSCALE LAB RGB',
  DocumentFill: 'BACKGROUNDCOLOR TRANSPARENT WHITE',
  SelectionType: 'DIMINISH EXTEND INTERSECT REPLACE',
  StrokeLocation: 'CENTER INSIDE OUTSIDE',
  Direction: 'HORIZONTAL VERTICAL',
  TrimType: 'BOTTOMRIGHT TOPLEFT TRANSPARENT',
  ColorModel: 'CMYK GRAYSCALE HSB LAB NONE RGB',
  BitsPerChannelType: 'ONE EIGHT SIXTEEN THIRTYTWO',
  Intent: 'ABSOLUTECOLORIMETRIC PERCEPTUAL RELATIVECOLORIMETRIC SATURATION',
  NoiseDistribution: 'GAUSSIAN UNIFORM',
  RadialBlurMethod: 'SPIN ZOOM',
  RadialBlurQuality: 'BEST DRAFT GOOD',
  RippleSize: 'LARGE MEDIUM SMALL',
  OffsetUndefinedAreas: 'REPEATEDGEPIXELS SETTOBACKGROUND WRAPAROUND',
  SaveDocumentType: 'BMP COMPUSERVEGIF JPEG PHOTOSHOP PNG TARGA TIFF',
  ExportType: 'ILLUSTRATORPATHS SAVEFORWEB',
  BitmapConversionType: 'CUSTOMPATTERN DIFFUSIONDITHER HALFTHRESHOLD HALFTONESCREEN PATTERNDITHER',
  Palette: 'EXACT LOCALADAPTIVE LOCALPERCEPTUAL LOCALSELECTIVE MACOSPALETTE MASTERADAPTIVE MASTERPERCEPTUAL MASTERSELECTIVE PREVIOUSPALETTE UNIFORM WEBPALETTE WINDOWSPALETTE',
  ExtensionType: 'LOWERCASE UPPERCASE',
  FormatOptions: 'OPTIMIZEDBASELINE PROGRESSIVE STANDARDBASELINE',
  MatteType: 'BACKGROUND BLACK FOREGROUND NETSCAPE NONE SEMIGRAY WHITE',
  TiffEncoding: 'JPEG NONE TIFFLZW TIFFZIP',
  OpenDocumentType: 'BMP JPEG PHOTOSHOP PNG TIFF',
  SaveEncoding: 'ASCII BINARY JPEG',
  Justification: 'CENTER CENTERJUSTIFIED FULLYJUSTIFIED LEFT LEFTJUSTIFIED RIGHT RIGHTJUSTIFIED',
  TextType: 'PARAGRAPHTEXT POINTTEXT',
  ChannelType: 'COMPONENT MASKEDAREA SELECTEDAREA SPOTCOLOR',
  PathKind: 'CLIPPINGPATH NORMALPATH TEXTMASK VECTORMASK WORKPATH',
  ShapeOperation: 'SHAPEADD SHAPEINTERSECT SHAPESUBTRACT SHAPEXOR',
  PointKind: 'CORNERPOINT SMOOTHPOINT',
  ToolType: 'ARTHISTORYBRUSH BACKGROUNDERASER BLUR BRUSH BURN CLONESTAMP COLORREPLACEMENTTOOL DODGE ERASER HEALINGBRUSH HISTORYBRUSH PATTERNSTAMP PENCIL SHARPEN SMUDGE SPONGE',
};

// UXP constant strings where Photoshop documents them; other members are the lower-case name.
const UXP_VALUES: Record<string, Record<string, string>> = {
  BlendMode: Object.fromEntries(BLENDS.map(b => [blendName(b), camel(b)])),
  ColorBlendMode: Object.fromEntries(BLENDS.map(b => [blendName(b), camel(b)])),
  LayerKind: Object.fromEntries(KINDS.map(k => [k[0], k[1]])),
  ElementPlacement: { INSIDE: 'placeInside', PLACEINSIDE: 'placeInside', PLACEATBEGINNING: 'placeAtBeginning', PLACEATEND: 'placeAtEnd', PLACEBEFORE: 'placeBefore', PLACEAFTER: 'placeAfter' },
  AnchorPosition: { TOPLEFT: 'topLeft', TOPCENTER: 'topCenter', TOPRIGHT: 'topRight', MIDDLELEFT: 'middleLeft', MIDDLECENTER: 'middleCenter', MIDDLERIGHT: 'middleRight', BOTTOMLEFT: 'bottomLeft', BOTTOMCENTER: 'bottomCenter', BOTTOMRIGHT: 'bottomRight' },
  ResampleMethod: { NEARESTNEIGHBOR: 'nearestNeighbor', BICUBICSHARPER: 'bicubicSharper', BICUBICSMOOTHER: 'bicubicSmoother', BICUBICAUTOMATIC: 'bicubicAutomatic', PRESERVEDETAILS: 'preserveDetails', DEEPUPSCALE: 'deepUpscale' },
  DocumentMode: { BITMAP: 'bitmapMode', CMYK: 'CMYKColorMode', DUOTONE: 'duotoneMode', GRAYSCALE: 'grayscaleMode', INDEXEDCOLOR: 'indexedColorMode', LAB: 'labColorMode', MULTICHANNEL: 'multichannelMode', RGB: 'RGBColorMode' },
  SaveOptions: { DONOTSAVECHANGES: 'doNotSaveChanges', PROMPTTOSAVECHANGES: 'promptToSaveChanges', SAVECHANGES: 'saveChanges' },
  TrimType: { BOTTOMRIGHT: 'bottomRightPixel', TOPLEFT: 'topLeftPixel', TRANSPARENT: 'transparent' },
  Justification: { LEFTJUSTIFIED: 'justifyLeft', CENTERJUSTIFIED: 'justifyCenter', RIGHTJUSTIFIED: 'justifyRight', FULLYJUSTIFIED: 'justifyAll' },
  TextType: { PARAGRAPHTEXT: 'paragraphText', POINTTEXT: 'pointText' },
  ChannelType: { MASKEDAREA: 'maskedArea', SELECTEDAREA: 'selectedArea', SPOTCOLOR: 'spotColor' },
  PathKind: { CLIPPINGPATH: 'clippingPath', NORMALPATH: 'normalPath', TEXTMASK: 'textMask', VECTORMASK: 'vectorMask', WORKPATH: 'workPath' },
  ShapeOperation: { SHAPEADD: 'shapeAdd', SHAPEINTERSECT: 'shapeIntersect', SHAPESUBTRACT: 'shapeSubtract', SHAPEXOR: 'shapeXOR' },
  PointKind: { CORNERPOINT: 'cornerPoint', SMOOTHPOINT: 'smoothPoint' },
};

// An ExtendScript enum member: identity compares, and it prints as `Type.NAME`.
export class Enumerator {
  type: string; name: string;
  constructor(type: string, name: string) { this.type = type; this.name = name; Object.freeze(this); }
  toString() { return `${this.type}.${this.name}`; }
}

export function enums(flavor: Flavor): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [type, names] of Object.entries(ENUM_NAMES)) {
    out[type] = Object.freeze(Object.fromEntries(names.split(' ').map(n => [n, flavor === 'es' ? new Enumerator(type, n) : UXP_VALUES[type]?.[n] ?? n.toLowerCase()])));
  }
  return out;
}

// ---------- units ----------

const UNIT_ALIASES: Record<string, string> = {
  px: 'px', pixel: 'px', pixels: 'px', in: 'in', inch: 'in', inches: 'in', cm: 'cm', centimeter: 'cm', centimeters: 'cm',
  mm: 'mm', millimeter: 'mm', millimeters: 'mm', pt: 'pt', point: 'pt', points: 'pt', pc: 'pc', pica: 'pc', picas: 'pc', '%': '%', percent: '%',
};
const RULER_UNIT: Record<string, string> = { PIXELS: 'px', INCHES: 'in', CM: 'cm', MM: 'mm', POINTS: 'pt', PICAS: 'pc', PERCENT: '%' };
const PER_INCH: Record<string, number> = { in: 1, cm: 2.54, mm: 25.4, pt: 72, pc: 6 };
// Pixels per inch for px <-> physical conversions (the active document's resolution).
let unitResolution = 72;

const unitOf = (u: unknown) => {
  const k = UNIT_ALIASES[String(u ?? 'px').trim().toLowerCase()];
  if (!k) throw new Error(`Unknown unit "${String(u)}".`);
  return k;
};

export class UnitValue {
  value: number; type: string;
  // `%` converts against `baseValue` (a UnitValue or px number, the full length).
  baseValue: number | null = null;
  constructor(value: unknown, unit?: unknown) {
    if (value instanceof UnitValue) { this.value = value.value; this.type = value.type; return; }
    if (typeof value === 'string' && unit === undefined) {
      const m = /^\s*(-?[\d.]+(?:e-?\d+)?)\s*([a-z%]*)\s*$/i.exec(value);
      if (!m) throw new Error(`Bad UnitValue "${value}".`);
      this.value = Number(m[1]); this.type = unitOf(m[2] || 'px');
      return;
    }
    this.value = Number(value); this.type = unitOf(unit);
  }
  toPx(axis = 0): number {
    if (this.type === 'px') return this.value;
    if (this.type === '%') return this.value / 100 * (this.baseValue ?? axis);
    return this.value / PER_INCH[this.type] * unitResolution;
  }
  as(unit: string): number {
    const u = unitOf(unit), px = this.toPx();
    if (u === 'px') return px;
    if (u === '%') return this.baseValue ? px / this.baseValue * 100 : this.value;
    return round(px / unitResolution * PER_INCH[u]);
  }
  convert(unit: string) { this.value = this.as(unit); this.type = unitOf(unit); return true; }
  valueOf() { return this.value; }
  toString() { return `${this.value} ${this.type}`; }
}
const round = (v: number) => Math.round(v * 1e9) / 1e9;

// ---------- colors ----------

type Rgb = [number, number, number];
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function rgbToHsb([r, g, b]: Rgb): Rgb {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, max ? d / max * 100 : 0, max / 2.55];
}
function hsbToRgb([h, s, v]: Rgb): Rgb {
  const S = s / 100, B = v / 100, f = (n: number) => { const k = (n + h / 60) % 6; return B - B * S * Math.max(0, Math.min(k, 4 - k, 1)); };
  return [f(5) * 255, f(3) * 255, f(1) * 255];
}
const lin = (c: number) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const gam = (c: number) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
function rgbToLab(rgb: Rgb): Rgb {
  const [r, g, b] = rgb.map(lin);
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, y = 0.2126 * r + 0.7152 * g + 0.0722 * b, z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (t: number) => t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116;
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
function labToRgb([l, a, bb]: Rgb): Rgb {
  const fy = (l + 16) / 116, fx = fy + a / 500, fz = fy - bb / 200;
  const inv = (t: number) => t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27);
  const x = inv(fx) * 0.95047, y = inv(fy), z = inv(fz) * 1.08883;
  return [gam(3.2406 * x - 1.5372 * y - 0.4986 * z), gam(-0.9689 * x + 1.8758 * y + 0.0415 * z), gam(0.0557 * x - 0.204 * y + 1.057 * z)].map(c => clamp(c, 0, 255)) as Rgb;
}

// The color models of a SolidColor share one RGB value; a standalone RGBColor keeps its own.
interface ColorStore { rgb: Rgb }
export class RGBColor {
  _s: ColorStore;
  constructor(store?: ColorStore) { this._s = store ?? { rgb: [0, 0, 0] }; }
  get typename() { return 'RGBColor'; }
  get red() { return this._s.rgb[0]; } set red(v) { this._s.rgb[0] = clamp(Number(v), 0, 255); }
  get green() { return this._s.rgb[1]; } set green(v) { this._s.rgb[1] = clamp(Number(v), 0, 255); }
  get blue() { return this._s.rgb[2]; } set blue(v) { this._s.rgb[2] = clamp(Number(v), 0, 255); }
  get hexValue() { return this._s.rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('').toUpperCase(); }
  set hexValue(v: string) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(v));
    if (!m) throw new Error(`Bad hexValue "${String(v)}".`);
    this._s.rgb = [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) as Rgb;
  }
}
export class HSBColor {
  _s: ColorStore;
  constructor(store?: ColorStore) { this._s = store ?? { rgb: [0, 0, 0] }; }
  get typename() { return 'HSBColor'; }
  _set(i: number, v: unknown) { const h = rgbToHsb(this._s.rgb); h[i] = Number(v); this._s.rgb = hsbToRgb(h); }
  get hue() { return rgbToHsb(this._s.rgb)[0]; } set hue(v) { this._set(0, v); }
  get saturation() { return rgbToHsb(this._s.rgb)[1]; } set saturation(v) { this._set(1, v); }
  get brightness() { return rgbToHsb(this._s.rgb)[2]; } set brightness(v) { this._set(2, v); }
}
function rgbToCmyk([r, g, b]: Rgb): [number, number, number, number] {
  const k = 1 - Math.max(r, g, b) / 255;
  if (k >= 1) return [0, 0, 0, 100];
  return [(1 - r / 255 - k) / (1 - k) * 100, (1 - g / 255 - k) / (1 - k) * 100, (1 - b / 255 - k) / (1 - k) * 100, k * 100];
}
export class CMYKColor {
  _s: ColorStore;
  constructor(store?: ColorStore) { this._s = store ?? { rgb: [255, 255, 255] }; }
  get typename() { return 'CMYKColor'; }
  _set(i: number, v: unknown) {
    const c = rgbToCmyk(this._s.rgb); c[i] = clamp(Number(v), 0, 100);
    const k = c[3] / 100;
    this._s.rgb = [0, 1, 2].map(j => 255 * (1 - c[j] / 100) * (1 - k)) as Rgb;
  }
  get cyan() { return rgbToCmyk(this._s.rgb)[0]; } set cyan(v) { this._set(0, v); }
  get magenta() { return rgbToCmyk(this._s.rgb)[1]; } set magenta(v) { this._set(1, v); }
  get yellow() { return rgbToCmyk(this._s.rgb)[2]; } set yellow(v) { this._set(2, v); }
  get black() { return rgbToCmyk(this._s.rgb)[3]; } set black(v) { this._set(3, v); }
}
export class LabColor {
  _s: ColorStore;
  constructor(store?: ColorStore) { this._s = store ?? { rgb: [0, 0, 0] }; }
  get typename() { return 'LabColor'; }
  _set(i: number, v: unknown) { const l = rgbToLab(this._s.rgb); l[i] = Number(v); this._s.rgb = labToRgb(l); }
  get l() { return rgbToLab(this._s.rgb)[0]; } set l(v) { this._set(0, v); }
  get a() { return rgbToLab(this._s.rgb)[1]; } set a(v) { this._set(1, v); }
  get b() { return rgbToLab(this._s.rgb)[2]; } set b(v) { this._set(2, v); }
}
export class GrayColor {
  _s: ColorStore;
  constructor(store?: ColorStore) { this._s = store ?? { rgb: [255, 255, 255] }; }
  get typename() { return 'GrayColor'; }
  // Ink percent: 0 white, 100 black.
  get gray() { const [r, g, b] = this._s.rgb; return 100 - (0.299 * r + 0.587 * g + 0.114 * b) / 2.55; }
  set gray(v) { const c = 255 * (1 - clamp(Number(v), 0, 100) / 100); this._s.rgb = [c, c, c]; }
}

export class SolidColor {
  _s: ColorStore = { rgb: [0, 0, 0] };
  model: unknown = 'RGB';
  get typename() { return 'SolidColor'; }
  get rgb() { return new RGBColor(this._s); } set rgb(v: RGBColor) { this._s.rgb = [v.red, v.green, v.blue]; }
  get hsb() { return new HSBColor(this._s); } set hsb(v: HSBColor) { this._s.rgb = hsbToRgb([v.hue, v.saturation, v.brightness]); }
  get cmyk() { return new CMYKColor(this._s); } set cmyk(v: CMYKColor) { const c = new CMYKColor(this._s); c.black = v.black; c.cyan = v.cyan; c.magenta = v.magenta; c.yellow = v.yellow; }
  get lab() { return new LabColor(this._s); } set lab(v: LabColor) { this._s.rgb = labToRgb([v.l, v.a, v.b]); }
  get gray() { return new GrayColor(this._s); } set gray(v: GrayColor) { new GrayColor(this._s).gray = v.gray; }
  get nearestWebColor() { const c = new RGBColor(); c._s.rgb = this._s.rgb.map(v => Math.round(v / 51) * 51) as Rgb; return c; }
  isEqual(c: SolidColor) { return c instanceof SolidColor && c._s.rgb.every((v, i) => Math.round(v) === Math.round(this._s.rgb[i])); }
}
const solid = (rgb: Rgb) => { const c = new SolidColor(); c._s.rgb = [...rgb] as Rgb; return c; };

function rgbOf(c: unknown, what: string): Rgb {
  if (c instanceof SolidColor) return c._s.rgb.map(Math.round) as Rgb;
  if (c instanceof RGBColor || c instanceof HSBColor || c instanceof CMYKColor || c instanceof LabColor || c instanceof GrayColor) return c._s.rgb.map(Math.round) as Rgb;
  if (Array.isArray(c) && c.length >= 3) return c.slice(0, 3).map(Number) as Rgb;
  throw new Error(`${what}: expected a SolidColor.`);
}

// ---------- save options ----------

class SaveOpts { [k: string]: unknown; constructor(o?: object, defaults?: object) { Object.assign(this, defaults, o); } }
export class PhotoshopSaveOptions extends SaveOpts { get typename() { return 'PhotoshopSaveOptions'; } }
export class JPEGSaveOptions extends SaveOpts { constructor(o?: object) { super(o, { quality: 8 }); } get typename() { return 'JPEGSaveOptions'; } }
export class PNGSaveOptions extends SaveOpts { get typename() { return 'PNGSaveOptions'; } }
export class TiffSaveOptions extends SaveOpts { get typename() { return 'TiffSaveOptions'; } }
export class BMPSaveOptions extends SaveOpts { get typename() { return 'BMPSaveOptions'; } }
export class TargaSaveOptions extends SaveOpts { get typename() { return 'TargaSaveOptions'; } }
export class GIFSaveOptions extends SaveOpts { get typename() { return 'GIFSaveOptions'; } }
export class PDFSaveOptions extends SaveOpts { get typename() { return 'PDFSaveOptions'; } }
export class ExportOptionsSaveForWeb extends SaveOpts { constructor(o?: object) { super(o, { quality: 60, PNG8: false }); } get typename() { return 'ExportOptionsSaveForWeb'; } }
export class BitmapConversionOptions extends SaveOpts { get typename() { return 'BitmapConversionOptions'; } }
export class IndexedConversionOptions extends SaveOpts { get typename() { return 'IndexedConversionOptions'; } }

// ---------- the model ----------

const FILTERS: Record<string, [kind: string, label: string, params: (a: V[], d: Dom) => Record<string, unknown>]> = {
  applyGaussianBlur: ['gaussian_blur', 'Gaussian Blur', a => ({ radius: num(a[0], 'radius') })],
  applyBlur: ['blur.blur', 'Blur', () => ({})],
  applyBlurMore: ['blur.blur_more', 'Blur More', () => ({})],
  applyAverage: ['blur.average', 'Average', () => ({})],
  applyBoxBlur: ['blur.box_blur', 'Box Blur', a => ({ radius: num(a[0], 'radius') })],
  applyMotionBlur: ['blur.motion_blur', 'Motion Blur', a => ({ angle: num(a[0], 'angle'), distance: num(a[1], 'radius') })],
  applyRadialBlur: ['blur.radial_blur', 'Radial Blur', (a, d) => ({ amount: num(a[0], 'amount'), method: d.en('RadialBlurMethod', a[1], 'SPIN').toLowerCase(), quality: d.en('RadialBlurQuality', a[2], 'GOOD').toLowerCase() })],
  applySmartBlur: ['blur.smart_blur', 'Smart Blur', a => ({ radius: num(a[0], 'radius'), threshold: num(a[1], 'threshold') })],
  applySurfaceBlur: ['blur.surface_blur', 'Surface Blur', a => ({ radius: num(a[0], 'radius'), threshold: num(a[1], 'threshold') })],
  applyAddNoise: ['noise.add_noise', 'Add Noise', (a, d) => ({ amount: num(a[0], 'amount'), distribution: d.en('NoiseDistribution', a[1], 'UNIFORM').toLowerCase(), monochromatic: !!a[2] })],
  applyMedianNoise: ['noise.median', 'Median', a => ({ radius: num(a[0], 'radius') })],
  applyDespeckle: ['noise.despeckle', 'Despeckle', () => ({})],
  applyDustAndScratches: ['noise.dust_and_scratches', 'Dust & Scratches', a => ({ radius: num(a[0], 'radius'), threshold: num(a[1] ?? 0, 'threshold') })],
  applySharpen: ['sharpen.sharpen', 'Sharpen', () => ({})],
  applySharpenMore: ['sharpen.sharpen_more', 'Sharpen More', () => ({})],
  applySharpenEdges: ['sharpen.sharpen_edges', 'Sharpen Edges', () => ({})],
  applyUnSharpMask: ['sharpen.unsharp_mask', 'Unsharp Mask', a => ({ amount: num(a[0], 'amount'), radius: num(a[1], 'radius'), threshold: num(a[2] ?? 0, 'threshold') })],
  applyHighPass: ['other.high_pass', 'High Pass', a => ({ radius: num(a[0], 'radius') })],
  applyMaximum: ['other.maximum', 'Maximum', a => ({ radius: num(a[0], 'radius') })],
  applyMinimum: ['other.minimum', 'Minimum', a => ({ radius: num(a[0], 'radius') })],
  applyOffset: ['other.offset', 'Offset', (a, d) => {
    const u = d.en('OffsetUndefinedAreas', a[2], 'WRAPAROUND');
    if (u === 'SETTOBACKGROUND') throw new NotSupported('applyOffset with OffsetUndefinedAreas.SETTOBACKGROUND');
    return { horizontal: num(a[0], 'horizontal'), vertical: num(a[1], 'vertical'), undefinedAreas: u === 'WRAPAROUND' ? 'wrapAround' : 'repeatEdgePixels' };
  }],
  applyFindEdges: ['stylize.find_edges', 'Find Edges', () => ({})],
  applySolarize: ['stylize.solarize', 'Solarize', () => ({})],
  applyEmboss: ['stylize.emboss', 'Emboss', a => ({ angle: num(a[0], 'angle'), height: num(a[1], 'height'), amount: num(a[2], 'amount') })],
  applyFacet: ['pixelate.facet', 'Facet', () => ({})],
  applyFragment: ['pixelate.fragment', 'Fragment', () => ({})],
  applyMosaic: ['pixelate.mosaic', 'Mosaic', a => ({ cellSize: num(a[0], 'cellSize') })],
  applyCrystallize: ['pixelate.crystallize', 'Crystallize', a => ({ cellSize: num(a[0], 'cellSize') })],
  applyPointillize: ['pixelate.pointillize', 'Pointillize', a => ({ cellSize: num(a[0], 'cellSize') })],
  applyPinch: ['distort.pinch', 'Pinch', a => ({ amount: num(a[0], 'amount') })],
  applyTwirl: ['distort.twirl', 'Twirl', a => ({ angle: num(a[0], 'angle') })],
  applySpherize: ['distort.spherize', 'Spherize', a => ({ amount: num(a[0], 'amount') })],
  applyRipple: ['distort.ripple', 'Ripple', (a, d) => ({ amount: num(a[0], 'amount'), size: d.en('RippleSize', a[1], 'MEDIUM').toLowerCase() })],
  applyClouds: ['render.clouds', 'Clouds', (_, d) => ({ foreground: hex(d.fg), background: hex(d.bg) })],
  applyDifferenceClouds: ['render.difference_clouds', 'Difference Clouds', (_, d) => ({ foreground: hex(d.fg), background: hex(d.bg) })],
  applyFibers: ['render.fibers', 'Fibers', (a, d) => ({ foreground: hex(d.fg), background: hex(d.bg), variance: num(a[0] ?? 16, 'variance'), strength: num(a[1] ?? 4, 'strength') })],
};
const hex = (c: SolidColor) => `#${c.rgb.hexValue.toLowerCase()}`;
function num(v: unknown, what: string): number {
  const n = v instanceof UnitValue ? v.toPx() : Number(v);
  if (!Number.isFinite(n)) throw new Error(`${what}: expected a number, got ${String(v)}.`);
  return n;
}

const RESAMPLE: Record<string, string> = {
  NEARESTNEIGHBOR: 'nearest', BILINEAR: 'bilinear', BICUBIC: 'bicubic', BICUBICSHARPER: 'bicubicSharper', BICUBICSMOOTHER: 'bicubicSmoother',
  BICUBICAUTOMATIC: 'bicubic', AUTOMATIC: 'bicubic', PRESERVEDETAILS: 'lanczos3', NONE: 'bicubic',
};
const ANCHORS: Record<string, [number, number]> = {
  TOPLEFT: [-1, -1], TOPCENTER: [0, -1], TOPRIGHT: [1, -1], MIDDLELEFT: [-1, 0], MIDDLECENTER: [0, 0], MIDDLERIGHT: [1, 0],
  BOTTOMLEFT: [-1, 1], BOTTOMCENTER: [0, 1], BOTTOMRIGHT: [1, 1],
};
const MODE_KIND: Record<string, string> = { bitmap: 'BITMAP', duotone: 'DUOTONE', indexed: 'INDEXEDCOLOR', cmyk: 'CMYK', lab: 'LAB', multichannel: 'MULTICHANNEL' };

interface Found { node: LayerNode; parent: number; list: LayerNode[]; index: number }
function locate(list: LayerNode[], id: number, parent = 0): Found | null {
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return { node: list[i], parent, list, index: i };
    const r = list[i].children ? locate(list[i].children!, id, list[i].id) : null;
    if (r) return r;
  }
  return null;
}
const leaves = (n: LayerNode): LayerNode[] => n.kind === 'group' ? (n.children ?? []).flatMap(leaves) : n.kind === 'adjustment' || n.kind === 'fill' ? [] : [n];
const isDocInfo = (r: unknown): r is DocInfo => !!r && typeof r === 'object' && 'docs' in r && 'layers' in r;

// Marks members Photoshop has but photobaer cannot run: reading or calling them throws NotSupported.
function unsupported(cls: { prototype: object }, owner: string, names: string) {
  for (const n of names.split(' ')) {
    Object.defineProperty(cls.prototype, n, { configurable: true, get() { throw new NotSupported(`${owner}.${n}`); }, set() { throw new NotSupported(`${owner}.${n}`); } });
  }
}
// A Photoshop collection: an array snapshot (index 0 = top) with Photoshop's collection methods.
function collection<T>(dom: Dom, items: T[], methods: Record<string, (...a: V[]) => unknown>): T[] {
  for (const [k, f] of Object.entries(methods)) Object.defineProperty(items, k, { value: dom.method(f, SYNC.has(k)), enumerable: false });
  Object.defineProperty(items, 'typename', { value: 'Collection', enumerable: false });
  return items;
}
const byName = <T extends { name: string }>(items: T[], what: string) => (name: string) => {
  const hit = items.find(i => i.name === String(name));
  if (!hit) throw new Error(`${what}: there is no element named "${String(name)}".`);
  return hit;
};

/** `_dir`: the picked folder the file is in, when it has no file token yet. */
export interface DomFile { name: string; _token?: string; _dir?: string }
const baseName = (f: unknown) => String((f as DomFile)?.name ?? f ?? '').split(/[\\/]/).pop()!;

export class Dom {
  host: ScriptHost; flavor: Flavor;
  // The cached active document; undefined = ask the page.
  doc: DocInfo | null | undefined;
  rulerUnits = 'PIXELS'; typeUnits = 'POINTS'; displayDialogs: unknown;
  // Runs ExtendScript code in the script's scope (Document.suspendHistory); set by the runtime.
  evaluate: ((code: string) => unknown) | null = null;
  E: Record<string, Record<string, unknown>>;
  constructor(host: ScriptHost, flavor: Flavor) { this.host = host; this.flavor = flavor; this.E = enums(flavor); this.displayDialogs = this.E.DialogModes.ALL; }

  // The script's active document (app.activeDocument =, or a new, opened or duplicated one). Reading another
  // document activates it in the editor for the read only: Photoshop reads never switch documents.
  active: string | null = null;
  known = new Set<string>();
  track(d: DocInfo | null): DocInfo | null {
    if (!d) return d;
    const fresh = !this.known.has(d.key);
    this.known = new Set(d.docs.map(t => t.key));
    if (fresh || !this.active || !this.known.has(this.active)) this.active = d.key;
    return d;
  }
  info(): DocInfo | null {
    if (this.doc === undefined) this.doc = this.track(this.host.request('document') as DocInfo | null);
    if (this.doc) unitResolution = this.doc.resolution || 72;
    return this.doc;
  }
  // The script's active document, made the editor's active one again after reads of other documents.
  current(): DocInfo | null {
    const d = this.info();
    return d && this.active && d.key !== this.active && d.docs.some(t => t.key === this.active) ? this.ensure(this.active) : d;
  }
  need(): DocInfo {
    const d = this.info();
    if (!d) throw new Error('There is no open document.');
    return d;
  }
  // The DocInfo of `key`, made the active document first.
  ensure(key: string): DocInfo {
    const d = this.need();
    if (d.key === key) return d;
    if (!d.docs.some(t => t.key === key)) throw new Error('The document was closed.');
    this.doc = this.track(this.host.request('activate', null, [key]) as DocInfo);
    return this.need();
  }
  call(key: string, op: string, ...args: unknown[]): V {
    this.ensure(key);
    const r = this.host.request('call', op, args);
    this.doc = isDocInfo(r) ? this.track(r) : undefined;
    return r;
  }
  request(kind: string, args: unknown[] = []): V {
    const r = this.host.request(kind, null, args);
    this.doc = isDocInfo(r) ? this.track(r) : undefined;
    return r;
  }

  // Enum input (ES member, UXP string or name) -> member name.
  en(type: string, v: unknown, dflt?: string): string {
    if (v === undefined || v === null) {
      if (dflt === undefined) throw new Error(`Missing ${type} value.`);
      return dflt;
    }
    if (v instanceof Enumerator) return v.name;
    const s = String(v), names = ENUM_NAMES[type].split(' ');
    const hit = names.find(n => n === s.toUpperCase() || (UXP_VALUES[type]?.[n] ?? n.toLowerCase()).toLowerCase() === s.toLowerCase())
      ?? names.find(n => n === s.replace(/^.*\./, ''));
    if (!hit) throw new Error(`Unknown ${type} value "${s}".`);
    return hit;
  }
  out(type: string, name: string): unknown { return this.E[type][name]; }

  // The editor's foreground and background colors (the toolbar's).
  colors() { return this.host.request('colors') as { fg: Rgb; bg: Rgb }; }
  get fg() { return solid(this.colors().fg); }
  get bg() { return solid(this.colors().bg); }
  // The editor's active layer of the active document (Layers panel), and selecting one there.
  selected() { return this.host.request('activeLayer') as number | null; }
  select(key: string, id: number) { this.ensure(key); this.host.request('setActiveLayer', null, [id]); }

  // A script length -> px: a UnitValue in its unit, a bare number in the ruler units (ExtendScript) or px (UXP).
  px(v: unknown, axis: number, what: string): number {
    if (v instanceof UnitValue) return v.toPx(axis);
    if (typeof v === 'string') return new UnitValue(v).toPx(axis);
    const n = num(v, what);
    return this.flavor === 'uxp' ? n : new UnitValue(n, RULER_UNIT[this.rulerUnits]).toPx(axis);
  }
  // px -> what a script reads: a UnitValue in the ruler units (ExtendScript) or px (UXP).
  length(px: number, axis: number): V {
    if (this.flavor === 'uxp') return px;
    const u = new UnitValue(px, 'px');
    if (this.rulerUnits !== 'PIXELS') { u.baseValue = axis; u.convert(RULER_UNIT[this.rulerUnits]); }
    return u;
  }

  layer(doc: Document, n: LayerNode): Layer { return this.view(new Layer(this, doc, n.id)); }
  view<T extends object>(o: T): T { return this.flavor === 'uxp' ? asyncView(o) : o; }
  // A method as the flavor exposes it: UXP methods return promises.
  method<F extends (...a: V[]) => unknown>(f: F, sync = false): F {
    if (this.flavor === 'es' || sync) return f;
    return ((...a: V[]) => { try { return Promise.resolve(wrap(f(...a.map(unview)))); } catch (e) { return Promise.reject(e); } }) as F;
  }
}

class Base {
  _dom: Dom;
  constructor(dom: Dom) { this._dom = dom; }
}

// Lists the children of `parent` (0: the document root), top first.
function listOf(dom: Dom, doc: Document, parent: number): LayerNode[] {
  const d = dom.ensure(doc.key);
  const list = parent ? locate(d.layers, parent)?.node.children : d.layers;
  if (!list) throw new Error('The layer no longer exists.');
  return [...list].reverse();
}

function layerCollections(dom: Dom, doc: Document, parent: number) {
  const make = (filter: (n: LayerNode) => boolean, add: (() => Layer) | null) => {
    const items = listOf(dom, doc, parent).filter(filter).map(n => dom.layer(doc, n));
    return collection(dom, items, {
      getByName: byName(items, 'Layers'),
      add: () => { if (!add) throw new NotSupported('Layers.add'); return add(); },
      removeAll: () => { for (const l of items) unview(l).remove(); },
      index: (l: Layer) => items.findIndex(i => i.id === unview(l).id),
    });
  };
  return {
    layers: () => make(() => true, dom.flavor === 'uxp' ? () => addLayer(dom, doc, parent, false) : null),
    artLayers: () => make(n => n.kind !== 'group', () => addLayer(dom, doc, parent, false)),
    layerSets: () => make(n => n.kind === 'group', () => addLayer(dom, doc, parent, true)),
  };
}

// New layer or group: above the active layer at the document level, at the top inside a layer set.
function addLayer(dom: Dom, doc: Document, parent: number, group: boolean, name?: string): Layer {
  const op = group ? 'addGroup' : 'addLayer';
  const args = name === undefined ? [] : [name];
  let created: number;
  if (!parent) created = dom.call(doc.key, op, doc.activeLayerId(), ...args).created;
  else {
    const kids = locate(dom.ensure(doc.key).layers, parent)?.node.children ?? [];
    if (kids.length) created = dom.call(doc.key, op, kids.at(-1)!.id, ...args).created;
    else {
      created = dom.call(doc.key, op, parent, ...args).created;
      dom.call(doc.key, 'moveNode', created, parent, 0);
    }
  }
  dom.select(doc.key, created);
  return new Layer(dom, doc, created);
}

export class Layer extends Base {
  _doc: Document; id: number;
  constructor(dom: Dom, doc: Document, id: number) { super(dom); this._doc = doc; this.id = id; }
  get _found(): Found {
    const f = locate(this._dom.ensure(this._doc.key).layers, this.id);
    if (!f) throw new Error('The layer no longer exists.');
    return f;
  }
  get _n() { return this._found.node; }
  _set(props: object) { this._dom.call(this._doc.key, 'setProps', this.id, props); }
  get typename() { return this._dom.flavor === 'uxp' ? 'Layer' : this._n.kind === 'group' ? 'LayerSet' : 'ArtLayer'; }
  get _id() { return this.id; }
  get document() { return this._dom.view(this._doc); }
  get parent(): V {
    const p = this._found.parent;
    if (p) return this._dom.view(new Layer(this._dom, this._doc, p));
    return this._dom.flavor === 'uxp' ? null : this._doc;
  }
  get name() { return this._n.name; } set name(v: string) { this._set({ name: String(v) }); }
  get visible() { return this._n.visible; } set visible(v: boolean) { this._set({ visible: !!v }); }
  get opacity() { return round(this._n.opacity * 100); } set opacity(v: number) { this._set({ opacity: clamp(num(v, 'opacity'), 0, 100) / 100 }); }
  get fillOpacity() { return round(this._n.fill * 100); } set fillOpacity(v: number) { this._set({ fill: clamp(num(v, 'fillOpacity'), 0, 100) / 100 }); }
  get blendMode() { return this._dom.out('BlendMode', blendName(this._n.blend)); }
  set blendMode(v: unknown) {
    const n = this._dom.en('BlendMode', v);
    this._set({ blend: BLENDS.find(b => blendName(b) === n)! });
  }
  get kind() {
    const n = this._n;
    const key = n.kind === 'adjustment' ? n.adjustment?.kind : n.kind === 'fill' ? n.content?.type : n.kind === 'shape' ? 'solid' : n.kind;
    const k = KINDS.find(x => x[2] === key) ?? KINDS[0];
    if (k[0] === 'GROUP' && this._dom.flavor === 'es') return undefined;
    return this._dom.out('LayerKind', k[0]);
  }
  // Only LayerKind.TEXT, for an empty layer: a new type layer takes its name and place.
  set kind(v: unknown) {
    if (this._dom.en('LayerKind', v) !== 'TEXT') throw new NotSupported('ArtLayer.kind (converting a layer)');
    const n = this._n, b = this._box();
    if (n.kind === 'text') return;
    if (n.kind !== 'pixel' || n.background || (b && b[2] && b[3])) throw new Error('kind: only an empty layer that is not the Background can become a text layer.');
    const size = 12, t = newText({ family: '', style: '', size, color: rgbOf(this._dom.fg, 'color'), alignment: 'left', orientation: 'horizontal' }, { type: 'point' }, [0, size * this._dom.need().resolution / 72]);
    // A single space: an empty type layer is deleted when its session ends.
    const text = { ...t, text: ' ', runs: [{ ...t.runs[0], length: 1 }], paragraphs: [{ ...t.paragraphs[0], length: 1 }] };
    const id = (this._dom.call(this._doc.key, 'typeBegin', { above: this.id, text }) as { id: number }).id;
    this._dom.call(this._doc.key, 'typeCommit');
    this._dom.call(this._doc.key, 'setProps', id, { name: n.name });
    this._dom.call(this._doc.key, 'deleteNode', this.id);
    this.id = id;
    this._dom.select(this._doc.key, id);
  }
  get textItem() {
    if (this._n.kind !== 'text') throw new Error('The layer is not a text layer.');
    return this._dom.view(new TextItem(this._dom, this));
  }
  get isBackgroundLayer() { return !!this._n.background; }
  set isBackgroundLayer(v: boolean) {
    if (!!v === this.isBackgroundLayer) return;
    if (v) this._dom.call(this._doc.key, 'backgroundFromLayer', this.id, rgbOf(this._dom.bg, 'background'));
    else this._dom.call(this._doc.key, 'layerFromBackground', this.id, { name: 'Layer 0' });
  }
  get grouped() { return this._n.clipping; } set grouped(v: boolean) { this._set({ clipping: !!v }); }
  get allLocked() { const l = this._n.locks; return l.transparency && l.pixels && l.position; }
  set allLocked(v: boolean) { this._set({ locks: { transparency: !!v, pixels: !!v, position: !!v } }); }
  get pixelsLocked() { return this._n.locks.pixels; } set pixelsLocked(v: boolean) { this._set({ locks: { pixels: !!v } }); }
  get positionLocked() { return this._n.locks.position; } set positionLocked(v: boolean) { this._set({ locks: { position: !!v } }); }
  get transparentPixelsLocked() { return this._n.locks.transparency; } set transparentPixelsLocked(v: boolean) { this._set({ locks: { transparency: !!v } }); }
  get layers() { return this._n.kind === 'group' ? layerCollections(this._dom, this._doc, this.id).layers() : this._dom.flavor === 'uxp' ? null : undefined; }
  get artLayers() { return this._n.kind === 'group' ? layerCollections(this._dom, this._doc, this.id).artLayers() : undefined; }
  get layerSets() { return this._n.kind === 'group' ? layerCollections(this._dom, this._doc, this.id).layerSets() : undefined; }
  // [x, y, w, h] of the layer's pixels in px, or null when it has none.
  _box(): [number, number, number, number] | null { return this._dom.call(this._doc.key, 'layersBounds', [this.id]); }
  get bounds() {
    const b = this._box() ?? [0, 0, 0, 0], d = this._dom.need();
    if (this._dom.flavor === 'uxp') return { left: b[0], top: b[1], right: b[0] + b[2], bottom: b[1] + b[3], width: b[2], height: b[3] };
    return [this._dom.length(b[0], d.width), this._dom.length(b[1], d.height), this._dom.length(b[0] + b[2], d.width), this._dom.length(b[1] + b[3], d.height)];
  }
  get boundsNoEffects() { return this.bounds; }

  // Applies the document-space matrix `m` to every pixel-holding layer under this one.
  _transform(m: Mat3) {
    for (const n of leaves(this._n)) {
      const b = this._dom.call(this._doc.key, 'layersBounds', [n.id]) as number[] | null;
      if (!b || !b[2] || !b[3]) continue;
      this._dom.call(this._doc.key, 'transformAgain', n.id, normalize(m, { x: b[0], y: b[1], w: b[2], h: b[3] }).map(v => round(v)), 'bicubic');
    }
  }
  _anchor(anchor: unknown): [number, number] {
    const b = this._box() ?? [0, 0, 0, 0], [ax, ay] = ANCHORS[this._dom.en('AnchorPosition', anchor, 'MIDDLECENTER')];
    return [b[0] + b[2] * (ax + 1) / 2, b[1] + b[3] * (ay + 1) / 2];
  }
  translate(dx?: unknown, dy?: unknown) {
    const d = this._dom.need();
    this._transform([1, 0, this._dom.px(dx ?? 0, d.width, 'deltaX'), 0, 1, this._dom.px(dy ?? 0, d.height, 'deltaY'), 0, 0, 1]);
  }
  rotate(angle: unknown, anchor?: unknown) {
    this._transform(affine({ tx: 0, ty: 0, rotation: num(angle, 'angle') * Math.PI / 180, sx: 1, sy: 1, skewX: 0, skewY: 0 }, this._anchor(anchor)));
  }
  resize(horizontal?: unknown, vertical?: unknown, anchor?: unknown) {
    const sx = horizontal == null ? 1 : num(horizontal, 'horizontal') / 100, sy = vertical == null ? sx : num(vertical, 'vertical') / 100;
    this._transform(affine({ tx: 0, ty: 0, rotation: 0, sx, sy, skewX: 0, skewY: 0 }, this._anchor(anchor)));
  }
  scale(width?: unknown, height?: unknown, anchor?: unknown) { this.resize(width, height, anchor); }
  duplicate(relativeObject?: unknown, placement?: unknown, name?: unknown) {
    if (relativeObject instanceof Document) {
      if (relativeObject.key !== this._doc.key) throw new NotSupported('duplicating a layer into another document');
      relativeObject = undefined;
    }
    const created = this._dom.call(this._doc.key, 'duplicateNode', this.id).created as number;
    const copy = new Layer(this._dom, this._doc, created);
    this._dom.select(this._doc.key, created);
    if (relativeObject) copy.move(relativeObject, placement ?? this._dom.out('ElementPlacement', 'PLACEBEFORE'));
    if (name != null) copy.name = String(name);
    return copy;
  }
  remove() { this._dom.call(this._doc.key, 'deleteNode', this.id); }
  delete() { this.remove(); }
  move(relativeObject: unknown, placement: unknown) {
    const where = this._dom.en('ElementPlacement', placement);
    const tree = this._dom.ensure(this._doc.key).layers;
    let parent: number, index: number;
    const without = (list: LayerNode[]) => list.filter(n => n.id !== this.id);
    if (relativeObject instanceof Document || (relativeObject instanceof Layer && (where === 'INSIDE' || where === 'PLACEINSIDE' || where === 'PLACEATBEGINNING' || where === 'PLACEATEND'))) {
      parent = relativeObject instanceof Layer ? relativeObject.id : 0;
      const list = parent ? locate(tree, parent)?.node.children : tree;
      if (!list) throw new Error('move: the target is not a layer set.');
      index = where === 'PLACEATEND' ? 0 : without(list).length;
    } else if (relativeObject instanceof Layer) {
      const f = locate(tree, relativeObject.id);
      if (!f) throw new Error('move: the target layer no longer exists.');
      parent = f.parent;
      const at = without(f.list).findIndex(n => n.id === relativeObject.id);
      index = where === 'PLACEBEFORE' ? at + 1 : at;
    } else throw new Error('move: expected a layer, layer set or document.');
    this._dom.call(this._doc.key, 'moveNode', this.id, parent, index);
  }
  bringToFront() { this.move(this._doc, this._dom.out('ElementPlacement', 'PLACEATBEGINNING')); }
  sendToBack() { this.move(this._doc, this._dom.out('ElementPlacement', 'PLACEATEND')); }
  merge() {
    const f = this._found, target = this._n.kind === 'group' ? f.index : f.index - 1;
    this._dom.call(this._doc.key, 'mergeNodes', [this.id], 'down');
    const list = f.parent ? locate(this._dom.need().layers, f.parent)?.node.children ?? [] : this._dom.need().layers;
    const n = list[Math.max(0, target)];
    if (n) this._dom.select(this._doc.key, n.id);
    return n ? this._dom.view(new Layer(this._dom, this._doc, n.id)) : undefined;
  }
  clear() { this._dom.call(this._doc.key, 'clearSelected', this.id, 'pixels', rgbOf(this._dom.bg, 'background')); }
  invert() { this._dom.call(this._doc.key, 'command', 'invert', this.id, 'pixels'); }
  _adjust(kind: string, params: object, label: string) { this._dom.call(this._doc.key, 'adjust', this.id, { kind, params }, label); }
  desaturate() { this._adjust('desaturate', {}, 'Desaturate'); }
  autoContrast() { this._adjust('auto_contrast', {}, 'Auto Contrast'); }
  autoLevels() { this._adjust('auto_tone', {}, 'Auto Tone'); }
  equalize() { this._adjust('equalize', {}, 'Equalize'); }
  posterize(levels: unknown) { this._adjust('posterize', { levels: num(levels, 'levels') }, 'Posterize'); }
  threshold(level: unknown) { this._adjust('threshold', { level: num(level, 'level') }, 'Threshold'); }
  adjustBrightnessContrast(brightness: unknown, contrast: unknown) {
    this._adjust('brightness_contrast', { brightness: num(brightness ?? 0, 'brightness'), contrast: num(contrast ?? 0, 'contrast'), legacy: false }, 'Brightness/Contrast');
  }
  link() { throw new NotSupported('ArtLayer.link'); }
}
unsupported(Layer, 'ArtLayer', 'linkedLayers layerMaskDensity layerMaskFeather vectorMaskDensity vectorMaskFeather filterMaskDensity filterMaskFeather xmpMetadata itemIndex unlink applyStyle rasterize adjustCurves adjustLevels adjustColorBalance mixChannels photoFilter selectiveColor shadowHighlight applyLensBlur applyLensFlare applyDisplace applyGlassEffect applyLighting applyOceanRipple applyShear applyWave applyZigZag applyNTSC applyDeInterlace applyCustomFilter applyDiffuseGlow applyPolarCoordinates applyTextureFill applyStyleChange');
for (const [m, [kind, label, params]] of Object.entries(FILTERS)) {
  Object.defineProperty(Layer.prototype, m, {
    configurable: true,
    value(this: Layer, ...a: V[]) { this._dom.call(this._doc.key, 'applyFilter', this.id, 'pixels', { kind, params: params(a, this._dom) }, label); },
  });
}

export class Selection extends Base {
  _doc: Document;
  constructor(dom: Dom, doc: Document) { super(dom); this._doc = doc; }
  get typename() { return 'Selection'; }
  get parent() { return this._doc; }
  get _sel() { return this._dom.ensure(this._doc.key).selection; }
  get bounds() {
    const b = this._sel?.bounds, d = this._dom.need();
    if (!b) { if (this._dom.flavor === 'uxp') return null; throw new Error('There is no selection.'); }
    if (this._dom.flavor === 'uxp') return { left: b[0], top: b[1], right: b[0] + b[2], bottom: b[1] + b[3], width: b[2], height: b[3] };
    return [this._dom.length(b[0], d.width), this._dom.length(b[1], d.height), this._dom.length(b[0] + b[2], d.width), this._dom.length(b[1] + b[3], d.height)];
  }
  get solid() { return !!this._dom.ensure(this._doc.key).selectionRect; }
  _mode(type: unknown) { return ({ REPLACE: 'new', EXTEND: 'add', DIMINISH: 'subtract', INTERSECT: 'intersect' } as Record<string, string>)[this._dom.en('SelectionType', type, 'REPLACE')]; }
  select(region: unknown, type?: unknown, feather?: unknown, antiAlias?: unknown) {
    if (!Array.isArray(region) || region.length < 3) throw new Error('select: expected an array of [x, y] points.');
    const d = this._dom.need();
    const pts = region.map(p => Array.isArray(p) ? [this._dom.px(p[0], d.width, 'x'), this._dom.px(p[1], d.height, 'y')] : [this._dom.px(p.x, d.width, 'x'), this._dom.px(p.y, d.height, 'y')]);
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const rect = pts.length === 4 && pts.every(([x, y]) => (x === x0 || x === x1) && (y === y0 || y === y1));
    const shape = rect ? { kind: 'rect', x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : { kind: 'polygon', points: pts.flat() };
    this._dom.call(this._doc.key, 'select', shape, this._mode(type), antiAlias !== false, feather == null ? 0 : this._dom.px(feather, 0, 'feather'), rect ? 'Rectangular Marquee' : 'Polygonal Lasso');
  }
  _box(kind: 'rect' | 'ellipse', bounds: V, mode: unknown, feather: unknown, antiAlias: unknown) {
    const b = Array.isArray(bounds) ? { left: bounds[0], top: bounds[1], right: bounds[2], bottom: bounds[3] } : bounds;
    const x = num(b.left, 'left'), y = num(b.top, 'top');
    this._dom.call(this._doc.key, 'select', { kind, x, y, w: num(b.right, 'right') - x, h: num(b.bottom, 'bottom') - y }, this._mode(mode), antiAlias !== false, feather == null ? 0 : num(feather, 'feather'), kind === 'rect' ? 'Rectangular Marquee' : 'Elliptical Marquee');
  }
  selectRectangle(bounds: V, mode?: unknown, feather?: unknown, antiAlias?: unknown) { this._box('rect', bounds, mode, feather, antiAlias); }
  selectEllipse(bounds: V, mode?: unknown, feather?: unknown, antiAlias?: unknown) { this._box('ellipse', bounds, mode, feather, antiAlias); }
  selectPolygon(points: V[], mode?: unknown, feather?: unknown, antiAlias?: unknown) { this.select(points, mode, feather, antiAlias); }
  selectAll() { this._dom.call(this._doc.key, 'selectCommand', 'all'); }
  deselect() { this._dom.call(this._doc.key, 'selectCommand', 'deselect'); }
  invert() { this._dom.call(this._doc.key, 'selectCommand', 'inverse'); }
  inverse() { this.invert(); }
  feather(by: unknown) { this._dom.call(this._doc.key, 'selectCommand', 'feather', this._dom.px(by, 0, 'feather')); }
  expand(by: unknown) { this._dom.call(this._doc.key, 'modifySelection', 'expand', this._dom.px(by, 0, 'expand'), false); }
  contract(by: unknown) { this._dom.call(this._doc.key, 'modifySelection', 'contract', this._dom.px(by, 0, 'contract'), false); }
  smooth(radius: unknown) { this._dom.call(this._doc.key, 'modifySelection', 'smooth', num(radius, 'radius'), false); }
  _blend(mode: unknown) { const n = this._dom.en('ColorBlendMode', mode, 'NORMAL'); return BLENDS.find(b => blendName(b) === n)!; }
  fill(fillType: unknown, mode?: unknown, opacity?: unknown, preserveTransparency?: unknown) {
    const rgb = rgbOf(fillType, 'fill');
    this._dom.call(this._doc.key, 'fillEx', this._doc.activeLayerId(), 'pixels', {
      source: 'solid', rgba: [...rgb, 255], mode: this._blend(mode), opacity: (opacity == null ? 100 : num(opacity, 'opacity')) / 100, preserveTransparency: !!preserveTransparency,
    }, 'Fill');
  }
  stroke(strokeColor: unknown, width: unknown, location?: unknown, mode?: unknown, opacity?: unknown, preserveTransparency?: unknown) {
    this._dom.call(this._doc.key, 'strokeSelection', this._doc.activeLayerId(), {
      width: num(width, 'width'), rgba: [...rgbOf(strokeColor, 'stroke'), 255], location: this._dom.en('StrokeLocation', location, 'CENTER').toLowerCase(),
      mode: this._blend(mode), opacity: (opacity == null ? 100 : num(opacity, 'opacity')) / 100, preserveTransparency: !!preserveTransparency,
    });
  }
  copy(merge?: unknown) { this._dom.call(this._doc.key, 'copy', this._doc.activeLayerId(), !!merge, false, rgbOf(this._dom.bg, 'background')); }
  cut() { this._dom.call(this._doc.key, 'copy', this._doc.activeLayerId(), false, true, rgbOf(this._dom.bg, 'background')); }
  clear() { this._dom.call(this._doc.key, 'clearSelected', this._doc.activeLayerId(), 'pixels', rgbOf(this._dom.bg, 'background')); }
  _alpha(ch: unknown, what: string): number {
    const c = unview(ch);
    if (!(c instanceof Channel)) throw new Error(`${what}: expected a channel.`);
    if (c.id === null) throw new NotSupported(`${what} with a color channel`);
    return c.id;
  }
  store(into: unknown, combination?: unknown) { this._dom.call(this._doc.key, 'saveSelection', null, this._alpha(into, 'Selection.store'), this._mode(combination)); }
  load(from: unknown, combination?: unknown, inverting?: unknown) { this._dom.call(this._doc.key, 'loadSelection', this._alpha(from, 'Selection.load'), !!inverting, this._mode(combination)); }
  makeWorkPath(tolerance?: unknown) {
    const id = this._dom.call(this._doc.key, 'makeWorkPath', tolerance == null ? 2 : num(tolerance, 'tolerance')).created as number;
    return this._dom.view(new PathItem(this._dom, this._doc, id));
  }
}
unsupported(Selection, 'Selection', 'translate translateBoundary rotate rotateBoundary resize resizeBoundary grow similar selectBorder');

const JUSTIFY: Record<string, string> = {
  LEFT: 'left', CENTER: 'center', RIGHT: 'right', LEFTJUSTIFIED: 'justify_left', CENTERJUSTIFIED: 'justify_center', RIGHTJUSTIFIED: 'justify_right', FULLYJUSTIFIED: 'justify_all',
};
const TYPE_UNIT: Record<string, string> = { PIXELS: 'px', POINTS: 'pt', MM: 'mm' };

// A type layer's text; every setter restyles the whole text (one typeSet step). Sizes are pt in the model.
export class TextItem extends Base {
  _layer: Layer;
  constructor(dom: Dom, layer: Layer) { super(dom); this._layer = layer; }
  get typename() { return 'TextItem'; }
  get parent() { return this._dom.view(this._layer); }
  get _t(): TextJson {
    const n = this._layer._n;
    if (n.kind !== 'text' || !n.text) throw new Error('The layer is not a text layer.');
    return n.text;
  }
  _put(t: TextJson) { this._dom.call(this._layer._doc.key, 'typeSet', this._layer.id, t, 'Edit Type Layer'); }
  _runs(attrs: object) { const t = this._t; this._put({ ...t, runs: t.runs.map((r: object) => ({ ...r, ...attrs })) }); }
  get kind() { return this._dom.out('TextType', this._t.shape?.type === 'paragraph' ? 'PARAGRAPHTEXT' : 'POINTTEXT'); }
  // Photoshop separates lines with \r; the model with \n.
  get contents() { return String(this._t.text).replace(/\n/g, '\r'); }
  set contents(v: string) { const t = this._t; this._put(spliceText(t, 0, t.text.length, String(v).replace(/\r\n?/g, '\n'))); }
  get size(): V {
    const pt = Number(this._t.runs[0]?.size ?? 12);
    if (this._dom.flavor === 'uxp') return pt;
    const u = new UnitValue(pt, 'pt');
    if (this._dom.typeUnits !== 'POINTS') u.convert(TYPE_UNIT[this._dom.typeUnits]);
    return u;
  }
  set size(v: V) {
    const px = v instanceof UnitValue ? v.toPx() : typeof v === 'string' ? new UnitValue(v).toPx() : null;
    const pt = px !== null ? px * 72 / (this._dom.need().resolution || 72)
      : this._dom.flavor === 'uxp' ? num(v, 'size') : new UnitValue(num(v, 'size'), TYPE_UNIT[this._dom.typeUnits]).toPx() * 72 / (this._dom.need().resolution || 72);
    this._runs({ size: clamp(round(pt), 0.01, 10000) });
  }
  // The PostScript name; a set name resolves by PostScript name or family.
  get font() { const r = this._t.runs[0]; return String(r?.postscript_name || r?.family || ''); }
  set font(v: string) { const name = String(v); this._runs({ family: name, style: '', postscript_name: name }); }
  get color() { return solid((this._t.runs[0]?.color ?? [0, 0, 0]) as Rgb); }
  set color(c: SolidColor) { this._runs({ color: rgbOf(c, 'color') }); }
  get position(): V {
    const m = this._t.transform as number[], d = this._dom.need();
    return this._dom.flavor === 'uxp' ? [m[4], m[5]] : [this._dom.length(m[4], d.width), this._dom.length(m[5], d.height)];
  }
  set position(p: V) {
    const t = this._t, d = this._dom.need();
    const [x, y] = Array.isArray(p) ? p : [p?.x, p?.y];
    this._put({ ...t, transform: [...(t.transform as number[]).slice(0, 4), this._dom.px(x, d.width, 'x'), this._dom.px(y, d.height, 'y')] });
  }
  get justification() {
    const a = String(this._t.paragraphs[0]?.alignment ?? 'left');
    return this._dom.out('Justification', Object.keys(JUSTIFY).find(k => JUSTIFY[k] === a) ?? 'LEFT');
  }
  set justification(v: unknown) {
    const t = this._t, alignment = JUSTIFY[this._dom.en('Justification', v)];
    this._put({ ...t, paragraphs: t.paragraphs.map((p: object) => ({ ...p, alignment })) });
  }
  // UXP groups the run and paragraph attributes.
  get characterStyle() {
    const ti = this;
    return { get size() { return ti.size; }, set size(v) { ti.size = v; }, get font() { return ti.font; }, set font(v) { ti.font = v; }, get color() { return ti.color; }, set color(v) { ti.color = v; } };
  }
  get paragraphStyle() { const ti = this; return { get justification() { return ti.justification; }, set justification(v) { ti.justification = v; } }; }
}

// Color channel names by image mode; alpha and spot channels follow them.
function componentNames(d: DocInfo): string[] {
  switch (d.mode?.kind) {
    case 'cmyk': return ['Cyan', 'Magenta', 'Yellow', 'Black'];
    case 'lab': return ['Lightness', 'a', 'b'];
    case 'indexed': return ['Index'];
    case 'bitmap': return ['Bitmap'];
    case 'duotone': return ['Duotone'];
    case 'multichannel': return [];
    default: return d.gray ? ['Gray'] : ['Red', 'Green', 'Blue'];
  }
}

// A color channel (`component` index) or an alpha or spot channel (`id`).
export class Channel extends Base {
  _doc: Document; component: number | null; id: number | null;
  constructor(dom: Dom, doc: Document, component: number | null, id: number | null) { super(dom); this._doc = doc; this.component = component; this.id = id; }
  get typename() { return 'Channel'; }
  get parent() { return this._dom.view(this._doc); }
  get _c() {
    const d = this._doc._d, c = this.id === null ? null : d.channels.find(x => x.id === this.id);
    if (this.id !== null && !c) throw new Error('The channel no longer exists.');
    return { d, c };
  }
  get name() { const { d, c } = this._c; return c ? c.name : componentNames(d)[this.component!]; }
  set name(v: string) {
    if (this.id === null) throw new Error('A color channel cannot be renamed.');
    this._dom.call(this._doc.key, 'renameChannel', this.id, String(v));
  }
  get kind() { const { c } = this._c; return this._dom.out('ChannelType', !c ? 'COMPONENT' : c.spot ? 'SPOTCOLOR' : 'MASKEDAREA'); }
  get visible() { return true; }
  get color() { const { c } = this._c; return solid((c?.spot?.color?.slice(0, 3) ?? [255, 0, 0]) as Rgb); }
  get opacity() { const { c } = this._c; return c?.spot ? round(c.spot.solidity * 100) : 50; }
  remove() {
    if (this.id === null) throw new NotSupported('removing a color channel');
    this._dom.call(this._doc.key, 'deleteChannel', this.id);
  }
  duplicate() {
    if (this.id === null) throw new NotSupported('duplicating a color channel');
    const created = this._dom.call(this._doc.key, 'duplicateChannel', this.id).created as number;
    return this._dom.view(new Channel(this._dom, this._doc, null, created));
  }
}
unsupported(Channel, 'Channel', 'histogram merge');

const SHAPE_OPS: Record<string, string> = { SHAPEADD: 'combine', SHAPESUBTRACT: 'subtract', SHAPEINTERSECT: 'intersect', SHAPEXOR: 'exclude' };
export class PathPointInfo { [k: string]: unknown; anchor: V = [0, 0]; leftDirection: V; rightDirection: V; kind: unknown; get typename() { return 'PathPointInfo'; } }
export class SubPathInfo { [k: string]: unknown; operation: unknown; closed = false; entireSubPath: V[] = []; get typename() { return 'SubPathInfo'; } }

// Script subpaths (ruler units in ExtendScript, px in UXP) -> the engine path model.
function vectorPath(dom: Dom, entirePath: V): object {
  if (!Array.isArray(entirePath)) throw new Error('pathItems.add: expected an array of SubPathInfo.');
  const d = dom.need(), xy = (p: V, at: V): [number, number] => {
    const q = p ?? at;
    return [dom.px(q[0], d.width, 'x'), dom.px(q[1], d.height, 'y')];
  };
  return {
    fill_rule: 'nonzero',
    subpaths: entirePath.map((sp: V) => ({
      closed: !!sp?.closed, op: SHAPE_OPS[dom.en('ShapeOperation', sp?.operation, 'SHAPEADD')],
      points: (sp?.entireSubPath ?? []).map((pt: V) => [...xy(pt.anchor, pt.anchor), ...xy(pt.leftDirection, pt.anchor), ...xy(pt.rightDirection, pt.anchor)]),
    })),
  };
}

export class PathItem extends Base {
  _doc: Document; id: number;
  constructor(dom: Dom, doc: Document, id: number) { super(dom); this._doc = doc; this.id = id; }
  get typename() { return 'PathItem'; }
  get parent() { return this._dom.view(this._doc); }
  get _p() {
    const p = this._doc._d.paths.find(x => x.id === this.id);
    if (!p) throw new Error('The path no longer exists.');
    return p;
  }
  get name() { return this._p.name; } set name(v: string) { this._dom.call(this._doc.key, 'renamePath', this.id, String(v)); }
  get kind() { return this._dom.out('PathKind', this._p.work ? 'WORKPATH' : 'NORMALPATH'); }
  get subPathItems() {
    const d = this._dom.need();
    const at = (x: number, y: number) => {
      if (this._dom.flavor === 'uxp') return [x, y];
      return [Number(this._dom.length(x, d.width).valueOf()), Number(this._dom.length(y, d.height).valueOf())];
    };
    return this._p.path.subpaths.map(sp => ({
      typename: 'SubPathItem', closed: sp.closed, operation: this._dom.out('ShapeOperation', Object.keys(SHAPE_OPS).find(k => SHAPE_OPS[k] === sp.op) ?? 'SHAPEADD'),
      pathPoints: sp.points.map(p => ({
        typename: 'PathPoint', anchor: at(p[0], p[1]), leftDirection: at(p[2], p[3]), rightDirection: at(p[4], p[5]),
        kind: this._dom.out('PointKind', p[2] === p[0] && p[3] === p[1] && p[4] === p[0] && p[5] === p[1] ? 'CORNERPOINT' : 'SMOOTHPOINT'),
      })),
    }));
  }
  fillPath(fillColor?: unknown, mode?: unknown, opacity?: unknown, _preserveTransparency?: unknown, feather?: unknown) {
    if ((mode != null && this._dom.en('ColorBlendMode', mode) !== 'NORMAL') || (opacity != null && num(opacity, 'opacity') !== 100) || (feather != null && num(feather, 'feather') !== 0)) {
      throw new NotSupported('PathItem.fillPath with a blend mode, opacity or feather');
    }
    this._dom.call(this._doc.key, 'fillPath', 'document', this.id, this._doc.activeLayerId(), rgbOf(fillColor ?? this._dom.fg, 'fillColor'));
  }
  // Strokes with the foreground color, 1 px wide (the brush tip settings are not visible to scripts).
  strokePath(_tool?: unknown, _simulatePressure?: unknown) {
    this._dom.call(this._doc.key, 'strokePath', 'document', this.id, this._doc.activeLayerId(), rgbOf(this._dom.fg, 'foregroundColor'), 1);
  }
  makeSelection(feather?: unknown, _antiAlias?: unknown, operation?: unknown) {
    const mode = new Selection(this._dom, this._doc)._mode(operation);
    this._dom.call(this._doc.key, 'makeSelectionFromPath', 'document', this.id, mode);
    const f = feather == null ? 0 : this._dom.px(feather, 0, 'feather');
    if (f > 0) this._dom.call(this._doc.key, 'selectCommand', 'feather', f);
  }
  remove() { this._dom.call(this._doc.key, 'deletePath', this.id); }
  duplicate(name?: unknown) {
    const copy = addPath(this._dom, this._doc, name == null ? `${this.name} copy` : String(name), this._p.path);
    return this._dom.view(copy);
  }
}
unsupported(PathItem, 'PathItem', 'makeClippingPath select deselect');

function addPath(dom: Dom, doc: Document, name: string, path: object): PathItem {
  const id = dom.call(doc.key, 'newPath').created as number;
  dom.call(doc.key, 'setPath', 'document', id, path, 'New Path');
  dom.call(doc.key, 'renamePath', id, name);
  return new PathItem(dom, doc, id);
}

// History panel state `index`: 0 is the document as opened, n the state after the n-th step.
export class HistoryState extends Base {
  _doc: Document; index: number;
  constructor(dom: Dom, doc: Document, index: number) { super(dom); this._doc = doc; this.index = index; }
  get typename() { return 'HistoryState'; }
  get parent() { return this._dom.view(this._doc); }
  get name() { return this.index === 0 ? 'Open' : this._doc._d.history.labels[this.index - 1] ?? ''; }
  get snapshot() { return false; }
}

// Where Document.saveAs writes: the download type or the save format's extension.
function saveTarget(file: unknown, options: unknown, docName: string): { name: string; type?: string; quality?: number } {
  const raw = baseName(file) || docName;
  const stem = raw.replace(/\.[^.]+$/, ''), ext = /\.([^.]+)$/.exec(raw)?.[1]?.toLowerCase();
  const o = options as SaveOpts | undefined;
  if (o instanceof JPEGSaveOptions) return { name: `${stem}.jpg`, type: 'image/jpeg', quality: clamp(num(o.quality ?? 8, 'quality'), 0, 12) / 12 };
  if (o instanceof PNGSaveOptions) return { name: `${stem}.png`, type: 'image/png' };
  if (o instanceof PhotoshopSaveOptions) return { name: `${stem}.psd` };
  if (o instanceof TiffSaveOptions) return { name: `${stem}.tif` };
  if (o instanceof BMPSaveOptions) return { name: `${stem}.bmp` };
  if (o instanceof TargaSaveOptions) return { name: `${stem}.tga` };
  if (o instanceof GIFSaveOptions) throw new NotSupported('GIFSaveOptions');
  if (o instanceof PDFSaveOptions) throw new NotSupported('PDFSaveOptions');
  if (o != null) throw new NotSupported(`save options ${(o as { typename?: string }).typename ?? String(o)}`);
  if (ext === 'jpg' || ext === 'jpeg') return { name: raw, type: 'image/jpeg', quality: 0.92 };
  if (ext === 'png') return { name: raw, type: 'image/png' };
  if (ext === 'webp') return { name: raw, type: 'image/webp', quality: 0.92 };
  if (ext && /^(psd|psb|exr|hdr|ico|tiff?|bmp|tga)$/.test(ext)) return { name: raw };
  return { name: `${stem}.psd` };
}

export class Document extends Base {
  key: string;
  constructor(dom: Dom, key: string) { super(dom); this.key = key; }
  get _d() { return this._dom.ensure(this.key); }
  get typename() { return 'Document'; }
  get id() { return this._d.docId; }
  get name() { return this._d.name; }
  set name(_v: string) { throw new NotSupported('setting Document.name'); }
  get title() { return this._d.name; }
  get width() { const d = this._d; return this._dom.length(d.width, d.width); }
  get height() { const d = this._d; return this._dom.length(d.height, d.height); }
  get resolution() { return this._d.resolution; }
  get pixelAspectRatio() { return this._d.pixelAspect; }
  get saved() { return !this._d.dirty; }
  get mode() { const d = this._d; return this._dom.out('DocumentMode', d.mode ? MODE_KIND[d.mode.kind] : d.gray ? 'GRAYSCALE' : 'RGB'); }
  get bitsPerChannel() { const d = this._d; return this._dom.out('BitsPerChannelType', d.depth === 32 ? 'THIRTYTWO' : d.depth === 16 ? 'SIXTEEN' : d.mode?.kind === 'bitmap' ? 'ONE' : 'EIGHT'); }
  set bitsPerChannel(v: unknown) {
    const depth = ({ EIGHT: 8, SIXTEEN: 16, THIRTYTWO: 32 } as Record<string, number>)[this._dom.en('BitsPerChannelType', v)];
    if (!depth) throw new NotSupported('BitsPerChannelType.ONE (use changeMode(ChangeMode.BITMAP))');
    this._dom.call(this.key, 'convertDepth', depth);
  }
  get colorProfileName() { return this._d.profile?.name ?? ''; }
  get layers() { return layerCollections(this._dom, this, 0).layers(); }
  get artLayers() { return layerCollections(this._dom, this, 0).artLayers(); }
  get layerSets() { return layerCollections(this._dom, this, 0).layerSets(); }
  activeLayerId(): number {
    const d = this._d, id = this._dom.selected();
    if (id != null && locate(d.layers, id)) return id;
    const top = d.layers.at(-1);
    if (!top) throw new Error('The document has no layers.');
    return top.id;
  }
  get activeLayer() { return this._dom.view(new Layer(this._dom, this, this.activeLayerId())); }
  set activeLayer(l: Layer) {
    if (!(l instanceof Layer) || l._doc.key !== this.key) throw new Error('activeLayer: expected a layer of this document.');
    this._dom.select(this.key, l.id);
  }
  get activeLayers() { return [this.activeLayer]; }
  get channels() {
    const d = this._d;
    const items = [...componentNames(d).map((_, i) => new Channel(this._dom, this, i, null)), ...d.channels.map(c => new Channel(this._dom, this, null, c.id))].map(c => this._dom.view(c));
    return collection(this._dom, items, {
      getByName: byName(items, 'Channels'),
      add: () => this._dom.view(new Channel(this._dom, this, null, this._dom.call(this.key, 'newChannel').created as number)),
      removeAll: () => { for (const c of items) if (unview(c).id !== null) unview(c).remove(); },
    });
  }
  get componentChannels() { return this.channels.filter(c => unview(c).id === null); }
  get pathItems() {
    const items = this._d.paths.map(p => this._dom.view(new PathItem(this._dom, this, p.id)));
    return collection(this._dom, items, {
      getByName: byName(items, 'PathItems'),
      add: (name: unknown, entirePath: unknown) => this._dom.view(addPath(this._dom, this, String(name), vectorPath(this._dom, entirePath))),
      removeAll: () => { for (const p of items) unview(p).remove(); },
    });
  }
  get historyStates() {
    const items = Array.from({ length: this._d.history.labels.length + 1 }, (_, i) => this._dom.view(new HistoryState(this._dom, this, i)));
    return collection(this._dom, items, { getByName: byName(items, 'HistoryStates') });
  }
  get activeHistoryState() { return this._dom.view(new HistoryState(this._dom, this, this._d.history.current)); }
  set activeHistoryState(s: HistoryState) {
    if (!(s instanceof HistoryState) || s._doc.key !== this.key) throw new Error('activeHistoryState: expected a history state of this document.');
    this._dom.ensure(this.key);
    this._dom.request('historyGoto', [s.index]);
  }
  get selection() { return this._dom.view(new Selection(this._dom, this)); }
  get saveAs() {
    // UXP: doc.saveAs.psd(entry, options, asCopy), .jpg, .png, .bmp; ExtendScript: doc.saveAs(file, options, asCopy).
    const as = (o: new (x?: object) => SaveOpts) => this._dom.method((file: unknown, options?: object) => this._saveAs(file, new o(options)));
    const formats = {
      psd: as(PhotoshopSaveOptions), jpg: as(JPEGSaveOptions), png: as(PNGSaveOptions), bmp: as(BMPSaveOptions),
      psb: this._dom.method(() => { throw new NotSupported('saveAs.psb'); }), gif: this._dom.method(() => { throw new NotSupported('saveAs.gif'); }),
    };
    if (this._dom.flavor === 'uxp') return formats;
    return Object.assign((file: unknown, options?: unknown) => this._saveAs(file, options), formats);
  }
  _saveAs(file: unknown, options?: unknown) {
    this._dom.ensure(this.key);
    const t = saveTarget(file, options, this.name), dir = (file as DomFile)?._dir;
    // A picked file of the saved format, or a file in a picked folder, is written in place (image types with their
    // quality); other targets download under the format's name, so no file holds another format's bytes.
    const ext = (n: string) => ({ jpeg: 'jpg', tiff: 'tif' } as Record<string, string>)[/\.([^.]+)$/.exec(n)?.[1]?.toLowerCase() ?? ''] ?? /\.([^.]+)$/.exec(n)?.[1]?.toLowerCase();
    const token = ext(baseName(file)) === ext(t.name) ? (file as DomFile)?._token : undefined;
    if ((token || dir) && this._dom.request('saveTo', [token ?? null, dir ?? null, t.name, t.type ?? null, t.type ? t.quality ?? 0.92 : null]) !== null) return;
    if (t.type) this._dom.request('download', [t.name, t.type, t.quality ?? 0.92]);
    else this._dom.request('save', [t.name]);
  }
  save() { this._saveAs(this.name); }
  exportDocument(file: unknown, exportAs?: unknown, options?: V) {
    if (exportAs != null && this._dom.en('ExportType', exportAs) !== 'SAVEFORWEB') throw new NotSupported('exportDocument with ExportType.ILLUSTRATORPATHS');
    const format = options?.format == null ? 'JPEG' : this._dom.en('SaveDocumentType', options.format);
    const stem = (baseName(file) || this.name).replace(/\.[^.]+$/, '');
    this._dom.ensure(this.key);
    if (format === 'JPEG') this._dom.request('download', [`${stem}.jpg`, 'image/jpeg', clamp(num(options?.quality ?? 60, 'quality'), 0, 100) / 100]);
    else if (format === 'PNG') this._dom.request('download', [`${stem}.png`, 'image/png', 1]);
    else throw new NotSupported(`exportDocument as ${format}`);
  }
  close(saving?: unknown) {
    const how = this._dom.en('SaveOptions', saving, this._dom.flavor === 'uxp' ? 'DONOTSAVECHANGES' : 'PROMPTTOSAVECHANGES');
    const d = this._dom.ensure(this.key);
    if (how === 'SAVECHANGES' || (how === 'PROMPTTOSAVECHANGES' && d.dirty && this._dom.host.request('confirm', null, [`Save changes to "${d.name}" before closing?`]))) this.save();
    this._dom.request('close');
  }
  closeWithoutSaving() { this.close(this._dom.out('SaveOptions', 'DONOTSAVECHANGES')); }
  resizeImage(width?: unknown, height?: unknown, resolution?: unknown, resampleMethod?: unknown) {
    const d = this._d;
    let w = width == null ? null : this._dom.px(width, d.width, 'width'), h = height == null ? null : this._dom.px(height, d.height, 'height');
    if (w === null && h !== null) w = d.width * h / d.height;
    if (h === null && w !== null) h = d.height * w / d.width;
    const res = resolution == null ? null : num(resolution, 'resolution');
    const method = this._dom.en('ResampleMethod', resampleMethod, 'BICUBIC');
    if (method === 'NONE' || method === 'DEEPUPSCALE') {
      if (method === 'DEEPUPSCALE') throw new NotSupported('ResampleMethod.DEEPUPSCALE');
      if (res === null) return;
      this._dom.call(this.key, 'imageSize', d.width, d.height, 'bicubic', true, res);
      return;
    }
    this._dom.call(this.key, 'imageSize', Math.round(w ?? d.width), Math.round(h ?? d.height), RESAMPLE[method], true, res);
  }
  resizeCanvas(width?: unknown, height?: unknown, anchor?: unknown) {
    const d = this._d;
    const w = width == null ? d.width : this._dom.px(width, d.width, 'width'), h = height == null ? d.height : this._dom.px(height, d.height, 'height');
    const [ax, ay] = ANCHORS[this._dom.en('AnchorPosition', anchor, 'MIDDLECENTER')];
    const fill = d.layers[0]?.background ? [...rgbOf(this._dom.bg, 'background').map(c => c / 255), 1] : null;
    this._dom.call(this.key, 'canvasSize', Math.round(w), Math.round(h), ax, ay, fill);
  }
  crop(bounds: V, angle?: unknown, width?: unknown, height?: unknown) {
    const d = this._d;
    const b = Array.isArray(bounds) ? bounds.map((v, i) => this._dom.px(v, i % 2 ? d.height : d.width, 'bounds'))
      : [num(bounds?.left, 'left'), num(bounds?.top, 'top'), num(bounds?.right, 'right'), num(bounds?.bottom, 'bottom')];
    this._dom.call(this.key, 'cropTool', b[0], b[1], b[2] - b[0], b[3] - b[1], angle == null ? 0 : num(angle, 'angle'), true, rgbOf(this._dom.bg, 'background'));
    if (width != null || height != null) this.resizeImage(width, height);
  }
  trim(type?: unknown, top?: unknown, left?: unknown, bottom?: unknown, right?: unknown) {
    const based = ({ TRANSPARENT: 'transparent', TOPLEFT: 'topLeftPixel', BOTTOMRIGHT: 'bottomRightPixel' } as Record<string, string>)[this._dom.en('TrimType', type, 'TOPLEFT')];
    const on = (v: unknown) => v == null ? true : !!v;
    this._dom.call(this.key, 'trim', based, on(top), on(bottom), on(left), on(right));
  }
  flatten() { this._dom.call(this.key, 'mergeNodes', [], 'flatten'); }
  mergeVisibleLayers() { this._dom.call(this.key, 'mergeNodes', [], 'visible'); }
  flipCanvas(direction: unknown) { this._dom.call(this.key, 'rotateCanvas', this._dom.en('Direction', direction) === 'HORIZONTAL' ? 'flipH' : 'flipV'); }
  rotateCanvas(angle: unknown) {
    const a = ((num(angle, 'angle') % 360) + 360) % 360;
    if (a === 90) this._dom.call(this.key, 'rotateCanvas', 'cw');
    else if (a === 270) this._dom.call(this.key, 'rotateCanvas', 'ccw');
    else if (a === 180) this._dom.call(this.key, 'rotateCanvas', '180');
    else if (a) this._dom.call(this.key, 'rotateCanvasArbitrary', num(angle, 'angle'), 'bicubic', rgbOf(this._dom.bg, 'background'));
  }
  rotate(angle: unknown) { this.rotateCanvas(angle); }
  changeMode(mode: unknown, options?: V) {
    const m = this._dom.en('ChangeMode', mode), d = this._d;
    if (m === 'BITMAP') {
      if (!d.gray) this._dom.call(this.key, 'setColorMode', { mode: 'gray' });
      const method = options?.method == null ? 'HALFTHRESHOLD' : this._dom.en('BitmapConversionType', options.method);
      const name = ({ HALFTHRESHOLD: 'threshold', DIFFUSIONDITHER: 'diffusion', PATTERNDITHER: 'pattern' } as Record<string, string>)[method];
      if (!name) throw new NotSupported(`BitmapConversionType.${method}`);
      this._dom.call(this.key, 'setColorMode', { mode: 'bitmap', method: name, ...(options?.resolution ? { resolution: num(options.resolution, 'resolution') } : {}) });
    } else if (m === 'INDEXEDCOLOR') {
      this._dom.call(this.key, 'setColorMode', { mode: 'indexed', palette: 'adaptive', colors: options?.colors ? num(options.colors, 'colors') : 256, forced: 'none', transparency: options?.transparency !== false, dither: 'diffusion', amount: 75 });
    } else this._dom.call(this.key, 'setColorMode', { mode: ({ RGB: 'rgb', GRAYSCALE: 'gray', CMYK: 'cmyk', LAB: 'lab', MULTICHANNEL: 'multichannel' } as Record<string, string>)[m] });
  }
  convertProfile(destinationProfile: unknown, intent?: unknown, blackPointCompensation?: unknown, dither?: unknown) {
    const i = ({ PERCEPTUAL: 'perceptual', RELATIVECOLORIMETRIC: 'relativeColorimetric', SATURATION: 'saturation', ABSOLUTECOLORIMETRIC: 'absoluteColorimetric' } as Record<string, string>)[this._dom.en('Intent', intent, 'RELATIVECOLORIMETRIC')];
    this._dom.call(this.key, 'convertToProfile', String(destinationProfile), { intent: i, blackPointCompensation: blackPointCompensation !== false, dither: dither !== false, flatten: false });
  }
  duplicate(name?: unknown, mergeLayersOnly?: unknown) {
    const d = this._dom.call(this.key, 'duplicateDoc', name == null ? '' : String(name), !!mergeLayersOnly) as DocInfo;
    return this._dom.view(new Document(this._dom, d.key));
  }
  paste(intoSelection?: unknown) {
    const before = new Set(flatIds(this._d.layers));
    this._dom.call(this.key, 'paste', this.activeLayerId(), intoSelection ? 'into' : 'paste', null);
    const id = flatIds(this._dom.need().layers).find(i => !before.has(i));
    if (id === undefined) return undefined;
    this._dom.select(this.key, id);
    return this._dom.view(new Layer(this._dom, this, id));
  }
  createLayer(options?: V) {
    const l = addLayer(this._dom, this, 0, false, options?.name == null ? undefined : String(options.name));
    const props: Record<string, unknown> = {};
    if (options?.opacity != null) props.opacity = clamp(num(options.opacity, 'opacity'), 0, 100) / 100;
    if (options?.blendMode != null) { const n = this._dom.en('BlendMode', options.blendMode); props.blend = BLENDS.find(b => blendName(b) === n); }
    if (Object.keys(props).length) l._set(props);
    return this._dom.view(l);
  }
  createLayerGroup(options?: V) { return this._dom.view(addLayer(this._dom, this, 0, true, options?.name == null ? undefined : String(options.name))); }
  groupLayers(layers: Layer[]) {
    const created = this._dom.call(this.key, 'groupNodes', layers.map(l => unview(l).id)).created as number;
    this._dom.select(this.key, created);
    return this._dom.view(new Layer(this._dom, this, created));
  }
  suspendHistory(_historyString: unknown, javaScriptString: unknown) {
    if (typeof javaScriptString === 'function') return javaScriptString();
    if (!this._dom.evaluate) throw new NotSupported('Document.suspendHistory');
    return this._dom.evaluate(String(javaScriptString));
  }
}
unsupported(Document, 'Document', 'activeChannels historyBrushSource guides countItems colorSamplers layerComps info xmpMetadata printSettings quickMaskMode fullName path managed cloudDocument cloudWorkVersion measurementScale backgroundLayer zoom splitChannels autoCount recordMeasurements print exportDocumentAsPDF trap');
const flatIds = (ns: LayerNode[]): number[] => ns.flatMap(n => [n.id, ...flatIds(n.children ?? [])]);

export class Application extends Base {
  get typename() { return 'Application'; }
  get name() { return 'photobaer'; }
  get version() { return '26.0.0'; }
  get build() { return 'photobaer'; }
  get locale() { return typeof navigator === 'undefined' ? 'en_US' : navigator.language.replace('-', '_'); }
  get activeDocument(): V {
    const d = this._dom.current();
    if (!d) { if (this._dom.flavor === 'uxp') return null; throw new Error('There is no open document.'); }
    return this._dom.view(new Document(this._dom, d.key));
  }
  set activeDocument(doc: V) {
    if (!(doc instanceof Document)) throw new Error('activeDocument: expected a document.');
    this._dom.ensure(doc.key);
    this._dom.active = doc.key;
  }
  get documents() {
    const d = this._dom.info();
    const items = (d?.docs ?? []).map(t => this._dom.view(new Document(this._dom, t.key)));
    return collection(this._dom, items, {
      getByName: byName(items, 'Documents'),
      add: (...a: unknown[]) => this._add(...a),
    });
  }
  // documents.add(width, height, resolution, name, mode, initialFill)
  _add(width?: unknown, height?: unknown, resolution?: unknown, name?: unknown, mode?: unknown, initialFill?: unknown) {
    const res = resolution == null ? 72 : num(resolution, 'resolution');
    const prev = unitResolution;
    unitResolution = res;
    try {
      const w = width == null ? 504 : this._dom.px(width, 0, 'width'), h = height == null ? 360 : this._dom.px(height, 0, 'height');
      const m = mode == null ? 'RGB' : this._dom.en('NewDocumentMode', mode);
      const f = this._dom.en('DocumentFill', initialFill, 'WHITE');
      const bg = f === 'TRANSPARENT' ? null : [...(f === 'WHITE' ? [255, 255, 255] : rgbOf(this._dom.bg, 'background')), 255];
      const d = this._dom.request('newDoc', [Math.round(w), Math.round(h), res, name == null ? '' : String(name), ({ RGB: 'rgb', GRAYSCALE: 'gray', CMYK: 'cmyk', LAB: 'lab', BITMAP: 'bitmap' } as Record<string, string>)[m], bg]) as DocInfo;
      return this._dom.view(new Document(this._dom, d.key));
    } finally {
      unitResolution = prev;
    }
  }
  createDocument(o?: V) {
    return this._add(o?.width, o?.height, o?.resolution, o?.name, o?.mode == null ? undefined : this._dom.en('DocumentMode', o.mode), o?.fill);
  }
  get foregroundColor() { return this._dom.fg; } set foregroundColor(c: SolidColor) { this._dom.host.request('setColors', null, [rgbOf(c, 'foregroundColor'), null]); }
  get backgroundColor() { return this._dom.bg; } set backgroundColor(c: SolidColor) { this._dom.host.request('setColors', null, [null, rgbOf(c, 'backgroundColor')]); }
  get preferences() {
    const dom = this._dom;
    return {
      get rulerUnits() { return dom.out('Units', dom.rulerUnits); }, set rulerUnits(v: unknown) { dom.rulerUnits = dom.en('Units', v); },
      get typeUnits() { return dom.out('TypeUnits', dom.typeUnits); }, set typeUnits(v: unknown) { dom.typeUnits = dom.en('TypeUnits', v); },
    };
  }
  get displayDialogs() { return this._dom.displayDialogs; } set displayDialogs(v: unknown) { this._dom.displayDialogs = v; }
  open(file: unknown, _openAs?: unknown, asSmartObject?: unknown) {
    if (asSmartObject) throw new NotSupported('opening as a smart object');
    const token = (file as DomFile)?._token;
    if (!token) throw new Error(`Cannot open "${baseName(file)}": photobaer opens only files you picked (File > Scripts > Browse… or an open dialog of the script).`);
    const d = this._dom.request('openFile', [token]) as DocInfo;
    return this._dom.view(new Document(this._dom, d.key));
  }
  openDialog() {
    const picked = this._dom.host.request('openDialog', null, ['', '', true]) as { token: string; name: string }[] | null;
    return (picked ?? []).map(p => ({ name: p.name, _token: p.token }));
  }
  alert(message: unknown) { this._dom.host.request('alert', null, [String(message)]); }
  showAlert(message: unknown) { this.alert(message); }
  bringToFront() {}
  refresh() {}
  beep() {}
  // Plays action `action` of set `set` from the Actions panel on the active document.
  doAction(action: unknown, set: unknown) { this._dom.current(); this._dom.request('doAction', [String(action), String(set)]); }
  // UXP: the Actions panel's sets and actions, each with play().
  get actionTree() {
    const tree = this._dom.host.request('actionTree') as { name: string; actions: string[] }[];
    return tree.map((s, i) => {
      const set: Record<string, unknown> = { typename: 'ActionSet', name: s.name, index: i, id: i + 1 };
      set.actions = s.actions.map((name, j) => ({ typename: 'Action', name, index: j, id: j + 1, parent: set, play: this._dom.method(() => this.doAction(name, s.name)) }));
      return set;
    });
  }
  get SolidColor() { return SolidColor; }
  get PathPointInfo() { return PathPointInfo; }
  get SubPathInfo() { return SubPathInfo; }
}
unsupported(Application, 'app', 'purge load fonts systemInformation path recentFiles notifiers notifiersEnabled colorSettings playbackParameters playbackDisplayDialogs measurementLog freeMemory scriptingVersion featureEnabled isQuicktimeAvailable makeContactSheet makePDFPresentation makePhotoGallery makePicturePackage photomerge batch togglePalettes eraseCustomOptions getCustomOptions putCustomOptions changeProgressText updateProgress doProgress doProgressSegmentTask doProgressSubTask doForcedProgress');

// ---------- UXP: the same objects, every method returning a promise ----------

const views = new WeakMap<object, object>(), raws = new WeakMap<object, object>();
const SYNC = new Set(['getByName', 'index', 'as', 'convert', 'valueOf', 'toString', 'isEqual', 'constructor', 'activeLayerId']);
const unview = <T>(v: T): T => (v && typeof v === 'object' && raws.get(v) as T) || v;

export function asyncView<T extends object>(o: T): T {
  if (!(o instanceof Base) || raws.has(o)) return o;
  const hit = views.get(o);
  if (hit) return hit as T;
  const p = new Proxy(o, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (typeof v !== 'function' || typeof k === 'symbol' || k.startsWith('_') || SYNC.has(k) || /^[A-Z]/.test(k)) return wrap(v);
      return (...a: unknown[]) => {
        try { return Promise.resolve(wrap(v.apply(t, a.map(unview)))); } catch (e) { return Promise.reject(e); }
      };
    },
    set(t, k, v) { return Reflect.set(t, k, unview(v), t); },
  });
  views.set(o, p);
  raws.set(p, o);
  return p;
}
function wrap(v: unknown): unknown {
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = wrap(v[i]); return v; }
  return v && typeof v === 'object' ? asyncView(v) : v;
}

// ---------- action descriptors (UXP batchPlay JSON; ExtendScript descriptors convert to it) ----------

export type Desc = Record<string, V>;
const unitValue = (v: V, axis: number, dom: Dom, res: number): number => {
  if (v && typeof v === 'object' && '_unit' in v) {
    const n = Number(v._value);
    if (v._unit === 'percentUnit') return n / 100 * axis;
    if (v._unit === 'distanceUnit' || v._unit === 'pointsUnit') return n / 72 * res;
    if (v._unit === 'millimetersUnit') return n / 25.4 * res;
    return n;
  }
  return num(v, 'value');
};
const percent = (v: V) => v && typeof v === 'object' && '_unit' in v ? Number(v._value) : num(v, 'percent');
const enumValue = (v: V) => v && typeof v === 'object' && '_value' in v ? String(v._value) : String(v);
const DESC_BLEND: Record<string, string> = { blendDivide: 'divide', blendSubtraction: 'subtract', linearDodge: 'linear dodge', passThrough: 'pass through', colorBlend: 'color' };
const descBlend = (v: V) => { const s = enumValue(v); return DESC_BLEND[s] ?? BLENDS.find(b => camel(b) === s) ?? (() => { throw new Error(`Unknown blend mode "${s}".`); })(); };

// The layer ids a `_target` names; no target or `targetEnum` is the active layer.
function targetLayers(dom: Dom, doc: Document, target: V): number[] {
  const refs: V[] = target == null ? [] : Array.isArray(target) ? target : [target];
  const list = refs.length && Array.isArray(refs[0]) ? (refs as V[][]) : [refs];
  const d = dom.need(), all = flatIds(d.layers);
  return list.map(r => {
    const ref = r.find((x: V) => x._ref === 'layer' || x._ref === 'layerSection' || x._ref === 'contentLayer');
    if (!ref || ref._enum === 'ordinal' || ref._value === 'targetEnum') return doc.activeLayerId();
    if (ref._id != null) { if (!all.includes(Number(ref._id))) throw new Error(`There is no layer with ID ${String(ref._id)}.`); return Number(ref._id); }
    if (ref._name != null) {
      const hit = all.map(id => locate(d.layers, id)!.node).find(n => n.name === String(ref._name));
      if (!hit) throw new Error(`There is no layer named "${String(ref._name)}".`);
      return hit.id;
    }
    // `_index` counts from the bottom, 1-based, the Background as 0 when there is one.
    if (ref._index != null) {
      const order = flatIds(d.layers);
      const base = d.layers[0]?.background ? 0 : 1, id = order[Number(ref._index) - base];
      if (id === undefined) throw new Error(`There is no layer at index ${String(ref._index)}.`);
      return id;
    }
    throw new NotSupported(`layer reference ${JSON.stringify(ref)}`);
  });
}
const refClass = (target: V): string | undefined => {
  const refs: V[] = target == null ? [] : Array.isArray(target) ? (Array.isArray(target[0]) ? target[0] : target) : [target];
  return refs.find((r: V) => r._ref && r._ref !== 'property')?._ref ?? refs.find((r: V) => r._ref)?._ref;
};
const refProperty = (target: V): string | undefined => {
  const refs: V[] = target == null ? [] : Array.isArray(target) ? target : [target];
  return refs.find((r: V) => r._property)?._property ?? refs.find((r: V) => r._ref === 'property')?._property;
};

function layerDesc(dom: Dom, doc: Document, id: number): Desc {
  const n = locate(dom.need().layers, id)!.node, l = new Layer(dom, doc, id);
  const b = l._box() ?? [0, 0, 0, 0];
  return {
    _obj: 'layer', name: n.name, layerID: id, itemIndex: flatIds(dom.need().layers).indexOf(id) + (dom.need().layers[0]?.background ? 0 : 1),
    visible: n.visible, opacity: { _unit: 'percentUnit', _value: round(n.opacity * 100) }, fillOpacity: { _unit: 'percentUnit', _value: round(n.fill * 100) },
    mode: { _enum: 'blendMode', _value: camel(n.blend) }, background: !!n.background, group: n.clipping,
    layerKind: n.kind === 'group' ? 7 : n.kind === 'text' ? 3 : n.kind === 'adjustment' ? 2 : n.kind === 'smart' ? 5 : n.kind === 'fill' || n.kind === 'shape' ? 4 : 1,
    bounds: { _obj: 'rectangle', top: { _unit: 'pixelsUnit', _value: b[1] }, left: { _unit: 'pixelsUnit', _value: b[0] }, bottom: { _unit: 'pixelsUnit', _value: b[1] + b[3] }, right: { _unit: 'pixelsUnit', _value: b[0] + b[2] }, width: { _unit: 'pixelsUnit', _value: b[2] }, height: { _unit: 'pixelsUnit', _value: b[3] } },
  };
}

// Runs one event descriptor; returns the result descriptor.
export function playDescriptor(dom: Dom, desc: Desc): Desc {
  const ev = String(desc._obj ?? '');
  dom.current();
  const app = new Application(dom);
  const doc = () => { const d = dom.need(); return new Document(dom, d.key); };
  const cls = refClass(desc._target ?? desc.null);
  const target = desc._target ?? desc.null;
  if (ev === 'get') {
    const prop = refProperty(target);
    let out: Desc;
    if (cls === 'layer') out = layerDesc(dom, doc(), targetLayers(dom, doc(), target)[0]);
    else if (cls === 'document') {
      const d = dom.need();
      out = { _obj: 'document', title: d.name, documentID: d.docId, width: { _unit: 'pixelsUnit', _value: d.width }, height: { _unit: 'pixelsUnit', _value: d.height }, resolution: { _unit: 'densityUnit', _value: d.resolution }, numberOfLayers: flatIds(d.layers).length, hasBackgroundLayer: !!d.layers[0]?.background, isDirty: d.dirty };
    } else if (cls === 'application' || cls === undefined) out = { _obj: 'application', numberOfDocuments: dom.info()?.docs.length ?? 0, hostName: 'photobaer', hostVersion: { _obj: 'version', versionMajor: 26, versionMinor: 0, versionFix: 0 } };
    else throw new NotSupported(`get ${cls}`);
    if (prop) { if (!(prop in out)) throw new NotSupported(`get ${cls}.${prop}`); return { [prop]: out[prop] }; }
    return out;
  }
  switch (ev) {
    case 'make': {
      const kind = refClass(target) ?? desc.new?._obj;
      if (kind === 'document' || desc.new?._obj === 'document') {
        const n = desc.new ?? {}, res = n.resolution == null ? 72 : unitValue(n.resolution, 0, dom, 72);
        const d = app._add(n.width == null ? undefined : unitValue(n.width, 0, dom, res), n.height == null ? undefined : unitValue(n.height, 0, dom, res), res, n.name);
        return { _obj: 'make', documentID: (unview(d) as Document).id };
      }
      if (kind !== 'layer' && kind !== 'layerSection') throw new NotSupported(`action "make" of ${String(kind)}`);
      const { name, ...u } = desc.using ?? {};
      const l = addLayer(dom, doc(), 0, kind === 'layerSection', name == null ? undefined : String(name));
      const props = layerProps(u);
      if (Object.keys(props).length) l._set(props);
      return { _obj: 'make', layerID: l.id };
    }
    case 'set': {
      const prop = refProperty(target);
      if (cls === 'channel' && prop === 'selection') {
        const to = desc.to, d = dom.need();
        if (to?._enum === 'ordinal' && (to._value === 'allEnum' || to._value === 'all')) dom.call(d.key, 'selectCommand', 'all');
        else if (to?._enum === 'ordinal' && to._value === 'none') dom.call(d.key, 'selectCommand', 'deselect');
        else if (to?._obj === 'rectangle' || to?._obj === 'ellipse') {
          const x = unitValue(to.left, d.width, dom, d.resolution), y = unitValue(to.top, d.height, dom, d.resolution);
          dom.call(d.key, 'select', { kind: to._obj === 'rectangle' ? 'rect' : 'ellipse', x, y, w: unitValue(to.right, d.width, dom, d.resolution) - x, h: unitValue(to.bottom, d.height, dom, d.resolution) - y }, 'new', desc.antiAlias !== false, 0, to._obj === 'rectangle' ? 'Rectangular Marquee' : 'Elliptical Marquee');
        } else throw new NotSupported('setting the selection to that value');
        return { _obj: 'set' };
      }
      if (cls !== 'layer') throw new NotSupported(`action "set" of ${String(cls ?? 'that target')}`);
      const props = layerProps(desc.to ?? {});
      if (desc.to?.visible != null) props.visible = !!desc.to.visible;
      const ids = targetLayers(dom, doc(), target), d = dom.need();
      for (const id of ids) dom.call(d.key, 'setProps', id, props);
      return { _obj: 'set' };
    }
    case 'select': {
      if (cls === 'document') {
        const refs: V[] = Array.isArray(target) ? target : [target], r = refs.find(x => x._ref === 'document'), d = dom.need();
        const t = r._name != null ? d.docs.find(x => x.name === String(r._name)) : r._index != null ? d.docs[Number(r._index) - 1] : r._offset != null ? d.docs[(d.docs.findIndex(x => x.active) + Number(r._offset) + d.docs.length) % d.docs.length] : undefined;
        if (!t) throw new Error('select: there is no such document.');
        dom.ensure(t.key);
        return { _obj: 'select' };
      }
      if (cls !== 'layer') throw new NotSupported(`action "select" of ${String(cls)}`);
      const [id] = targetLayers(dom, doc(), target);
      dom.select(dom.need().key, id);
      return { _obj: 'select', layerID: [id] };
    }
    case 'delete': {
      if (cls && cls !== 'layer') throw new NotSupported(`action "delete" of ${cls}`);
      const d = dom.need();
      for (const id of targetLayers(dom, doc(), target)) new Layer(dom, new Document(dom, d.key), id).remove();
      return { _obj: 'delete' };
    }
    case 'duplicate': {
      if (cls === 'document') return { _obj: 'duplicate', documentID: (unview(doc().duplicate(desc.name, desc.merged)) as Document).id };
      const d = new Document(dom, dom.need().key), ids = targetLayers(dom, d, target);
      const copies = ids.map(id => (new Layer(dom, d, id).duplicate(undefined, undefined, desc.name) as Layer).id);
      return { _obj: 'duplicate', ID: copies };
    }
    case 'hide': case 'show': {
      const d = dom.need();
      dom.call(d.key, 'setVisibility', targetLayers(dom, doc(), target), ev === 'show');
      return { _obj: ev };
    }
    case 'gaussianBlur': {
      const d = doc();
      dom.call(d.key, 'applyFilter', d.activeLayerId(), 'pixels', { kind: 'gaussian_blur', params: { radius: unitValue(desc.radius, 0, dom, 72) } }, 'Gaussian Blur');
      return { _obj: ev };
    }
    case 'imageSize': {
      const d = dom.need(), res = desc.resolution == null ? null : unitValue(desc.resolution, 0, dom, d.resolution);
      let w = desc.width == null ? null : unitValue(desc.width, d.width, dom, res ?? d.resolution), h = desc.height == null ? null : unitValue(desc.height, d.height, dom, res ?? d.resolution);
      if (w === null && h !== null) w = d.width * h / d.height;
      if (h === null && w !== null) h = d.height * w / d.width;
      const interp = desc.interfaceIconFrameDimmed == null ? 'bicubic' : ({ nearestNeighbor: 'nearest', bilinear: 'bilinear', bicubic: 'bicubic', bicubicSharper: 'bicubicSharper', bicubicSmoother: 'bicubicSmoother', preserveDetailsUpscale: 'lanczos3', automaticInterpolation: 'bicubic', bicubicAutomatic: 'bicubic' } as Record<string, string>)[enumValue(desc.interfaceIconFrameDimmed)] ?? 'bicubic';
      dom.call(d.key, 'imageSize', Math.round(w ?? d.width), Math.round(h ?? d.height), interp, desc.scaleStyles !== false, res);
      return { _obj: ev };
    }
    case 'canvasSize': {
      const d = dom.need();
      let w = desc.width == null ? d.width : unitValue(desc.width, d.width, dom, d.resolution), h = desc.height == null ? d.height : unitValue(desc.height, d.height, dom, d.resolution);
      if (desc.relative) { w += d.width; h += d.height; }
      const ax = ({ left: -1, center: 0, right: 1 } as Record<string, number>)[desc.horizontal == null ? 'center' : enumValue(desc.horizontal)] ?? 0;
      const ay = ({ top: -1, center: 0, bottom: 1 } as Record<string, number>)[desc.vertical == null ? 'center' : enumValue(desc.vertical)] ?? 0;
      const fill = d.layers[0]?.background ? [...rgbOf(dom.bg, 'background').map(c => c / 255), 1] : null;
      dom.call(d.key, 'canvasSize', Math.round(w), Math.round(h), ax, ay, fill);
      return { _obj: ev };
    }
    case 'fill': {
      const using = enumValue(desc.using ?? 'foregroundColor');
      const c = desc.color;
      const rgb: Rgb = using === 'foregroundColor' ? rgbOf(dom.fg, 'fill') : using === 'backgroundColor' ? rgbOf(dom.bg, 'fill') : using === 'white' ? [255, 255, 255]
        : using === 'black' ? [0, 0, 0] : using === 'gray' ? [128, 128, 128] : using === 'color' && c ? [Number(c.red ?? 0), Number(c.grain ?? c.green ?? 0), Number(c.blue ?? 0)].map(Math.round) as Rgb
          : (() => { throw new NotSupported(`fill using ${using}`); })();
      const d = doc();
      dom.call(d.key, 'fillEx', d.activeLayerId(), 'pixels', { source: 'solid', rgba: [...rgb, 255], mode: desc.mode == null ? 'normal' : descBlend(desc.mode), opacity: desc.opacity == null ? 1 : percent(desc.opacity) / 100, preserveTransparency: !!desc.preserveTransparency }, 'Fill');
      return { _obj: ev };
    }
    case 'move': {
      const t = desc.to;
      if (t?._obj !== 'offset') throw new NotSupported('action "move" to a position in the layer stack (use Layer.move)');
      const d = new Document(dom, dom.need().key), info = dom.need();
      for (const id of targetLayers(dom, d, target)) new Layer(dom, d, id)._transform([1, 0, unitValue(t.horizontal ?? 0, info.width, dom, info.resolution), 0, 1, unitValue(t.vertical ?? 0, info.height, dom, info.resolution), 0, 0, 1]);
      return { _obj: ev };
    }
    case 'flattenImage': doc().flatten(); return { _obj: ev };
    case 'mergeVisible': doc().mergeVisibleLayers(); return { _obj: ev };
    case 'invert': { const d = doc(); dom.call(d.key, 'command', 'invert', d.activeLayerId(), 'pixels'); return { _obj: ev }; }
    case 'play': {
      const refs: V[] = target == null ? [] : Array.isArray(target) ? target : [target];
      const a = refs.find(r => r._ref === 'action'), set = refs.find(r => r._ref === 'actionSet');
      if (a?._name == null || set?._name == null) throw new NotSupported('action "play" without an action name and set name');
      app.doAction(a._name, set._name);
      return { _obj: ev };
    }
    default: throw new NotSupported(`action "${ev}"`);
  }
}
function layerProps(o: Desc): Record<string, unknown> {
  const p: Record<string, unknown> = {};
  if (o.name != null) p.name = String(o.name);
  if (o.opacity != null) p.opacity = clamp(percent(o.opacity), 0, 100) / 100;
  if (o.fillOpacity != null) p.fill = clamp(percent(o.fillOpacity), 0, 100) / 100;
  if (o.mode != null) p.blend = descBlend(o.mode);
  return p;
}

export function createDom(host: ScriptHost, flavor: Flavor) {
  const dom = new Dom(host, flavor);
  const app = dom.view(new Application(dom));
  const globals = {
    ...dom.E, UnitValue, SolidColor, RGBColor, HSBColor, CMYKColor, LabColor, GrayColor,
    PhotoshopSaveOptions, JPEGSaveOptions, PNGSaveOptions, TiffSaveOptions, BMPSaveOptions, TargaSaveOptions, GIFSaveOptions, PDFSaveOptions,
    ExportOptionsSaveForWeb, BitmapConversionOptions, IndexedConversionOptions, PathPointInfo, SubPathInfo,
  };
  return { dom, app: app as V, globals: globals as V };
}
