// ScriptUI for ExtendScript (.jsx): the Window object model runs in the script worker; the page renders the open
// windows (ScriptDialogs.tsx) from snapshots sent with the blocking `ui` request, which answers with the user's
// events. A dialog's show() loops on that request until the dialog closes; palettes and windows do not block.
// The page side imports only the types, layoutStyle, paintStyle and windowState of this module.
import type { ScriptHost } from './scriptDom.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type V = any;

export type UiValue = string | number | boolean | number[] | null;
export type Align = string | (string | null)[] | null;
export interface UiImage { token?: string; data?: string; name?: string }
export interface UiFont { family: string; size: number; bold: boolean; italic: boolean }
export interface UiItem { text: string; sep?: boolean; checked?: boolean; sub?: string[]; image?: UiImage }
export interface UiNode {
  id: number; type: string; name: string; text: string; enabled: boolean; visible: boolean; helpTip: string;
  // Events the page reports only when the script listens: 'changing', 'dblclick'.
  on: string[];
  value?: UiValue; min?: number; max?: number;
  items?: UiItem[]; multiselect?: boolean; columns?: string[];
  multiline?: boolean; readonly?: boolean; noecho?: boolean; characters?: number; justify?: string; active?: boolean; toggle?: boolean;
  orientation?: string; alignChildren?: Align; alignment?: Align; spacing?: number; margins?: number[];
  // size: [w, h], 0 is automatic; bounds: [x, y, w, h].
  size?: number[]; bounds?: number[];
  image?: UiImage; font?: UiFont; color?: string; background?: string;
  children?: UiNode[];
}
export interface UiWindow extends UiNode { kind: 'dialog' | 'palette' | 'window'; defaultId: number | null; cancelId: number | null; location: number[] | null }
export interface UiKeys { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }
export interface UiEvent {
  win: number; id: number; type: 'click' | 'change' | 'changing' | 'dblclick' | 'enter' | 'escape' | 'close';
  // The values of the window's editable controls when the event happened (windowState).
  state?: Record<string, UiValue>; keys?: UiKeys;
}
// `windows`: every open window, oldest first. `wait`: answer only once there is an event.
export interface UiRequest { windows: UiWindow[]; wait: boolean }
export interface UiAnswer { events: UiEvent[] }

const unsupported = (what: string) => Object.assign(new Error(`not supported in photobaer: ${what}`), { name: 'NotSupported' });
const num = (v: unknown, d = 0) => { const n = Number(v); return v === null || v === undefined || v === '' || !Number.isFinite(n) ? d : n; };

// ---------- page-side helpers ----------

const EDITABLE = new Set(['edittext', 'checkbox', 'radiobutton', 'slider', 'scrollbar', 'dropdownlist', 'listbox', 'tabbedpanel', 'iconbutton']);
export const editable = (n: UiNode) => EDITABLE.has(n.type) && !(n.type === 'edittext' && n.readonly) && !(n.type === 'iconbutton' && !n.toggle);

// The editable values of a window: the page's edits (`drafts`, keyed "<window id>:<control id>") over the snapshot.
export function windowState(win: UiWindow, drafts: Map<string, UiValue>): Record<string, UiValue> {
  const out: Record<string, UiValue> = {};
  const walk = (n: UiNode) => {
    if (editable(n)) { const k = `${win.id}:${n.id}`; out[n.id] = drafts.has(k) ? drafts.get(k)! : n.value ?? null; }
    n.children?.forEach(walk);
  };
  walk(win);
  return out;
}

const FLEX: Record<string, string> = { left: 'flex-start', top: 'flex-start', center: 'center', right: 'flex-end', bottom: 'flex-end', fill: 'stretch' };
// A ScriptUI alignment as horizontal and vertical parts: a single name applies to its own axis, `center` and `fill`
// to the axis across the container's orientation.
export function axes(a: Align | undefined, orientation: string): { h: string | null; v: string | null } {
  if (a == null || a === '') return { h: null, v: null };
  if (Array.isArray(a)) return { h: a[0] ? String(a[0]).toLowerCase() : null, v: a[1] ? String(a[1]).toLowerCase() : null };
  const s = String(a).toLowerCase();
  if (s === 'left' || s === 'right') return { h: s, v: null };
  if (s === 'top' || s === 'bottom') return { h: null, v: s };
  return orientation === 'row' ? { h: null, v: s } : orientation === 'stack' ? { h: s, v: s } : { h: s, v: null };
}
const absolute = (n: UiNode) => !!n.children?.length && n.children.every(c => c.bounds);

