import { t } from '@lingui/core/macro';
import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { client } from '../client.ts';
import type { Active } from '../LayersPanel.tsx';
import { nodeById } from '../layers.ts';
import { backgroundRgb } from '../filters/schema.ts';
import { engineStops, type Method } from '../gradients/gradient.ts';
import { BUILTIN_GRADIENTS, resolvePreset, type GradientLibrary } from '../gradients/presets.ts';
import { dragResize, outlineScale, showCrosshair } from '../shell/brushKeys.ts';
import { cursorOverrides, toolCursor, type CursorCtx } from '../shell/cursors.ts';
import type { Preferences } from '../shell/preferences.ts';
import type { Rgb } from '../shell/color.ts';
import type { ToolOptions } from '../shell/OptionsBar.tsx';
import { revealsPast, sharpPatch, withCoarse, type SelectionOverlay, type TransformImage } from '../shell/SelectionOverlay.ts';
import { marqueeEnd, marqueeRect, MagneticLasso, PolygonLasso, selectMode, snap45, snap45Length, type SelectMode } from '../shell/selecttools.ts';
import { draftPreview, dragEnd, dragLive, shapeStyle, type ShapeKind } from '../shell/shapetools.ts';
import { shapeLibrary, toBounds } from '../shell/customShapes.ts';
import { hexToRgb } from '../shell/color.ts';
import { constrainedSnap, PointSnapper, snapGrid, snapSettings, type Rect, type SnapAxes } from '../shell/snapping.ts';
import { TOOLS } from '../shell/tools.ts';
import type { ToolPointerEvent, Viewer } from '../viewer.ts';
import type { DocInfo, GradientParams } from '../worker/types.ts';
import { sourceImage } from './transform.ts';
import { PAINT_TOOLS, SAMPLE_SIZES, SELECT_TOOLS, SHAPE_NAMES, holdBackground, landFloat, makeLatch, selectCreated, type Run, type Show } from './helpers.ts';

// Loads a drag's point snap targets (nothing moves yet, so no layer is excluded); `loaded` runs
// when they arrive, a pointer event or two after the press.
export function loadPointSnap(ps: PointSnapper, grid: DocInfo['grid'] | undefined, loaded: () => void) {
  ps.load([], [], [undefined, undefined]);
  if (!snapSettings().enabled) return;
  client.call('snapTargets', -1, snapSettings()).then(t => { ps.load(t.x, t.y, snapGrid(grid)); loaded(); }, () => {});
}

type PolygonActions = { active: () => boolean; commit: () => void; cancel: () => void; removeLast: () => void };

export interface SelectionToolsCtx {
  viewer: RefObject<Viewer | null>; dragRef: RefObject<Record<string, unknown> | null>; polygonRef: RefObject<PolygonLasso | null>;
  lastPolyDownRef: RefObject<{ t: number; x: number; y: number } | null>; overlayRef: RefObject<SelectionOverlay | null>;
  magneticRef: RefObject<{ lasso: MagneticLasso; handle: number | null; mode: SelectMode } | null>; tool: string;
  polygonActionsRef: RefObject<PolygonActions | null>; toolOptionsRef: RefObject<ToolOptions>; polygonModeRef: RefObject<SelectMode>;
  show: Show; docRef: RefObject<DocInfo | null>; activeRef: RefObject<Active | null>; doc: DocInfo | null;
  // Object Selection: the drawn shape (flat document x, y) to the segmentation model.
  objectSelect: (points: number[], mode: SelectMode, sampleAll: boolean) => void;
}

