import test from 'node:test';
import assert from 'node:assert/strict';
import type { Item } from './helpers.ts';
import {
  assignKey, chordOfEvent, commandItem, defaultBindings, deleteSet, effectiveToolKey, emptyKeyboard, hideable, keyConflict,
  keyRefusal, loadKeyboard, menuEntries, newSet, normalizeChord, overrideFor, removeKey, renameSet, saveKeyboard, selectSet,
  setMenuColor, toggleHidden, toolForKey, resetToDefault, visibleItems, withKeymap, type KeyboardState, type KeySet,
} from './keymap.ts';

const item = (id: string, keys?: string, sub?: Item[], sep?: boolean): Item => ({ id, label: `[${id}]`, keys, sub, sep, run: () => {} });
const menus = (): Record<string, Item[]> => ({
  File: [item('Open…', 'Ctrl+O'), item('Save', 'Ctrl+S'), item('Close'), item('Export', '›', [item('Export As…', 'Alt+Shift+Ctrl+W')])],
  Edit: [item('Undo Brush', 'Ctrl+Z'), item('Fade…', 'Shift+Ctrl+F'), item('Keyboard Shortcuts…', 'Alt+Shift+Ctrl+K')],
  Layer: [item('Hide Layers', 'Ctrl+,'), item('Merge Visible', 'Shift+Ctrl+E')],
});
const defs = defaultBindings(menus());
const set = (keys: KeySet['keys'] = {}): KeySet => ({ name: 'Mine', keys });

test('chords normalise to one spelling', () => {
  assert.equal(normalizeChord('Ctrl+Shift+u'), 'Shift+Ctrl+U');
  assert.equal(normalizeChord('Ctrl+Alt+Shift+L'), 'Alt+Shift+Ctrl+L');
  assert.equal(normalizeChord('Ctrl++'), 'Ctrl++');
  assert.equal(normalizeChord('Ctrl+='), 'Ctrl++');
  assert.equal(normalizeChord('Cmd+Escape'), 'Ctrl+Esc');
  assert.equal(normalizeChord('Ctrl+'), null);
  assert.equal(normalizeChord('Hyper+K'), null);
  assert.equal(normalizeChord('Ctrl+Shift'), null);
});

test('a key event gives the chord, modifier presses none', () => {
  const ev = (key: string, code: string, m: Partial<KeyboardEvent> = {}) => ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...m });
  assert.equal(chordOfEvent(ev('J', 'KeyJ', { ctrlKey: true, shiftKey: true })), 'Shift+Ctrl+J');
  assert.equal(chordOfEvent(ev(':', 'Semicolon', { ctrlKey: true, shiftKey: true })), 'Shift+Ctrl+;');
  assert.equal(chordOfEvent(ev('=', 'Equal', { metaKey: true })), 'Ctrl++');
  assert.equal(chordOfEvent(ev('F5', 'F5', { shiftKey: true })), 'Shift+F5');
  assert.equal(chordOfEvent(ev('Escape', 'Escape')), 'Esc');
  assert.equal(chordOfEvent(ev('Control', 'ControlLeft', { ctrlKey: true })), null);
});

test('defaults come from the menu keys under stable command ids, plus the tools', () => {
  assert.deepEqual(defs['File>Open…'], ['Ctrl+O']);
  assert.deepEqual(defs['File>Export>Export As…'], ['Alt+Shift+Ctrl+W']);
  assert.deepEqual(defs['Edit>Undo'], ['Ctrl+Z']);
  assert.deepEqual(defs['Layer>Show Layers'], ['Ctrl+,']);
  assert.equal(defs['File>Export'], undefined);
  assert.deepEqual(defs['tool:brush'], ['B']);
  assert.ok(menuEntries(menus()).some(e => e.id === 'File>Export' && e.sub));
});