// CSS (React style keys) for a node in `parent`: its size and alignment, and for a container its flex layout.
export function layoutStyle(n: UiNode, parent: UiNode | null): Record<string, string | number> {
  const s: Record<string, string | number> = {};
  const [w, h] = n.bounds ? [n.bounds[2], n.bounds[3]] : n.size ?? [0, 0];
  if (w > 0) s.width = w;
  else if (n.characters) s.width = `${n.characters + 1}ch`;
  if (h > 0) s.height = h;
  if (parent && absolute(parent)) {
    s.position = 'absolute'; s.left = n.bounds![0]; s.top = n.bounds![1];
  } else if (parent) {
    const po = parent.orientation ?? 'column', own = axes(n.alignment, po), inh = axes(parent.alignChildren, po);
    const ah = own.h ?? inh.h, av = own.v ?? inh.v;
    if (po === 'stack') {
      s.gridArea = '1 / 1'; s.justifySelf = FLEX[ah ?? 'center'] ?? 'center'; s.alignSelf = FLEX[av ?? 'center'] ?? 'center';
    } else if (po === 'row') {
      if (av && FLEX[av]) s.alignSelf = FLEX[av];
      if (ah === 'fill') s.flex = '1 1 auto'; else if (ah === 'right') s.marginLeft = 'auto';
    } else {
      if (ah && FLEX[ah]) s.alignSelf = FLEX[ah];
      if (av === 'fill') s.flex = '1 1 auto'; else if (av === 'bottom') s.marginTop = 'auto';
    }
  }
  if (n.children) {
    const m = n.margins ?? [0, 0, 0, 0];
    if (absolute(n)) {
      if (!s.position) s.position = 'relative';
      if (!(w > 0)) s.width = Math.max(...n.children.map(c => c.bounds![0] + c.bounds![2])) + m[0];
      if (!(h > 0)) s.height = Math.max(...n.children.map(c => c.bounds![1] + c.bounds![3])) + m[1];
    } else if (n.orientation === 'stack') s.display = 'grid';
    else { s.display = 'flex'; s.flexDirection = n.orientation === 'row' ? 'row' : 'column'; }
    s.gap = n.spacing ?? 10;
    s.padding = `${m[1]}px ${m[2]}px ${m[3]}px ${m[0]}px`;
  }
  if (!n.visible) s.display = 'none';
  return s;
}

// CSS for the node's graphics: font, foreground and background color.
export function paintStyle(n: UiNode): Record<string, string | number> {
  const s: Record<string, string | number> = {};
  if (n.font) {
    s.fontSize = n.font.size;
    if (n.font.bold) s.fontWeight = 'bold';
    if (n.font.italic) s.fontStyle = 'italic';
    if (!/^(dialog|palette)$/i.test(n.font.family)) s.fontFamily = `"${n.font.family.replace(/["\\]/g, '')}", system-ui, sans-serif`;
  }
  if (n.color) s.color = n.color;
  if (n.background) s.background = n.background;
  if (n.justify === 'center' || n.justify === 'right') s.textAlign = n.justify;
  return s;
}

// ---------- resource strings ----------

class Res {
  props: Record<string, V> = {}; children: [string | null, Res][] = [];
  type: string;
  constructor(type: string) { this.type = type; }
}
export type Resource = Res;

// Parses "dialog { text: 'Title', g: Group { b: Button { text: 'OK' } } }".
export function parseResource(src: string): Resource {
  let i = 0;
  const fail = (what: string): never => { throw new Error(`ScriptUI resource string: ${what} at character ${i + 1}.`); };
  const peek = () => { while (i < src.length && /\s/.test(src[i])) i++; return src[i]; };
  const ident = () => {
    peek();
    const m = /^[A-Za-z_$][\w$.]*/.exec(src.slice(i));
    if (!m) return fail('expected a name');
    i += m[0].length;
    return m[0];
  };
  const str = () => {
    const q = src[i++];
    let out = '';
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') { const c = src[++i]; i++; out += c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c ?? ''; } else out += src[i++];
    }
    if (src[i] !== q) fail('unterminated string');
    i++;
    return out;
  };
  const list = <T>(close: string, item: () => T): T[] => {
    const out: T[] = [];
    i++;
    while (peek() !== close) {
      if (i >= src.length) fail(`expected "${close}"`);
      out.push(item());
      if (peek() === ',') i++; else if (peek() !== close) fail(`expected "," or "${close}"`);
    }
    i++;
    return out;
  };
  const value = (): V => {
    const c = peek();
    if (c === "'" || c === '"') return str();
    if (c === '[') return list(']', value);
    if (c === '{') return Object.fromEntries(list('}', () => { const k = peek() === "'" || peek() === '"' ? str() : ident(); if (peek() !== ':') fail('expected ":"'); i++; return [k, value()]; }));
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(src.slice(i));
    if (m) { i += m[0].length; return Number(m[0]); }
    const id = ident();
    if (peek() === '{') return resource(id);
    return id === 'true' ? true : id === 'false' ? false : id === 'null' || id === 'undefined' ? null : id;
  };
  const resource = (type: string): Res => {
    const r = new Res(type);
    list('}', () => {
      const key = ident();
      if (peek() === '{') { r.children.push([null, resource(key)]); return; }
      if (peek() !== ':') fail('expected ":"');
      i++;
      const v = value();
      if (v instanceof Res) r.children.push([key, v]); else r.props[key] = v;
    });
    return r;
  };
  const type = ident();
  if (peek() !== '{') fail('expected "{"');
  const r = resource(type);
  if (peek() !== undefined) fail('unexpected text');
  return r;
}

// ---------- value objects ----------

