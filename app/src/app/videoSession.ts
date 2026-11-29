// Video layers in the main thread: the browser decodes the clip (HTMLVideoElement); the worker only gets the
// canvas-sized RGBA of the frame at the playhead. Clips live for the session only, keyed by tab and layer.
import { frameTime, videoPlacement } from './timeline.ts';

const clips = new Map<string, HTMLVideoElement>();
const key = (doc: string, id: number) => `${doc}:${id}`;

export function loadVideo(file: File): Promise<HTMLVideoElement> {
  const v = Object.assign(document.createElement('video'), { muted: true, preload: 'auto', playsInline: true, src: URL.createObjectURL(file) });
  return new Promise((resolve, reject) => {
    v.onloadeddata = () => resolve(v);
    v.onerror = () => { URL.revokeObjectURL(v.src); reject(new Error('The browser cannot play this video file.')); };
  });
}

export const keepVideo = (doc: string, id: number, v: HTMLVideoElement) => clips.set(key(doc, id), v);
export const hasVideo = (doc: string, id: number) => clips.has(key(doc, id));

/** The frame at `t` seconds drawn onto a `w` x `h` canvas (native size centered, fit when larger). */
export async function videoRgba(v: HTMLVideoElement, t: number, w: number, h: number): Promise<Uint8Array> {
  const at = frameTime(t, v.duration);
  if (Math.abs(v.currentTime - at) > 1e-4) {
    const seeked = new Promise(r => v.addEventListener('seeked', r, { once: true }));
    v.currentTime = at;
    await seeked;
  }
  const c = new OffscreenCanvas(w, h), ctx = c.getContext('2d')!, p = videoPlacement(v.videoWidth, v.videoHeight, w, h);
  ctx.drawImage(v, p.x, p.y, p.w, p.h);
  return new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer);
}

/** The frame of a kept clip at `t`, or null when this session has no clip for the layer. */
export async function clipRgba(doc: string, id: number, t: number, w: number, h: number): Promise<Uint8Array | null> {
  const v = clips.get(key(doc, id));
  return v ? videoRgba(v, t, w, h) : null;
}
