import { useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { i18n } from './i18n/index.ts';
import { client } from './client.ts';
import type { DocInfo } from './worker/types.ts';
import { audioTrack } from './app/audioTrack.ts';
import { fileStem } from './app/webExport.ts';
import { clipRgba } from './app/videoSession.ts';
import {
  browserEnv, download, extOf, pickTarget, renderRange, renderVideo, supportedFormats, timelineInfo,
  type Picked, type RenderClient, type RenderRange, type TimelineInfo, type VideoFormat,
} from './app/videoRender.ts';

const rc = client as unknown as RenderClient;
const FORMAT_LABEL: Record<VideoFormat, string> = { 'webm-vp9': 'WebM (VP9)', 'webm-vp8': 'WebM (VP8)', 'mp4-h264': 'MP4 (H.264)' };
const RATES = [24, 25, 30, 60];
const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

/** The time the Timeline shows now: the start of the selected frame, or the video playhead. */
export function currentTime(doc: DocInfo) {
  const tl = doc.timeline;
  if (tl.frames) return tl.frames.slice(0, tl.current).reduce((a, d) => a + d, 0);
  return tl.video?.time ?? tl.videos[0]?.time ?? 0;
}

// The video layers' frames at `t`: the worker names each layer's source time, the main thread decodes it.
async function videoFrames(doc: DocInfo, t: number) {
  const out: Record<number, Uint8Array> = {};
  for (const v of await client.call('timelineVideoTimes', t)) {
    const px = await clipRgba(doc.key, v.id, v.time, doc.width, doc.height);
    if (px) out[v.id] = px;
  }
  return out;
}
// Back to the Timeline's own look: the video playhead with its frames, or the selected animation frame.
async function restoreTimeline(doc: DocInfo) {
  const at = doc.timeline.video?.time;
  return at === undefined ? client.call('playStop') : client.call('setTimelineTime', at, await videoFrames(doc, at));
}

// File > Export > Render Video: renders the Timeline (frame animation or video) to WebM or MP4 in the browser.
function RenderVideoDialog({ doc, onClose }: { doc: DocInfo; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const env = useRef((() => { const e = browserEnv(rc); return e && { ...e, frames: (t: number) => videoFrames(doc, t), restore: () => restoreTimeline(doc) }; })()).current;
  const [info, setInfo] = useState<TimelineInfo | null>(null);
  const [formats, setFormats] = useState<VideoFormat[] | null>(null);
  const [name, setName] = useState(doc.name.replace(/\.[^.]+$/, ''));
  const [format, setFormat] = useState<VideoFormat>('webm-vp9');
  const [custom, setCustom] = useState(false);
  const [size, setSize] = useState([even(doc.width), even(doc.height)]);
  const [rate, setRate] = useState<number | null>(null);
  const [range, setRange] = useState<RenderRange['kind']>('all');
  const [inOut, setInOut] = useState([0, 0]);
  const [quality, setQuality] = useState(80);
  const track = audioTrack(doc.key);
  const [audio, setAudio] = useState(track.clips.length > 0);
  const [done, setDone] = useState<[number, number] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  const w = custom ? even(size[0]) : even(doc.width), h = custom ? even(size[1]) : even(doc.height);
  const fps = rate ?? info?.fps ?? 30;
  useEffect(() => { ref.current?.showModal(); }, []);
  useEffect(() => {
    void timelineInfo(rc).then(i => { setInfo(i); setInOut([i.workStart, i.workEnd]); }, e => setMessage((e as Error).message));
  }, []);
  useEffect(() => {
    if (!env) return;
    let live = true;
    void supportedFormats(env, w, h, fps).then(f => {
      if (!live) return;
      setFormats(f);
      if (f.length && !f.includes(format)) setFormat(f[0]);
    });
    return () => { live = false; };
  }, [w, h, fps]);

  const rendering = done !== null;
  const span = info ? renderRange(info, range === 'custom' ? { kind: 'custom', start: inOut[0], end: inOut[1] } : { kind: range }) : [0, 0];
  const noTimeline = info !== null && (info.mode === null || info.duration <= 0);
  const docFps = info?.fps ?? 30, seconds = Math.max(0, span[1] - span[0]).toFixed(2), [frame, frames] = done ?? [0, 0];

  async function render() {
    if (!env || !info) return;
    const ext = extOf(format), mime = format === 'mp4-h264' ? 'video/mp4' : 'video/webm', file = `${fileStem(name || doc.name, new Set())}.${ext}`;
    setMessage(null);
    let target: Picked | 'cancel';
    try { target = await pickTarget(file, ext, mime); } catch (e) { setMessage((e as Error).message); return; }
    if (target === 'cancel') return;
    const ac = new AbortController();
    abort.current = ac;
    setDone([0, 0]);
    try {
      const r = await renderVideo({
        format, width: w, height: h, docWidth: doc.width, docHeight: doc.height, fps, quality, restoreAt: currentTime(doc),
        range: range === 'custom' ? { kind: 'custom', start: inOut[0], end: inOut[1] } : { kind: range },
        audio: audio ? track : null,
      }, env, (d, n) => setDone([d, n]), ac.signal);
      if (!r) return;
      if (target) await target.write(r.blob); else download(r.blob, file);
      if (r.audio) onClose();
      else setMessage(t`This browser cannot encode audio for this format. The video was saved without sound.`);
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      abort.current = null;
      setDone(null);
    }
  }

  const num = (v: number, set: (n: number) => void, min: number, step: number, label: string) => (
    <input type="number" aria-label={label} min={min} step={step} value={v} disabled={rendering} onChange={e => set(Number(e.currentTarget.value))} />
  );

  return (
    <dialog ref={ref} className="render-video-dialog" onCancel={e => { e.preventDefault(); if (rendering) abort.current?.abort(); else onClose(); }}>
      <form onSubmit={e => { e.preventDefault(); void render(); }}>
        <h2><Trans>Render Video</Trans></h2>
        {!env ? (
          <p className="hint bad" role="alert"><Trans>This browser cannot encode video (WebCodecs is missing). Use a current Chrome or Edge.</Trans></p>
        ) : noTimeline ? (
          <p className="hint bad" role="alert"><Trans>The document has no timeline. Create a frame animation or add a video layer first.</Trans></p>
        ) : (
          <>
            <label><Trans>Name:</Trans> <input value={name} disabled={rendering} onChange={e => setName(e.currentTarget.value)} /></label>
            <label><Trans>Format:</Trans>{' '}
              <select value={format} disabled={rendering || !formats?.length} onChange={e => setFormat(e.currentTarget.value as VideoFormat)}>
                {(formats ?? []).map(f => <option key={f} value={f}>{FORMAT_LABEL[f]}</option>)}
              </select>
            </label>
            {formats && !formats.length && <p className="hint bad" role="alert"><Trans>This browser cannot encode WebM or MP4 video at this size.</Trans></p>}
            <fieldset className="stroke-location">
              <legend><Trans>Size</Trans></legend>
              <label><input type="radio" checked={!custom} disabled={rendering} onChange={() => setCustom(false)} /> <Trans>Document Size ({w} x {h})</Trans></label>
              <label><input type="radio" checked={custom} disabled={rendering} onChange={() => setCustom(true)} /> <Trans>Custom</Trans></label>
              {custom && <span>{num(size[0], n => setSize([n, size[1]]), 2, 2, t`Width`)} x {num(size[1], n => setSize([size[0], n]), 2, 2, t`Height`)}</span>}
            </fieldset>
            <label><Trans>Frame Rate:</Trans>{' '}
              <select value={rate ?? 'doc'} disabled={rendering} onChange={e => setRate(e.currentTarget.value === 'doc' ? null : Number(e.currentTarget.value))}>
                <option value="doc">{t`Document Frame Rate (${docFps} fps)`}</option>
                {RATES.map(r => <option key={r} value={r}>{t`${r} fps`}</option>)}
              </select>
            </label>
            <fieldset className="stroke-location">
              <legend><Trans>Range</Trans></legend>
              <label><input type="radio" checked={range === 'all'} disabled={rendering} onChange={() => setRange('all')} /> <Trans>All Frames</Trans></label>
              <label><input type="radio" checked={range === 'work'} disabled={rendering} onChange={() => setRange('work')} /> <Trans>Work Area</Trans></label>
              <label><input type="radio" checked={range === 'custom'} disabled={rendering} onChange={() => setRange('custom')} /> <Trans>In and Out (seconds)</Trans></label>
              {range === 'custom' && <span>{num(inOut[0], n => setInOut([n, inOut[1]]), 0, 0.01, t`In point`)} – {num(inOut[1], n => setInOut([inOut[0], n]), 0, 0.01, t`Out point`)}</span>}
            </fieldset>
            <label><Trans>Quality:</Trans> <input type="range" min={0} max={100} value={quality} disabled={rendering} onChange={e => setQuality(Number(e.currentTarget.value))} /> {quality}</label>
            <label><input type="checkbox" checked={audio} disabled={rendering || !track.clips.length} onChange={e => setAudio(e.currentTarget.checked)} /> <Trans>Audio</Trans></label>
            <p className="hint">{t`${seconds} seconds`}</p>
            {done && <p><progress max={frames || 1} value={frame} /> <Trans>Frame {frame} of {frames}</Trans></p>}
          </>
        )}
        {message && <p className="hint bad" role="alert">{message}</p>}
        <div className="actions">
          <button type="button" onClick={() => (rendering ? abort.current?.abort() : onClose())}><Trans>Cancel</Trans></button>
          {env && !noTimeline && <button type="submit" className="primary" disabled={rendering || !info || !formats?.length}><Trans>Render</Trans></button>}
        </div>
      </form>
    </dialog>
  );
}

let root: Root | null = null;
/** Opens File > Export > Render Video for `doc` in its own root, so no app state is needed to host it. */
export function openRenderVideo(doc: DocInfo) {
  const host = document.getElementById('render-video-root') ?? document.body.appendChild(Object.assign(document.createElement('div'), { id: 'render-video-root' }));
  root ??= createRoot(host);
  const close = () => root?.render(null);
  root.render(<I18nProvider i18n={i18n}><RenderVideoDialog key={`${doc.key}:${Date.now()}`} doc={doc} onClose={close} /></I18nProvider>);
}