function indexed(cls: { prototype: object }, keys: string[]) {
  keys.forEach((k, i) => Object.defineProperty(cls.prototype, i, { get(this: V) { return this[k]; }, set(this: V, v: unknown) { this[k] = num(v); } }));
}
class Dimension {
  width: number; height: number;
  constructor(width = -1, height = -1) { this.width = width; this.height = height; }
  get length() { return 2; }
  toString() { return `${this.width},${this.height}`; }
}
indexed(Dimension, ['width', 'height']);
class Point {
  x: number; y: number;
  constructor(x = 0, y = 0) { this.x = x; this.y = y; }
  get length() { return 2; }
  toString() { return `${this.x},${this.y}`; }
}
indexed(Point, ['x', 'y']);
class Bounds {
  x: number; y: number; width: number; height: number;
  constructor(x = 0, y = 0, width = 0, height = 0) { this.x = x; this.y = y; this.width = width; this.height = height; }
  get left() { return this.x; } set left(v: V) { this.x = num(v); }
  get top() { return this.y; } set top(v: V) { this.y = num(v); }
  get right() { return this.x + this.width; } set right(v: V) { this.width = num(v) - this.x; }
  get bottom() { return this.y + this.height; } set bottom(v: V) { this.height = num(v) - this.y; }
  get length() { return 4; }
  toString() { return `${this.left},${this.top},${this.right},${this.bottom}`; }
}
indexed(Bounds, ['left', 'top', 'right', 'bottom']);
class Margins {
  left: number; top: number; right: number; bottom: number;
  constructor(left = 0, top = 0, right = 0, bottom = 0) { this.left = left; this.top = top; this.right = right; this.bottom = bottom; }
  get length() { return 4; }
  toString() { return `${this.left},${this.top},${this.right},${this.bottom}`; }
}
indexed(Margins, ['left', 'top', 'right', 'bottom']);

const toDim = (v: V) => v instanceof Dimension ? v : Array.isArray(v) ? new Dimension(num(v[0], -1), num(v[1], -1))
  : v && typeof v === 'object' ? new Dimension(num(v.width, -1), num(v.height, -1)) : new Dimension();
const toPoint = (v: V) => v instanceof Point ? v : Array.isArray(v) ? new Point(num(v[0]), num(v[1])) : new Point(num(v?.x ?? v?.left), num(v?.y ?? v?.top));
function toBounds(v: V): Bounds | null {
  if (v == null) return null;
  if (v instanceof Bounds) return v;
  if (Array.isArray(v)) { const [l, t, r, b] = [0, 1, 2, 3].map(k => num(v[k])); return new Bounds(l, t, r - l, b - t); }
  if (typeof v !== 'object') return null;
  if ('width' in v || 'height' in v) return new Bounds(num(v.x ?? v.left), num(v.y ?? v.top), num(v.width), num(v.height));
  return new Bounds(num(v.left), num(v.top), num(v.right) - num(v.left), num(v.bottom) - num(v.top));
}
function toMargins(v: V) {
  if (v instanceof Margins) return v;
  if (Array.isArray(v)) return new Margins(...[0, 1, 2, 3].map(k => num(v[k])) as [number, number, number, number]);
  if (v && typeof v === 'object') return new Margins(num(v.left), num(v.top), num(v.right), num(v.bottom));
  const n = num(v);
  return new Margins(n, n, n, n);
}

const FONT_STYLE = Object.freeze({ REGULAR: 0, BOLD: 1, ITALIC: 2, BOLDITALIC: 3 });
class ScriptUIFont {
  readonly name: string; readonly style: number; readonly size: number;
  constructor(name: string, style: number, size: number) { this.name = name; this.style = style; this.size = size; }
  get family() { return this.name; }
  get substitute() { return ''; }
  toString() { return `${this.name}:${this.size}`; }
}
function newFont(name?: unknown, style?: unknown, size?: unknown) {
  const st = typeof style === 'string' ? (FONT_STYLE as Record<string, number>)[style.toUpperCase().replace(/[^A-Z]/g, '')] ?? 0 : num(style);
  return new ScriptUIFont(name == null ? 'dialog' : String((name as ScriptUIFont).name ?? name), st, num(size, 12));
}

const drawing = () => { throw unsupported('ScriptUI graphics drawing (onDraw)'); };
class Graphics {
  _default = newFont();
  font: V = this._default;
  foregroundColor: V = null; backgroundColor: V = null; disabledForegroundColor: V = null; disabledBackgroundColor: V = null;
  PenType = Object.freeze({ SOLID_COLOR: 0, THEME_COLOR: 1 });
  BrushType = Object.freeze({ SOLID_COLOR: 0, THEME_COLOR: 1 });
  newPen(type: unknown, color: unknown, lineWidth?: unknown) { return { penType: type, color, lineWidth: num(lineWidth, 1) }; }
  newBrush(type: unknown, color: unknown) { return { brushType: type, color }; }
  measureString(text: unknown, font?: ScriptUIFont) {
    const f = font ?? this.font, lines = String(text).split('\n');
    return new Dimension(Math.ceil(Math.max(...lines.map(l => l.length)) * f.size * 0.6), Math.ceil(lines.length * f.size * 1.25));
  }
  newPath = drawing; moveTo = drawing; lineTo = drawing; rectPath = drawing; ellipsePath = drawing; closePath = drawing;
  fillPath = drawing; strokePath = drawing; drawString = drawing; drawImage = drawing; drawOSControl = drawing; drawFocusRing = drawing;
}
// A pen or brush with an [r, g, b, a] color in 0..1 as CSS; theme colors keep the app's.
function cssColor(p: V): string | undefined {
  const c = p?.color;
  if (!Array.isArray(c) || c.length < 3) return undefined;
  const [r, g, b] = c.map(x => Math.round(Math.min(1, Math.max(0, num(x))) * 255));
  return `rgba(${r}, ${g}, ${b}, ${Math.min(1, Math.max(0, num(c[3], 1)))})`;
}