export function useSelectionTools(c: SelectionToolsCtx) {
  const { viewer, dragRef, polygonRef, lastPolyDownRef, overlayRef, magneticRef, tool, polygonActionsRef, toolOptionsRef, polygonModeRef, show, docRef, activeRef, doc, objectSelect } = c;
  // Rectangular/elliptical marquees, row/column marquees, freehand lasso, the polygonal lasso,
  // the magnetic lasso, quick selection and the magic wand all drive the viewer's raw pointer
  // events and the overlay preview; everything else forwards through onPointer as a no-op.
  useEffect(() => {
    const v = viewer.current;
    if (!v) return;
    const cancelAll = () => {
      dragRef.current = null;
      polygonRef.current = null;
      lastPolyDownRef.current = null;
      overlayRef.current?.setPreview(null);
      if (magneticRef.current) {
        if (magneticRef.current.handle !== null) client.call('magneticEnd', magneticRef.current.handle);
        magneticRef.current = null;
      }
    };
    cancelAll();
    if (!SELECT_TOOLS.includes(tool)) {
      polygonActionsRef.current = null;
      return cancelAll;
    }
    // Cleared in the cleanup, never on setup: another tool's hook may run its setup before this one.
    const off = () => { cancelAll(); v.onPointer = () => {}; v.onHover = null; };

    const shapeKind = () => (tool === 'marqueeEllipse' ? 'ellipse' as const : 'rect' as const);
    const marqueeOpts = () => {
      const o = toolOptionsRef.current;
      return { style: o.style as 'normal' | 'fixed ratio' | 'fixed size', ratioW: Number(o.ratioW), ratioH: Number(o.ratioH), fixedW: Number(o.fixedW), fixedH: Number(o.fixedH) };
    };

    function commitPolygon() {
      const lasso = polygonRef.current;
      polygonRef.current = null;
      lastPolyDownRef.current = null;
      overlayRef.current?.setPreview(null);
      if (!lasso) return;
      const o = toolOptionsRef.current;
      client.call('select', { kind: 'polygon', points: lasso.flat() }, polygonModeRef.current, !!o.antiAlias, Number(o.feather), 'Polygonal Lasso').then(show);
    }

    if (tool === 'marqueeRect' || tool === 'marqueeEllipse') {
      v.onPointer = e => {
        if (e.type === 'down') {
          const d = { start: [e.x, e.y] as [number, number], mode: selectMode(toolOptionsRef.current.mode as string, e.shiftKey, e.altKey), shiftLatch: makeLatch(e.shiftKey), altLatch: makeLatch(e.altKey), snap: new PointSnapper() };
          dragRef.current = d;
          loadPointSnap(d.snap, docRef.current?.grid, () => { d.start = d.snap.start(d.start, v.view.zoom); });
        } else {
          const d = dragRef.current as { start: [number, number]; mode: SelectMode; shiftLatch: (b: boolean) => boolean; altLatch: (b: boolean) => boolean; snap: PointSnapper } | null;
          if (!d) return;
          const mo = { ...marqueeOpts(), constrain: d.shiftLatch(e.shiftKey), fromCenter: d.altLatch(e.altKey) };
          const end = d.snap.point(marqueeEnd(d.start, [e.x, e.y], mo), v.view.zoom, { origin: d.start, constrained: mo.style === 'fixed ratio' || (mo.constrain && mo.style === 'normal'), fromCenter: mo.fromCenter });
          const r = marqueeRect(d.start, end, mo);
          if (e.type === 'move') { overlayRef.current?.setPreview({ kind: shapeKind(), ...r }); return; }
          dragRef.current = null;
          overlayRef.current?.setPreview(null);
          if (e.type === 'cancel') return;
          const o = toolOptionsRef.current;
          client.call('select', { kind: shapeKind(), ...r }, d.mode, tool === 'marqueeEllipse' && !!o.antiAlias, Number(o.feather), TOOLS[tool].label.message!).then(show);
        }
      };
    } else if (tool === 'marqueeRow' || tool === 'marqueeColumn') {
      v.onPointer = e => {
        if (e.type !== 'down') return;
        const d = docRef.current;
        if (!d) return;
        const mode = selectMode(toolOptionsRef.current.mode as string, e.shiftKey, e.altKey);
        const shape = tool === 'marqueeRow'
          ? { kind: 'rect' as const, x: 0, y: Math.floor(e.y), w: d.width, h: 1 }
          : { kind: 'rect' as const, x: Math.floor(e.x), y: 0, w: 1, h: d.height };
        client.call('select', shape, mode, false, 0, TOOLS[tool].label.message!).then(show);
      };
    } else if (tool === 'lasso') {
      v.onPointer = e => {
        if (e.type === 'down') {
          dragRef.current = { points: [e.x, e.y], mode: selectMode(toolOptionsRef.current.mode as string, e.shiftKey, e.altKey), altLatch: makeLatch(e.altKey), straight: null };
          return;
        }
        const d = dragRef.current as { points: number[]; mode: SelectMode; altLatch: (b: boolean) => boolean; straight: [number, number] | null } | null;
        if (!d) return;
        if (e.type === 'move') {
          if (d.altLatch(e.altKey)) { d.straight = [e.x, e.y]; } else {
            if (d.straight) { d.points.push(d.straight[0], d.straight[1]); d.straight = null; }
            const lx = d.points[d.points.length - 2], ly = d.points[d.points.length - 1];
            if (Math.hypot(e.x - lx, e.y - ly) >= 0.5) d.points.push(e.x, e.y);
          }
          const pts = d.straight ? [...d.points, d.straight[0], d.straight[1]] : d.points;
          overlayRef.current?.setPreview({ kind: 'path', points: pts, closed: false });
          return;
        }
        dragRef.current = null;
        overlayRef.current?.setPreview(null);
        if (e.type === 'cancel') return;
        if (d.straight) d.points.push(d.straight[0], d.straight[1]);
        const o = toolOptionsRef.current;
        client.call('select', { kind: 'polygon', points: d.points }, d.mode, !!o.antiAlias, Number(o.feather), 'Lasso').then(show);
      };
    } else if (tool === 'polygonalLasso') {
      v.onPointer = e => {
        if (e.type === 'move') {
          const lasso = polygonRef.current;
          if (lasso && lasso.points.length) overlayRef.current?.setPreview({ kind: 'path', points: [...lasso.flat(), e.x, e.y], closed: false });
          return;
        }
        if (e.type !== 'down') return;
        const zoom = v.view.zoom;
        const lasso = polygonRef.current ?? (polygonRef.current = new PolygonLasso());
        if (lasso.points.length === 0) polygonModeRef.current = selectMode(toolOptionsRef.current.mode as string, e.shiftKey, e.altKey);
        const now = performance.now();
        const last = lastPolyDownRef.current;
        const dbl = !!last && now - last.t < 300 && Math.hypot(e.x - last.x, e.y - last.y) <= 3 / zoom;
        lastPolyDownRef.current = { t: now, x: e.x, y: e.y };
        if (lasso.points.length && (lasso.closesAt([e.x, e.y], 6 / zoom) || dbl)) { commitPolygon(); return; }
        const prev = lasso.points.at(-1);
        lasso.add(e.shiftKey && prev ? snap45(prev, [e.x, e.y]) : [e.x, e.y]);
        overlayRef.current?.setPreview({ kind: 'path', points: lasso.flat(), closed: false });
      };
      v.onHover = e => v.onPointer(e);
    } else if (tool === 'magneticLasso') {
      const finish = (points: number[], mode: SelectMode, handle: number) => {
        const o = toolOptionsRef.current;
        client.call('select', { kind: 'polygon', points }, mode, !!o.antiAlias, Number(o.feather), 'Magnetic Lasso').then(show);
        client.call('magneticEnd', handle);
        magneticRef.current = null;
        overlayRef.current?.setPreview(null);
      };
      v.onPointer = e => {
        const o = toolOptionsRef.current;
        if (e.type === 'move') {
          const st = magneticRef.current;
          if (!st || st.handle === null) return;
          const [lx, ly] = st.lasso.last();
          client.call('magneticPath', st.handle, lx, ly, e.x, e.y, Number(o.width), Number(o.contrast)).then(path => {
            if (magneticRef.current !== st) return;
            client.call('magneticSuggestAnchor', path, Number(o.frequency)).then(idx => {
              if (magneticRef.current !== st) return;
              const split = idx > 0 && idx * 2 < path.length;
              if (split) st.lasso.addAnchor(Array.from(path.subarray(2, idx * 2)), path[idx * 2], path[idx * 2 + 1]);
              const tail = split ? path.subarray(idx * 2) : path;
              overlayRef.current?.setPreview({ kind: 'path', points: [...st.lasso.committed, ...tail], closed: false });
            });
          });
          return;
        }
        if (e.type !== 'down' || !activeRef.current) return;
        const st = magneticRef.current;
        if (!st) {
          const lasso = new MagneticLasso();
          lasso.start(e.x, e.y);
          magneticRef.current = { lasso, handle: null, mode: selectMode(o.mode as string, e.shiftKey, e.altKey) };
          client.call('magneticBegin', activeRef.current.id, false).then(handle => {
            if (magneticRef.current) magneticRef.current.handle = handle;
          });
          overlayRef.current?.setPreview({ kind: 'path', points: lasso.committed, closed: false });
          return;
        }
        const zoom = v.view.zoom;
        if (st.lasso.closesAt(e.x, e.y, 6 / zoom) && st.handle !== null) { finish(st.lasso.committed, st.mode, st.handle); return; }
        if (st.handle === null) return;
        client.call('magneticPath', st.handle, ...st.lasso.last(), e.x, e.y, Number(o.width), Number(o.contrast)).then(path => {
          if (magneticRef.current !== st) return;
          st.lasso.addAnchor(Array.from(path.subarray(2, -2)), e.x, e.y);
          overlayRef.current?.setPreview({ kind: 'path', points: st.lasso.committed, closed: false });
        });
      };
      v.onHover = e => v.onPointer(e);
      polygonActionsRef.current = {
        active: () => !!magneticRef.current?.lasso.anchors.length,
        commit: () => { const st = magneticRef.current; if (st?.handle !== null && st) finish(st.lasso.committed, st.mode, st.handle); },
        cancel: cancelAll,
        removeLast: () => {
          const st = magneticRef.current;
          st?.lasso.removeLast();
          overlayRef.current?.setPreview(st?.lasso.anchors.length ? { kind: 'path', points: st.lasso.committed, closed: false } : null);
        },
      };
      return off;
    } else if (tool === 'quickSelection') {
      const circle = (x: number, y: number, r: number) => ({ kind: 'ellipse' as const, x: x - r, y: y - r, w: r * 2, h: r * 2 });
      v.onPointer = e => {
        const o = toolOptionsRef.current;
        const r = Number(o.size) / 2;
        if (e.type === 'down') {
          dragRef.current = { points: [e.x, e.y], mode: e.altKey ? 'subtract' : (o.mode as string) };
          overlayRef.current?.setPreview(circle(e.x, e.y, r));
          return;
        }
        const d = dragRef.current as { points: number[]; mode: string } | null;
        if (e.type === 'move') {
          if (d) {
            const lx = d.points[d.points.length - 2], ly = d.points[d.points.length - 1];
            if (Math.hypot(e.x - lx, e.y - ly) >= 1) d.points.push(e.x, e.y);
          }
          overlayRef.current?.setPreview(circle(e.x, e.y, r));
          return;
        }
        dragRef.current = null;
        overlayRef.current?.setPreview(null);
        if (e.type === 'cancel' || !d) return;
        client.call('quickSelect', activeRef.current?.id ?? 0, d.points, r, !!o.sampleAllLayers, d.mode, !!o.autoEnhance).then(show);
      };
      v.onHover = e => v.onPointer(e);
    } else if (tool === 'objectSelection') {
      v.onPointer = e => {
        const o = toolOptionsRef.current;
        if (e.type === 'down') {
          dragRef.current = { start: [e.x, e.y], points: [e.x, e.y], mode: selectMode(o.mode as string, e.shiftKey, e.altKey) };
          return;
        }
        const d = dragRef.current as { start: [number, number]; points: number[]; mode: SelectMode } | null;
        if (!d) return;
        const lasso = o.shape === 'lasso';
        const [sx, sy] = d.start;
        const shape = () => lasso ? d.points : [sx, sy, e.x, sy, e.x, e.y, sx, e.y];
        if (e.type === 'move') {
          if (lasso) {
            const lx = d.points[d.points.length - 2], ly = d.points[d.points.length - 1];
            if (Math.hypot(e.x - lx, e.y - ly) >= 0.5) d.points.push(e.x, e.y);
            overlayRef.current?.setPreview({ kind: 'path', points: d.points, closed: false });
          } else overlayRef.current?.setPreview({ kind: 'rect', x: Math.min(sx, e.x), y: Math.min(sy, e.y), w: Math.abs(e.x - sx), h: Math.abs(e.y - sy) });
          return;
        }
        dragRef.current = null;
        overlayRef.current?.setPreview(null);
        if (e.type === 'cancel') return;
        objectSelect(shape(), d.mode, !!o.sampleAllLayers);
      };
    } else if (tool === 'magicWand') {
      v.onPointer = e => {
        if (e.type !== 'down') return;
        const o = toolOptionsRef.current;
        const mode = selectMode('new', e.shiftKey, e.altKey);
        client.call('magicWand', activeRef.current?.id ?? 0, e.x, e.y, Number(o.tolerance), !!o.antiAlias, !!o.contiguous, !!o.sampleAllLayers, mode).then(show);
      };
    }

    polygonActionsRef.current = {
      active: () => !!polygonRef.current?.points.length,
      commit: commitPolygon,
      cancel: cancelAll,
      removeLast: () => {
        polygonRef.current?.removeLast();
        overlayRef.current?.setPreview(polygonRef.current?.points.length ? { kind: 'path', points: polygonRef.current.flat(), closed: false } : null);
      },
    };
    return off;
  }, [tool, doc?.docId]);
}

