import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SLOTS, TOOLS, keyToTool, initialLastUsed } from './tools.ts';
import { clearTools, defaultLayout, layoutPreset, layoutSlots, moveTool, normalizeLayout, readLayoutPreset } from './toolbarLayout.ts';
import { addWorkspace, DEFAULT_WORKSPACE_SETTINGS, loadWorkspaces, saveWorkspaces } from '../app/workspaces.ts';

const allTools = (l: { groups: { tools: string[] }[]; extra: string[] }) => [...l.groups.flatMap(g => g.tools), ...l.extra].sort();

test('the default layout is the toolbar slots', () => {
  assert.deepEqual(layoutSlots(defaultLayout()), SLOTS);
});

test('moving a tool to Extra Tools takes it off the toolbar and an emptied group disappears', () => {
  let l = moveTool(defaultLayout(), 'frame', { extra: true });
  assert.deepEqual(l.extra, ['frame']);
  assert.equal(l.groups.some(g => g.id === 'frame'), false);
  l = moveTool(l, 'pencil', { group: 'move', index: 0 });
  assert.deepEqual(l.groups.find(g => g.id === 'move')!.tools, ['pencil', 'move', 'artboard']);
  assert.equal(l.groups.find(g => g.id === 'brush')!.tools.includes('pencil'), false);
  l = moveTool(l, 'frame', { newGroupAt: 1 });
  assert.deepEqual(l.groups[1].tools, ['frame']);
  assert.equal(l.extra.length, 0);
  assert.deepEqual(allTools(l), Object.keys(TOOLS).sort(), 'every tool stays listed exactly once');
  assert.equal(moveTool(l, 'nope', { extra: true }), l);
  assert.equal(moveTool(l, 'brush', { group: 'missing' }), l);
});

test('Clear Tools moves everything to Extra Tools; the slots of a custom group take its first tool key', () => {
  const cleared = clearTools(defaultLayout());
  assert.equal(cleared.groups.length, 0);
  assert.deepEqual([...cleared.extra].sort(), Object.keys(TOOLS).sort());
  const l = moveTool(cleared, 'eraser', { newGroupAt: 0 });
  assert.deepEqual(layoutSlots(l), [{ id: 'group1', key: 'e', tools: ['eraser'] }]);
});

test('a stored layout drops unknown and repeated tools and gets newer tools back at home', () => {
  const l = normalizeLayout({ groups: [{ id: 'brush', tools: ['brush', 'brush', 'ghost'] }, { id: 'x', tools: [] }, 'bad'], extra: ['pencil'] })!;
  assert.deepEqual(l.groups[0].tools.slice(0, 1), ['brush']);
  assert.equal(l.groups[0].tools.includes('pencil'), false, 'an extra tool stays extra');
  assert.ok(l.groups[0].tools.includes('mixerBrush'), 'a missing tool joins its default group');
  assert.deepEqual(allTools(l), Object.keys(TOOLS).sort());
  assert.equal(normalizeLayout(null), null);
});

test('Save Preset and Load Preset round-trip; foreign files are refused', () => {
  const l = moveTool(defaultLayout(), 'zoom', { extra: true });
  assert.deepEqual(readLayoutPreset(layoutPreset(l)), l);
  assert.equal(readLayoutPreset('{"groups":[]}'), null);
  assert.equal(readLayoutPreset('not json'), null);
});

test('a workspace saves and restores its toolbar layout', () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  const toolbar = moveTool(defaultLayout(), 'count', { extra: true });
  const state = addWorkspace(loadWorkspaces(storage), 'Mine', { ...DEFAULT_WORKSPACE_SETTINGS, toolbar });
  saveWorkspaces(storage, state);
  const back = loadWorkspaces(storage);
  assert.deepEqual(back.custom[0].settings.toolbar, toolbar);
  assert.deepEqual(back.settings.toolbar, toolbar);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.toolbar, undefined, 'built-ins use the default toolbar');
});

test('Use Shift Key for Tool Switch off: the letter alone cycles the group', () => {
  const last = initialLastUsed();
  assert.equal(keyToTool('m', false, 'marqueeRect', last), 'marqueeRect');
  assert.equal(keyToTool('m', false, 'marqueeRect', last, false), 'marqueeEllipse');
  assert.equal(keyToTool('m', false, 'brush', last, false), 'marqueeRect', 'from another group it selects the last used tool');
  assert.equal(keyToTool('m', true, 'marqueeRect', last, false), 'marqueeEllipse');
});
