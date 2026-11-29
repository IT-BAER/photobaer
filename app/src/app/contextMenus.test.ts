import test from 'node:test';
import assert from 'node:assert/strict';
import { canvasItems, layerRowItems, pickItems } from './contextMenus.ts';
import type { Item } from './helpers.ts';

const it = (label: string, off = false, sub?: Item[]): Item => ({ label, run: () => {}, off, sub });
const menus = {
  Layer: [it('Layer via Copy'), it('Duplicate Layer'), it('Merge Layers'), it('Add Layer Mask', true), it('Rasterize', false, [it('Type', true), it('Shape')]), it('Layer Style', false, [it('Blending Options…')])],
  Select: [it('All'), it('Deselect'), it('Inverse'), it('Modify', false, [it('Feather…')]), it('Reselect', true)],
  Edit: [it('Free Transform'), it('Fill…'), it('Stroke…')],
};

test('pickItems: alternatives, submenus, renames, separators between groups', () => {
  const r = pickItems(menus, [['Layer/Merge Down|Merge Layers', 'Select/All=Select All'], ['Missing/X'], ['Layer/Rasterize>', 'Layer/Layer Style/Blending Options…']]);
  assert.deepEqual(r.map(i => [i.label, !!i.sep]), [['Merge Layers', false], ['Select All', false], ['Rasterize Shape', true], ['Blending Options…', false]]);
});

test('layerRowItems keeps disabled state and appends the row items after a separator', () => {
  const r = layerRowItems(menus, [it('Copy CSS'), it('Copy SVG')]);
  assert.equal(r.find(i => i.label === 'Add Layer Mask')?.off, true);
  assert.deepEqual(r.slice(-2).map(i => [i.label, !!i.sep]), [['Copy CSS', true], ['Copy SVG', false]]);
});

test('layerRowItems offers Link Layers or Unlink Layers and Select Linked Layers as one group', () => {
  const linked = { Layer: [it('Duplicate Layer'), it('Unlink Layers'), it('Select Linked Layers')] };
  assert.deepEqual(layerRowItems(linked, []).map(i => [i.label, !!i.sep]),
    [['Duplicate Layer', false], ['Unlink Layers', true], ['Select Linked Layers', false]]);
  const single = { Layer: [it('Duplicate Layer'), it('Link Layers', true), it('Select Linked Layers', true)] };
  assert.deepEqual(layerRowItems(single, []).map(i => [i.label, !!i.off]),
    [['Duplicate Layer', false], ['Link Layers', true], ['Select Linked Layers', true]]);
});

test('canvasItems switches on the selection', () => {
  assert.deepEqual(canvasItems(menus, true).map(i => i.label), ['Deselect', 'Select Inverse', 'Feather…', 'Layer via Copy', 'Free Transform', 'Fill…', 'Stroke…']);
  assert.deepEqual(canvasItems(menus, false).map(i => i.label), ['Select All', 'Reselect', 'Free Transform']);
});

test('Panel Menus: the Layers panel menu lists its items and hides or colors them like an application menu', async () => {
  const { LAYERS_PANEL_MENU, panelMenus } = await import('./contextMenus.ts');
  const { menuColor, menuEntries, setMenuColor, toggleHidden, visibleItems } = await import('./keymap.ts');
  const withIds = { Layer: menus.Layer.map(i => ({ ...i, id: i.label })) };
  const panel = panelMenus(withIds);
  const ids = menuEntries(panel).map(e => e.id);
  assert.ok(ids.includes(`${LAYERS_PANEL_MENU}>Duplicate Layer`));
  let custom = toggleHidden({ hidden: [], colors: {} }, `${LAYERS_PANEL_MENU}>Duplicate Layer`);
  custom = setMenuColor(custom, ids.find(id => id.endsWith(">Merge Down"))!, "red");
  const row = layerRowItems(withIds, []);
  const shown = visibleItems(row, [LAYERS_PANEL_MENU], custom, false);
  assert.equal(shown.hidden, 1);
  assert.equal(shown.items.some(i => i.label === 'Duplicate Layer'), false);
  assert.equal(menuColor(custom, [LAYERS_PANEL_MENU, 'Merge Layers']), 'red', 'Merge Layers and Merge Down share one entry');
});
