// Blocking requests from an ExtendScript/UXP script worker to the page: the worker posts a request with two
// SharedArrayBuffers and waits on Atomics.wait; the page writes the JSON answer into them and notifies.
// An answer larger than the data buffer makes the worker send a bigger one (GROW) before it is written.
import type { ScriptHost } from './scriptDom.ts';

const IDLE = 0, DONE = 1, ERROR = 2, GROW = 3;
const TYPED = '\u0000typed';

export interface SyncRequest { kind: string; op: string | null; args: unknown[]; ctl: SharedArrayBuffer; data: SharedArrayBuffer }
export type BridgeMessage = { sync: SyncRequest } | { grow: SharedArrayBuffer };

// JSON that keeps typed arrays (pixel and histogram results) and maps undefined to null.
export function encode(v: unknown): string {
  return JSON.stringify(v === undefined ? null : v, (_, x) => ArrayBuffer.isView(x) && !(x instanceof DataView)
    ? { [TYPED]: x.constructor.name, v: Array.from(x as unknown as ArrayLike<number | bigint>, n => typeof n === 'bigint' ? n.toString() : n) } : x);
}
const TYPES: Record<string, new (a: ArrayLike<number>) => unknown> = {
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array,
};
export function decode(s: string): unknown {
  return JSON.parse(s, (_, x) => x && typeof x === 'object' && TYPED in x
    ? x[TYPED] === 'BigInt64Array' || x[TYPED] === 'BigUint64Array'
      ? (x[TYPED] === 'BigInt64Array' ? BigInt64Array : BigUint64Array).from((x.v as string[]).map(BigInt))
      : new (TYPES[x[TYPED]] ?? Array as unknown as new (a: ArrayLike<number>) => unknown)(x.v) : x);
}

// Worker side: a ScriptHost whose request blocks until the page answers.
export function syncClient(post: (m: BridgeMessage) => void, size = 1 << 16): ScriptHost {
  const ctl = new Int32Array(new SharedArrayBuffer(8));
  let data = new SharedArrayBuffer(size);
  return {
    request(kind, op = null, args = []) {
      Atomics.store(ctl, 0, IDLE);
      post({ sync: { kind, op, args, ctl: ctl.buffer as SharedArrayBuffer, data } });
      for (;;) {
        Atomics.wait(ctl, 0, IDLE);
        const state = Atomics.load(ctl, 0), len = ctl[1];
        if (state === GROW) {
          data = new SharedArrayBuffer(len);
          Atomics.store(ctl, 0, IDLE);
          post({ grow: data });
          continue;
        }
        // TextDecoder does not read shared memory: copy first.
        const bytes = new Uint8Array(len);
        bytes.set(new Uint8Array(data, 0, len));
        const value = decode(new TextDecoder().decode(bytes));
        if (state === ERROR) throw new Error(String(value));
        return value;
      }
    },
  };
}

function write(ctl: Int32Array, data: SharedArrayBuffer, bytes: Uint8Array, state: number) {
  new Uint8Array(data).set(bytes);
  ctl[1] = bytes.length;
  Atomics.store(ctl, 0, state);
  Atomics.notify(ctl, 0);
}

// Page side: answers each request with `answer` (its error message for a rejection); one request is open at a time.
export function syncServer(answer: (kind: string, op: string | null, args: unknown[]) => Promise<unknown>) {
  let pending: { ctl: Int32Array; bytes: Uint8Array; state: number } | null = null;
  return async (m: BridgeMessage): Promise<void> => {
    if ('grow' in m) {
      if (pending) write(pending.ctl, m.grow, pending.bytes, pending.state);
      pending = null;
      return;
    }
    const { kind, op, args, ctl, data } = m.sync, c = new Int32Array(ctl);
    let state = DONE, value: unknown;
    try {
      value = await answer(kind, op, Array.isArray(args) ? args : []);
    } catch (e) {
      state = ERROR;
      value = e instanceof Error ? e.message : String(e);
    }
    let bytes: Uint8Array;
    try {
      bytes = new TextEncoder().encode(encode(value));
    } catch (e) {
      state = ERROR;
      bytes = new TextEncoder().encode(encode(`The answer to "${kind}" cannot reach the script: ${e instanceof Error ? e.message : String(e)}`));
    }
    if (bytes.length > data.byteLength) {
      pending = { ctl: c, bytes, state };
      c[1] = bytes.length;
      Atomics.store(c, 0, GROW);
      Atomics.notify(c, 0);
      return;
    }
    write(c, data, bytes, state);
  };
}
