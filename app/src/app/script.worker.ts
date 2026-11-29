// Runs one ExtendScript or UXP script (app/scripting.ts starts it); every DOM call blocks on the page's answer.
import { syncClient, type BridgeMessage } from './scriptBridge.ts';
import { runExtendScript, type PickedFile } from './scriptExtendScript.ts';
import { runUxp } from './scriptUxp.ts';

export interface ScriptStart { runtime: 'extendscript' | 'uxp'; name: string; text: string; includes: [string, string][]; files: PickedFile[] }

onmessage = async (e: MessageEvent) => {
  const start = (e.data as { start?: ScriptStart }).start;
  if (!start) return;
  const host = syncClient(m => postMessage(m satisfies BridgeMessage));
  try {
    if (start.runtime === 'extendscript') runExtendScript(start.text, host, { name: start.name, includes: new Map(start.includes), files: start.files });
    else await runUxp(start.text, host);
    postMessage({ done: true });
  } catch (err) {
    postMessage({ done: true, error: err instanceof Error ? err.message : String(err) });
  }
};