class ScriptUIImage {
  readonly _ref: UiImage;
  constructor(ref: UiImage) { this._ref = ref; }
  get name() { return this._ref.name ?? ''; }
  get pathname() { return this._ref.name ?? ''; }
  get format() { return this._ref.data ? this._ref.data.slice(11, this._ref.data.indexOf(';')).toUpperCase() : ''; }
  toString() { return this.name; }
}
const SIGNATURES: [string, string][] = [['\x89PNG', 'image/png'], ['GIF8', 'image/gif'], ['\xFF\xD8\xFF', 'image/jpeg']];
// ExtendScript scripts embed PNG/GIF/JPEG files as binary string literals.
function binaryImage(s: string): string | null {
  const t = SIGNATURES.find(([sig]) => s.startsWith(sig));
  if (!t || /[^\x00-\xff]/.test(s)) return null;
  return `data:${t[1]};base64,${btoa(s)}`;
}

// ---------- elements ----------

const HANDLER: Record<string, string> = { click: 'onClick', change: 'onChange', changing: 'onChanging', dblclick: 'onDoubleClick' };
const LISTENER: Record<string, string> = { click: 'click', change: 'change', changing: 'changing', dblclick: 'doubleclick' };
const CHANGE_FIRST = new Set(['edittext', 'slider', 'scrollbar', 'dropdownlist', 'listbox', 'tabbedpanel']);
const KINDS = new Set(['dialog', 'palette', 'window']);

class UiElement {
  [k: string]: V;
  readonly _ui: UiState; readonly _id: number; readonly type: string; parent: UiContainer | null; properties: Record<string, V>;
  name: string; text = ''; helpTip = ''; enabled = true; visible = true; active = false;
  alignment: V = null; justify = 'left'; characters: V = undefined; indent = 0; shortcutKey = '';
  minvalue = 0; maxvalue = 100; stepdelta = 1; jumpdelta = 20;
  minimumSize = new Dimension(0, 0); maximumSize = new Dimension(10000, 10000);
  graphics = new Graphics();
  _pref = new Dimension(); _size = new Dimension(); _bounds: Bounds | null = null; _value: V = undefined; _image: ScriptUIImage | null = null;
  _listeners: Record<string, ((ev: V) => void)[]> = {};
  constructor(ui: UiState, type: string, parent: UiContainer | null, props?: V) {
    this._ui = ui; this._id = ++ui.next; this.type = type; this.parent = parent;
    this.properties = props && typeof props === 'object' ? { ...props } : {};
    this.name = this.properties.name == null ? '' : String(this.properties.name);
  }
  get window(): UiElement { let e: UiElement = this; while (e.parent) e = e.parent; return e; }
  get preferredSize() { return this._pref; } set preferredSize(v: V) { this._pref = toDim(v); }
  get size() { return this._size; } set size(v: V) { this._size = toDim(v); }
  get bounds() { return this._bounds ?? new Bounds(0, 0, Math.max(0, this._size.width), Math.max(0, this._size.height)); }
  set bounds(v: V) { this._bounds = toBounds(v); }
  get image() { return this._image; } set image(v: V) { this._image = this._ui.toImage(v); }
  get icon() { return this._image; } set icon(v: V) { this._image = this._ui.toImage(v); }
  get value() { return this._value; }
  set value(v: V) {
    switch (this.type) {
      case 'checkbox': case 'iconbutton': this._value = !!v; break;
      case 'radiobutton':
        this._value = !!v;
        if (this._value) for (const s of this.parent?.children ?? []) if (s !== this && s.type === 'radiobutton') s._value = false;
        break;
      case 'slider': case 'scrollbar': case 'progressbar': this._value = Math.min(num(this.maxvalue, 100), Math.max(num(this.minvalue), num(v))); break;
      default: this._value = v;
    }
  }
  // A value from the page: no event.
  _set(v: unknown) { if (this.type === 'edittext') this.text = String(v ?? ''); else this.value = v; }
  show() { this.visible = true; }
  hide() { this.visible = false; }
  addEventListener(type: unknown, fn: unknown) { if (typeof fn === 'function') (this._listeners[String(type).toLowerCase()] ??= []).push(fn as (ev: V) => void); }
  removeEventListener(type: unknown, fn: unknown) { const l = this._listeners[String(type).toLowerCase()]; if (l?.includes(fn as never)) l.splice(l.indexOf(fn as never), 1); }
  _has(kind: string) { return typeof this[HANDLER[kind]] === 'function' || !!this._listeners[LISTENER[kind]]?.length; }
  _fire(kind: string) {
    const ev = { type: LISTENER[kind], target: this, ...this._ui.keys };
    const h = this[HANDLER[kind]];
    const r = typeof h === 'function' ? h.call(this, ev) : undefined;
    for (const f of [...this._listeners[LISTENER[kind]] ?? []]) f.call(this, ev);
    return r;
  }
  // Simulates an event as ScriptUI does: a click toggles a checkbox and selects a radio button.
  notify(event?: unknown) {
    const k = String(event ?? (CHANGE_FIRST.has(this.type) ? 'onChange' : 'onClick')).replace(/^on/i, '').toLowerCase();
    const kind = k === 'doubleclick' ? 'dblclick' : k;
    if (kind === 'click') {
      if (this.type === 'checkbox' || (this.type === 'iconbutton' && this.properties.toggle)) this.value = !this.value;
      else if (this.type === 'radiobutton') this.value = true;
      this._ui.click(this);
    } else if (HANDLER[kind]) this._fire(kind);
  }
  _live() { for (let e: UiElement | null = this; e; e = e.parent) if (!e.enabled || e.visible === false) return false; return true; }
  _find(id: number): UiElement | null { return this._id === id ? this : null; }
  _snap(): UiNode {
    const n: UiNode = {
      id: this._id, type: this.type, name: String(this.name ?? ''), text: String(this.text ?? ''), enabled: !!this.enabled, visible: this.visible !== false,
      helpTip: String(this.helpTip ?? ''), on: ['changing', 'dblclick'].filter(k => this._has(k)),
    };
    if (this.alignment != null) n.alignment = Array.isArray(this.alignment) ? this.alignment.map(a => (a == null ? null : String(a))) : String(this.alignment);
    const w = this._size.width > 0 ? this._size.width : this._pref.width, h = this._size.height > 0 ? this._size.height : this._pref.height;
    if (w > 0 || h > 0) n.size = [Math.max(0, w), Math.max(0, h)];
    if (this._bounds) n.bounds = [this._bounds.x, this._bounds.y, this._bounds.width, this._bounds.height];
    if (num(this.characters) > 0) n.characters = num(this.characters);
    if (this.justify && this.justify !== 'left') n.justify = String(this.justify);
    if (this.active) n.active = true;
    const g = this.graphics as Graphics | undefined;
    if (g?.font && g.font !== g._default) n.font = { family: String(g.font.name ?? 'dialog'), size: num(g.font.size, 12), bold: g.font.style === 1 || g.font.style === 3, italic: g.font.style === 2 || g.font.style === 3 };
    const color = cssColor(g?.foregroundColor), background = cssColor(g?.backgroundColor);
    if (color) n.color = color;
    if (background) n.background = background;
    if (this._image) n.image = this._image._ref;
    const p = this.properties;
    switch (this.type) {
      case 'edittext':
        n.value = String(this.text ?? '');
        n.multiline = !!p.multiline; n.readonly = !!(p.readonly ?? p.readOnly); n.noecho = !!p.noecho;
        break;
      case 'statictext': n.multiline = !!p.multiline; break;
      case 'checkbox': case 'radiobutton': n.value = !!this._value; break;
      case 'iconbutton': n.toggle = !!p.toggle; n.value = !!this._value; break;
      case 'slider': case 'scrollbar': case 'progressbar': n.value = num(this._value, num(this.minvalue)); n.min = num(this.minvalue); n.max = num(this.maxvalue, 100); break;
      default: break;
    }
    return n;
  }
  toString() { return `[object ${this.type}]`; }
}