test('assign adds a key; a used key moves from its owner', () => {
  const a = assignKey(set(), defs, 'File>Close', 'Ctrl+W');
  assert.deepEqual(a, { refused: 'reserved' });
  assert.equal(keyConflict(set(), defs, 'File>Close', 'Ctrl+O'), 'File>Open…');
  const b = assignKey(set(), defs, 'File>Close', 'Ctrl+O');
  assert.ok('set' in b);
  assert.deepEqual(b.set.keys, { 'File>Close': ['Ctrl+O'], 'File>Open…': [] });
  assert.equal(keyConflict(b.set, defs, 'File>Close', 'Ctrl+O'), null);
  // Replacing a command's key in place; assigning a command its own default again drops the override.
  const c = assignKey(b.set, defs, 'File>Open…', 'Ctrl+O');
  assert.ok('set' in c);
  assert.deepEqual(c.set.keys, {});
  const d = assignKey(set(), defs, 'File>Save', 'Alt+Ctrl+9', 'Ctrl+S');
  assert.ok('set' in d);
  assert.deepEqual(d.set.keys, { 'File>Save': ['Alt+Ctrl+9'] });
});

test('reserved, modifier-less and fixed keys are refused', () => {
  assert.equal(keyRefusal('File>Close', 'Alt+F4'), 'reserved');
  assert.equal(keyRefusal('File>Close', 'Ctrl+N'), 'reserved');
  assert.equal(keyRefusal('File>Close', 'K'), 'modifier');
  assert.equal(keyRefusal('File>Close', 'Shift+K'), 'modifier');
  assert.equal(keyRefusal('File>Close', 'F3'), null);
  assert.equal(keyRefusal('File>Close', 'Ctrl+3'), 'fixed');
  assert.equal(keyRefusal('tool:brush', 'Ctrl+K'), 'tool');
  assert.equal(keyRefusal('tool:brush', 'X'), 'fixed');
  assert.equal(keyRefusal('tool:brush', 'K'), null);
});

test('delete and use default', () => {
  const a = removeKey(set(), defs, 'File>Save', 'Ctrl+S');
  assert.deepEqual(a.keys, { 'File>Save': [] });
  const moved = assignKey(set(), defs, 'File>Close', 'Ctrl+S');
  assert.ok('set' in moved);
  // Use Default takes the default key back from the command that holds it now.
  const b = resetToDefault(moved.set, defs, 'File>Save');
  assert.deepEqual(b.keys, {});
  assert.deepEqual(resetToDefault(a, defs, 'File>Save').keys, {});
});

test('tool keys: a moved key regroups the tools, Shift cycles the group', () => {
  const s = assignKey(set(), defs, 'tool:pencil', 'N');
  assert.ok('set' in s);
  const st: KeyboardState = { ...emptyKeyboard(), active: 'Mine', sets: [s.set] };
  assert.equal(effectiveToolKey(st, 'pencil'), 'N');
  assert.equal(effectiveToolKey(st, 'brush'), 'B');
  assert.equal(toolForKey(st, 'n', false, 'move'), 'pencil');
  assert.notEqual(toolForKey(st, 'b', true, 'brush'), 'pencil');
  assert.notEqual(toolForKey(st, 'b', true, 'brush'), 'brush');
  assert.equal(toolForKey(st, 'b', false, 'move'), 'brush');
  // Tools sharing a key are a group, not a conflict.
  assert.equal(keyConflict(set(), defs, 'tool:pencil', 'B'), null);
});

test('sets: create from the current bindings, rename, select, delete', () => {
  let st = emptyKeyboard();
  st = newSet(st, '  Retouch ', { 'File>Save': ['F3'] });
  assert.equal(st.active, 'Retouch');
  assert.deepEqual(st.sets, [{ name: 'Retouch', keys: { 'File>Save': ['F3'] } }]);
  assert.throws(() => newSet(st, 'Retouch', {}), /exists/);
  assert.throws(() => newSet(st, ' ', {}), /empty/);
  st = renameSet(st, 'Retouch', 'Paint');
  assert.equal(st.active, 'Paint');
  assert.deepEqual(st.sets.map(s => s.name), ['Paint']);
  st = selectSet(st, '');
  assert.equal(st.active, '');
  st = selectSet(newSet(st, 'Other', {}), 'Paint');
  st = deleteSet(st, 'Paint');
  assert.equal(st.active, '');
  assert.deepEqual(st.sets.map(s => s.name), ['Other']);
});

