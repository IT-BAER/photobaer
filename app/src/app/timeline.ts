// Window > Timeline: the frame animation model and the video time helpers. No engine import: the worker
// reads layer looks from the engine and applies the ops this module returns.

/** What a frame stores per layer: visibility, opacity and the position offset from the layer's base position. */
export interface FrameLayer { visible: boolean; opacity: number; dx: number; dy: number }
/** `delay` in seconds (0 = No Delay). */
export interface Frame { delay: number; layers: Record<number, FrameLayer> }
/** `loop` 0 plays forever, else that many times. `boxes` are the layer bounds the current frame was last seen with. */
export interface Animation { frames: Frame[]; current: number; loop: number; boxes: Record<number, Box | null> }
export type Box = [number, number, number, number];
/** A layer as the document shows it now; `movable` false for groups, adjustments and position-locked layers. */
export interface LayerLook { id: number; visible: boolean; opacity: number; box: Box | null; movable: boolean }
/** One layer change to show another frame; `dx`/`dy` move the layer's pixels. */
export interface FrameOp { id: number; visible?: boolean; opacity?: number; dx: number; dy: number }

/** The frame delay menu, in seconds; 0 is No Delay. */
export const DELAYS = [0, 0.1, 0.2, 0.5, 1, 2, 5, 10] as const;
/** The looping menu: Once, 3 Times, Forever (0). */
export const LOOPS = [1, 3, 0] as const;

const look = (l: LayerLook): FrameLayer => ({ visible: l.visible, opacity: l.opacity, dx: 0, dy: 0 });

/** Create Frame Animation: one frame showing the document as it is, looping forever. */
export function createAnimation(looks: LayerLook[]): Animation {
  return { frames: [{ delay: 0, layers: Object.fromEntries(looks.map(l => [l.id, look(l)])) }], current: 0, loop: 0, boxes: boxesOf(looks) };
}

const boxesOf = (looks: LayerLook[]) => Object.fromEntries(looks.map(l => [l.id, l.box]));
const clone = (f: Frame): Frame => ({ delay: f.delay, layers: Object.fromEntries(Object.entries(f.layers).map(([k, v]) => [k, { ...v }])) });

/** Records an edit made while frame `current` is selected. Visibility, opacity and a pure move (the bounds kept
 * their size) land in that frame only; new layers join every frame as shown, deleted layers leave every frame. */
export function syncAnimation(a: Animation, looks: LayerLook[]): Animation {
  const frames = a.frames.map(clone), cur = frames[a.current];
  const ids = new Set(looks.map(l => l.id));
  for (const f of frames) for (const k of Object.keys(f.layers)) if (!ids.has(Number(k))) delete f.layers[Number(k)];
  for (const l of looks) {
    const old = cur.layers[l.id];
    if (!old) {
      for (const f of frames) f.layers[l.id] = look(l);
      continue;
    }
    const b0 = a.boxes[l.id], b1 = l.box;
    const moved = l.movable && b0 && b1 && b0[2] === b1[2] && b0[3] === b1[3] ? [b1[0] - b0[0], b1[1] - b0[1]] : [0, 0];
    cur.layers[l.id] = { visible: l.visible, opacity: l.opacity, dx: old.dx + moved[0], dy: old.dy + moved[1] };
  }
  return { ...a, frames, boxes: boxesOf(looks) };
}

/** The layer changes that turn the current frame's look into frame `to`'s. */
export function frameOps(a: Animation, to: number, looks: LayerLook[]): FrameOp[] {
  const from = a.frames[a.current].layers, target = a.frames[to]?.layers;
  if (!target) throw new Error(`no frame ${to + 1}`);
  const ops: FrameOp[] = [];
  for (const l of looks) {
    const t = target[l.id], f = from[l.id];
    if (!t || !f) continue;
    const op: FrameOp = { id: l.id, dx: l.movable ? t.dx - f.dx : 0, dy: l.movable ? t.dy - f.dy : 0 };
    if (t.visible !== l.visible) op.visible = t.visible;
    if (t.opacity !== l.opacity) op.opacity = t.opacity;
    if (op.visible !== undefined || op.opacity !== undefined || op.dx || op.dy) ops.push(op);
  }
  return ops;
}

