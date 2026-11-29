import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync, RawImage } from '../engine-pkg/photobaer_engine.js';
import { tileIds } from '../project.ts';
import { decodeRaf, helperCount, openRaw, runJob, spawnHelpers, type Helper, type HelperMessage, type HelperReply } from './split.ts';

initSync({ module: readFileSync(new URL('../engine-pkg/photobaer_engine_bg.wasm', import.meta.url)) });

// X-Trans pattern rows from the sensor origin (0 R, 1 G, 2 B).
const XT = [1, 1, 0, 1, 1, 2, 1, 1, 2, 1, 1, 0, 2, 0, 1, 0, 2, 1, 1, 1, 2, 1, 1, 0, 1, 1, 0, 1, 1, 2, 0, 2, 1, 2, 0, 1];

// An uncompressed X-Trans RAF of w x h noisy 14-bit samples (bare section, no TIFF).
function raf(w: number, h: number): Uint8Array {
  const enc = new TextEncoder();
  const meta = [0, 0, 0, 2];
  meta.push(0x01, 0x00, 0, 4, h >> 8, h & 255, w >> 8, w & 255);
  meta.push(0x01, 0x31, 0, 36, ...[...XT].reverse());
  const sec = new Uint8Array(w * h * 2);
  let s = 12345;
  for (let i = 0; i < w * h; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const v = 600 + ((i % w) * 37 + Math.floor(i / w) * 23 + (s >>> 20)) % 15000;
    sec[i * 2] = v & 255;
    sec[i * 2 + 1] = v >> 8;
  }
  const head = new Uint8Array(84);
  head.set(enc.encode('FUJIFILMCCD-RAW 0201FF129502X-T99'));
  const offs = [108, 0, 108, meta.length, 108 + meta.length, sec.length];
  const b = new Uint8Array(108 + meta.length + sec.length);
  b.set(head);
  offs.forEach((v, i) => new DataView(b.buffer).setUint32(84 + i * 4, v));
  b.set(meta, 108);
  b.set(sec, 108 + meta.length);
  return b;
}

function pixels(img: RawImage): Uint8Array[] {
  const e = img.develop('{}');
  const out = [...tileIds(e.manifest())].sort((a, b) => a - b).map(id => e.tile_bytes(BigInt(id)));
  e.free();
  img.free();
  return out;
}

// A helper in this thread on this engine instance; `fail` decides per job how it fails instead.
function fake(fail?: (n: number) => 'error' | 'reply' | undefined) {
  let jobs = 0;
  const h: Helper & { terminated: boolean; jobs: () => number } = {
    onmessage: null, onerror: null, onmessageerror: null, terminated: false,
    jobs: () => jobs,
    postMessage(m: HelperMessage) {
      if (!('job' in m)) return;
      const how = fail?.(jobs);
      jobs++;
      setTimeout(() => {
        if (how === 'error') h.onerror?.(new Event('error'));
        else if (how === 'reply') h.onmessage?.({ data: { id: m.id, error: 'boom' } } as MessageEvent<HelperReply>);
        else h.onmessage?.({ data: { id: m.id, out: runJob(m.job) } } as MessageEvent<HelperReply>);
      }, 0);
    },
    terminate() { h.terminated = true; },
  };
  return h;
}

test('helper count leaves one core and caps at four', () => {
  assert.deepEqual([1, 2, 3, 8, 32].map(c => helperCount(c)), [1, 1, 2, 4, 4]);
});

test('bands from helpers give the same image as RawImage', async () => {
  const b = raf(40, 300);
  const want = pixels(new RawImage(b));
  const hs = [fake(), fake()];
  assert.deepEqual(pixels(await decodeRaf(b, hs, {} as WebAssembly.Module)), want);
  assert.ok(hs.every(h => h.terminated) && hs[0].jobs() + hs[1].jobs() === 2);
});

test('a failing helper leaves its bands to the engine, without hanging', async () => {
  const b = raf(40, 530);
  const want = pixels(new RawImage(b));
  for (const how of ['error', 'reply'] as const) {
    const hs = [fake(n => (n === 0 ? how : undefined)), fake()];
    assert.deepEqual(pixels(await decodeRaf(b, hs, {} as WebAssembly.Module)), want, how);
    assert.ok(hs.every(h => h.terminated));
  }
  // No helpers at all.
  assert.deepEqual(pixels(await decodeRaf(b, [], null)), want);
});

test('without Worker a raw opens in this thread', async () => {
  assert.equal(typeof (globalThis as { Worker?: unknown }).Worker, 'undefined');
  const b = raf(40, 300);
  assert.deepEqual(pixels(await openRaw(b)), pixels(new RawImage(b)));
  await assert.rejects(openRaw(new Uint8Array(10)));
});

// A helper whose worker died: it never answers a job, and reports one error `after` ms after it is made
// (no error without `after`).
function dead(after?: number) {
  const h: Helper & { terminated: boolean } = {
    onmessage: null, onerror: null, onmessageerror: null, terminated: false,
    postMessage() {},
    terminate() { h.terminated = true; },
  };
  if (after !== undefined) setTimeout(() => h.onerror?.(new Event('error')), after);
  return h;
}

test('a helper that dies before its jobs, or goes silent, does not hang the open', { timeout: 5000 }, async () => {
  const b = raf(40, 530);
  const want = pixels(new RawImage(b));
  // Dies while the engine module is still compiling, before any job handler is attached.
  const late = new Promise<WebAssembly.Module>(r => setTimeout(() => r({} as WebAssembly.Module), 30));
  const made: ReturnType<typeof dead>[] = [];
  const early = spawnHelpers(2, () => { const h = dead(1); made.push(h); return h; });
  assert.deepEqual(pixels(await decodeRaf(b, [...early, fake()], late)), want);
  assert.ok(made.length === 2 && made.every(h => h.terminated));
  // Never answers and never reports an error: the idle limit ends the round.
  const silent = dead();
  assert.deepEqual(pixels(await decodeRaf(b, [silent], {} as WebAssembly.Module, 50)), want);
  assert.ok(silent.terminated);
});
