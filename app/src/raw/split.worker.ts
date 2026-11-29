// A RAF decode helper: its own instance of the engine module the opening worker sends, running the jobs
// of `split.ts`.
import init from '../engine-pkg/photobaer_engine.js';
import { runJob, type HelperMessage, type HelperReply } from './split.ts';

const scope = self as unknown as { onmessage: ((e: MessageEvent<HelperMessage>) => void) | null; postMessage(m: HelperReply, transfer?: Transferable[]): void };
// Jobs come after the module, so they wait for it.
let boot!: (m: WebAssembly.Module) => void, fail!: (e: Error) => void;
const ready = new Promise<WebAssembly.Module>((r, j) => { boot = r; fail = j; }).then(m => init({ module_or_path: m }));
ready.catch(() => {});
// A module that cannot be received makes every job answer with an error instead of waiting.
(self as unknown as { onmessageerror: (() => void) | null }).onmessageerror = () => fail(new Error('The engine module could not be received.'));

scope.onmessage = async e => {
  const m = e.data;
  if ('module' in m) {
    boot(m.module);
    return;
  }
  try {
    await ready;
    const out = runJob(m.job);
    scope.postMessage({ id: m.id, out }, [out.buffer]);
  } catch (err) {
    scope.postMessage({ id: m.id, error: (err as Error)?.message ?? String(err) });
  }
};