export interface MoveToolCtx {
  viewer: RefObject<Viewer | null>; tool: string; docRef: RefObject<DocInfo | null>; activeRef: RefObject<Active | null>;
  toolOptionsRef: RefObject<ToolOptions>; setActive: Dispatch<SetStateAction<Active | null>>; setError: Dispatch<SetStateAction<string | null>>;
  show: Show; overlayRef: RefObject<SelectionOverlay | null>; redrawOverlay: () => void; run: Run;
  moveKeysRef: RefObject<{ nudge: (dx: number, dy: number, alt: boolean) => void } | null>; doc: DocInfo | null;
}

export function useMoveTool(c: MoveToolCtx) {
  const { viewer, tool, docRef, activeRef, toolOptionsRef, setActive, setError, show, overlayRef, redrawOverlay, run, moveKeysRef, doc } = c;
  // Move tool: drags or arrow-nudges the active (or auto-selected) layer, or the selected pixels
  // under the pointer, as one undo step; the worker previews every offset from the gesture start.
  useEffect(() => {
    const v = viewer.current;
    if (!v || tool !== 'move') return;
    // `mask`: the active layer's mask is targeted (an unlinked mask then moves alone).
    type Plan = { pixels: boolean; id: number; alt: boolean; mask: boolean };
    type Drag = {
      origin: [number, number]; pos: [number, number]; shift: boolean; plan: Plan | null; ready: boolean; busy: boolean; failed: boolean;
      want: [number, number]; sent: [number, number]; end: 'up' | 'cancel' | null; moving: Rect; tx: number[]; ty: number[]; lock: SnapAxes; grid: [number | undefined, number | undefined];
      float: TransformImage | null; settled: boolean; patching: boolean; asked: [Box4 | null, Box4 | null]; pending: boolean;
      // A moveFloatAhead call in flight (stays set after a failure); the offset whose view has every effect window rendered.
      ahead: boolean; done: [number, number] | null;
      // Releases the hold on background reads, once the drag's commit settles (a floating drop: once it is drawn).
      free: () => void;
    };
    type Box4 = [number, number, number, number];
    let drag: Drag | null = null;
    // A press while the previous drag still lands (its last step not yet on screen) starts after that commit.
    let queued: { g: Drag; e: ToolPointerEvent } | null = null;
    // The drag whose float image the overlay shows; a landed drag clears it only while still its own.
    let shown: Drag | null = null;

    // What a gesture moves, or null (after a message) when it cannot start. Nudges pass no point.
    async function plan(pt: [number, number] | null, alt: boolean, auto: boolean): Promise<Plan | null> {
      const d = docRef.current, a = activeRef.current;
      if (!d || (!a && !(auto && pt))) return null;
      let id = a?.id ?? 0;
      let pixels = !!a && !!d.selection && (!pt || await client.call('selectionAt', pt[0], pt[1]) >= 128);
      if (!pixels && auto && pt) {
        const hit = await client.call('hitTestLayer', pt[0], pt[1], toolOptionsRef.current.autoSelectTarget === 'group');
        if (hit !== null && hit !== id) { id = hit; setActive({ id: hit, target: 'pixels' }); }
      }
      const n = nodeById(d.layers, id);
      if (!n) return null;
      if (n.kind !== 'pixel') pixels = false;
      if (pixels && n.locks.pixels) { setError(t`Could not use the layer because it is locked.`); return null; }
      if (!pixels && n.locks.position) { const name = n.name; setError(t`${name} is locked and can't be moved.`); return null; }
      return { pixels, id, alt, mask: a?.id === id && a.target === 'mask' };
    }
    function begin(p: Plan) {
      return p.pixels ? client.call('movePixelsBegin', p.id, p.alt ? 'Move Selection Copy' : 'Move Selection', p.alt, backgroundRgb()) : client.call('moveLayerBegin', p.id, p.alt, p.alt ? 'Move Copy' : 'Move', p.mask);
    }
    const step = (p: Plan, dx: number, dy: number) => (p.pixels ? client.call('movePixelsStep', dx, dy) : client.call('moveLayerStep', dx, dy));
    const commit = (p: Plan) => (p.pixels ? client.call('movePixelsCommit') : client.call('moveLayerCommit'));
    const cancel = (p: Plan) => (p.pixels ? client.call('movePixelsCancel') : client.call('moveLayerCancel'));
    const movedId = (d: DocInfo, p: Plan) => ('activeId' in d ? (d as { activeId: number }).activeId : p.id);
    const afterBegin = (d: DocInfo, p: Plan) => show(d, p.alt ? () => ({ id: movedId(d, p), target: 'pixels' }) : undefined);

    function aim(g: Drag) {
      const dx = Math.round(g.pos[0] - g.origin[0]), dy = Math.round(g.pos[1] - g.origin[1]);
      // Snapping starts with pointer movement: a click next to a snap target moves nothing.
      const r = dx || dy ? constrainedSnap(g.moving, g.tx, g.ty, dx, dy, g.lock, v!.view.zoom, g.shift, ...g.grid) : { dx: 0, dy: 0, lock: { x: null, y: null } };
      g.lock = r.lock;
      g.want = [Math.round(r.dx), Math.round(r.dy)];
      const d = docRef.current!;
      const lines: [number, number, number, number][] = [];
      if (r.lock.x) lines.push([r.lock.x.target, 0, r.lock.x.target, d.height]);
      if (r.lock.y) lines.push([0, r.lock.y.target, d.width, r.lock.y.target]);
      overlayRef.current?.setGuides(snapSettings().smartGuides ? lines : []);
      if (g.float) {
        const m = [1, 0, g.want[0], 0, 1, g.want[1], 0, 0, 1];
        shown = g;
        overlayRef.current?.setImage({ ...g.float, m });
        if (g.plan!.pixels) overlayRef.current?.setAntsMatrix(m);
        refine(g);
        ahead(g);
      }
      redrawOverlay();
    }
    // A drag past the sharp float images asks for sharp ones of what is on screen now, one request at
    // a time; the coarse image shows meanwhile. Selected pixels float without patches. A float that
    // started with the view's sharp images asks for the coarse whole-layer images first, once the drag
    // shows canvas past them.
    function refine(g: Drag) {
      const f = g.float, view = v!.visibleRect();
      if (!f || !view || g.patching || g.end || g.plan!.pixels) return;
      if (g.pending) {
        if (!revealsPast(f, view, ...g.want)) return;
        g.patching = true;
        client.call('moveFloatPatch', null, null, true).then(p => {
          g.patching = false;
          g.pending = false;
          if (drag !== g || g.end || !p || !g.float) return;
          g.float = withCoarse(g.float, p.moved && sourceImage(p.moved), p.above && sourceImage(p.above));
          aim(g);
        }, () => { g.patching = false; g.pending = false; });
        return;
      }
      const moved = sharpPatch(f, f.over, g.asked[0], view, ...g.want);
      const above = f.above ? sharpPatch(f.above, f.above.over, g.asked[1], view, 0, 0) : null;
      if (!moved && !above) return;
      g.patching = true;
      g.asked = [moved ?? g.asked[0], above ?? g.asked[1]];
      client.call('moveFloatPatch', moved, above).then(p => {
        g.patching = false;
        if (drag !== g || g.end || !p || !g.float) return;
        const mi = p.moved && sourceImage(p.moved), ai = p.above && sourceImage(p.above);
        if (mi) g.float = { ...g.float, over: mi };
        if (ai && g.float.above) g.float = { ...g.float, above: { ...g.float.above, over: ai } };
        aim(g);
      }, () => { g.patching = false; });
    }
    // While nothing else is in flight, the worker renders the effects the view shows at the current
    // offset, one window per call, so the drop draws without rendering them.
    function ahead(g: Drag) {
      const view = v!.visibleRect(), [dx, dy] = g.want;
      if (!view || g.ahead || g.patching || g.end || g.plan!.pixels || (g.done?.[0] === dx && g.done[1] === dy)) return;
      g.ahead = true;
      client.call('moveFloatAhead', view, dx, dy).then(more => {
        g.ahead = false;
        g.done = more ? null : [dx, dy];
        if (drag === g) ahead(g);
      }, () => {});
    }
    // One step in flight at a time, always the latest offset, sent once the previous one is on
    // screen (the viewer holds partial versions back); the end commits after the last step. A
    // floating drag only moves the overlay image and lands with one step at the end.
    function pump(g: Drag) {
      if (!g.ready || g.busy || g.settled) return;
      // The image and the hold stay until the view shows the landed step; a new press waits for the commit only.
      if (g.float && g.end && !g.failed) {
        g.settled = true;
        const p = g.plan!, to: [number, number] = g.end === 'cancel' ? [0, 0] : g.want;
        overlayRef.current?.setGuides([]);
        redrawOverlay();
        const { landed, drawn, settled } = landFloat<DocInfo | null, DocInfo | null>(
          () => step(p, ...to),
          () => (g.end === 'cancel' ? cancel(p) : commit(p)),
          d => { overlayRef.current?.setAntsMatrix(null); show(d); return d ? v!.drawn(d.version, Infinity) : undefined; },
          err => setError((err as Error).message),
        );
        void drawn.then(() => {
          if (shown === g) { shown = null; overlayRef.current?.setImage(null); overlayRef.current?.setAntsMatrix(null); redrawOverlay(); }
          if (!drag) v!.hold(false);
        });
        release(g, run(null, () => landed), false, settled);
        return;
      }
      const to = g.want;
      if (!g.failed && !g.float && (to[0] !== g.sent[0] || to[1] !== g.sent[1])) {
        g.busy = true;
        g.sent = to;
        step(g.plan!, ...to).then(d => {
          show(d);
          return d && v!.drawn(d.version);
        }, err => { g.failed = true; setError((err as Error).message); }).finally(() => { g.busy = false; pump(g); });
        return;
      }
      if (!g.end && !g.failed) return;
      overlayRef.current?.setGuides([]);
      if (g.float) { overlayRef.current?.setImage(null); overlayRef.current?.setAntsMatrix(null); }
      redrawOverlay();
      const p = g.plan!;
      release(g, run(null, () => (g.failed || g.end === 'cancel' ? cancel(p) : commit(p))));
    }
    // Ends `g`; a queued press becomes the drag and starts once `landed` (the commit) settles.
    // Background reads wait for `freed`.
    function release(g: Drag, landed: Promise<unknown> = Promise.resolve(), unhold = true, freed = landed) {
      if (drag === g) drag = null;
      if (unhold) v!.hold(false);
      void freed.then(g.free, g.free);
      const q = queued;
      queued = null;
      if (!q) return;
      drag = q.g;
      void landed.then(() => {
        if (drag !== q.g) { q.g.free(); return; }
        // Escape or a pointer cancel while queued ends the press before it reaches the worker.
        if (q.g.end === 'cancel') { release(q.g); return; }
        v!.hold(true);
        void start(q.g, q.e);
      });
    }
    async function start(g: Drag, e: ToolPointerEvent) {
      const o = toolOptionsRef.current;
      const p = await plan(g.origin, e.altKey, !!o.autoSelect !== (e.ctrlKey || e.metaKey)).catch((err: unknown) => { setError((err as Error).message); return null; });
      if (!p) { g.free(); if (drag === g) release(g); return; }
      g.plan = p;
      try {
        // Sent back to back, so the worker runs them while the main thread waits; snap targets go before
        // moveFloat, which hides layers. A copy's id is known only from its begin.
        const began = begin(p);
        const id = p.alt ? movedId(await began, p) : p.id;
        const snapping = o.snap && snapSettings().enabled;
        const [d, targets, f] = await Promise.all([
          began,
          snapping && Promise.all([client.call('snapTargets', id, snapSettings()), p.pixels ? docRef.current?.selection?.bounds ?? null : client.call('movingBounds', id)]),
          // When the worker can float the moved pixels, the drag only moves this image on the overlay.
          client.call('moveFloat', v!.view.zoom * v!.dpr, v!.visibleRect()),
        ]);
        afterBegin(d, p);
        if (targets) {
          const [t, b] = targets;
          g.tx = t.x;
          g.ty = t.y;
          g.grid = snapGrid(docRef.current?.grid);
          if (b) g.moving = { x: b[0], y: b[1], w: b[2], h: b[3] };
        }
        const img = f && sourceImage(f);
        if (f && img) {
          const { image: _i, data: _d, over, above, pending, ...info } = f;
          g.pending = pending;
          const top = over && sourceImage(over), up = above && sourceImage(above), upOver = above?.over && sourceImage(above.over);
          g.float = { ...img, clip: [0, 0, info.width, info.height], ...(top ? { over: top } : {}), ...(up ? { above: { ...up, ...(upOver ? { over: upOver } : {}) } } : {}) };
          show(info);
          // The float image shows only once the view has the layer lifted out, else the layer draws twice.
          await v!.drawn(info.version);
        }
      } catch (err) {
        setError((err as Error).message);
        g.failed = true;
      }
      g.ready = true;
      if (!g.failed) aim(g);
      pump(g);
    }

    // Hovering builds the active layer's float in the worker once per document version and view, so a press
    // starts without building it (layer moves only: a selection or a targeted mask may move other pixels).
    let prepared = '', preparing = false;
    v.onHover = () => {
      const a = activeRef.current, d = docRef.current, view = v.visibleRect(), scale = v.view.zoom * v.dpr;
      if (drag || queued || preparing || !a || !d || a.target !== 'pixels' || d.selection || !view) return;
      const key = JSON.stringify([d.docId, d.version, a.id, scale, view]);
      if (key === prepared) return;
      prepared = key;
      preparing = true;
      client.call('moveFloatPrepare', a.id, scale, view).catch(() => {}).finally(() => { preparing = false; });
    };
    v.onPointer = e => {
      if (e.type === 'down') {
        if ((drag && !drag.end) || queued) return;
        const g: Drag = {
          origin: [e.x, e.y], pos: [e.x, e.y], shift: e.shiftKey, plan: null, ready: false, busy: false, failed: false,
          want: [0, 0], sent: [0, 0], end: null, moving: { x: 0, y: 0, w: 0, h: 0 }, tx: [], ty: [], lock: { x: null, y: null }, grid: [undefined, undefined],
          float: null, settled: false, patching: false, asked: [null, null], pending: false, ahead: false, done: null, free: holdBackground(),
        };
        if (drag) { queued = { g, e }; return; }
        drag = g;
        v.hold(true);
        void start(g, e);
        return;
      }
      const g = queued?.g ?? drag;
      if (!g || g.end) return;
      g.pos = [e.x, e.y];
      g.shift = e.shiftKey;
      // The end is set first, so the release asks for no sharper float image ahead of the landing step.
      if (e.type !== 'move') g.end = e.type === 'cancel' ? 'cancel' : 'up';
      if (g.ready && !g.failed) aim(g);
      pump(g);
    };
    // Escape ends the drag like a pointer cancel; the pointer events that follow are ignored.
    const onKey = (e: KeyboardEvent) => {
      const g = queued?.g ?? drag;
      if (e.key !== 'Escape' || !g || g.end) return;
      e.preventDefault();
      g.end = 'cancel';
      pump(g);
    };
    window.addEventListener('keydown', onKey);
    moveKeysRef.current = {
      nudge(dx, dy, alt) {
        if (drag) return;
        void plan(null, alt, false).then(p => {
          if (!p) return;
          // Sent back to back so no other move call can land inside this one.
          const b = begin(p), s = step(p, dx, dy), c = commit(p);
          return run(null, async () => { afterBegin(await b, p); await s.catch(() => {}); return c; });
        });
      },
    };
    return () => {
      v.onPointer = () => {};
      v.onHover = null;
      window.removeEventListener('keydown', onKey);
      moveKeysRef.current = null;
      queued?.g.free();
      queued = null;
      const g = drag;
      drag = null;
      if (g) { g.end = 'cancel'; pump(g); }
      v.hold(false);
      overlayRef.current?.setGuides([]);
      if (g?.float) { overlayRef.current?.setImage(null); overlayRef.current?.setAntsMatrix(null); }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, doc?.docId]);
}

export interface BrushCursorCtx {
  viewer: RefObject<Viewer | null>; canvas: RefObject<HTMLCanvasElement | null>; overlayRef: RefObject<SelectionOverlay | null>; tool: string;
  redrawOverlay: () => void; toolOptionsRef: RefObject<ToolOptions>; capsLockRef: RefObject<boolean>; prefsRef: RefObject<Preferences>; docId?: number;
  patchToolOptions: (toolId: string, patch: Record<string, number | string | boolean>) => void;
  // View > Show > Brush Preview: the colored fill while Ctrl+Alt+right dragging the size and hardness.
  viewShowRef?: RefObject<{ brushPreview: boolean }>;
}

const SAMPLES_WITH_ALT = new Set(['cloneStamp', 'healingBrush']);
const OUTLINE_PX = { thin: 1, normal: 1.5, bold: 2, extraBold: 3 };

export function useBrushCursor(c: BrushCursorCtx) {
  const { viewer, canvas, overlayRef, tool, redrawOverlay, toolOptionsRef, capsLockRef, prefsRef, docId, patchToolOptions, viewShowRef } = c;
  // Brush cursor outline (tracks the pointer independent of any drag) and Ctrl+Alt+right-drag
  // resize/hardness, with the outline doubling as the drag's live preview. The canvas cursor is 'none' meanwhile.
  useEffect(() => {
    const v = viewer.current, c = canvas.current;
    overlayRef.current?.setCursor(null);
    if (!v || !c || !(PAINT_TOOLS.has(tool) || tool === 'quickSelection')) { redrawOverlay(); return; }
    let pos: [number, number] | null = null, shift = false, alt = false, painting = false;
    let drag: { x: number; y: number; size: number; hardness: number } | null = null;
    const local = (e: PointerEvent): [number, number] => {
      const r = c.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    const cursorFor = () => {
      // A held view tool or the Alt source target replaces the outline with a system cursor.
      const o = toolOptionsRef.current, prefs = prefsRef.current;
      // Standard shows the tool icon as the system cursor (Caps Lock: the crosshair).
      const icon = prefs.paintingCursor === 'standard' && !capsLockRef.current;
      if (!pos || (v.spring && !drag) || (alt && !drag && SAMPLES_WITH_ALT.has(tool)) || (icon && !drag)) return null;
      const [x, y] = v.screenToDoc(pos[0], pos[1]);
      const zoom = v.view.zoom;
      const block = tool === 'eraser' && o.mode === 'block';
      const scale = drag || block ? 1 : outlineScale(prefs.paintingCursor, Number(o.hardness ?? 100), capsLockRef.current);
      const sizeDoc = (block ? 16 / zoom : Number(o.size)) * (scale || 1);
      const mode = tool === 'quickSelection' ? (alt ? 'subtract' : shift ? 'add' : String(o.mode)) : '';
      return {
        x, y, sizeDoc, shape: block ? 'square' as const : 'round' as const,
        crosshair: showCrosshair(sizeDoc * zoom, scale === 0) || (painting && prefs.crosshairWhilePainting),
        center: prefs.brushCrosshair || tool === 'backgroundEraser', mark: mode === 'add' ? '+' as const : mode === 'subtract' ? '-' as const : undefined,
        weight: OUTLINE_PX[prefs.brushOutline] ?? 1.5, preview: drag && viewShowRef?.current?.brushPreview !== false ? { color: prefs.brushPreviewColor, hardness: Number(o.hardness ?? 100) } : undefined,
      };
    };
    const update = () => { overlayRef.current?.setCursor(cursorFor()); redrawOverlay(); };
    const move = (e: PointerEvent) => {
      pos = local(e);
      shift = e.shiftKey;
      alt = e.altKey;
      if (drag) {
        const r = dragResize(drag.size, drag.hardness, e.clientX - drag.x, e.clientY - drag.y);
        const patch: Record<string, number> = { size: r.size };
        if (toolOptionsRef.current.hardness !== undefined) patch.hardness = r.hardness;
        patchToolOptions(tool, patch);
      }
      update();
    };
    const leave = () => { if (!drag) { pos = null; update(); } };
    const down = (e: PointerEvent) => {
      if (e.button === 0) { painting = true; update(); }
      if (e.button !== 2 || !e.ctrlKey || !e.altKey) return;
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      const o = toolOptionsRef.current;
      drag = { x: e.clientX, y: e.clientY, size: Number(o.size), hardness: Number(o.hardness ?? 100) };
    };
    const up = () => { drag = null; painting = false; update(); };
    const context = (e: MouseEvent) => { if (e.ctrlKey && e.altKey) e.preventDefault(); };
    // After the shortcut handler has set or cleared a held view tool and read Caps Lock.
    const key = (e: KeyboardEvent) => { shift = e.shiftKey; alt = e.altKey; setTimeout(update, 0); };
    c.addEventListener('pointermove', move);
    c.addEventListener('pointerleave', leave);
    c.addEventListener('pointerdown', down);
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('contextmenu', context);
    addEventListener('keydown', key);
    addEventListener('keyup', key);
    return () => {
      c.removeEventListener('pointermove', move);
      c.removeEventListener('pointerleave', leave);
      c.removeEventListener('pointerdown', down);
      c.removeEventListener('pointerup', up);
      c.removeEventListener('pointercancel', up);
      c.removeEventListener('contextmenu', context);
      removeEventListener('keydown', key);
      removeEventListener('keyup', key);
      overlayRef.current?.setCursor(null);
      redrawOverlay();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, docId]);
}

export interface CanvasCursorCtx {
  viewer: RefObject<Viewer | null>; canvas: RefObject<HTMLCanvasElement | null>; tool: string; mode: string;
  toolOptionsRef: RefObject<ToolOptions>; capsLockRef: RefObject<boolean>; prefsRef: RefObject<Preferences>; cursorRev: number; docId?: number;
}

// The canvas cursor (shell/cursors.ts) from the tool, Shift/Alt, Caps Lock, a held view tool and the Cursors
// preferences. CSS layers it: --override-cursor, then a tool's own --hover-cursor, then --tool-cursor.
export function useCanvasCursor(c: CanvasCursorCtx) {
  const { viewer, canvas, tool, mode, toolOptionsRef, capsLockRef, prefsRef, cursorRev, docId } = c;
  useEffect(() => {
    const v = viewer.current, cv = canvas.current;
    if (!v || !cv) return;
    let shift = false, alt = false, grabbing = false, last = '';
    const update = () => {
      const ctx: CursorCtx = {
        shift, alt, grabbing, mode: String(toolOptionsRef.current.mode ?? 'new'), zoom: v.view.zoom, spring: v.spring, magnetic: !!toolOptionsRef.current.magnetic,
        precise: capsLockRef.current !== (prefsRef.current.otherCursor === 'precise'),
        paintIcon: prefsRef.current.paintingCursor === 'standard' && !capsLockRef.current,
      };
      const css = toolCursor(tool, window.devicePixelRatio || 1, ctx), over = cursorOverrides(tool, ctx);
      if (css + over === last) return;
      last = css + over;
      cv.style.setProperty('--tool-cursor', css);
      if (over) cv.style.setProperty('--override-cursor', css); else cv.style.removeProperty('--override-cursor');
    };
    // After the shortcut handler has set or cleared a held view tool and read Caps Lock.
    const key = (e: KeyboardEvent) => { shift = e.shiftKey; alt = e.altKey; setTimeout(update, 0); };
    const blur = () => { shift = alt = grabbing = false; update(); };
    const move = (e: PointerEvent) => { shift = e.shiftKey; alt = e.altKey; update(); };
    const down = (e: PointerEvent) => { if (e.button === 0) { grabbing = true; update(); } };
    const up = () => { grabbing = false; update(); };
    addEventListener('keydown', key);
    addEventListener('keyup', key);
    addEventListener('blur', blur);
    cv.addEventListener('pointermove', move);
    cv.addEventListener('pointerdown', down);
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);
    update();
    return () => {
      removeEventListener('keydown', key);
      removeEventListener('keyup', key);
      removeEventListener('blur', blur);
      cv.removeEventListener('pointermove', move);
      cv.removeEventListener('pointerdown', down);
      cv.removeEventListener('pointerup', up);
      cv.removeEventListener('pointercancel', up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, mode, cursorRev, docId]);
}

export interface EyedropperCtx {
  viewer: RefObject<Viewer | null>; tool: string; toolOptions: ToolOptions; active: Active | null;
  setBg: Dispatch<SetStateAction<Rgb>>; setFg: Dispatch<SetStateAction<Rgb>>;
}

export function useEyedropper(c: EyedropperCtx) {
  const { viewer, tool, toolOptions, active, setBg, setFg } = c;
  useEffect(() => {
    const v = viewer.current;
    if (!v || tool !== 'eyedropper') return;
    v.onPointer = (e: ToolPointerEvent) => {
      if (e.type !== 'down') return;
      const size = SAMPLE_SIZES[toolOptions.sampleSize as string] ?? 1;
      const layerId = toolOptions.sample === 'current layer' ? active?.id ?? null : null;
      client.call('sample', e.x, e.y, size, layerId).then(([r, g, b, a]) => {
        if (!a) return;
        if (e.altKey) setBg([r, g, b]); else setFg([r, g, b]);
      });
    };
    return () => { v.onPointer = () => {}; };
  }, [tool, toolOptions.sampleSize, toolOptions.sample, active]);
}

export interface BucketCtx {
  viewer: RefObject<Viewer | null>; tool: string; active: Active | null; setFg: Dispatch<SetStateAction<Rgb>>;
  toolOptionsRef: RefObject<ToolOptions>; bg: Rgb; fg: Rgb; quickMask: boolean; show: Show;
}

export function useBucket(c: BucketCtx) {
  const { viewer, tool, active, setFg, toolOptionsRef, bg, fg, quickMask, show } = c;
  // Paint bucket: click fills; Alt springs to the eyedropper (sets the foreground color) instead.
  // Runs after the selection effect above so it is not left as a no-op by that effect's early return.
  useEffect(() => {
    const v = viewer.current;
    if (!v || (tool !== 'bucket' && tool !== 'magicEraser')) return;
    v.onPointer = e => {
      if (e.type !== 'down' || !active) return;
      if (e.altKey) {
        client.call('sample', e.x, e.y, 1, null).then(([r, g, b, a]) => { if (a) setFg([r, g, b]); });
        return;
      }
      const o = toolOptionsRef.current;
      // The Magic Eraser is the bucket fill in Clear mode.
      const erase = tool === 'magicEraser';
      const rgb = o.source === 'background' ? bg : fg;
      client.call('bucket', active.id, quickMask ? 'selection' : 'pixels', e.x, e.y, [...rgb, 255], erase ? 'clear' : o.mode as string, Number(o.opacity) / 100,
        Number(o.tolerance), !!o.antiAlias, !!o.contiguous, !!o.allLayers, erase ? 'Magic Eraser' : 'Paint Bucket').then(show);
    };
    return () => { v.onPointer = () => {}; };
  }, [tool, active, fg, bg, quickMask]);
}

export interface GradientToolCtx {
  viewer: RefObject<Viewer | null>; tool: string; active: Active | null; overlayRef: RefObject<SelectionOverlay | null>;
  toolOptionsRef: RefObject<ToolOptions>; gradLib: RefObject<GradientLibrary | null>; fgRef: RefObject<Rgb>; bgRef: RefObject<Rgb>;
  run: Run; editTarget: (a: Active) => 'selection' | Active['target']; quickMask: boolean;
}

export function useGradientTool(c: GradientToolCtx) {
  const { viewer, tool, active, overlayRef, toolOptionsRef, gradLib, fgRef, bgRef, run, editTarget, quickMask } = c;
  // Gradient: drag from start to end with a live line; Shift snaps to 45 degrees keeping the length.
  useEffect(() => {
    const v = viewer.current;
    if (!v || tool !== 'gradient') return;
    let start: [number, number] | null = null;
    const endOf = (e: ToolPointerEvent) => (e.shiftKey ? snap45Length(start!, [e.x, e.y]) : [e.x, e.y] as [number, number]);
    v.onPointer = e => {
      if (e.type === 'down') { start = active ? [e.x, e.y] : null; return; }
      if (!start) return;
      const end = endOf(e);
      if (e.type === 'move') { overlayRef.current?.setPreview({ kind: 'path', points: [...start, ...end], closed: false }); return; }
      const from = start;
      start = null;
      overlayRef.current?.setPreview(null);
      if (e.type === 'cancel' || !active || Math.hypot(end[0] - from[0], end[1] - from[1]) < 1e-6) return;
      const o = toolOptionsRef.current;
      const g = resolvePreset(gradLib.current!.get(String(o.gradient)) ?? BUILTIN_GRADIENTS[0], fgRef.current, bgRef.current);
      run(null, () => client.call('gradient', active.id, editTarget(active), {
        ...engineStops(g), method: o.method as Method, style: o.style as GradientParams['style'], start: { x: from[0], y: from[1] }, end: { x: end[0], y: end[1] },
        reverse: !!o.reverse, dither: !!o.dither, transparency: !!o.transparency, opacity: Number(o.opacity) / 100,
      }));
    };
    return () => { v.onPointer = () => {}; overlayRef.current?.setPreview(null); };
  }, [tool, active, quickMask]);
}

export interface ShapeToolsCtx {
  viewer: RefObject<Viewer | null>; tool: string; active: Active | null; overlayRef: RefObject<SelectionOverlay | null>;
  toolOptionsRef: RefObject<ToolOptions>; fgRef: RefObject<Rgb>; run: Run; docRef: RefObject<DocInfo | null>;
}


export function useShapeTools(c: ShapeToolsCtx) {
  const { viewer, tool, active, overlayRef, toolOptionsRef, fgRef, run, docRef } = c;
  // Shape tools (docs/M4.md section 5): drag corner to corner with a draft outline; Shift squares
  // (line: 45 degrees), Alt draws from the center; Mode picks a shape layer, the work path or pixels.
  useEffect(() => {
    const v = viewer.current;
    if (!v || !(tool in SHAPE_NAMES)) return;
    const kind: ShapeKind = tool === 'customShape' ? 'custom' : tool as ShapeKind;
    let drag: { start: [number, number]; snap: PointSnapper } | null = null;
    const liveOf = (e: ToolPointerEvent) => {
      const o = toolOptionsRef.current, d = drag!;
      const opts = {
        kind, constrain: e.shiftKey, fromCenter: kind !== 'line' && e.altKey, cornerRadius: Number(o.cornerRadius ?? 0),
        sides: Number(o.sides ?? 5), starInset: Number(o.starInset ?? 0), width: Number(o.width), height: Number(o.height),
      };
      const end = d.snap.point(dragEnd(d.start, [e.x, e.y], opts), v.view.zoom, { origin: d.start, constrained: opts.constrain, fromCenter: opts.fromCenter });
      return dragLive(d.start, end, opts);
    };
    v.onPointer = e => {
      if (e.type === 'down') {
        const d = { start: [e.x, e.y] as [number, number], snap: new PointSnapper() };
        drag = d;
        loadPointSnap(d.snap, docRef.current?.grid, () => { d.start = d.snap.start(d.start, v.view.zoom); });
        return;
      }
      if (!drag) return;
      const live = liveOf(e);
      if (e.type === 'move') { overlayRef.current?.setPreview(live && draftPreview(live)); return; }
      drag = null;
      overlayRef.current?.setPreview(null);
      if (e.type === 'cancel' || !live) return;
      const o = toolOptionsRef.current;
      const color = (key: string) => hexToRgb(String(o[key])) ?? fgRef.current;
      const style = shapeStyle(String(o.appearance), color('fill'), color('stroke'), Math.max(0, Number(o.strokeWidth)));
      // A custom shape is drawn as its library path stretched to the drag; it keeps no live parameters.
      const lib = shapeLibrary(), picked = live.type === 'custom' ? lib.get(String(o.customShape)) ?? lib.list()[0] : null;
      const path = picked && live.type === 'custom' ? toBounds(picked.path, live.bounds) : null;
      const geometry = path ? { path } : { live };
      if (o.mode === 'path') {
        void run(null, () => (path ? client.call('setPath', 'document', 0, path, 'Shape Path') : client.call('shapePath', live)));
      } else if (o.mode === 'pixels') {
        if (!active) return;
        const fill = style.fill && [...(style.fill as { color: number[] }).color, 255];
        const stroke = style.stroke && { width: style.stroke.width, color: [...color('stroke'), 255] };
        void run(null, () => client.call('fillShape', active.id, { ...geometry, fill, stroke }));
      } else void run(null, () => client.call('newShape', { name: SHAPE_NAMES[tool], ...geometry, ...style }), selectCreated);
    };
    return () => { v.onPointer = () => {}; overlayRef.current?.setPreview(null); };
  }, [tool, active]);
}