class UiListItem {
  [k: string]: V;
  checked = false; expanded = false; subItems: { text: string; image: V }[] = []; _image: ScriptUIImage | null = null;
  readonly _list: UiList; readonly type: string; text: string;
  constructor(list: UiList, type: string, text: string) {
    this._list = list; this.type = type; this.text = text;
    const cols = num(list.properties.numberOfColumns, 1);
    for (let i = 1; i < cols; i++) this.subItems.push({ text: '', image: null });
  }
  get parent() { return this._list; }
  get index() { return this._list.items.indexOf(this); }
  get selected() { return this._list._sel.includes(this); }
  set selected(v: V) {
    if (!!v === this.selected) return;
    const l = this._list;
    l.selection = v ? (l._multi ? [...l._sel, this] : this) : l._sel.filter(x => x !== this);
  }
  get image() { return this._image; } set image(v: V) { this._image = this._list._ui.toImage(v); }
  toString() { return this.text; }
}

class UiList extends UiElement {
  items: UiListItem[] = []; _sel: UiListItem[] = []; title = '';
  get _multi() { return this.type === 'listbox' && !!this.properties.multiselect; }
  get selection(): V {
    const s = [...this._sel].sort((a, b) => a.index - b.index);
    return this._multi ? (s.length ? s : null) : s[0] ?? null;
  }
  // Setting the selection in code calls onChange, as in ScriptUI.
  set selection(v: V) {
    const next = this._resolve(v);
    if (next.length === this._sel.length && next.every(x => this._sel.includes(x))) return;
    this._sel = next;
    this._fire('change');
  }
  _resolve(v: V): UiListItem[] {
    const one = (x: V) => typeof x === 'number' ? this.items[x] : x instanceof UiListItem && x._list === this ? x : typeof x === 'string' ? this.find(x) : null;
    const got = (v == null ? [] : Array.isArray(v) ? v : [v]).map(one).filter((x): x is UiListItem => !!x && x.type === 'item');
    return this._multi ? [...new Set(got)] : got.slice(0, 1);
  }
  _set(v: unknown) { this._sel = this._resolve(v); }
  add(type: unknown, text?: unknown, index?: unknown) {
    const t = String(type).toLowerCase();
    if (t !== 'item' && t !== 'separator') throw unsupported(`ScriptUI list element "${String(type)}"`);
    const s = text == null ? '' : String(text);
    const it = new UiListItem(this, t === 'item' && s === '-' && this.type === 'dropdownlist' ? 'separator' : t, s);
    const at = index == null ? this.items.length : Math.max(0, Math.min(this.items.length, num(index)));
    this.items.splice(at, 0, it);
    return it;
  }
  remove(what: V) {
    const it = typeof what === 'number' ? this.items[what] : typeof what === 'string' ? this.find(what) : what;
    const i = this.items.indexOf(it);
    if (i < 0) return;
    this.items.splice(i, 1);
    this._sel = this._sel.filter(x => x !== it);
  }
  removeAll() { this.items = []; this._sel = []; }
  find(text: unknown) { return this.items.find(i => i.text === String(text)) ?? null; }
  revealItem() { return undefined; }
  _snap() {
    const n = super._snap();
    n.text = String(this.title ?? '');
    n.items = this.items.map(it => {
      const o: UiItem = { text: it.text };
      if (it.type === 'separator') o.sep = true;
      if (it.checked) o.checked = true;
      if (it.subItems.length) o.sub = it.subItems.map(s => String(s?.text ?? ''));
      if (it._image) o.image = it._image._ref;
      return o;
    });
    const idx = this._sel.map(x => x.index).sort((a, b) => a - b);
    n.value = this._multi ? (idx.length ? idx : null) : idx[0] ?? null;
    if (this.type === 'listbox') {
      n.multiselect = this._multi;
      if (this.properties.showHeaders && Array.isArray(this.properties.columnTitles)) n.columns = this.properties.columnTitles.map(String);
    }
    return n;
  }
}

