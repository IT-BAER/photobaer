import { client } from '../client.ts';
import type { Active } from '../LayersPanel.tsx';
import { selectCreated, type Run } from './helpers.ts';
import { embedIcc } from './iccFiles.ts';

type Clip = { w: number; h: number; data: ArrayBuffer; icc?: Uint8Array };

// The Paste Profile Mismatch question (set by the app): convert, keep the numbers, or null to cancel.
let askPasteProfile: (source: string, doc: string) => Promise<'convert' | 'keep' | null> = async () => 'convert';
export function setPasteProfileQuestion(ask: typeof askPasteProfile) { askPasteProfile = ask; }
// The same question for layers imported from another document.
export const askLayerProfile = (source: string, doc: string) => askPasteProfile(source, doc);
export type PasteMode = 'paste' | 'inPlace' | 'into' | 'outside';

// Edit > Copy / Copy Merged / Cut, then the copied pixels as PNG on the system clipboard. The write starts
// before the worker answers so the key press still counts as user activation; any failure leaves the internal clipboard.
// `bg`: what Cut leaves on the Background layer.
export function copy(run: Run, active: Active, merged: boolean, cut: boolean, bg?: [number, number, number]) {
  const r = client.call('copy', active.id, merged, cut, bg);
  const png = r.then(d => {
    const { clip } = d as { clip: Clip };
    const c = new OffscreenCanvas(clip.w, clip.h);
    c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(clip.data), clip.w, clip.h), 0, 0);
    // The copied document's profile goes along as the PNG's iCCP chunk.
    return c.convertToBlob({ type: 'image/png' }).then(async b => clip.icc?.length
      ? new Blob([await embedIcc(new Uint8Array(await b.arrayBuffer()), 'image/png', clip.icc) as Uint8Array<ArrayBuffer>], { type: 'image/png' })
      : b);
  });
  png.catch(() => {});
  try { navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).catch(() => {}); } catch { /* no async clipboard */ }
  return run(cut ? 'Cutting…' : null, () => r);
}

// The first image on the system clipboard (may prompt for permission), or null.
async function systemImage(): Promise<Uint8Array | null> {
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find(t => t.startsWith('image/'));
      if (type) return new Uint8Array(await (await item.getType(type)).arrayBuffer());
    }
  } catch { /* denied or unavailable */ }
  return null;
}

// Edit > Paste variants. `bytes`: a paste event's image (null: the event had none); otherwise the internal
// clipboard, and from the menu (undefined) the system clipboard when that is empty.
export function paste(run: Run, active: Active | null, mode: PasteMode, bytes?: Uint8Array | null) {
  return run(null, async () => {
    const call = async (b: Uint8Array | null) => {
      const r = await client.call('paste', active?.id ?? 0, mode, b);
      const q = (r as { ask?: { source: string; doc: string } }).ask;
      const a = q && await askPasteProfile(q.source, q.doc);
      return { r: a ? await client.call('paste', active?.id ?? 0, mode, b, a) : r, asked: !!q };
    };
    const { r, asked } = await call(bytes ?? null);
    const b = !r.pasted && !asked && bytes === undefined ? await systemImage() : null;
    return b ? (await call(b)).r : r;
  }, d => (d as { created?: number }).created ? selectCreated(d) : active);
}
