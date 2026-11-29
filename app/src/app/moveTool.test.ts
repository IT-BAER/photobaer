import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';

// The Move tool's drag queue driven without a browser: a stub worker client and viewer, and a React
// dispatcher whose useEffect runs the effect at once.
class StubWorker { onmessage = null; onerror = null; postMessage() {} }
(globalThis as unknown as { Worker: unknown }).Worker = StubWorker;
(globalThis as unknown as { window: unknown }).window ??= { addEventListener() {}, removeEventListener() {} };
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const { client } = await import('../client.ts');
const { useMoveTool } = await import('./toolEffects.ts');

type Calls = Record<string, (...a: unknown[]) => unknown>;
const doc = { docId: 1, version: 1, width: 100, height: 100, layers: [{ id: 2, kind: 'pixel', name: 'L', locks: {}, visible: true, children: [] }], selection: null };
const tick = () => new Promise(r => setTimeout(r, 0));

function harness(handlers: Calls, autoSelect = false, snap = false) {
  const calls: string[] = [];
  const errors: string[] = [];
  (client as unknown as { call: unknown }).call = (op: string, ...a: unknown[]) => {
    calls.push(op);
    const h = handlers[op];
    return Promise.resolve().then(() => (h ? h(...a) : null));
  };
  const viewer = {
    onPointer: (_e: unknown) => {},
    view: { zoom: 1 }, dpr: 1,
    hold() {}, drawn: () => Promise.resolve(), visibleRect: () => [0, 0, 100, 100],
  };
  let cleanup: (() => void) | void;
  internals.H = { useEffect: (f: () => (() => void) | void) => { cleanup = f(); } };
  try {
    useMoveTool({
      viewer: { current: viewer }, tool: 'move', docRef: { current: doc }, activeRef: { current: { id: 2, target: 'pixels' } },
      toolOptionsRef: { current: { autoSelect, snap } }, setActive: () => {}, setError: (e: string | null) => { if (e) errors.push(e); },
      show: () => {}, overlayRef: { current: null }, redrawOverlay: () => {}, run: async (_l: string | null, p: () => Promise<unknown>) => { try { await p(); } catch (e) { errors.push((e as Error).message); } },
      moveKeysRef: { current: null }, doc,
    } as never);
  } finally {
    internals.H = null;
  }
  const ev = (type: string, x = 10, y = 10) => viewer.onPointer({ type, x, y, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false });
  const hover = () => (viewer as unknown as { onHover: () => void }).onHover();
  return { calls, errors, ev, hover, viewer, cleanup: () => cleanup?.() };
}

const ok: Calls = { moveLayerBegin: () => doc, moveLayerStep: () => doc, moveLayerCommit: () => doc, moveLayerCancel: () => doc, moveFloat: () => null };

test('a drag whose step fails before the release lets the next press start', async () => {
  let fail = true;
  const h = harness({ ...ok, moveLayerStep: () => { if (fail) throw new Error('step failed'); return doc; } });
  h.ev('down'); await tick(); await tick();
  h.ev('move', 20, 20);
  for (let i = 0; i < 5; i++) await tick();
  fail = false;
  h.ev('down'); h.ev('move', 30, 30); h.ev('up', 30, 30);
  for (let i = 0; i < 10; i++) await tick();
  h.ev('up', 20, 20);
  assert.deepEqual(h.errors, ['step failed']);
  assert.equal(h.calls.filter(c => c === 'moveLayerBegin').length, 2, h.calls.join());
  assert.equal(h.calls.filter(c => c === 'moveLayerCommit').length, 1, h.calls.join());
  h.cleanup();
});

test('a drag whose begin fails lets the next press start', async () => {
  let fail = true;
  const h = harness({ ...ok, moveLayerBegin: () => { if (fail) throw new Error('begin failed'); return doc; } });
  h.ev('down');
  for (let i = 0; i < 5; i++) await tick();
  fail = false;
  h.ev('down'); h.ev('move', 30, 30); h.ev('up', 30, 30);
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(h.calls.filter(c => c === 'moveLayerBegin').length, 2, h.calls.join());
  assert.equal(h.calls.filter(c => c === 'moveLayerCommit').length, 1, h.calls.join());
  h.cleanup();
});

test('a press whose target lookup fails lets the next press start', async () => {
  let fail = true;
  const h = harness({ ...ok, hitTestLayer: () => { if (fail) throw new Error('document changed'); return 2; } }, true);
  h.ev('down');
  h.ev('up');
  for (let i = 0; i < 5; i++) await tick();
  fail = false;
  h.ev('down'); h.ev('move', 30, 30); h.ev('up', 30, 30);
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(h.errors, ['document changed']);
  assert.equal(h.calls.filter(c => c === 'moveLayerBegin').length, 1, h.calls.join());
  assert.equal(h.calls.filter(c => c === 'moveLayerCommit').length, 1, h.calls.join());
  h.cleanup();
});

test('a click without a drag next to a snap target moves nothing', async () => {
  const steps: unknown[][] = [];
  const h = harness({
    ...ok, moveLayerStep: (...a: unknown[]) => { steps.push(a); return doc; },
    snapTargets: () => ({ x: [10], y: [20] }), movingBounds: () => [13, 22, 30, 30],
  }, false, true);
  h.ev('down', 40, 40); h.ev('up', 40, 40);
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(steps.filter(([dx, dy]) => dx !== 0 || dy !== 0), []);
  assert.equal(h.calls.filter(c => c === 'moveLayerCommit').length, 1, h.calls.join());
  h.cleanup();
});

test('a drag next to a snap target still snaps once the pointer moves', async () => {
  const steps: unknown[][] = [];
  const h = harness({
    ...ok, moveLayerStep: (...a: unknown[]) => { steps.push(a); return doc; },
    snapTargets: () => ({ x: [10], y: [] }), movingBounds: () => [13, 50, 30, 30],
  }, false, true);
  h.ev('down', 40, 40); h.ev('move', 39, 40); h.ev('up', 39, 40);
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(steps.at(-1), [-3, 0]);
  h.cleanup();
});

test('hovering prepares the float once per document version and view, never during a drag', async () => {
  const h = harness(ok);
  h.hover(); h.hover(); await tick(); h.hover();
  assert.equal(h.calls.filter(c => c === 'moveFloatPrepare').length, 1, 'same version and view');
  h.viewer.view.zoom = 2;
  h.hover(); await tick();
  assert.equal(h.calls.filter(c => c === 'moveFloatPrepare').length, 2, 'a zoom change prepares again');
  h.ev('down', 40, 40); h.viewer.view.zoom = 3; h.hover();
  assert.equal(h.calls.filter(c => c === 'moveFloatPrepare').length, 2, 'not while the press is open');
  h.ev('up', 40, 40);
  for (let i = 0; i < 10; i++) await tick();
  h.cleanup();
});

test('a press queued behind a drag whose commit fails starts after it', async () => {
  let fail = true;
  const h = harness({ ...ok, moveLayerCommit: () => { if (fail) { fail = false; throw new Error('commit failed'); } return doc; } });
  h.ev('down'); h.ev('move', 20, 20); h.ev('up', 20, 20);
  h.ev('down'); h.ev('move', 30, 30); h.ev('up', 30, 30);
  for (let i = 0; i < 15; i++) await tick();
  assert.equal(h.calls.filter(c => c === 'moveLayerBegin').length, 2, h.calls.join());
  assert.equal(h.calls.filter(c => c === 'moveLayerCommit').length, 2, h.calls.join());
  h.cleanup();
});
