// ExtendScript (.jsx) runtime: source preparation, the globals Photoshop scripts expect ($, alert, File, Folder,
// executeAction and the descriptor classes) and a synchronous run over the script DOM (scriptDom.ts).
import { createDom, Enumerator, NotSupported, playDescriptor, UnitValue, type Desc, type Dom, type DomFile, type ScriptHost } from './scriptDom.ts';
import { createScriptUi, type UiImage } from './scriptUi.ts';
import { encodeText, writeBytes } from './scriptFiles.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type V = any;

const DIRECTIVE = /^[ \t]*(?:#|\/\/[ \t]*@)(?:target|targetengine|script|strict|engine|includepath)\b.*$/gm;
const INCLUDE = /^[ \t]*(?:#|\/\/[ \t]*@)include[ \t]+(["']?)(.+?)\1[ \t]*;?[ \t]*$/gm;
const base = (p: string) => p.trim().replace(/^.*[\\/]/, '').toLowerCase();

// Strips the preprocessor directives and inlines each `#include` from `files` (file name -> text, the files the user
// picked with the script); an include that was not picked is an error.
export function prepareExtendScript(text: string, files: Map<string, string>, active = new Set<string>()): string {
  if (text.startsWith('@JSXBIN@')) throw new Error('Compiled ExtendScript (.jsxbin) cannot run in photobaer: use the .jsx source.');
  const byName = new Map([...files].map(([k, v]) => [base(k), v]));
  return text.replace(DIRECTIVE, '').replace(INCLUDE, (_, _q: string, raw: string) => {
    const name = base(raw), inc = byName.get(name);
    if (inc === undefined) throw new Error(`#include "${raw}": pick that file together with the script (File > Scripts > Browse… takes several files).`);
    if (active.has(name)) return '';
    return prepareExtendScript(inc, files, new Set([...active, name]));
  });
}

// ---------- type ids ----------

// Photoshop string ids with a four-character code; stringIDToTypeID of these equals charIDToTypeID of the code.
const IDS: Record<string, string> = {
  make: 'Mk  ', set: 'setd', select: 'slct', delete: 'Dlt ', duplicate: 'Dplc', hide: 'Hd  ', show: 'Shw ', gaussianBlur: 'GsnB', imageSize: 'ImgS',
  canvasSize: 'CnvS', fill: 'Fl  ', move: 'move', get: 'getd', flattenImage: 'FltI', mergeVisible: 'MrgV', invert: 'Invr', placeEvent: 'Plc ',
  open: 'Opn ', save: 'save', close: 'Cls ', null: 'null', layer: 'Lyr ', document: 'Dcmn', channel: 'Chnl', selection: 'fsel', application: 'capp',
  property: 'Prpr', ordinal: 'Ordn', targetEnum: 'Trgt', allEnum: 'Al  ', none: 'None', to: 'T   ', using: 'Usng', new: 'Nw  ', name: 'Nm  ',
  opacity: 'Opct', mode: 'Md  ', play: 'Ply ', action: 'Actn', actionSet: 'ASet', blendMode: 'BlnM', visible: 'Vsbl', percentUnit: '#Prc', pixelsUnit: '#Pxl', densityUnit: '#Rsl',
  distanceUnit: '#Rlt', angleUnit: '#Ang', radius: 'Rds ', width: 'Wdth', height: 'Hght', resolution: 'Rslt', horizontal: 'Hrzn', vertical: 'Vrtc',
  left: 'Left', center: 'Cntr', right: 'Rght', top: 'Top ', bottom: 'Btom', horizontalLocation: 'HrzL', verticalLocation: 'VrtL', offset: 'Ofst',
  layerID: 'LyrI', makeVisible: 'MkVs', fillContents: 'FlCn', foregroundColor: 'FrgC', backgroundColor: 'BckC', white: 'Wht ', black: 'Blck',
  gray: 'Gry ', color: 'Clr ', RGBColor: 'RGBC', red: 'Rd  ', grain: 'Grn ', blue: 'Bl  ', interfaceIconFrameDimmed: 'Intr',
  interpolationType: 'Intp', bicubic: 'Bcbc', bilinear: 'Blnr', nearestNeighbor: 'Nrst', constrainProportions: 'CnsP', rectangle: 'Rctn',
  ellipse: 'Elps', normal: 'Nrml', multiply: 'Mltp', screen: 'Scrn', overlay: 'Ovrl', dissolve: 'Dslv', darken: 'Drkn', lighten: 'Lghn',
  colorBurn: 'CBrn', colorDodge: 'CDdg', softLight: 'SftL', hardLight: 'HrdL', difference: 'Dfrn', exclusion: 'Xclu', hue: 'H   ',
  saturation: 'Strt', luminosity: 'Lmns', 'title': 'Ttl ', itemIndex: 'ItmI', count: 'Cnt ', documentID: 'DocI', background: 'Bckg',
  antiAlias: 'AntA', relative: 'Rltv', merged: 'Mrgd', preserveTransparency: 'PrsT', group: 'Grup',
};
const CHAR_TO_STRING = new Map(Object.entries(IDS).map(([s, c]) => [c, s]));
const code = (c: string) => [...c].reduce((n, ch) => n * 256 + (ch.charCodeAt(0) & 255), 0);
const chars = (id: number) => id >= 0x20202020 && id <= 0x7e7e7e7e ? String.fromCharCode(id >>> 24 & 255, id >>> 16 & 255, id >>> 8 & 255, id & 255) : '';

// String ids without a code get ids below every four-character code.
const dynamic = new Map<string, number>(), dynamicNames = new Map<number, string>();
export function charIDToTypeID(c: unknown): number {
  const s = String(c);
  if (s.length > 4) throw new Error(`charIDToTypeID: "${s}" is not a four-character code.`);
  return code(s.padEnd(4, ' '));
}
export function stringIDToTypeID(s: unknown): number {
  const k = String(s);
  if (IDS[k]) return code(IDS[k]);
  let id = dynamic.get(k);
  if (id === undefined) { id = 10000 + dynamic.size; dynamic.set(k, id); dynamicNames.set(id, k); }
  return id;
}
export function typeIDToStringID(id: unknown): string {
  const n = Number(id);
  return dynamicNames.get(n) ?? CHAR_TO_STRING.get(chars(n)) ?? '';
}
export const typeIDToCharID = (id: unknown) => chars(Number(id));
// A descriptor key or value name: the string id, else the four-character code.
const idName = (id: number) => typeIDToStringID(id) || chars(id) || String(id);

// ---------- descriptors ----------

const DESC_TYPES = 'ALIASTYPE BOOLEANTYPE CLASSTYPE DOUBLETYPE ENUMERATEDTYPE INTEGERTYPE LARGEINTEGERTYPE LISTTYPE OBJECTTYPE RAWTYPE REFERENCETYPE STRINGTYPE UNITDOUBLE';
const FORM_TYPES = 'CLASSTYPE ENUMERATED IDENTIFIER INDEX NAME OFFSET PROPERTY';
const enumOf = (type: string, names: string) => Object.freeze(Object.fromEntries(names.split(' ').map(n => [n, new Enumerator(type, n)]))) as Record<string, Enumerator>;
export const DescValueType = enumOf('DescValueType', DESC_TYPES);
export const ReferenceFormType = enumOf('ReferenceFormType', FORM_TYPES);

interface Item { t: string; v: V; x?: number; y?: number }
const missing = () => new Error('The requested key or index is not in the descriptor.');

// Shared put/get by key (descriptor) or index (list).
abstract class Holder<K> {
  abstract _put(k: K, item: Item): void;
  abstract _get(k: K): Item | undefined;
  _need(k: K, t: string): Item {
    const i = this._get(k);
    if (!i) throw missing();
    if (i.t !== t && !(t === 'DOUBLETYPE' && i.t === 'INTEGERTYPE') && !(t === 'INTEGERTYPE' && i.t === 'DOUBLETYPE')) throw new Error(`The value is a ${i.t}, not a ${t}.`);
    return i;
  }
}

export class ActionDescriptor extends Holder<number> {
  _m = new Map<number, Item>();
  get typename() { return 'ActionDescriptor'; }
  get count() { return this._m.size; }
  _put(k: number, item: Item) { this._m.set(Number(k), item); }
  _get(k: number) { return this._m.get(Number(k)); }
  getKey(i: number) { const k = [...this._m.keys()][i]; if (k === undefined) throw missing(); return k; }
  hasKey(k: number) { return this._m.has(Number(k)); }
  getType(k: number) { const i = this._get(k); if (!i) throw missing(); return DescValueType[i.t]; }
  erase(k: number) { this._m.delete(Number(k)); }
  clear() { this._m.clear(); }
  isEqual(o: ActionDescriptor) { return o instanceof ActionDescriptor && JSON.stringify(descToJson(o)) === JSON.stringify(descToJson(this)); }
  putBoolean(k: number, v: unknown) { this._put(k, { t: 'BOOLEANTYPE', v: !!v }); }
  putInteger(k: number, v: unknown) { this._put(k, { t: 'INTEGERTYPE', v: Math.trunc(Number(v)) }); }
  putLargeInteger(k: number, v: unknown) { this._put(k, { t: 'LARGEINTEGERTYPE', v: Math.trunc(Number(v)) }); }
  putDouble(k: number, v: unknown) { this._put(k, { t: 'DOUBLETYPE', v: Number(v) }); }
  putUnitDouble(k: number, unit: number, v: unknown) { this._put(k, { t: 'UNITDOUBLE', v: Number(v), x: unit }); }
  putString(k: number, v: unknown) { this._put(k, { t: 'STRINGTYPE', v: String(v) }); }
  putEnumerated(k: number, type: number, v: number) { this._put(k, { t: 'ENUMERATEDTYPE', v, x: type }); }
  putObject(k: number, cls: number, v: ActionDescriptor) { this._put(k, { t: 'OBJECTTYPE', v, x: cls }); }
  putReference(k: number, v: ActionReference) { this._put(k, { t: 'REFERENCETYPE', v }); }
  putList(k: number, v: ActionList) { this._put(k, { t: 'LISTTYPE', v }); }
  putClass(k: number, v: number) { this._put(k, { t: 'CLASSTYPE', v }); }
  putPath(k: number, v: unknown) { this._put(k, { t: 'ALIASTYPE', v }); }
  putData(k: number, v: unknown) { this._put(k, { t: 'RAWTYPE', v: String(v) }); }
  getBoolean(k: number) { return this._need(k, 'BOOLEANTYPE').v; }
  getInteger(k: number) { return Math.trunc(this._need(k, 'INTEGERTYPE').v); }
  getLargeInteger(k: number) { return this._need(k, 'LARGEINTEGERTYPE').v; }
  getDouble(k: number) { return this._need(k, 'DOUBLETYPE').v; }
  getUnitDoubleValue(k: number) { return this._need(k, 'UNITDOUBLE').v; }
  getUnitDoubleType(k: number) { return this._need(k, 'UNITDOUBLE').x; }
  getString(k: number) { return this._need(k, 'STRINGTYPE').v; }
  getEnumerationType(k: number) { return this._need(k, 'ENUMERATEDTYPE').x; }
  getEnumerationValue(k: number) { return this._need(k, 'ENUMERATEDTYPE').v; }
  getObjectType(k: number) { return this._need(k, 'OBJECTTYPE').x; }
  getObjectValue(k: number) { return this._need(k, 'OBJECTTYPE').v; }
  getReference(k: number) { return this._need(k, 'REFERENCETYPE').v; }
  getList(k: number) { return this._need(k, 'LISTTYPE').v; }
  getClass(k: number) { return this._need(k, 'CLASSTYPE').v; }
  getPath(k: number) { return this._need(k, 'ALIASTYPE').v; }
  getData(k: number) { return this._need(k, 'RAWTYPE').v; }
  toStream() { throw new NotSupported('ActionDescriptor.toStream'); }
  fromStream() { throw new NotSupported('ActionDescriptor.fromStream'); }
}

export class ActionList extends Holder<number> {
  _a: Item[] = [];
  get typename() { return 'ActionList'; }
  get count() { return this._a.length; }
  _put(_k: number, item: Item) { this._a.push(item); }
  _get(i: number) { return this._a[Number(i)]; }
  getType(i: number) { const it = this._get(i); if (!it) throw missing(); return DescValueType[it.t]; }
  clear() { this._a = []; }
  putBoolean(v: unknown) { this._put(0, { t: 'BOOLEANTYPE', v: !!v }); }
  putInteger(v: unknown) { this._put(0, { t: 'INTEGERTYPE', v: Math.trunc(Number(v)) }); }
  putLargeInteger(v: unknown) { this._put(0, { t: 'LARGEINTEGERTYPE', v: Math.trunc(Number(v)) }); }
  putDouble(v: unknown) { this._put(0, { t: 'DOUBLETYPE', v: Number(v) }); }
  putUnitDouble(unit: number, v: unknown) { this._put(0, { t: 'UNITDOUBLE', v: Number(v), x: unit }); }
  putString(v: unknown) { this._put(0, { t: 'STRINGTYPE', v: String(v) }); }
  putEnumerated(type: number, v: number) { this._put(0, { t: 'ENUMERATEDTYPE', v, x: type }); }
  putObject(cls: number, v: ActionDescriptor) { this._put(0, { t: 'OBJECTTYPE', v, x: cls }); }
  putReference(v: ActionReference) { this._put(0, { t: 'REFERENCETYPE', v }); }
  putList(v: ActionList) { this._put(0, { t: 'LISTTYPE', v }); }
  putClass(v: number) { this._put(0, { t: 'CLASSTYPE', v }); }
  putPath(v: unknown) { this._put(0, { t: 'ALIASTYPE', v }); }
  getBoolean(i: number) { return this._need(i, 'BOOLEANTYPE').v; }
  getInteger(i: number) { return Math.trunc(this._need(i, 'INTEGERTYPE').v); }
  getLargeInteger(i: number) { return this._need(i, 'LARGEINTEGERTYPE').v; }
  getDouble(i: number) { return this._need(i, 'DOUBLETYPE').v; }
  getUnitDoubleValue(i: number) { return this._need(i, 'UNITDOUBLE').v; }
  getUnitDoubleType(i: number) { return this._need(i, 'UNITDOUBLE').x; }
  getString(i: number) { return this._need(i, 'STRINGTYPE').v; }
  getEnumerationType(i: number) { return this._need(i, 'ENUMERATEDTYPE').x; }
  getEnumerationValue(i: number) { return this._need(i, 'ENUMERATEDTYPE').v; }
  getObjectType(i: number) { return this._need(i, 'OBJECTTYPE').x; }
  getObjectValue(i: number) { return this._need(i, 'OBJECTTYPE').v; }
  getReference(i: number) { return this._need(i, 'REFERENCETYPE').v; }
  getList(i: number) { return this._need(i, 'LISTTYPE').v; }
  getClass(i: number) { return this._need(i, 'CLASSTYPE').v; }
  getPath(i: number) { return this._need(i, 'ALIASTYPE').v; }
}

interface RefPart { form: string; cls: number; v?: V; x?: number }
export class ActionReference {
  _p: RefPart[] = [];
  get typename() { return 'ActionReference'; }
  putClass(cls: number) { this._p.push({ form: 'CLASSTYPE', cls }); }
  putEnumerated(cls: number, type: number, v: number) { this._p.push({ form: 'ENUMERATED', cls, v, x: type }); }
  putIdentifier(cls: number, v: unknown) { this._p.push({ form: 'IDENTIFIER', cls, v: Number(v) }); }
  putIndex(cls: number, v: unknown) { this._p.push({ form: 'INDEX', cls, v: Number(v) }); }
  putName(cls: number, v: unknown) { this._p.push({ form: 'NAME', cls, v: String(v) }); }
  putOffset(cls: number, v: unknown) { this._p.push({ form: 'OFFSET', cls, v: Number(v) }); }
  putProperty(cls: number, v: number) { this._p.push({ form: 'PROPERTY', cls, v }); }
  _first() { const p = this._p[0]; if (!p) throw missing(); return p; }
  getForm() { return ReferenceFormType[this._first().form]; }
  getDesiredClass() { return this._first().cls; }
  getContainer() { const r = new ActionReference(); r._p = this._p.slice(1); return r; }
  getEnumeratedType() { return this._first().x; }
  getEnumeratedValue() { return this._first().v; }
  getIdentifier() { return this._first().v; }
  getIndex() { return this._first().v; }
  getName() { return this._first().v; }
  getOffset() { return this._first().v; }
  getProperty() { return this._first().v; }
}

// ExtendScript descriptors <-> the batchPlay JSON form playDescriptor reads (`null` is `_target`).
function itemToJson(i: Item): V {
  switch (i.t) {
    case 'UNITDOUBLE': return { _unit: idName(i.x!), _value: i.v };
    case 'ENUMERATEDTYPE': return { _enum: idName(i.x!), _value: idName(i.v) };
    case 'OBJECTTYPE': return { _obj: idName(i.x!), ...descToJson(i.v) };
    case 'REFERENCETYPE': return refToJson(i.v);
    case 'LISTTYPE': return (i.v as ActionList)._a.map(itemToJson);
    case 'CLASSTYPE': return { _class: idName(i.v) };
    case 'ALIASTYPE': return { _path: String((i.v as DomFile)?.name ?? i.v) };
    default: return i.v;
  }
}
export function descToJson(d: ActionDescriptor): Desc {
  const out: Desc = {};
  for (const [k, i] of d._m) out[k === code('null') ? '_target' : idName(k)] = itemToJson(i);
  return out;
}
function refToJson(r: ActionReference): V[] {
  return r._p.map(p => {
    const _ref = idName(p.cls);
    switch (p.form) {
      case 'ENUMERATED': return { _ref, _enum: idName(p.x!), _value: idName(p.v) };
      case 'IDENTIFIER': return { _ref, _id: p.v };
      case 'INDEX': return { _ref, _index: p.v };
      case 'NAME': return { _ref, _name: p.v };
      case 'OFFSET': return { _ref, _offset: p.v };
      case 'PROPERTY': return { _property: idName(p.v) };
      default: return { _ref };
    }
  });
}
function jsonToItem(v: V): Item {
  if (typeof v === 'boolean') return { t: 'BOOLEANTYPE', v };
  if (typeof v === 'number') return Number.isInteger(v) ? { t: 'INTEGERTYPE', v } : { t: 'DOUBLETYPE', v };
  if (typeof v === 'string') return { t: 'STRINGTYPE', v };
  if (Array.isArray(v)) { const l = new ActionList(); for (const x of v) l._a.push(jsonToItem(x)); return { t: 'LISTTYPE', v: l }; }
  if (v && typeof v === 'object') {
    if ('_unit' in v) return { t: 'UNITDOUBLE', v: Number(v._value), x: stringIDToTypeID(v._unit) };
    if ('_enum' in v) return { t: 'ENUMERATEDTYPE', v: stringIDToTypeID(v._value), x: stringIDToTypeID(v._enum) };
    if ('_class' in v) return { t: 'CLASSTYPE', v: stringIDToTypeID(v._class) };
    const { _obj, ...rest } = v;
    return { t: 'OBJECTTYPE', v: jsonToDesc(rest), x: stringIDToTypeID(_obj ?? 'object') };
  }
  return { t: 'STRINGTYPE', v: String(v) };
}
export function jsonToDesc(o: Desc): ActionDescriptor {
  const d = new ActionDescriptor();
  for (const [k, v] of Object.entries(o)) if (k !== '_obj' && v !== undefined) d._put(stringIDToTypeID(k === '_target' ? 'null' : k), jsonToItem(v));
  return d;
}

// ---------- File and Folder ----------

export interface PickedFile { token: string; name: string }
// `folders`: folder path -> token of the folders picked with Folder.selectDialog (and listed in them).
interface Env { dom: Dom; host: ScriptHost; picked: PickedFile[]; folders: Map<string, string> }

// A callable class: ExtendScript allows `UnitValue(1, 'px')` and `File(path)` without `new`.
const callable = <T extends abstract new (...a: V[]) => object>(c: T): T => new Proxy(c, { apply: (t, _, a) => new (t as V)(...a) });

function fileClasses(env: Env) {
  const tokenOf = (name: string) => env.picked.find(p => p.name.toLowerCase() === name.toLowerCase())?.token;
  const nameOf = (path: string) => decodeURI(path.replace(/[\\/]+$/, '').replace(/^.*[\\/]/, ''));
  const dirOf = (path: string) => path.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '') || '/';
  class FileEntry {
    _path: string; _token: string | undefined; _text: string | null = null; _pos = 0; encoding = 'UTF-8'; lineFeed = 'Unix'; error = '';
    // Open mode ('r', 'w', 'a', 'e' or '' when closed) and unwritten changes.
    _mode = ''; _dirty = false;
    constructor(path?: unknown, token?: string) {
      this._path = path == null ? `untitled-${Date.now()}` : String(path instanceof FileEntry ? path._path : path);
      this._token = token ?? tokenOf(nameOf(this._path));
    }
    get typename() { return 'File'; }
    get name() { return nameOf(this._path); }
    get displayName() { return this.name; }
    get fsName() { return this._token ? this.name : this._path; }
    get fullName() { return this._path; }
    get absoluteURI() { return this._path; }
    get path() { return dirOf(this._path); }
    get parent() { return new FolderEntry(dirOf(this._path)); }
    get exists() { return !!this._token; }
    get _dir() { return env.folders.get(dirOf(this._path)); }
    get length() { return this._load().length; }
    get eof() { return this._pos >= this._load().length; }
    get hidden() { return false; }
    get readonly() { return false; }
    _load() {
      if (this._text === null) {
        if (!this._token) throw new Error(`Cannot read "${this.name}": photobaer reads only files you picked (File > Scripts > Browse… or File.openDialog).`);
        this._text = String(env.host.request('readFile', null, [this._token]));
      }
      return this._text;
    }
    // 'w' starts empty, 'a' writes at the end, 'e' edits from the start; close() writes through the page.
    open(mode?: unknown) {
      const m = String(mode ?? 'r').toLowerCase()[0];
      if (m === 'r') { this._pos = 0; this._mode = 'r'; return !!this._token; }
      if (m !== 'w' && m !== 'a' && m !== 'e') throw new Error(`File.open: unknown mode "${String(mode)}".`);
      let old = '';
      if (m !== 'w' && this._token) { try { old = this._load(); } catch { old = ''; } }
      this._text = old;
      this._pos = m === 'a' ? old.length : 0;
      this._mode = m;
      this._dirty = m === 'w';
      return true;
    }
    read(chars?: unknown) {
      const t = this._load(), n = chars == null ? t.length - this._pos : Number(chars);
      const s = t.slice(this._pos, this._pos + n);
      this._pos += s.length;
      return s;
    }
    readln() {
      const t = this._load(), end = t.indexOf('\n', this._pos), stop = end < 0 ? t.length : end;
      const s = t.slice(this._pos, stop).replace(/\r$/, '');
      this._pos = stop + 1;
      return s;
    }
    readch() { return this.read(1); }
    seek(pos: unknown) { this._pos = Number(pos); return true; }
    tell() { return this._pos; }
    close() {
      const dirty = this._dirty;
      this._mode = ''; this._dirty = false;
      if (!dirty) return true;
      const w = writeBytes(env.host, { token: this._token, dir: env.folders.get(dirOf(this._path)), name: this.name }, encodeText(this._text ?? '', this.encoding));
      if (!w) { this.error = 'The file was not saved.'; return false; }
      this._token = w.token ?? this._token;
      return true;
    }
    write(...a: unknown[]) {
      if (!'wae'.includes(this._mode || 'x')) { this.error = 'The file is not open for writing.'; return false; }
      const lf = ({ windows: '\r\n', macintosh: '\r' } as Record<string, string>)[this.lineFeed.toLowerCase()] ?? '\n';
      const t = this._text ?? '', str = a.map(String).join('').replace(/\r?\n/g, lf);
      this._text = t.slice(0, this._pos) + str + t.slice(this._pos + str.length);
      this._pos += str.length;
      this._dirty = true;
      return true;
    }
    writeln(...a: unknown[]) { return this.write(...a, '\n'); }
    remove() { throw new NotSupported('File.remove'); }
    rename() { throw new NotSupported('File.rename'); }
    copy() { throw new NotSupported('File.copy'); }
    execute() { throw new NotSupported('File.execute'); }
    openDlg(prompt?: unknown, filter?: unknown, multi?: unknown) { return FileEntry.openDialog(prompt, filter, multi); }
    saveDlg(prompt?: unknown) { return FileEntry._save(prompt, this.name); }
    toString() { return this._path; }
    static get fs() { return 'Windows'; }
    static decode(s: string) { return decodeURI(s); }
    static encode(s: string) { return encodeURI(s); }
    static isEncodingAvailable() { return true; }
    static openDialog(prompt?: unknown, _filter?: unknown, multi?: unknown) {
      const picked = env.host.request('openDialog', null, [String(prompt ?? ''), '', !!multi]) as PickedFile[] | null;
      if (!picked?.length) return null;
      env.picked.push(...picked);
      const files = picked.map(p => new FileEntry(p.name, p.token));
      return multi ? files : files[0];
    }
    static saveDialog(prompt?: unknown) { return FileEntry._save(prompt, ''); }
    static _save(prompt: unknown, name: string) {
      const chosen = env.host.request('saveDialog', null, [String(prompt ?? ''), name]) as { token?: string; name: string } | null;
      return chosen ? new FileEntry(chosen.name, chosen.token) : null;
    }
  }
  class FolderEntry {
    _path: string; _token: string | undefined;
    constructor(path?: unknown, token?: string) {
      this._path = path == null ? '~' : String(path instanceof FolderEntry ? path._path : path);
      this._token = token ?? env.folders.get(this._path);
      if (token) env.folders.set(this._path, token);
    }
    get typename() { return 'Folder'; }
    get name() { return nameOf(this._path); }
    get fsName() { return this._path; }
    get fullName() { return this._path; }
    get absoluteURI() { return this._path; }
    get path() { return dirOf(this._path); }
    get parent() { return new FolderEntry(dirOf(this._path)); }
    get exists() { return true; }
    create() { return true; }
    // A picked folder's files and folders, else the files the user picked; filtered by a mask like "*.jpg" or a function.
    getFiles(mask?: unknown) {
      const test = typeof mask === 'function' ? (f: FileEntry | FolderEntry) => !!mask(f)
        : mask == null ? () => true : (f: FileEntry | FolderEntry) => new RegExp(`^${String(mask).split(';').map(m => m.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')).join('|')}$`, 'i').test(f.name);
      if (this._token) {
        const list = env.host.request('listFolder', null, [this._token]) as { token: string; name: string; folder: boolean }[];
        return list.map(e => e.folder ? new FolderEntry(`${this._path}/${e.name}`, e.token) : new FileEntry(`${this._path}/${e.name}`, e.token)).filter(test);
      }
      return env.picked.map(p => new FileEntry(`${this._path}/${p.name}`, p.token)).filter(test);
    }
    remove() { throw new NotSupported('Folder.remove'); }
    rename() { throw new NotSupported('Folder.rename'); }
    selectDlg(prompt?: unknown) { return FolderEntry.selectDialog(prompt); }
    toString() { return this._path; }
    static get desktop() { return new FolderEntry('~/Desktop'); }
    static get myDocuments() { return new FolderEntry('~/Documents'); }
    static get temp() { return new FolderEntry('~/Temp'); }
    static get userData() { return new FolderEntry('~/AppData'); }
    static get appData() { return new FolderEntry('~/AppData'); }
    static get commonFiles() { return new FolderEntry('~/Common Files'); }
    static get current() { return new FolderEntry('~'); }
    static get startup() { return new FolderEntry('~'); }
    static get trash() { return new FolderEntry('~/Trash'); }
    static get fs() { return 'Windows'; }
    static selectDialog(prompt?: unknown) {
      const r = env.host.request('folderDialog', null, [String(prompt ?? '')]) as { token: string; name: string } | null;
      return r ? new FolderEntry(r.name, r.token) : null;
    }
    static decode(s: string) { return decodeURI(s); }
    static encode(s: string) { return encodeURI(s); }
  }
  return { File: callable(FileEntry), Folder: callable(FolderEntry) };
}

// A global Photoshop has that photobaer does not: any use throws NotSupported.
function missingGlobal(name: string) {
  const fail = () => { throw new NotSupported(name); };
  return new Proxy(function () {}, { get: (_, k) => k === Symbol.toPrimitive ? undefined : fail(), apply: fail, construct: fail });
}

export interface EsOptions {
  name?: string;
  // Picked files: the text of each (for #include and $.evalFile) and their tokens (for File and app.open).
  includes?: Map<string, string>;
  files?: PickedFile[];
  log?: (s: string) => void;
}

function sleep(ms: number) {
  if (typeof SharedArrayBuffer !== 'undefined') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  else { const end = Date.now() + ms; while (Date.now() < end) { /* busy wait */ } }
}

// ---------- BridgeTalk ----------

const SELF = /^(?:photoshop|photobaer)(?:-[\w.]+)*$/i;
const SPECIFIER = 'photoshop-26.0';

// BridgeTalk with photobaer as the only application: a message to photoshop or photobaer runs its body with `run`
// before send() returns (onReceived, then onResult or onError); any other target gets onError.
export function bridgeTalk(run: (body: string) => unknown) {
  const self = (spec: unknown) => SELF.test(String(spec ?? '').trim());
  class BridgeTalk {
    target = ''; body = ''; type = 'ExtendScript'; headers: Record<string, string> = {}; sender = SPECIFIER; timeout = 0;
    onResult: V = null; onError: V = null; onReceived: V = null; onTimeout: V = null;
    static get appName() { return 'photoshop'; }
    static get appVersion() { return '26.0'; }
    static get appSpecifier() { return SPECIFIER; }
    static get appLocale() { return 'en_US'; }
    static get appInstance() { return ''; }
    static get appStatus() { return 'IDLE'; }
    static onReceive: V = null;
    static getSpecifier(name: unknown) { return self(name) ? SPECIFIER : null; }
    static getTargets() { return [SPECIFIER]; }
    static getDisplayName(spec: unknown) { return self(spec) ? 'photobaer' : null; }
    static isRunning(spec: unknown) { return self(spec); }
    static launch(spec: unknown) { return self(spec); }
    static getStatus(spec: unknown) { return self(spec) ? 'IDLE' : 'ISNOTINSTALLED'; }
    static bringToFront(spec: unknown) { return self(spec); }
    static pump() { return 0; }
    _reply(body: string, headers: Record<string, string> = {}) {
      const m = new BridgeTalk();
      Object.assign(m, { sender: String(this.target), target: SPECIFIER, body, headers });
      return m;
    }
    send() {
      if (!self(this.target)) {
        if (typeof this.onError === 'function') this.onError.call(this, this._reply(`"${String(this.target)}": application is not available in photobaer`));
        return false;
      }
      if (typeof this.onReceived === 'function') this.onReceived.call(this, this);
      let result: unknown;
      try {
        result = run(String(this.body));
      } catch (e) {
        if (typeof this.onError === 'function') this.onError.call(this, this._reply(e instanceof Error ? e.message : String(e)));
        return true;
      }
      if (typeof this.onResult === 'function') this.onResult.call(this, this._reply(String(result)));
      return true;
    }
    sendResult() { return true; }
  }
  return BridgeTalk;
}

// Application properties a Photoshop script may read as globals (`activeDocument`, `documents`, ...).
const APP_GLOBALS = ['activeDocument', 'documents', 'preferences', 'foregroundColor', 'backgroundColor', 'displayDialogs'];

// Runs a prepared or raw ExtendScript text to the end; throws the script's error.
export function runExtendScript(text: string, rawHost: ScriptHost, opts: EsOptions = {}): void {
  const includes = opts.includes ?? new Map<string, string>();
  const src = prepareExtendScript(text, includes);
  const picked = [...(opts.files ?? [])];
  // ScriptUI images: a picked File or a path whose name was picked.
  const imageOf = (s: V): UiImage | null => {
    if (s && typeof s === 'object' && typeof s._token === 'string') return { token: s._token, name: String(s.name) };
    const name = typeof s === 'string' ? s.replace(/^.*[\\/]/, '').toLowerCase() : '';
    const p = name ? picked.find(f => f.name.toLowerCase() === name) : undefined;
    return p ? { token: p.token, name: p.name } : null;
  };
  const ui = createScriptUi(rawHost, imageOf), host = ui.host;
  const { dom, app, globals } = createDom(host, 'es');
  const env: Env = { dom, host, picked, folders: new Map() };
  const log = opts.log ?? ((s: string) => console.log(s));
  const toText = (a: unknown[]) => a.map(String).join('');
  const $ = {
    writeln: (...a: unknown[]) => log(toText(a)),
    write: (...a: unknown[]) => log(toText(a)),
    sleep: (ms: unknown) => sleep(Math.max(0, Number(ms) || 0)),
    os: typeof navigator === 'undefined' ? 'unknown' : navigator.userAgent,
    version: '4.5.5', build: 'photobaer', engineName: 'main', level: 0, error: null as unknown, encoding: 'UTF-8', locale: 'en_US',
    fileName: opts.name ?? 'script.jsx', global: globalThis, screens: [] as unknown[], hiresTimer: 0,
    getenv: () => null, gc: () => {}, bp: () => {}, clearbp: () => {}, setbp: () => {},
    evalFile: (f: unknown) => {
      const name = String((f as DomFile)?.name ?? f).replace(/^.*[\\/]/, '').toLowerCase();
      const hit = [...includes].find(([k]) => k.toLowerCase() === name);
      if (!hit) throw new Error(`$.evalFile("${name}"): pick that file together with the script.`);
      return (0, eval)(prepareExtendScript(hit[1], includes));
    },
  };
  const descriptor = (eventID: unknown, desc?: ActionDescriptor) => ({ _obj: idName(Number(eventID)), ...(desc ? descToJson(desc) : {}) });
  const scope: Record<string, unknown> = {
    ...globals, ...fileClasses(env), app, $, UnitValue: callable(UnitValue),
    alert: (m: unknown) => { host.request('alert', null, [String(m)]); },
    confirm: (m: unknown) => !!host.request('confirm', null, [String(m)]),
    prompt: (m: unknown, d?: unknown) => host.request('prompt', null, [String(m), d == null ? '' : String(d)]) as string | null,
    localize: (s: unknown, ...a: unknown[]) => {
      const t = s && typeof s === 'object' ? String((s as Record<string, unknown>).en ?? Object.values(s)[0]) : String(s);
      return t.replace(/%(\d+)/g, (m, i) => (a[Number(i) - 1] === undefined ? m : String(a[Number(i) - 1])));
    },
    executeAction: (eventID: unknown, desc?: ActionDescriptor) => { const { _obj, ...r } = playDescriptor(dom, descriptor(eventID, desc)); void _obj; return jsonToDesc(r); },
    executeActionGet: (ref: ActionReference) => jsonToDesc(playDescriptor(dom, { _obj: 'get', _target: refToJson(ref) })),
    ActionDescriptor, ActionList, ActionReference, DescValueType, ReferenceFormType,
    charIDToTypeID, stringIDToTypeID, typeIDToStringID, typeIDToCharID,
    Window: ui.Window, ScriptUI: ui.ScriptUI, Socket: missingGlobal('Socket'), XML: missingGlobal('XML (E4X)'),
  };
  // A BridgeTalk body runs like a script of its own over the same globals; its last expression is the result.
  scope.BridgeTalk = bridgeTalk(body => {
    const run = new Function(...names, '__pbCode', 'return eval(__pbCode);') as (...a: unknown[]) => unknown;
    return run(...names.map(n => scope[n]), prepareExtendScript(body, includes));
  });
  const names = Object.keys(scope);
  let fn: (...a: unknown[]) => unknown;
  try {
    fn = new Function(...names, '__pbSetEval', `__pbSetEval(function (__pbCode) { return eval(__pbCode); });\n${src}`) as typeof fn;
  } catch (e) {
    throw new Error(`Syntax error: ${e instanceof Error ? e.message : String(e)}`);
  }
  const defined: string[] = [];
  for (const k of APP_GLOBALS) {
    if (k in globalThis) continue;
    Object.defineProperty(globalThis, k, { configurable: true, get: () => app[k], set: v => { app[k] = v; } });
    defined.push(k);
  }
  let ok = false;
  try {
    fn(...names.map(n => scope[n]), (f: (c: string) => unknown) => { dom.evaluate = f; });
    ok = true;
  } finally {
    for (const k of defined) delete (globalThis as Record<string, unknown>)[k];
    // The script's end closes its ScriptUI windows and leaves the editor on the script's active document;
    // after a script error that error is the one reported.
    if (ok) { ui.end(); dom.current(); }
    else {
      try { ui.end(); } catch { /* the script's error wins */ }
      try { dom.current(); } catch { /* the script's error wins */ }
    }
  }
}
