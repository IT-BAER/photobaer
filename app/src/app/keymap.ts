// Edit > Keyboard Shortcuts and Menus: named key sets over the default menu and tool keys, and the menu
// visibility and colours. Pure model plus a small store; the dispatcher only acts on keys that differ from the defaults.
import { SLOTS } from '../shell/tools.ts';
import { itemId, type Item } from './helpers.ts';

type Menus = Record<string, Item[]>;
/** Command id (`Menu>Id>Id`, or `tool:<id>`) to its keys; a set keeps only the commands that differ from the defaults. */
export type Bindings = Record<string, string[]>;
export interface KeySet { name: string; keys: Bindings }
export const MENU_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'violet', 'gray'] as const;
export type MenuColor = typeof MENU_COLORS[number];
export interface MenuCustom { hidden: string[]; colors: Record<string, MenuColor> }
/** `active` '' is the built-in defaults. */
export interface KeyboardState { active: string; sets: KeySet[]; menus: MenuCustom }
export interface KeyStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }
export type Refusal = 'reserved' | 'modifier' | 'fixed' | 'tool';

export const MAX_SET_NAME = 64;
const MAX_KEYS = 8;
const STORAGE_KEY = 'photobaer.keyboard';
const VERSION = 1;
export const emptyKeyboard = (): KeyboardState => ({ active: '', sets: [], menus: { hidden: [], colors: {} } });

// ---------------------------------------------------------------- chords

const MODS: Record<string, 'Alt' | 'Shift' | 'Ctrl'> = {
  alt: 'Alt', option: 'Alt', opt: 'Alt', shift: 'Shift', ctrl: 'Ctrl', control: 'Ctrl', cmd: 'Ctrl', command: 'Ctrl', meta: 'Ctrl',
};
const NAMED: Record<string, string> = {
  esc: 'Esc', escape: 'Esc', delete: 'Delete', del: 'Delete', backspace: 'Backspace', enter: 'Enter', return: 'Enter', tab: 'Tab',
  space: 'Space', ' ': 'Space', up: 'Up', arrowup: 'Up', down: 'Down', arrowdown: 'Down', left: 'Left', arrowleft: 'Left',
  right: 'Right', arrowright: 'Right', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert', '=': '+',
};
const CODE_KEYS: Record<string, string> = {
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', BracketLeft: '[', BracketRight: ']',
  Minus: '-', Equal: '+', Backquote: '`', NumpadAdd: '+', NumpadSubtract: '-', Space: 'Space',
};

function keyName(k: string): string | null {
  if (/^f([1-9]|1[0-2])$/i.test(k)) return k.toUpperCase();
  const named = NAMED[k.toLowerCase()];
  if (named) return named;
  return k.length === 1 && k !== '+' ? k.toUpperCase() : k === '+' ? '+' : null;
}

/** One spelling per chord: `Alt+Shift+Ctrl+Key` (Cmd and Meta count as Ctrl); null if it has no key or an unknown part. */
export function normalizeChord(s: string): string | null {
  const text = s.trim();
  if (!text) return null;
  const plusKey = text === '+' || text.endsWith('++');
  const parts = (plusKey ? text.slice(0, -1) : text).split('+');
  const raw = plusKey ? '+' : parts.pop()!;
  const mods = new Set<string>();
  for (const p of plusKey ? parts.filter(Boolean) : parts) {
    const m = MODS[p.trim().toLowerCase()];
    if (!m) return null;
    mods.add(m);
  }
  const key = keyName(raw.trim() || raw);
  if (!key) return null;
  return [...(['Alt', 'Shift', 'Ctrl'] as const).filter(m => mods.has(m)), key].join('+');
}

type KeyEventLike = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>;
/** The chord of a key press (letters by the layout's key, punctuation by position); null for a lone modifier. */
export function chordOfEvent(e: KeyEventLike): string | null {
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'OS'].includes(e.key)) return null;
  let key: string | null;
  if (/^[a-z]$/i.test(e.key)) key = e.key.toUpperCase();
  else if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^(Digit|Numpad)[0-9]$/.test(e.code)) key = e.code.slice(-1);
  else key = CODE_KEYS[e.code] ?? keyName(e.key);
  if (!key) return null;
  return [e.altKey && 'Alt', e.shiftKey && 'Shift', (e.ctrlKey || e.metaKey) && 'Ctrl', key].filter(Boolean).join('+');
}

