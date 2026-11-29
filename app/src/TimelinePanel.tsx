import { useEffect, useRef, useState } from 'react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { ChevronLeft, ChevronRight, Copy, Play, SkipBack, Square, Trash2 } from 'lucide-react';
import { client } from './client.ts';
import type { DocInfo } from './engine.worker.ts';
import { DELAYS, LOOPS, timecode, VIDEO_FPS } from './app/timeline.ts';
import { clipRgba } from './app/videoSession.ts';

type Pending = Promise<DocInfo | null>;
type Call = () => Pending;
interface Run { (label: string | null, p: Call): Promise<void> }
type Thumb = { w: number; h: number; data: ArrayBuffer };

const ICON = { size: 16, strokeWidth: 1.75 };
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

function delayLabel(seconds: number) {
  return seconds === 0 ? t`No delay` : t`${seconds} sec.`;
}

function loopLabel(count: number) {
  return count === 0 ? t`Forever` : count === 1 ? t`Once` : count === 3 ? t`3 Times` : t`${count} Times`;
}

// Window > Timeline: a frame animation (frames with thumbnails, delays, looping, playback), or a time ruler with
// a playhead when the document has video layers.
export function TimelinePanel({ doc, run }: { doc: DocInfo; run: Run }) {
  const tl = doc.timeline;
  const [thumbs, setThumbs] = useState<Thumb[]>([]);
  const [other, setOther] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const playRef = useRef(false);
  const frames = tl.frames;

  useEffect(() => {
    if (!frames || playing) return;
    let live = true;
    const id = setTimeout(() => void client.call('frameThumbs', 48).then(r => { if (live) setThumbs(r); }, () => {}), 150);
    return () => { live = false; clearTimeout(id); };
  }, [doc.docId, doc.version, frames?.length, playing]);
  useEffect(() => () => { playRef.current = false; }, []);

  const duration = Math.max(0, ...tl.videos.map(v => v.duration));
  async function seek(at: number) {
    setTime(at);
    for (const v of tl.videos) {
      const px = await clipRgba(doc.key, v.id, at, doc.width, doc.height);
      if (px) await run(null, () => client.call('videoFrame', v.id, at, px));
    }
  }

  async function play() {
    if (playRef.current) { playRef.current = false; return; }
    playRef.current = true;
    setPlaying(true);
    try {
      if (tl.videos.length) {
        for (let at = time; playRef.current && at <= duration; at += 1 / VIDEO_FPS) { const t0 = performance.now(); await seek(at); await wait(1000 / VIDEO_FPS - (performance.now() - t0)); }
        return;
      }
      for (let pass = 0; playRef.current && (tl.loop === 0 || pass < tl.loop); pass++) {
        for (let i = 0; playRef.current && i < frames!.length; i++) {
          await run(null, () => client.call('playFrame', i));
          await wait(Math.max(frames![i], 1 / 30) * 1000);
        }
      }
    } finally {
      playRef.current = false;
      setPlaying(false);
      if (!tl.videos.length) await run(null, () => client.call('playStop'));
    }
  }

  const select = (i: number) => frames && i >= 0 && i < frames.length && void run(null, () => client.call('selectFrame', i));
  const playButton = (
    <button aria-label={playing ? t`Stop animation` : t`Play animation`} title={playing ? t`Stop animation` : t`Play animation`} onClick={() => void play()}>
      {playing ? <Square {...ICON} /> : <Play {...ICON} />}
    </button>
  );

  return (
    <div className="layers-panel timeline-panel">
      <div className="panel-tabs"><span className="panel-tab"><Trans>Timeline</Trans></span></div>
      {tl.videos.length > 0 ? (
        <div className="timeline-video">
          <div className="timeline-ruler" aria-hidden>
            {Array.from({ length: Math.floor(duration) + 1 }, (_, s) => <span key={s} style={{ left: `${duration ? (s / duration) * 100 : 0}%` }}>{s}s</span>)}
          </div>
          <input type="range" aria-label={t`Current time`} min={0} max={duration} step={1 / VIDEO_FPS} value={time} disabled={playing}
            onChange={e => void seek(Number(e.currentTarget.value))} />
          <div className="timeline-time">{timecode(time)} / {timecode(duration)}</div>
          <div className="layers-footer">
            <button aria-label={t`Go to first frame`} title={t`Go to first frame`} disabled={playing} onClick={() => void seek(0)}><SkipBack {...ICON} /></button>
            {playButton}
          </div>
        </div>
      ) : !frames ? (
        <div className="timeline-empty">
          <button onClick={() => void run(null, () => client.call('createFrameAnimation'))}><Trans>Create Frame Animation</Trans></button>
        </div>
      ) : (
        <>
          <div className="timeline-frames" role="listbox" aria-label={t`Frames`}>
            {frames.map((d, i) => {
              const th = thumbs[i];
              return (
                <div key={i} role="option" aria-selected={i === tl.current} className={`timeline-frame${i === tl.current ? ' selected' : ''}`} onClick={() => select(i)}>
                  <span className="timeline-frame-no">{i + 1}</span>
                  <canvas className="timeline-thumb" ref={c => {
                    if (!c || !th) return;
                    c.width = th.w; c.height = th.h;
                    c.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(th.data), th.w, th.h), 0, 0);
                  }} />
                  {other === i ? (
                    <input type="number" min={0} max={3600} step={0.01} defaultValue={d} autoFocus aria-label={t`Frame delay in seconds`}
                      onClick={e => e.stopPropagation()}
                      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setOther(null); }}
                      onBlur={e => { const v = Number(e.currentTarget.value); setOther(null); if (v >= 0 && v !== d) void run(null, () => client.call('setFrameDelay', [i], v)); }} />
                  ) : (
                    <select aria-label={t`Frame delay`} value={d} onClick={e => e.stopPropagation()}
                      onChange={e => { const v = e.currentTarget.value; if (v === 'other') setOther(i); else void run(null, () => client.call('setFrameDelay', [i], Number(v))); }}>
                      {[...DELAYS, ...(DELAYS.includes(d as typeof DELAYS[number]) ? [] : [d])].map(v => <option key={v} value={v}>{delayLabel(v)}</option>)}
                      <option value="other">{t`Other…`}</option>
                    </select>
                  )}
                </div>
              );
            })}
          </div>
          <div className="layers-footer">
            <select aria-label={t`Looping`} value={tl.loop} disabled={playing} onChange={e => void run(null, () => client.call('setFrameLoop', Number(e.currentTarget.value)))}>
              {[...LOOPS, ...(LOOPS.includes(tl.loop as typeof LOOPS[number]) ? [] : [tl.loop])].map(n => <option key={n} value={n}>{loopLabel(n)}</option>)}
            </select>
            <button aria-label={t`Select first frame`} title={t`Select first frame`} disabled={playing} onClick={() => select(0)}><SkipBack {...ICON} /></button>
            <button aria-label={t`Select previous frame`} title={t`Select previous frame`} disabled={playing} onClick={() => select(tl.current - 1)}><ChevronLeft {...ICON} /></button>
            {playButton}
            <button aria-label={t`Select next frame`} title={t`Select next frame`} disabled={playing} onClick={() => select(tl.current + 1)}><ChevronRight {...ICON} /></button>
            <button aria-label={t`Duplicates selected frames`} title={t`Duplicates selected frames`} disabled={playing} onClick={() => void run(null, () => client.call('newAnimationFrame'))}><Copy {...ICON} /></button>
            <button aria-label={t`Deletes selected frames`} title={t`Deletes selected frames`} disabled={playing || frames.length < 2}
              onClick={() => void run(null, () => client.call('deleteFrame', tl.current))}><Trash2 {...ICON} /></button>
          </div>
        </>
      )}
    </div>
  );
}
