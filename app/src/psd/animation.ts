// Window > Timeline frame animations in PSD, as Photoshop stores them: image resource 4000 ('mani' / 'IRFR' /
// 'AnDs': frames FrIn with FrID and FrDl in 1/100 s, frame set FSts with FsID, FsFr, AFrm and LCnt) and each
// layer's 'shmd' metadata 'mlst' (LaID, LaSt: per frame FrLs, enab, Ofst, blendOptions.Opct). ag-psd reads and
// writes both blocks (`imageResources.animations`, `Layer.animationFrames`); this module maps them to the model.
import type { AnimationFrame, Layer, Psd } from 'ag-psd';
import { resourceHandlersMap } from 'ag-psd/dist/imageResources.js';
import { writeVersionAndDescriptor } from 'ag-psd/dist/descriptor.js';
import { writeSection, writeSignature, writeZeros } from 'ag-psd/dist/psdWriter.js';
import type { Animation, Frame, FrameLayer } from '../app/timeline.ts';
import { ascii, psdResources } from '../app/iccFiles.ts';

interface Node { id: number; children?: Node[] }

const FRAME_SET = 0;

// Resource 4000 as Photoshop writes it (AnDs with AFSt, the active frame set's index, then an 8-byte zero 'Roll'
// block); ag-psd's own writer leaves both out and truncates FrDl. Only 'auto' disposal is written.
resourceHandlersMap[4000].write = (writer, target) => {
  const a = target.animations!;
  writeSignature(writer, 'mani');
  writeSignature(writer, 'IRFR');
  writeSection(writer, 1, () => {
    writeSignature(writer, '8BIM');
    writeSignature(writer, 'AnDs');
    writeSection(writer, 1, () => writeVersionAndDescriptor(writer, '', 'null', {
      AFSt: 0,
      FrIn: a.frames.map(f => ({ FrID: f.id, ...(f.delay ? { FrDl: Math.round(f.delay * 100) } : {}), FrDs: 'FrmD.Auto' })),
      FSts: a.animations.map(s => ({ FsID: s.id, AFrm: s.activeFrame ?? 0, FsFr: s.frames, LCnt: s.repeats ?? 0 })),
    }));
    writeSignature(writer, '8BIM');
    writeSignature(writer, 'Roll');
    writeSection(writer, 1, () => writeZeros(writer, 8));
  });
};

/** Sets the animation resource and each layer's frame states (and its layer id, which LaID refers to) on `psd`,
 * whose `children` mirror `nodes`. Offsets are stored relative to the current frame, whose look the layer
 * records hold. */
export function animationOut(psd: Psd, nodes: Node[], a: Animation) {
  const fid = (i: number) => i + 1;
  psd.imageResources = {
    ...psd.imageResources,
    animations: {
      frames: a.frames.map((f, i) => ({ id: fid(i), delay: f.delay, dispose: 'auto' })),
      animations: [{ id: FRAME_SET, frames: a.frames.map((_, i) => fid(i)), repeats: a.loop, activeFrame: a.current }],
    },
  };
  const walk = (layers: Layer[], ns: Node[]) => ns.forEach((n, k) => {
    const l = layers[k], cur = a.frames[a.current].layers[n.id];
    l.id = n.id;
    if (cur) {
      l.animationFrames = a.frames.flatMap((f, i): AnimationFrame[] => {
        const s = f.layers[n.id];
        return s ? [{ frames: [fid(i)], enable: s.visible, offset: { x: s.dx - cur.dx, y: s.dy - cur.dy }, opacity: s.opacity }] : [];
      });
    }
    if (n.children && l.children) walk(l.children, n.children);
  });
  walk(psd.children ?? [], nodes);
}

/** The animation of a read PSD with layer ids from `ids` (layer record -> engine id), or null. A file only
 * opens with an animation when it has more than one frame or layer frame states, since Photoshop writes a
 * one-frame resource into most files. A resource ag-psd could not read, or that lists unknown frames, warns. */
