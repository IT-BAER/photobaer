import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropOffset, reorderable,endLayerDrag, foreignDrag, hoverStep, importTarget, layerDrag, startLayerDrag, TAB_HOVER_MS } from './layerDrag.ts';
import type { LayerNode } from '../worker/types.ts';

const n = (id: number, children?: LayerNode[], background = false) => ({ id, kind: children ? 'group' : 'pixel', children, background }) as unknown as LayerNode;
// Bottom to top: Background 1, 2, group 3 holding 4 and 5.
const tree = [n(1, undefined, true), n(2), n(3, [n(4), n(5)])];

test('the Background can be dragged to another document but not reordered in its own', () => {
  assert.equal(reorderable(tree[0]), false);
  assert.equal(reorderable(tree[1]), true);
});

test('dropped layers are centered as one block, or keep their place with Shift', () => {
  // Two layers whose union is 20 x 10 at (5, 7) on a 100 x 50 canvas.
  assert.deepEqual(dropOffset([5, 7, 20, 10], 100, 50, false), { dx: 35, dy: 13 });
  assert.deepEqual(dropOffset([5, 7, 20, 10], 100, 50, true), { dx: 0, dy: 0 });
  assert.deepEqual(dropOffset(null, 100, 50, false), { dx: 0, dy: 0 }, 'adjustment layers only: no bounds');
  assert.deepEqual(dropOffset([-30, -40, 160, 90], 100, 50, false), { dx: 0, dy: 20 }, 'larger than the canvas: centered too');
});

test('hovering a tab for 500 ms switches to it once', () => {
  let s = hoverStep(null, 'b', 'a', 1000);
  assert.deepEqual(s, { hover: { key: 'b', since: 1000 }, switchTo: null });
  s = hoverStep(s.hover, 'b', 'a', 1000 + TAB_HOVER_MS - 1);
  assert.equal(s.switchTo, null);
  s = hoverStep(s.hover, 'b', 'a', 1000 + TAB_HOVER_MS);
  assert.equal(s.switchTo, 'b');
  assert.equal(hoverStep(s.hover, 'b', 'a', 5000).switchTo, null, 'no second switch');
  assert.deepEqual(hoverStep(s.hover, 'c', 'a', 5000).hover, { key: 'c', since: 5000 }, 'another tab restarts the wait');
  assert.deepEqual(hoverStep({ key: 'b', since: 0 }, 'a', 'a', 9000), { hover: null, switchTo: null }, 'the active tab');
  assert.deepEqual(hoverStep({ key: 'b', since: 0 }, null, 'a', 9000), { hover: null, switchTo: null }, 'left the tabs');
});

test('import targets: above, below, into a group, the top, never below the Background', () => {
  assert.deepEqual(importTarget(tree, 2, 'above'), { parent: 0, index: 2 });
  assert.deepEqual(importTarget(tree, 2, 'below'), { parent: 0, index: 1 });
  assert.deepEqual(importTarget(tree, 1, 'below'), { parent: 0, index: 1 });
  assert.deepEqual(importTarget(tree, 3, 'into'), { parent: 3, index: 2 });
  assert.deepEqual(importTarget(tree, 4, 'below'), { parent: 3, index: 0 });
  assert.deepEqual(importTarget(tree, 2, 'into'), { parent: 0, index: 1 }, 'into a layer is below it');
  assert.deepEqual(importTarget(tree, null, 'above'), { parent: 0, index: 3 });
  assert.deepEqual(importTarget(tree, 99, 'above'), { parent: 0, index: 3 });
});

test('a drag remembers its document, and only other documents see it as foreign', () => {
  startLayerDrag({ doc: 'a', ids: [2, 3] });
  assert.deepEqual(layerDrag(), { doc: 'a', ids: [2, 3] });
  assert.equal(foreignDrag('a'), null);
  assert.deepEqual(foreignDrag('b'), { doc: 'a', ids: [2, 3] });
  endLayerDrag();
  assert.equal(foreignDrag('b'), null);
});
