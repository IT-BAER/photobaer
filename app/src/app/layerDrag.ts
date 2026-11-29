// Dragging layers from the Layers panel into another document: the drag in progress, the tab hover
// that switches documents, where the layers land in the target's stack and on its canvas.
import type { LayerNode } from '../worker/types.ts';
import type { Where } from '../layers.ts';

export const LAYER_DRAG_TYPE = 'application/x-photobaer-layers';
// A tab under a layer drag for this long becomes the active document.
export const TAB_HOVER_MS = 500;

export interface LayerDrag { doc: string; ids: number[] }

// The worker's exportLayers result: the engine package, the layers' union bounds, the profile their numbers
// mean (null: untagged), and the source document's size, depth and document vector JSON (for New).
export interface LayerPackage {
  bytes: Uint8Array; bounds: [number, number, number, number] | null; profile: string | null;
  width: number; height: number; depth: number; vector: string;
}

// The drag in progress; dragover cannot read dataTransfer data, so the panel and tabs read it here.
let current: LayerDrag | null = null;
export const startLayerDrag = (d: LayerDrag) => { current = d; };
export const endLayerDrag = () => { current = null; };
export const layerDrag = () => current;
// A drag of layers from another document than `doc`.
export const foreignDrag = (doc: string) => (current && current.doc !== doc ? current : null);

// Every row is dragged to another document (a Background arrives as a normal layer); only a row that is
// not the Background is reordered within its own.
export const reorderable = (n: LayerNode) => !n.background;

export type Hover = { key: string; since: number } | null;

// The next hover state for a drag over tab `key` (null: no tab) at `now`, and the tab to switch to
// once the pointer stayed TAB_HOVER_MS on an inactive tab (each hover switches at most once).
export function hoverStep(h: Hover, key: string | null, active: string, now: number): { hover: Hover; switchTo: string | null } {
  if (key === null || key === active) return { hover: null, switchTo: null };
  if (!h || h.key !== key) return { hover: { key, since: now }, switchTo: null };
  if (h.since >= 0 && now - h.since >= TAB_HOVER_MS) return { hover: { key, since: -1 }, switchTo: key };
  return { hover: h, switchTo: null };
}

type Box = [number, number, number, number];

// The one offset every dropped layer moves by: their union `bounds` centered on the canvas, or
// none with `samePlace` (Shift) or without content bounds.
export function dropOffset(bounds: Box | null, width: number, height: number, samePlace: boolean): { dx: number; dy: number } {
  if (samePlace || !bounds) return { dx: 0, dy: 0 };
  return { dx: Math.floor((width - bounds[2]) / 2) - bounds[0], dy: Math.floor((height - bounds[3]) / 2) - bounds[1] };
}

// The parent and stack index (lists are bottom to top) for layers dropped above, below or into
// `target`; null (no target) is the top of the document. Nothing goes below a Background.
export function importTarget(tree: LayerNode[], target: number | null, where: Where): { parent: number; index: number } {
  const find = (list: LayerNode[], parent: number): { list: LayerNode[]; parent: number; i: number } | null => {
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === target) return { list, parent, i };
      const hit = list[i].children && find(list[i].children!, list[i].id);
      if (hit) return hit;
    }
    return null;
  };
  const t = target === null ? null : find(tree, 0);
  if (!t) return { parent: 0, index: tree.length };
  const node = t.list[t.i];
  if (where === 'into' && node.children) return { parent: node.id, index: node.children.length };
  const index = where === 'above' ? t.i + 1 : t.i;
  return { parent: t.parent, index: t.parent === 0 && index === 0 && tree[0]?.background ? 1 : index };
}