test('persistence round trip, and broken storage falls back to defaults', () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const st: KeyboardState = {
    active: 'Mine', sets: [set({ 'File>Save': ['ctrl+alt+9'], 'File>Open…': [] })],
    menus: { hidden: ['Edit>Fade…'], colors: { 'File>Open…': 'red' } },
  };
  saveKeyboard(storage, st);
  const back = loadKeyboard(storage);
  assert.equal(back.active, 'Mine');
  assert.deepEqual(back.sets[0].keys, { 'File>Save': ['Alt+Ctrl+9'], 'File>Open…': [] });
  assert.deepEqual(back.menus, { hidden: ['Edit>Fade…'], colors: { 'File>Open…': 'red' } });
  for (const raw of ['{', '[]', 'null', '{"v":99,"active":"Mine"}']) {
    store.set('photobaer.keyboard', raw);
    assert.deepEqual(loadKeyboard(storage), emptyKeyboard(), raw);
  }
  // Bad entries drop out one by one; an active set that is gone means the defaults.
  store.set('photobaer.keyboard', JSON.stringify({
    v: 1, active: 'Gone',
    sets: [{ name: 'A', keys: { 'File>Save': ['Nope+K', 'F3'], x: 5 } }, { name: 'A', keys: {} }, { name: '', keys: {} }, 7],
    menus: { hidden: ['File>Save', 'Edit>Fade…', 3], colors: { a: 'red', b: 'pink' } },
  }));
  const fixed = loadKeyboard(storage);
  assert.equal(fixed.active, '');
  assert.deepEqual(fixed.sets, [{ name: 'A', keys: { 'File>Save': ['F3'] } }]);
  assert.deepEqual(fixed.menus, { hidden: ['Edit>Fade…'], colors: { a: 'red' } });
  const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.deepEqual(loadKeyboard(throwing), emptyKeyboard());
});

test('the active set drives menu keys and the dispatcher; no set changes nothing', () => {
  const m = menus();
  assert.equal(withKeymap(m, emptyKeyboard()), m);
  const s = assignKey(set(), defs, 'File>Close', 'Ctrl+O');
  assert.ok('set' in s);
  const st: KeyboardState = { ...emptyKeyboard(), active: 'Mine', sets: [s.set] };
  const shown = withKeymap(m, st);
  assert.equal(shown.File[0].keys, undefined);
  assert.equal(shown.File[2].keys, 'Ctrl+O');
  assert.equal(shown.File[1].keys, 'Ctrl+S');
  assert.equal(overrideFor(st, defaultBindings(shown), 'Ctrl+O'), 'File>Close');
  assert.equal(overrideFor(st, defaultBindings(shown), 'Ctrl+S'), undefined);
  assert.equal(overrideFor(emptyKeyboard(), defs, 'Ctrl+O'), undefined);
  const gone = removeKey(set(), defs, 'File>Save', 'Ctrl+S');
  assert.equal(overrideFor({ ...emptyKeyboard(), active: 'Mine', sets: [gone] }, defs, 'Ctrl+S'), null);
  assert.equal(commandItem(m, 'Edit>Undo'), m.Edit[0]);
  assert.equal(commandItem(m, 'File>Export>Export As…'), m.File[3].sub![0]);
});

test('menus: hidden items drop out with their separator kept, colours and unhideable items', () => {
  assert.equal(hideable('File>Save'), false);
  assert.equal(hideable('Edit>Keyboard Shortcuts…'), false);
  assert.equal(hideable('Edit>Fade…'), true);
  let c = toggleHidden(emptyKeyboard().menus, 'File>Save');
  assert.deepEqual(c.hidden, []);
  c = toggleHidden(c, 'Edit>Fade…');
  assert.deepEqual(c.hidden, ['Edit>Fade…']);
  c = setMenuColor(c, 'Edit>Undo', 'green');
  assert.deepEqual(c.colors, { 'Edit>Undo': 'green' });
  assert.deepEqual(setMenuColor(c, 'Edit>Undo', null).colors, {});
  const items = [item('A'), item('B', undefined, undefined, true), item('C')];
  const v = visibleItems(items, ['Edit'], { hidden: ['Edit>B'], colors: {} }, false);
  assert.deepEqual(v.items.map(i => [i.id, !!i.sep]), [['A', false], ['C', true]]);
  assert.equal(v.hidden, 1);
  assert.equal(visibleItems(items, ['Edit'], { hidden: ['Edit>B'], colors: {} }, true).items.length, 3);
  assert.equal(toggleHidden(c, 'Edit>Fade…').hidden.length, 0);
});
