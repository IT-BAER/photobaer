// File > Open of a RAF with its compressed blocks and X-Trans demosaic bands spread over helper workers,
// each running the same engine module; what a helper does not deliver the engine computes itself, so the
// image is the same as `new RawImage(bytes)`.
import { RawImage, RawXtrans, raf_block, xtrans_band } from '../engine-pkg/photobaer_engine.js';

export type Job =
  | { kind: 'block'; head: Uint8Array; bits: Uint8Array; pattern: Uint8Array; index: number }
  | { kind: 'band'; rows: Float32Array; width: number; height: number; pattern: Uint8Array; wb: Float32Array; y0: number; y1: number };

export type HelperMessage = { module: WebAssembly.Module } | { id: number; job: Job };
export type HelperReply = { id: number; out?: Uint16Array | Float32Array; error?: string };

/** One job in this engine instance (helpers run it on theirs). */
export function runJob(j: Job): Uint16Array | Float32Array {
  return j.kind === 'block' ? raf_block(j.head, j.bits, j.pattern, j.index) : xtrans_band(j.rows, j.width, j.height, j.pattern, j.wb, j.y0, j.y1);
}

export interface Helper {
  postMessage(m: HelperMessage, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<HelperReply>) => void) | null;
  onerror: ((e: Event) => void) | null;
  onmessageerror: ((e: MessageEvent) => void) | null;
  terminate(): void;
}

export function helperCount(cores = globalThis.navigator?.hardwareConcurrency ?? 1): number {
  return Math.min(4, Math.max(1, cores - 1));
}

function jobBuffers(j: Job): Transferable[] {
  return j.kind === 'block' ? [j.head.buffer, j.bits.buffer, j.pattern.buffer] : [j.rows.buffer, j.pattern.buffer, j.wb.buffer];
}

// Helpers whose worker reported an error; a dead worker never answers, so it gets no jobs.
const dead = new WeakSet<Helper>();
const watch = (h: Helper) => { h.onmessage = null; h.onerror = h.onmessageerror = () => { dead.add(h); }; };

/**
 * Runs `count` jobs (`make(i)` builds job i) on `helpers`, handing each result to `put(i, out)`. The first
 * helper failure, a dead helper, or `idleMs` without a reply stops the round: jobs not put stay for the
 * engine to compute.
 */
export function runJobs(helpers: Helper[], count: number, make: (i: number) => Job, put: (i: number, out: Uint16Array | Float32Array) => void, idleMs = 30000): Promise<boolean> {
  return new Promise(resolve => {
    let next = 0, busy = 0, done = false, timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const h of helpers) watch(h);
      resolve(ok);
    };
    const idle = () => { clearTimeout(timer); timer = setTimeout(() => finish(false), idleMs); };
    const feed = (h: Helper) => {
      if (done) return;
      if (next >= count) {
        if (busy === 0) finish(true);
        return;
      }
      const id = next++;
      busy++;
      try {
        const job = make(id);
        h.postMessage({ id, job }, jobBuffers(job));
      } catch {
        finish(false);
      }
    };
    for (const h of helpers) {
      h.onmessage = e => {
        idle();
        busy--;
        const { id, out, error } = e.data;
        if (error !== undefined || !out) return finish(false);
        try {
          put(id, out);
        } catch {
          return finish(false);
        }
        feed(h);
      };
      h.onerror = h.onmessageerror = () => finish(false);
    }
    if (count === 0 || helpers.length === 0) return finish(count === 0);
    if (helpers.some(h => dead.has(h))) return finish(false);
    idle();
    for (const h of helpers) feed(h);
  });
}

/** `count` helpers from `spawn`; `decodeRaf` sends them the engine module. */
export function spawnHelpers(count: number, spawn: () => Helper): Helper[] {
  const helpers: Helper[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const h = spawn();
      watch(h);
      helpers.push(h);
    }
  } catch {
    // Fewer helpers (or none): the engine computes what they leave.
  }
  return helpers;
}

/**
 * Decodes a RAF through `helpers` running engine module `module` (terminated before returning); the
 * engine computes what they leave, and everything without the module.
 */
export async function decodeRaf(bytes: Uint8Array, helpers: Helper[], module: WebAssembly.Module | Promise<WebAssembly.Module> | null, idleMs?: number): Promise<RawImage> {
  let x: RawXtrans | null = null;
  try {
    x = new RawXtrans(bytes);
    const r = x;
    const m = await Promise.resolve(module).catch(() => null);
    let live = m ? helpers.filter(h => !dead.has(h)) : [];
    try {
      for (const h of live) h.postMessage({ module: m! });
    } catch {
      live = [];
    }
    // After a failure a helper may still answer an old job: the next round goes without helpers.
    const head = r.block_head(), pattern = r.block_pattern();
    if (!await runJobs(live, r.blocks(), i => ({ kind: 'block', head: head.slice(), bits: r.block_input(i), pattern: pattern.slice(), index: i }), (i, out) => r.put_block(i, out as Uint16Array), idleMs)) live = [];
    r.develop();
    if (r.bands() > 0) {
      const [width, height, pat, wb] = [r.width(), r.height(), r.pattern(), r.white_balance()];
      await runJobs(live, r.bands(), i => {
        const [y0, y1] = r.band_rows(i);
        return { kind: 'band', rows: r.band_input(i), width, height, pattern: pat.slice(), wb: wb.slice(), y0, y1 };
      }, (i, out) => r.put_band(i, out as Float32Array), idleMs);
    }
    x = null;
    return r.finish();
  } finally {
    x?.free();
    for (const h of helpers) h.terminate();
  }
}

// The engine module for helpers, compiled once from the file `init` loads.
let compiled: Promise<WebAssembly.Module> | null = null;
function engineModule(): Promise<WebAssembly.Module> {
  if (!compiled) {
    compiled = fetch(new URL('../engine-pkg/photobaer_engine_bg.wasm', import.meta.url)).then(r => r.arrayBuffer()).then(b => WebAssembly.compile(b));
    compiled.catch(() => { compiled = null; });
  }
  return compiled;
}

const RAF_MAGIC = new TextEncoder().encode('FUJIFILMCCD-RAW');
const isRaf = (b: Uint8Array) => b.length >= RAF_MAGIC.length && RAF_MAGIC.every((c, i) => b[i] === c);

/** Opens camera raw `bytes`; a RAF (by content, like RawImage) goes through helper workers when this runtime has them. */
export async function openRaw(bytes: Uint8Array): Promise<RawImage> {
  if (!isRaf(bytes) || typeof Worker === 'undefined') return new RawImage(bytes);
  // Compiling and booting run while this thread parses the file.
  const module = engineModule();
  const spawn = () => new Worker(new URL('./split.worker.ts', import.meta.url), { type: 'module' }) as unknown as Helper;
  return decodeRaf(bytes, spawnHelpers(helperCount(), spawn), module);
}