const CONTROLS: Record<string, typeof UiElement> = {
  statictext: UiElement, edittext: UiElement, button: UiElement, checkbox: UiElement, radiobutton: UiElement, slider: UiElement,
  scrollbar: UiElement, progressbar: UiElement, image: UiElement, iconbutton: UiElement, dropdownlist: UiList, listbox: UiList,
};
const rank = (k: string) => ({ minvalue: 0, maxvalue: 1, items: 2, selection: 4 } as Record<string, number>)[k] ?? 3;

function applyResource(el: UiElement, r: Res) {
  for (const k of Object.keys(r.props).filter(k => k !== 'properties').sort((a, b) => rank(a) - rank(b))) {
    const v = r.props[k];
    if (k === 'items' && el instanceof UiList && Array.isArray(v)) v.forEach(x => el.add('item', x));
    else el[k] = v;
  }
  for (const [name, child] of r.children) {
    const c = (el as UiContainer)._addResource(child);
    if (name) { if (!c.name) c.name = name; if (!(name in el)) el[name] = c; }
  }
}

class UiContainer extends UiElement {
  children: UiElement[] = []; orientation: string; alignChildren: V = 'center'; spacing = 10; _margins: Margins;
  // The page lays windows out with CSS; layout() and resize() have nothing to do.
  layout = { layout: () => undefined, resize: () => undefined };
  constructor(ui: UiState, type: string, parent: UiContainer | null, props?: V) {
    super(ui, type, parent, props);
    this.orientation = type === 'group' ? 'row' : type === 'tabbedpanel' ? 'stack' : 'column';
    this._margins = toMargins(type === 'group' || type === 'tabbedpanel' ? 0 : KINDS.has(type) ? 15 : 10);
  }
  get margins() { return this._margins; } set margins(v: V) { this._margins = toMargins(v); }
  _insert(type: string, props?: V): V {
    const t = type.toLowerCase();
    const C = t === 'tabbedpanel' ? UiTabbed : t === 'group' || t === 'panel' || t === 'tab' ? UiContainer : CONTROLS[t];
    if (!C) throw unsupported(`ScriptUI element "${type}"`);
    const el = new C(this._ui, t, this, props);
    if (el instanceof UiList && Array.isArray(el.properties.items)) el.properties.items.forEach((x: unknown) => el.add('item', x));
    this.children.push(el);
    return el;
  }
  _addResource(r: Res) { const el = this._insert(r.type, r.props.properties); applyResource(el, r); return el; }
  // add(type, bounds?, text | items | value | image?, ...): the arguments of each element type in ScriptUI.
  add(type: unknown, a?: V, b?: V, c?: V, d?: V, e?: V) {
    if (typeof type === 'string' && type.includes('{')) return this._addResource(parseResource(type));
    const t = String(type).toLowerCase();
    let el: V;
    switch (t) {
      case 'group': el = this._insert(t, b); break;
      case 'panel': case 'tab': case 'tabbedpanel': case 'statictext': case 'edittext': case 'button': case 'checkbox': case 'radiobutton':
        el = this._insert(t, c);
        if (b != null) el.text = String(b);
        break;
      case 'dropdownlist': case 'listbox':
        el = this._insert(t, c);
        if (Array.isArray(b)) b.forEach(x => el.add('item', x));
        break;
      case 'slider': case 'scrollbar':
        el = this._insert(t, e);
        el.minvalue = num(c); el.maxvalue = num(d, 100); el.value = b == null ? el.minvalue : b;
        break;
      case 'progressbar':
        el = this._insert(t, d);
        el.maxvalue = num(c, 100); el.value = num(b);
        break;
      case 'image': case 'iconbutton':
        el = this._insert(t, c);
        if (b != null) el.image = b;
        break;
      default: throw unsupported(`ScriptUI element "${String(type)}"`);
    }
    if (a != null) el.bounds = a;
    return el;
  }
  remove(what: V) {
    const i = typeof what === 'number' ? what : typeof what === 'string' ? this.children.findIndex(c => c.name === what) : this.children.indexOf(what);
    if (i < 0 || i >= this.children.length) return;
    const [c] = this.children.splice(i, 1);
    c.parent = null;
    if (c.name && this[c.name] === c) delete this[c.name];
  }
  findElement(name: unknown): UiElement | null {
    for (const c of this.children) {
      if (c.name === String(name)) return c;
      const r = c instanceof UiContainer ? c.findElement(name) : null;
      if (r) return r;
    }
    return null;
  }
  _find(id: number): UiElement | null {
    if (this._id === id) return this;
    for (const c of this.children) { const r = c._find(id); if (r) return r; }
    return null;
  }
  _snap() {
    const n = super._snap();
    n.orientation = String(this.orientation ?? 'column').toLowerCase();
    n.alignChildren = Array.isArray(this.alignChildren) ? this.alignChildren.map(a => (a == null ? null : String(a))) : this.alignChildren == null ? null : String(this.alignChildren);
    n.spacing = num(this.spacing, 10);
    n.margins = [this._margins.left, this._margins.top, this._margins.right, this._margins.bottom].map(x => num(x));
    n.children = this.children.map(c => c._snap());
    return n;
  }
}