// Taken by the system or the browser before the page sees them.
const RESERVED = new Set([
  'Alt+Tab', 'Alt+Shift+Tab', 'Alt+F4', 'Alt+Esc', 'Alt+Space', 'Alt+Ctrl+Delete', 'Ctrl+Esc', 'Shift+Ctrl+Esc',
  'Ctrl+N', 'Shift+Ctrl+N', 'Ctrl+T', 'Shift+Ctrl+T', 'Ctrl+W', 'Shift+Ctrl+W', 'Shift+Ctrl+Q',
]);
// Keys photobaer uses outside the menus (layer stepping, channels, held zoom, Arrange, nudging).
export const FIXED_KEYS = new Set([
  'Alt+]', 'Alt+[', 'Alt+.', 'Alt+,', 'Alt+Shift+]', 'Alt+Shift+[', 'Alt+Shift+.', 'Alt+Shift+,',
  'Ctrl+Space', 'Alt+Ctrl+Space', 'Ctrl+2', 'Ctrl+3', 'Ctrl+4', 'Ctrl+5', 'Ctrl+]', 'Ctrl+[', 'Shift+Ctrl+]', 'Shift+Ctrl+[',
  'Alt+Delete', 'Ctrl+Delete', 'Alt+Up', 'Alt+Down', 'Alt+Left', 'Alt+Right', 'Alt+Shift+Up', 'Alt+Shift+Down', 'Alt+Shift+Left', 'Alt+Shift+Right',
]);
// Single keys with their own function (Default Colors, Screen Mode, Quick Mask, Switch Colors).
const FIXED_LETTERS = new Set(['D', 'F', 'Q', 'X']);

export const isTool = (cmd: string) => cmd.startsWith('tool:');

/** Why a key cannot go to the command, or null. Menu keys need Ctrl or Alt, or a function key; tool keys are one letter. */
export function keyRefusal(cmd: string, chord: string): Refusal | null {
  if (isTool(cmd)) {
    if (!/^[A-Z]$/.test(chord)) return 'tool';
    return FIXED_LETTERS.has(chord) ? 'fixed' : null;
  }
  if (RESERVED.has(chord)) return 'reserved';
  const key = chord.split('+').at(-1)!;
  const parts = chord.split('+').slice(0, -1);
  if (!/^F\d+$/.test(key) && !parts.includes('Ctrl') && !parts.includes('Alt')) return 'modifier';
  return FIXED_KEYS.has(chord) ? 'fixed' : null;
}

// ---------------------------------------------------------------- commands

// Items whose id follows their state (Show/Hide, Undo <step>) bind under one id.
const SAME: Record<string, string> = {
  'Hide Layers': 'Show Layers', 'Hide selection edges': 'Show selection edges', 'Hide Rulers': 'Show Rulers', 'Hide Guides': 'Show Guides',
  'Unlock Guides': 'Lock Guides', 'Hide Grid': 'Show Grid', 'Release Clipping Mask': 'Create Clipping Mask', 'Merge Layers': 'Merge Down',
  'Merge Group': 'Merge Down', 'Stop Script': 'Browse…',
};
export function canonicalId(id: string): string {
  const s = id.replace(/^✓ /, '');
  const m = /^(Undo|Redo|Quick Export as) /.exec(s);
  return m ? m[1] : SAME[s] ?? s;
}

export interface MenuEntry { id: string; path: string[]; labels: string[]; keys?: string; sub: boolean; depth: number }

/** Every menu item with an English id, parents before their children; items without one (files, documents) are data, not commands. */
export function menuEntries(menus: Menus): MenuEntry[] {
  const out: MenuEntry[] = [];
  const seen = new Set<string>();
  const walk = (items: Item[], path: string[], labels: string[]) => {
    for (const i of items) {
      if (i.id === undefined || !i.label) continue;
      const p = [...path, canonicalId(itemId(i))], l = [...labels, i.label.replace(/^✓ /, '')];
      const id = p.join('>');
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, path: p, labels: l, keys: i.keys && i.keys !== '›' ? i.keys : undefined, sub: !!i.sub, depth: p.length - 2 });
      }
      if (i.sub) walk(i.sub, p, l);
    }
  };
  for (const [name, items] of Object.entries(menus)) walk(items, [name], [name]);
  return out;
}

export function toolDefaults(): Bindings {
  return Object.fromEntries(SLOTS.flatMap(s => s.tools.map(id => [`tool:${id}`, s.key ? [s.key.toUpperCase()] : []])));
}

