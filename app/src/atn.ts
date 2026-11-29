// Photoshop action files (.atn, version 16): a set of actions whose items are events with an optional action
// descriptor (PSD file format specification, "Descriptor structure"). Known events become our steps; any other event
// is kept as a disabled step with its name.
import { t } from '@lingui/core/macro';
import './i18n/index.ts'; // activates English before `t` runs outside the app (node tests)
import type { Action, ActionSet, ActionStep } from './actions.ts';

type Desc = { _class: string; [key: string]: unknown };
type RefItem = { type: string; cls: string; key?: string; value?: unknown };

class Reader {
  o = 0;
  b: Uint8Array; v: DataView;
  constructor(b: Uint8Array) { this.b = b; this.v = new DataView(b.buffer, b.byteOffset, b.byteLength); }
  need(n: number) { if (this.o + n > this.b.length) throw new Error(t`The action file ends too early.`); }
  u8() { this.need(1); return this.b[this.o++]; }
  u16() { this.need(2); const x = this.v.getUint16(this.o); this.o += 2; return x; }
  i32() { this.need(4); const x = this.v.getInt32(this.o); this.o += 4; return x; }
  f64() { this.need(8); const x = this.v.getFloat64(this.o); this.o += 8; return x; }
  bytes(n: number) { if (n < 0) throw new Error(t`The action file is damaged.`); this.need(n); const x = this.b.subarray(this.o, this.o + n); this.o += n; return x; }
  ascii(n: number) { return String.fromCharCode(...this.bytes(n)); }
  // Length-prefixed (in UTF-16 units, with the trailing null) big-endian UTF-16.
  unicode() {
    const n = this.i32();
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.u16());
    return s.replace(/\0+$/, '');
  }
  // A class or key id: a length then a string id, or 0 then a four-character id.
  id() { const n = this.i32(); return this.ascii(n === 0 ? 4 : n); }
  pascal() { return this.ascii(this.i32()); }
}

function descriptor(r: Reader): Desc {
  r.unicode();
  const d: Desc = { _class: r.id() };
  for (let n = r.i32(); n > 0; n--) { const key = r.id(); d[key] = value(r, r.ascii(4)); }
  return d;
}

function value(r: Reader, type: string): unknown {
  switch (type) {
    case 'obj ': return reference(r);
    case 'Objc': case 'GlbO': return descriptor(r);
    case 'VlLs': { const out: unknown[] = []; for (let n = r.i32(); n > 0; n--) out.push(value(r, r.ascii(4))); return out; }
    case 'doub': return r.f64();
    case 'UntF': return { unit: r.ascii(4), value: r.f64() };
    case 'UnFl': { const unit = r.ascii(4), out: number[] = []; for (let n = r.i32(); n > 0; n--) out.push(r.f64()); return { unit, values: out }; }
    case 'TEXT': return r.unicode();
    case 'enum': return { type: r.id(), value: r.id() };
    case 'long': return r.i32();
    case 'comp': return r.i32() * 2 ** 32 + (r.i32() >>> 0);
    case 'bool': return r.u8() !== 0;
    case 'type': case 'GlbC': r.unicode(); return { class: r.id() };
    case 'alis': case 'Pth ': case 'tdta': return r.bytes(r.i32());
    case 'ObAr': {
      r.i32(); r.unicode(); r.id();
      const d: Record<string, unknown> = {};
      for (let n = r.i32(); n > 0; n--) { const key = r.id(); d[key] = value(r, r.ascii(4)); }
      return d;
    }
    default: throw new Error(t`The action file holds an unknown value type "${type}".`);
  }
}

function reference(r: Reader): RefItem[] {
  const out: RefItem[] = [];
  for (let n = r.i32(); n > 0; n--) {
    const type = r.ascii(4);
    if (type === 'prop') { r.unicode(); out.push({ type, cls: r.id(), key: r.id() }); }
    else if (type === 'Clss') { r.unicode(); out.push({ type, cls: r.id() }); }
    else if (type === 'Enmr') { r.unicode(); const cls = r.id(); r.id(); out.push({ type, cls, value: r.id() }); }
    else if (type === 'rele') { r.unicode(); out.push({ type, cls: r.id(), value: r.i32() }); }
    else if (type === 'name') { r.unicode(); out.push({ type, cls: r.id(), value: r.unicode() }); }
    else if (type === 'Idnt' || type === 'indx') out.push({ type, cls: '', value: r.i32() });
    else throw new Error(t`The action file holds an unknown value type "${type}".`);
  }
  return out;
}