class UiTabbed extends UiContainer {
  _tab: UiElement | null = null;
  get selection() { return this._tab && this.children.includes(this._tab) ? this._tab : this.children.find(c => c.type === 'tab') ?? null; }
  set selection(v: V) {
    const t = typeof v === 'number' ? this.children[v] : v;
    const next = t && this.children.includes(t) ? t : null;
    if (next === this.selection) return;
    this._tab = next;
    this._fire('change');
  }
  _set(v: unknown) { this._tab = this.children[num(v)] ?? null; }
  _snap() { const n = super._snap(); n.value = Math.max(0, this.children.indexOf(this.selection!)); return n; }
}

class UiWindowBase extends UiContainer {
  kind: 'dialog' | 'palette' | 'window';
  defaultElement: V = null; cancelElement: V = null; opacity = 1;
  _open = false; _result: V = undefined; _loc: Point | null = null;
  constructor(ui: UiState, type: unknown, title?: unknown, bounds?: unknown, props?: unknown) {
    const res = typeof type === 'string' && type.includes('{') ? parseResource(type) : null;
    const kind = String(res ? res.type : type).toLowerCase();
    if (!KINDS.has(kind)) throw new Error(`Window type "${String(res ? res.type : type)}": use dialog, palette or window.`);
    super(ui, kind, null, res ? res.props.properties : props);
    this.kind = kind as UiWindowBase['kind'];
    this.visible = false;
    if (res) applyResource(this, res);
    else {
      this.text = title == null ? '' : String(title);
      if (bounds != null) this.bounds = bounds;
    }
  }
  get location() { return this._loc ?? new Point(this._bounds?.x ?? 0, this._bounds?.y ?? 0); }
  set location(v: V) { this._loc = toPoint(v); }
  get frameLocation() { return this.location; } set frameLocation(v: V) { this.location = v; }
  get title() { return this.text; } set title(v: V) { this.text = String(v); }
  // A dialog blocks until it closes and returns the close value; a palette or window returns at once.
  show() {
    const ui = this._ui;
    if (this._open) return undefined;
    this.visible = true;
    if (typeof this.onShow === 'function') this.onShow.call(this);
    this._open = true; this._result = undefined;
    ui.open.push(this);
    if (this.kind !== 'dialog') { ui.flush(); return undefined; }
    try {
      while (this._open) for (const ev of ui.queue.length ? ui.queue.splice(0) : ui.sync(true)) ui.dispatch(ev);
    } finally {
      this._drop();
      ui.flush();
    }
    return this._result;
  }
  // close() without a value makes show() return 2, as Cancel and the close box do.
  close(result?: unknown) {
    if (!this._open) return;
    if (typeof this.onClose === 'function' && this.onClose.call(this) === false) return;
    this._result = result === undefined ? 2 : num(result);
    this._drop();
    this.visible = false;
    if (this.kind !== 'dialog') this._ui.flush();
  }
  hide() { if (this._open) this.close(0); else this.visible = false; }
  center() { return undefined; }
  // Sends the window's changes and runs the handlers of the events since the last update.
  update() {
    const ui = this._ui;
    if (!ui.open.length && ui.lastSent === '[]') return;
    ui.queue.push(...ui.sync(false));
    for (const ev of ui.queue.splice(0)) ui.dispatch(ev);
  }
  _drop() {
    this._open = false;
    const i = this._ui.open.indexOf(this);
    if (i >= 0) this._ui.open.splice(i, 1);
  }
  _button(key: string): UiElement | null {
    const all: UiElement[] = [];
    const walk = (e: UiElement) => { if (e.type === 'button') all.push(e); (e as UiContainer).children?.forEach(walk); };
    walk(this);
    return all.find(b => String(b.name).toLowerCase() === key) ?? all.find(b => String(b.text).replace(/&/g, '').trim().toLowerCase() === key) ?? null;
  }
  _default(): UiElement | null { return this.defaultElement instanceof UiElement ? this.defaultElement : this._button('ok'); }
  _cancel(): UiElement | null { return this.cancelElement instanceof UiElement ? this.cancelElement : this._button('cancel'); }
  _applyState(state: Record<string, unknown>) {
    for (const [id, v] of Object.entries(state)) {
      const el = this._find(Number(id));
      if (el && EDITABLE.has(el.type)) el._set(v);
    }
  }
  _snap(): UiWindow {
    const n = super._snap();
    return { ...n, kind: this.kind, defaultId: this._default()?._id ?? null, cancelId: this._cancel()?._id ?? null, location: this._loc ? [this._loc.x, this._loc.y] : null };
  }
}