export function animationIn(psd: Psd, ids: Map<Layer, number>, bytes: Uint8Array, warn: (m: string) => void): Animation | null {
  const res = psd.imageResources?.animations;
  if (!res) {
    if (hasMani(bytes)) warn('the frame animation could not be read and was not opened');
    return null;
  }
  const lost = () => { warn('the frame animation could not be read and was not opened'); return null; };
  const set = res.animations[0];
  const order = set ? set.frames : res.frames.map(f => f.id);
  const delays = new Map(res.frames.map(f => [f.id, f.delay]));
  if (!order.length || order.some(id => !delays.has(id)) || new Set(order).size !== order.length) return lost();
  const states = [...ids].filter(([l]) => l.animationFrames?.length);
  if (order.length < 2 && !states.length) return null;
  const at = new Map(order.map((id, i) => [id, i]));
  const frames: Frame[] = order.map(id => ({ delay: clamp(delays.get(id)!, 0, 3600), layers: {} }));
  for (const [l, id] of ids) {
    // Entries apply in order to the frames they list; a field an entry leaves out keeps the layer's value.
    const per: FrameLayer[] = order.map(() => ({ visible: !l.hidden, opacity: l.opacity ?? 1, dx: 0, dy: 0 }));
    for (const s of l.animationFrames ?? []) {
      for (const f of s.frames ?? []) {
        const i = at.get(f);
        if (i === undefined) continue;
        const p = per[i];
        if (s.enable !== undefined) p.visible = !!s.enable;
        if (s.opacity !== undefined && Number.isFinite(s.opacity)) p.opacity = clamp(s.opacity, 0, 1);
        if (s.offset && Number.isFinite(s.offset.x) && Number.isFinite(s.offset.y)) { p.dx = Math.round(s.offset.x); p.dy = Math.round(s.offset.y); }
      }
    }
    per.forEach((p, i) => { frames[i].layers[id] = p; });
  }
  const current = Math.min(order.length - 1, Math.max(0, Math.trunc(set?.activeFrame ?? 0)));
  const loop = Math.min(65535, Math.max(0, Math.trunc(set?.repeats ?? 0)));
  return { frames, current, loop, boxes: {} };
}

const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);

// Image resource 4000 with the 'mani' signature.
function hasMani(b: Uint8Array) {
  try {
    for (const [id, , , d, n] of psdResources(b)) if (id === 4000 && n >= 4 && ascii(b, d, 4) === 'mani') return true;
  } catch { /* a truncated header has no resources */ }
  return false;
}

const isNum = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A stored animation (autosave JSON) checked field by field, or null when any field is malformed. */
export function parseAnimation(v: unknown): Animation | null {
  if (!isObj(v) || !Array.isArray(v.frames) || !v.frames.length) return null;
  if (!Number.isInteger(v.current) || !isNum(v.current, 0, v.frames.length - 1)) return null;
  if (!Number.isInteger(v.loop) || !isNum(v.loop, 0, 65535)) return null;
  const okLayer = (l: unknown) => isObj(l) && typeof l.visible === 'boolean' && isNum(l.opacity, 0, 1) && isNum(l.dx, -1e9, 1e9) && isNum(l.dy, -1e9, 1e9);
  const okFrame = (f: unknown) => isObj(f) && isNum(f.delay, 0, 3600) && isObj(f.layers) && Object.entries(f.layers).every(([k, l]) => /^\d+$/.test(k) && okLayer(l));
  if (!v.frames.every(okFrame)) return null;
  const okBox = (b: unknown) => b === null || (Array.isArray(b) && b.length === 4 && b.every(x => isNum(x, -1e9, 1e9)));
  const boxes = isObj(v.boxes) && Object.values(v.boxes).every(okBox) ? v.boxes as Animation['boxes'] : {};
  return { frames: v.frames as Frame[], current: v.current as number, loop: v.loop as number, boxes };
}