const DEFAULTS = new WeakMap<Menus, Bindings>();
const RAW = new WeakMap<Menus, Menus>();
/** The default keys of the menus (the raw ones behind `withKeymap`) and the tools. */
export function defaultBindings(menus: Menus): Bindings {
  const known = DEFAULTS.get(menus);
  if (known) return known;
  const out: Bindings = toolDefaults();
  for (const e of menuEntries(menus)) {
    const k = e.keys && normalizeChord(e.keys);
    if (k) out[e.id] = [k];
  }
  DEFAULTS.set(menus, out);
  return out;
}

const same = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((x, i) => x === b[i]);
const keysOf = (keys: Bindings, defaults: Bindings, cmd: string) => keys[cmd] ?? defaults[cmd] ?? [];

/** Bindings in force: the defaults with the set's commands replaced. */
export function effective(set: KeySet | null, defaults: Bindings): Bindings {
  return set ? { ...defaults, ...set.keys } : defaults;
}

function compact(keys: Bindings, defaults: Bindings): Bindings {
  return Object.fromEntries(Object.entries(keys).filter(([cmd, k]) => !same(k, defaults[cmd])));
}

/** The menu command other than `cmd` that holds `chord`; tools sharing a letter form a group, not a conflict. */
export function keyConflict(set: KeySet, defaults: Bindings, cmd: string, chord: string): string | null {
  if (isTool(cmd)) return null;
  const eff = effective(set, defaults);
  return Object.keys(eff).find(c => c !== cmd && !isTool(c) && eff[c].includes(chord)) ?? null;
}

function without(keys: Bindings, defaults: Bindings, chord: string, keep: string): Bindings {
  const out = { ...keys };
  const eff = { ...defaults, ...keys };
  for (const c of Object.keys(eff)) if (c !== keep && !isTool(c) && eff[c].includes(chord)) out[c] = eff[c].filter(k => k !== chord);
  return out;
}

/** Gives `cmd` the key (in place of `replace`, else added), taking it from a command that holds it. */
export function assignKey(set: KeySet, defaults: Bindings, cmd: string, chord: string, replace?: string): { set: KeySet } | { refused: Refusal } {
  const refused = keyRefusal(cmd, chord);
  if (refused) return { refused };
  const keys = isTool(cmd) ? { ...set.keys } : without(set.keys, defaults, chord, cmd);
  const cur = keysOf(keys, defaults, cmd).filter(k => k !== chord);
  const at = replace ? cur.indexOf(replace) : -1;
  if (isTool(cmd)) keys[cmd] = [chord];
  else if (at >= 0) keys[cmd] = cur.map((k, i) => (i === at ? chord : k));
  else keys[cmd] = [...cur, chord].slice(0, MAX_KEYS);
  return { set: { ...set, keys: compact(keys, defaults) } };
}

export function removeKey(set: KeySet, defaults: Bindings, cmd: string, chord: string): KeySet {
  const keys = { ...set.keys, [cmd]: keysOf(set.keys, defaults, cmd).filter(k => k !== chord) };
  return { ...set, keys: compact(keys, defaults) };
}

/** The command's default keys, taken back from any command that holds them now. */
export function resetToDefault(set: KeySet, defaults: Bindings, cmd: string): KeySet {
  let keys: Bindings = { ...set.keys };
  delete keys[cmd];
  if (!isTool(cmd)) for (const k of defaults[cmd] ?? []) keys = without(keys, defaults, k, cmd);
  return { ...set, keys: compact(keys, defaults) };
}

export const activeSet = (state: KeyboardState) => state.sets.find(s => s.name === state.active) ?? null;

/** The menu item of a command id in the live menus. */
export function commandItem(menus: Menus, cmd: string): Item | undefined {
  const [menu, ...ids] = cmd.split('>');
  let items: Item[] | undefined = menus[menu], it: Item | undefined;
  for (const id of ids) { it = items?.find(i => i.id !== undefined && canonicalId(itemId(i)) === id); items = it?.sub; }
  return it;
}