const KEY_NAMES = ['shiftKey', 'ctrlKey', 'altKey', 'metaKey'] as const;

class UiState {
  next = 0; open: UiWindowBase[] = []; queue: UiEvent[] = []; lastSent = '[]';
  keys: Record<string, V> = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, capsLock: false, numLock: false, keyName: '' };
  readonly raw: ScriptHost; readonly image: (src: unknown) => UiImage | null;
  constructor(raw: ScriptHost, image: (src: unknown) => UiImage | null) { this.raw = raw; this.image = image; }
  toImage(v: V): ScriptUIImage | null {
    if (v == null || v === '') return null;
    if (v instanceof ScriptUIImage) return v;
    const data = typeof v === 'string' ? binaryImage(v) : null;
    if (data) return new ScriptUIImage({ data });
    return new ScriptUIImage(this.image(v) ?? { name: typeof v === 'string' ? v.replace(/^.*[\\/]/, '') : String(v?.name ?? v) });
  }
  send(windows: UiWindow[], json: string, wait: boolean): UiEvent[] {
    this.lastSent = json;
    const r = this.raw.request('ui', null, [{ windows, wait } satisfies UiRequest]) as UiAnswer | null;
    return Array.isArray(r?.events) ? r.events : [];
  }
  sync(wait: boolean) { const w = this.open.map(x => x._snap()); return this.send(w, JSON.stringify(w), wait); }
  // Sends the open windows when they changed since the last request; their events wait for update() or show().
  flush() {
    if (!this.open.length && this.lastSent === '[]') return;
    const w = this.open.map(x => x._snap()), json = JSON.stringify(w);
    if (json !== this.lastSent) this.queue.push(...this.send(w, json, false));
  }
  dispatch(e: UiEvent) {
    const w = this.open.find(x => x._id === e.win);
    if (!w) return;
    if (e.state && typeof e.state === 'object') w._applyState(e.state);
    for (const k of KEY_NAMES) this.keys[k] = !!e.keys?.[k];
    if (e.type === 'close') { w.close(2); return; }
    if (e.type === 'escape') { const c = w._cancel(); if (c?._live()) this.click(c); else w.close(2); return; }
    if (e.type === 'enter') { const d = w._default(); if (d?._live()) this.click(d); return; }
    const el = w._find(Number(e.id));
    if (!el || !el._live()) return;
    if (e.type === 'click') this.click(el);
    else if (HANDLER[e.type]) el._fire(e.type);
  }
  // A button without onClick closes a dialog when it is the default (1) or cancel (2) element.
  click(el: UiElement) {
    const w = el.window;
    if (el.type === 'button' && !el._has('click') && w instanceof UiWindowBase && w.kind === 'dialog') {
      if (el === w._default()) w.close(1);
      else if (el === w._cancel()) w.close(2);
      return;
    }
    el._fire('click');
  }
  end() {
    for (const w of this.open.splice(0)) { w._open = false; w.visible = false; }
    this.flush();
  }
}

// The ScriptUI globals of one script run. `host` is the script's host: it sends window changes before each request.
// `image` maps a File or path to a picked file's token (null: not picked).
export function createScriptUi(raw: ScriptHost, image: (src: unknown) => UiImage | null = () => null) {
  const ui = new UiState(raw, image);
  const host: ScriptHost = { request(kind, op, args) { ui.flush(); return raw.request(kind, op, args); } };
  class Window extends UiWindowBase {
    constructor(type: unknown, title?: unknown, bounds?: unknown, props?: unknown) { super(ui, type, title, bounds, props); }
    static alert(message: unknown) { host.request('alert', null, [String(message)]); }
    static confirm(message: unknown) { return !!host.request('confirm', null, [String(message)]); }
    static prompt(message: unknown, preset?: unknown) { return host.request('prompt', null, [String(message), preset == null ? '' : String(preset)]) as string | null; }
    static find(type: unknown, title: unknown) { return ui.open.find(w => w.kind === String(type).toLowerCase() && w.text === String(title)) ?? null; }
  }
  const ScriptUI = Object.freeze({
    version: '6.2.2', coreVersion: '6.2.2', frameworkName: 'photobaer', compatibility: Object.freeze({}),
    environment: Object.freeze({ keyboardState: ui.keys }),
    FontStyle: FONT_STYLE,
    applicationFonts: Object.freeze({ dialog: newFont('dialog'), palette: newFont('palette') }),
    newFont,
    newImage: (normal: unknown) => ui.toImage(normal),
    getResourceText: (s: unknown) => String(s),
  });
  return { Window, ScriptUI, host, end: () => ui.end() };
}