/** New Frame: a copy of the selected frame inserted after it and selected (the document look is unchanged). */
export function addFrame(a: Animation): Animation {
  const frames = a.frames.map(clone);
  frames.splice(a.current + 1, 0, clone(frames[a.current]));
  return { ...a, frames, current: a.current + 1 };
}

/** Delete Frame: removes frame `i` (never the last one left). The caller first shows `next` when `i` is selected. */
export function deleteFrame(a: Animation, i: number): Animation {
  if (a.frames.length < 2) throw new Error('An animation needs at least one frame.');
  const frames = a.frames.filter((_, k) => k !== i);
  const current = a.current > i ? a.current - 1 : Math.min(a.current, frames.length - 1);
  return { ...a, frames, current };
}

/** The frame shown after deleting frame `i` while it is selected: the one after it, else the one before. */
export const nextAfterDelete = (a: Animation, i: number) => (i + 1 < a.frames.length ? i + 1 : i - 1);

export function setDelay(a: Animation, frames: number[], delay: number): Animation {
  if (!(delay >= 0) || delay > 3600) throw new Error('The frame delay must be between 0 and 3600 seconds.');
  return { ...a, frames: a.frames.map((f, i) => (frames.includes(i) ? { ...clone(f), delay } : f)) };
}

export function setLoop(a: Animation, loop: number): Animation {
  if (!Number.isInteger(loop) || loop < 0 || loop > 65535) throw new Error('The loop count must be 0 (Forever) to 65535.');
  return { ...a, loop };
}

const cs = (delay: number) => Math.round(delay * 100);
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** Play length (sum of the delays, in centisecond steps like GIF) and the frame rate whose frames land on every
 * frame change; 30 fps when no frame has a delay. */
export function framesTiming(delays: number[]): { duration: number; fps: number } {
  const steps = delays.map(cs).filter(d => d > 0);
  return { duration: steps.reduce((s, d) => s + d, 0) / 100, fps: steps.length ? 100 / steps.reduce(gcd) : VIDEO_FPS };
}

/** The frame shown at `t` seconds of playback: No Delay frames are skipped, past the end it is the last frame. */
export function frameAt(delays: number[], t: number): number {
  let end = 0;
  const at = Math.round(t * 100);
  for (let i = 0; i < delays.length; i++) {
    end += cs(delays[i]);
    if (cs(delays[i]) > 0 && at < end) return i;
  }
  return delays.length - 1;
}

// ---------- video layers ----------

/** Frames per second of the video timeline: the browser does not report a video's frame rate. */
export const VIDEO_FPS = 30;

/** The start time of the video frame that shows at `t` seconds, clamped into the clip. */
export function frameTime(t: number, duration: number, fps = VIDEO_FPS): number {
  const last = Math.max(0, Math.ceil(duration * fps) - 1);
  const n = Math.min(last, Math.max(0, Math.floor(t * fps + 1e-6)));
  return n / fps;
}

/** Timeline timecode h:mm:ss:ff. */
export function timecode(t: number, fps = VIDEO_FPS): string {
  const n = Math.round(t * fps), f = n % fps, s = Math.floor(n / fps);
  const p = (v: number) => String(v).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(f)}`;
}

/** A canvas-sized placement of a `vw` x `vh` video: native size centered, scaled down to fit when larger. */
export function videoPlacement(vw: number, vh: number, w: number, h: number): { x: number; y: number; w: number; h: number } {
  const s = Math.min(1, w / vw, h / vh), pw = Math.max(1, Math.round(vw * s)), ph = Math.max(1, Math.round(vh * s));
  return { x: Math.round((w - pw) / 2), y: Math.round((h - ph) / 2), w: pw, h: ph };
}