/** The menus with the active set's keys shown; the same object when no set is active. */
export function withKeymap(menus: Menus, state: KeyboardState): Menus {
  const set = activeSet(state);
  if (!set || !Object.keys(set.keys).some(k => !isTool(k))) return menus;
  const defaults = defaultBindings(menus);
  const walk = (items: Item[], path: string): Item[] => items.map(i => {
    if (i.id === undefined) return i;
    const id = `${path}>${canonicalId(itemId(i))}`;
    const keys = Object.hasOwn(set.keys, id) ? { keys: set.keys[id][0] } : {};
    return i.sub ? { ...i, ...keys, sub: walk(i.sub, id) } : { ...i, ...keys };
  });
  const out = Object.fromEntries(Object.entries(menus).map(([name, items]) => [name, walk(items, name)]));
  DEFAULTS.set(out, defaults);
  RAW.set(out, menus);
  return out;
}

/** The menus `withKeymap` started from (the default keys). */
export const rawMenus = (menus: Menus): Menus => RAW.get(menus) ?? menus;

/**
 * The dispatcher's answer for a chord: a command id to run, null to swallow a default key the set took away, or
 * undefined to leave the key to the built-in handling (defaults unchanged).
 */
export function overrideFor(state: KeyboardState, defaults: Bindings, chord: string): string | null | undefined {
  const set = activeSet(state);
  if (!set) return undefined;
  const eff = effective(set, defaults);
  const owner = Object.keys(set.keys).find(c => !isTool(c) && eff[c].includes(chord));
  if (owner) return defaults[owner]?.includes(chord) ? undefined : owner;
  return Object.keys(defaults).some(c => !isTool(c) && defaults[c].includes(chord) && !eff[c].includes(chord)) ? null : undefined;
}

export const hasToolKeys = (state: KeyboardState) => Object.keys(activeSet(state)?.keys ?? {}).some(isTool);

export function effectiveToolKey(state: KeyboardState, tool: string): string {
  return (activeSet(state)?.keys[`tool:${tool}`] ?? toolDefaults()[`tool:${tool}`] ?? [])[0] ?? '';
}

/** The tool a letter picks: the active tool if it is in the letter's group, else the first; Shift steps through the group. */
export function toolForKey(state: KeyboardState, letter: string, shift: boolean, active: string): string | null {
  const key = letter.toUpperCase();
  const group = SLOTS.flatMap(s => s.tools).filter(id => effectiveToolKey(state, id) === key);
  if (!group.length) return null;
  const at = group.indexOf(active);
  if (!shift) return at >= 0 ? active : group[0];
  return group[(at + 1) % group.length];
}

// ---------------------------------------------------------------- sets

function cleanName(value: string): string {
  const name = value.trim();
  if (!name) throw new Error('Set name cannot be empty.');
  if (name.length > MAX_SET_NAME) throw new Error(`Set name must be ${MAX_SET_NAME} characters or fewer.`);
  return name;
}

/** A new set holding `keys` (the bindings in use), made the active one. */
export function newSet(state: KeyboardState, value: string, keys: Bindings): KeyboardState {
  const name = cleanName(value);
  if (state.sets.some(s => s.name === name)) throw new Error(`A set named "${name}" exists.`);
  return { ...state, active: name, sets: [...state.sets, { name, keys: { ...keys } }] };
}

export function renameSet(state: KeyboardState, from: string, value: string): KeyboardState {
  const name = cleanName(value);
  if (name !== from && state.sets.some(s => s.name === name)) throw new Error(`A set named "${name}" exists.`);
  return { ...state, active: state.active === from ? name : state.active, sets: state.sets.map(s => (s.name === from ? { ...s, name } : s)) };
}

export function deleteSet(state: KeyboardState, name: string): KeyboardState {
  return { ...state, active: state.active === name ? '' : state.active, sets: state.sets.filter(s => s.name !== name) };
}

export function selectSet(state: KeyboardState, name: string): KeyboardState {
  return { ...state, active: name && state.sets.some(s => s.name === name) ? name : '' };
}

export function updateSet(state: KeyboardState, set: KeySet): KeyboardState {
  return { ...state, sets: state.sets.map(s => (s.name === set.name ? set : s)) };
}

// ---------------------------------------------------------------- menus

// Items that stay visible: closing and saving work, and the way back to this dialog.
const NOT_HIDEABLE = new Set([
  'File>Close', 'File>Save', 'File>Save As…', 'File>Save a Copy…', 'File>Open Recent>Clear Recent File List', 'Edit>Keyboard Shortcuts…', 'Edit>Menus…',
]);
export const hideable = (id: string) => !NOT_HIDEABLE.has(id);