// Events with a menu item of their own, by four-character or string id.
export const ATN_MENU: Record<string, string[]> = {
  'Opn ': ['File', 'Open…'], save: ['File', 'Save As…'], 'Cls ': ['File', 'Close'],
  copy: ['Edit', 'Copy'], past: ['Edit', 'Paste'], 'Fl  ': ['Edit', 'Fill…'], Strk: ['Edit', 'Stroke…'],
  FltI: ['Layer', 'Flatten Image'], MrgV: ['Layer', 'Merge Visible'], Mrg2: ['Layer', 'Merge Down'], CpTL: ['Layer', 'Layer via Copy'],
  Invr: ['Image', 'Adjustments', 'Invert'], Dstt: ['Image', 'Adjustments', 'Desaturate'], Eqlz: ['Image', 'Adjustments', 'Equalize'],
  Lvls: ['Image', 'Adjustments', 'Levels…'], Crvs: ['Image', 'Adjustments', 'Curves…'], BrgC: ['Image', 'Adjustments', 'Brightness/Contrast…'],
  HStr: ['Image', 'Adjustments', 'Hue/Saturation…'], ClrB: ['Image', 'Adjustments', 'Color Balance…'], Pstr: ['Image', 'Adjustments', 'Posterize…'],
  Thrs: ['Image', 'Adjustments', 'Threshold…'], ImgS: ['Image', 'Image Size…'], CnvS: ['Image', 'Canvas Size…'], Crop: ['Image', 'Crop'],
  trim: ['Image', 'Trim…'], Invs: ['Select', 'Inverse'],
  GsnB: ['Filter', 'Blur', 'Gaussian Blur…'], MtnB: ['Filter', 'Blur', 'Motion Blur…'], AdNs: ['Filter', 'Noise', 'Add Noise…'],
  'Mdn ': ['Filter', 'Noise', 'Median…'], UnsM: ['Filter', 'Sharpen', 'Unsharp Mask…'], Shrp: ['Filter', 'Sharpen', 'Sharpen'],
  ShrE: ['Filter', 'Sharpen', 'Sharpen Edges'], ShrM: ['Filter', 'Sharpen', 'Sharpen More'],
  flattenImage: ['Layer', 'Flatten Image'], mergeVisible: ['Layer', 'Merge Visible'], invert: ['Image', 'Adjustments', 'Invert'],
  desaturate: ['Image', 'Adjustments', 'Desaturate'], gaussianBlur: ['Filter', 'Blur', 'Gaussian Blur…'], imageSize: ['Image', 'Image Size…'],
  canvasSize: ['Image', 'Canvas Size…'],
};

// Events whose menu item depends on the descriptor: Select All/Deselect, rotate and flip the canvas.
function menuOf(event: string, d: Desc | null): string[] | undefined {
  const ref = (d?.null as RefItem[] | undefined)?.[0];
  if (event === 'setd' && ref?.cls === 'Chnl' && ref.key === 'fsel') {
    const to = (d?.['T   '] as { value?: string } | undefined)?.value;
    return to === 'Al  ' ? ['Select', 'All'] : to === 'None' ? ['Select', 'Deselect'] : undefined;
  }
  if (event === 'Rtte' && ref?.cls === 'Dcmn') {
    const a = (d?.Angl as { value?: number } | undefined)?.value;
    return a === 90 ? ['Image', 'Image Rotation', '90° Clockwise'] : a === -90 ? ['Image', 'Image Rotation', '90° Counter Clockwise']
      : a === 180 || a === -180 ? ['Image', 'Image Rotation', '180°'] : undefined;
  }
  if (event === 'Flip' && ref?.cls === 'Dcmn') {
    const axis = (d?.Axis as { value?: string } | undefined)?.value;
    return axis === 'Hrzn' ? ['Image', 'Image Rotation', 'Flip Canvas Horizontal'] : axis === 'Vrtc' ? ['Image', 'Image Rotation', 'Flip Canvas Vertical'] : undefined;
  }
  return ATN_MENU[event];
}

function step(event: string, name: string, enabled: boolean, d: Desc | null, uid: () => string): ActionStep {
  if (event === 'Stop') return { id: uid(), label: name, enabled, calls: [], stop: { message: typeof d?.Msge === 'string' ? d.Msge : '', allowContinue: d?.Cntn === true } };
  const path = menuOf(event, d);
  return path ? { id: uid(), label: name, enabled, calls: [], menu: { path } } : { id: uid(), label: name, enabled: false, calls: [] };
}

// Parses an .atn file into a set; `uid` makes the ids.
export function readAtn(bytes: Uint8Array, uid: () => string): ActionSet {
  const r = new Reader(bytes);
  if (r.i32() !== 16) throw new Error(t`This is not a Photoshop action file (version 16).`);
  const set: ActionSet = { id: uid(), name: r.unicode(), actions: [] };
  r.u8();
  for (let na = r.i32(); na > 0; na--) {
    const index = r.u16(), shift = r.u8(), command = r.u8();
    r.u16();
    const a: Action = { id: uid(), name: r.unicode(), steps: [] };
    if (index >= 2 && index <= 12) a.key = `${shift ? 'Shift+' : ''}${command ? 'Ctrl+' : ''}F${index}`;
    r.u8();
    for (let ni = r.i32(); ni > 0; ni--) {
      r.u8();
      const enabled = r.u8() !== 0;
      r.u8(); r.u8();
      const kind = r.ascii(4);
      const event = kind === 'TEXT' ? r.pascal() : kind === 'long' ? r.ascii(4) : '';
      if (!event) throw new Error(t`The action file is damaged.`);
      const name = r.pascal();
      const d = r.i32() !== 0 ? descriptor(r) : null;
      a.steps.push(step(event, name || event, enabled, d, uid));
    }
    set.actions.push(a);
  }
  return set;
}