export function toggleHidden(c: MenuCustom, id: string): MenuCustom {
  if (c.hidden.includes(id)) return { ...c, hidden: c.hidden.filter(h => h !== id) };
  return hideable(id) ? { ...c, hidden: [...c.hidden, id] } : c;
}

export function setMenuColor(c: MenuCustom, id: string, color: MenuColor | null): MenuCustom {
  const colors = { ...c.colors };
  if (color) colors[id] = color; else delete colors[id];
  return { ...c, colors };
}

/** The items to draw under `path` (English ids, menu first): hidden ones drop out unless `showAll`, a separator moves to the next shown item. */
export function visibleItems(items: Item[], path: string[], c: MenuCustom, showAll: boolean): { items: Item[]; hidden: number } {
  const prefix = path.map((p, i) => (i ? canonicalId(p) : p)).join('>');
  let hidden = 0, sep = false;
  const out: Item[] = [];
  for (const i of items) {
    if (i.id !== undefined && c.hidden.includes(`${prefix}>${canonicalId(itemId(i))}`)) {
      hidden++;
      if (!showAll) { sep ||= !!i.sep; continue; }
    }
    out.push(sep && !i.sep ? { ...i, sep: true } : i);
    sep = false;
  }
  if (out[0]?.sep && !items[0]?.sep) out[0] = { ...out[0], sep: false };
  return { items: out, hidden };
}

export function menuColor(c: MenuCustom, path: string[]): MenuColor | undefined {
  return c.colors[path.map((p, i) => (i ? canonicalId(p) : p)).join('>')];
}

// ---------------------------------------------------------------- storage

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function cleanKeys(v: unknown): Bindings | null {
  if (!isRecord(v)) return null;
  const out: Bindings = {};
  for (const [cmd, list] of Object.entries(v)) {
    if (!Array.isArray(list) || !cmd || cmd.length > 300) continue;
    const keys = [...new Set(list.filter((k): k is string => typeof k === 'string').map(normalizeChord).filter((k): k is string => !!k))];
    out[cmd] = keys.slice(0, MAX_KEYS);
  }
  return out;
}

/** The stored sets and menu settings; anything malformed drops out, a broken store gives the defaults. */
export function loadKeyboard(storage: KeyStorage): KeyboardState {
  let value: unknown;
  try { value = JSON.parse(storage.getItem(STORAGE_KEY) ?? 'null'); } catch { return emptyKeyboard(); }
  if (!isRecord(value) || value.v !== VERSION) return emptyKeyboard();
  const sets: KeySet[] = [];
  for (const s of Array.isArray(value.sets) ? value.sets : []) {
    if (!isRecord(s) || typeof s.name !== 'string') continue;
    const name = s.name.trim(), keys = cleanKeys(s.keys);
    if (!name || name !== s.name || name.length > MAX_SET_NAME || !keys || sets.some(x => x.name === name)) continue;
    sets.push({ name, keys });
  }
  const m = isRecord(value.menus) ? value.menus : {};
  const hidden = [...new Set((Array.isArray(m.hidden) ? m.hidden : []).filter((h): h is string => typeof h === 'string' && hideable(h)))];
  const colors = Object.fromEntries(Object.entries(isRecord(m.colors) ? m.colors : {})
    .filter((e): e is [string, MenuColor] => MENU_COLORS.includes(e[1] as MenuColor)));
  const active = typeof value.active === 'string' && sets.some(s => s.name === value.active) ? value.active : '';
  return { active, sets, menus: { hidden, colors } };
}

export function saveKeyboard(storage: KeyStorage, state: KeyboardState) {
  storage.setItem(STORAGE_KEY, JSON.stringify({ v: VERSION, ...state }));
}

// ---------------------------------------------------------------- store

const browserStorage = (): KeyStorage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
let current: KeyboardState | null = null;
const listeners = new Set<() => void>();

export function keyboardState(): KeyboardState {
  if (!current) {
    const s = browserStorage();
    try { current = s ? loadKeyboard(s) : emptyKeyboard(); } catch { current = emptyKeyboard(); }
  }
  return current;
}

export function setKeyboardState(state: KeyboardState) {
  current = state;
  const s = browserStorage();
  try { if (s) saveKeyboard(s, state); } catch { /* storage full or blocked: the change lasts for this session */ }
  for (const f of listeners) f();
}

export function subscribeKeyboard(f: () => void): () => void {
  listeners.add(f);
  return () => { listeners.delete(f); };
}
