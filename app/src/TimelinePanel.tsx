import { useEffect, useRef, useState } from 'react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { ChevronDown, ChevronLeft, ChevronRight, Copy, Diamond, Menu, Play, Scissors, SkipBack, Square, Timer, Trash2 } from 'lucide-react';
import { client } from './client.ts';
import type { DocInfo } from './engine.worker.ts';
import type { LayerNode } from './worker/types.ts';
import { flatNodes } from './layers.ts';
import { DELAYS, LOOPS, timecode } from './app/timeline.ts';
import * as vtl from './app/videoTimeline.ts';
import { clipRgba } from './app/videoSession.ts';
import { onRenderStart } from './app/videoRender.ts';
import { AudioTrackRow } from './AudioTrackRow.tsx';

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

// Window > Timeline: a frame animation (frames with thumbnails, delays, looping, playback), or a video timeline
// (tracks with clips, keyframes and transitions).
export function TimelinePanel({ doc, run }: { doc: DocInfo; run: Run }) {
  const tl = doc.timeline;
  const [thumbs, setThumbs] = useState<Thumb[]>([]);
  const [other, setOther] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const playRef = useRef(false);
  const frames = tl.frames;

  useEffect(() => {
    if (!frames || playing) return;
    let live = true;
    const id = setTimeout(() => void client.call('frameThumbs', 48).then(r => { if (live) setThumbs(r); }, () => {}), 150);
    return () => { live = false; clearTimeout(id); };
  }, [doc.docId, doc.version, frames?.length, playing]);
  // Render Video steps the timeline itself: playback stops when a render starts.
  useEffect(() => { const off = onRenderStart(() => { playRef.current = false; }); return () => { off(); playRef.current = false; }; }, []);

  async function play() {
    if (playRef.current) { playRef.current = false; return; }
    playRef.current = true;
    setPlaying(true);
    try {
      for (let pass = 0; playRef.current && (tl.loop === 0 || pass < tl.loop); pass++) {
        for (let i = 0; playRef.current && i < frames!.length; i++) {
          await run(null, () => client.call('playFrame', i));
          await wait(Math.max(frames![i], 1 / 30) * 1000);
        }
      }
    } finally {
      playRef.current = false;
      setPlaying(false);
      await run(null, () => client.call('playStop'));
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
      {tl.video ? (
        <VideoTimelineView doc={doc} vt={tl.video} run={run} />
      ) : !frames ? (
        <div className="timeline-empty" style={{ display: 'flex', gap: 6 }}>
          <button onClick={() => void run(null, () => client.call('createVideoTimeline'))}><Trans>Create Video Timeline</Trans></button>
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
      <AudioTrackRow doc={doc} />
    </div>
  );
}

// ---------- video mode ----------

type KeySel = { id: number; prop: vtl.KeyProp; index: number };
type ClipSel = { id: number; index: number };
type AnyKeys = vtl.Keyframe<unknown>[] | null;
const PROPS: vtl.KeyProp[] = ['position', 'opacity', 'style'];
const SMALL = { size: 13, strokeWidth: 1.75 };
const ROW = { display: 'flex', alignItems: 'center', gap: 4, minHeight: 18 } as const;
const LABEL = { width: 150, flex: 'none', display: 'flex', alignItems: 'center', gap: 2, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 11 } as const;
const LANE = { position: 'relative', flex: 1, height: 18, background: 'var(--panel-hi)', borderRadius: 3, touchAction: 'none' } as const;
const pct = (t: number, d: number) => `${(t / d) * 100}%`;
const tryOp = <T,>(f: () => T): T | null => { try { return f(); } catch { return null; } };

function fpsLabel(rate: number) {
  return t`${rate} fps`;
}

function propLabel(p: vtl.KeyProp) {
  return p === 'position' ? t`Position` : p === 'opacity' ? t`Opacity` : t`Style`;
}

function transitionLabel(k: vtl.TransitionKind) {
  return k === 'fade' ? t`Fade` : k === 'crossFade' ? t`Cross Fade` : k === 'fadeBlack' ? t`Fade With Black` : t`Fade With White`;
}

// A pointer drag over the lane under `e`: `move` and `end` get the time under the pointer and the time it started at;
// `move` runs only once the pointer moved, so a click is an `end` with `moved` false.
function drag(e: React.PointerEvent, duration: number, move: (at: number, t0: number) => void, end: (at: number, t0: number, moved: boolean) => void) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const lane = (e.currentTarget as HTMLElement).closest<HTMLElement>('[data-lane]')!, r = lane.getBoundingClientRect();
  const at = (x: number) => Math.min(duration, Math.max(0, ((x - r.left) / r.width) * duration)), x0 = e.clientX, t0 = at(x0);
  let moved = false;
  const mv = (ev: PointerEvent) => { if (Math.abs(ev.clientX - x0) > 2) moved = true; if (moved) move(at(ev.clientX), t0); };
  const up = (ev: PointerEvent) => {
    window.removeEventListener('pointermove', mv);
    window.removeEventListener('pointerup', up);
    end(at(ev.clientX), t0, moved);
  };
  window.addEventListener('pointermove', mv);
  window.addEventListener('pointerup', up);
}

// Tracks (one per top-level layer or group) with draggable clips, keyframe rows, the work area and the playhead.
// Scrubbing and playback show the document at a time outside the history; letting go sets the playhead, where edits
// of keyframed properties become keyframes.
function VideoTimelineView({ doc, vt, run }: { doc: DocInfo; vt: vtl.VideoTimeline; run: Run }) {
  const [time, setTime] = useState(vt.time);
  const [ghost, setGhost] = useState<vtl.VideoTimeline | null>(null);
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const [clip, setClip] = useState<ClipSel | null>(null);
  const [key, setKey] = useState<KeySel | null>(null);
  const [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<'fps' | 'settings' | null>(null);
  const [playing, setPlaying] = useState(false);
  const playRef = useRef(false), want = useRef<number | null>(null), loop = useRef<Promise<void> | null>(null);
  const v = ghost ?? vt, D = v.duration, fps = Math.max(1, Math.round(vt.fps));

  useEffect(() => { if (!playRef.current && !loop.current) setTime(vt.time); }, [vt.time]);
  useEffect(() => setKey(null), [vt]);
  useEffect(() => { const off = onRenderStart(() => { playRef.current = false; }); return () => { off(); playRef.current = false; }; }, []);

  // Video frames for `at`: each video layer at its clip's source time (the clip of its top-level layer); a cross
  // fade's outgoing frame goes under the negative layer id.
  async function framesAt(at: number) {
    const owner = new Map<number, number>();
    for (const n of doc.layers) for (const m of flatNodes([n])) owner.set(m.id, n.id);
    const out: Record<number, Uint8Array> = {};
    for (const x of vtl.videoTimesAt(vt, id => owner.get(id), doc.timeline.videos.map(y => y.id), at)) {
      const px = await clipRgba(doc.key, x.id, x.time, doc.width, doc.height);
      if (px) out[x.outgoing ? -x.id : x.id] = px;
    }
    return out;
  }
  // Shows `at` outside the history; calls made while one runs collapse into the latest time.
  function preview(at: number): Promise<void> {
    setTime(at);
    want.current = at;
    return loop.current ??= (async () => {
      try {
        while (want.current !== null) {
          const x = want.current;
          want.current = null;
          await run(null, async () => client.call('timelineShowAt', x, await framesAt(x)));
        }
      } finally {
        loop.current = null;
      }
    })();
  }
  // Sets the playhead: the keyed values at `at` become the document, clip ranges and transitions show on top.
  async function commit(at: number) {
    want.current = null;
    await loop.current;
    setTime(at);
    await run(null, async () => {
      await client.call('setTimelineTime', at, await framesAt(at));
      return client.call('timelineShowAt', at);
    });
  }

  async function play() {
    if (playRef.current) { playRef.current = false; return; }
    playRef.current = true;
    setPlaying(true);
    // The playhead stays on the last frame shown.
    let shown = time;
    try {
      for (const at of vtl.playTimes(vt, time)) {
        if (!playRef.current) break;
        const t0 = performance.now();
        await preview(at);
        shown = at;
        await wait(1000 / vt.fps - (performance.now() - t0));
      }
    } finally {
      playRef.current = false;
      setPlaying(false);
      await commit(shown);
    }
  }

  const playhead = <div aria-hidden style={{ position: 'absolute', left: pct(time, D), top: -2, bottom: -2, width: 1, background: '#e04040', pointerEvents: 'none' }} />;
  const tracks = [...doc.layers].reverse().flatMap(n => { const tr = v.tracks.find(k => k.id === n.id); return tr ? [{ n, tr }] : []; });
  const selTrack = clip === null ? null : vt.tracks.find(k => k.id === clip.id) ?? null;
  const selClip = selTrack && clip ? vtl.clipsOf(selTrack)[clip.index] ?? null : null;
  const selKeys = key && (vt.tracks.find(k => k.id === key.id)?.keys[key.prop] as AnyKeys | undefined);
  const selKey = key && selKeys?.[key.index];
  const toggle = (id: number) => setOpen(s => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });

  function keyRow(n: LayerNode, tr: vtl.Track, p: vtl.KeyProp) {
    const keys = tr.keys[p] as AnyKeys, local = vtl.sourceTime(tr, time);
    // A key shows on every clip that plays its source time (else on the first clip).
    const spots = (kt: number) => { const cs = vtl.clipsOf(tr), on = cs.filter(c => kt >= c.in - 1e-9 && kt <= c.out + 1e-9); return (on.length ? on : cs.slice(0, 1)).map(c => kt + c.start - c.in); };
    const here = keys ? keys.findIndex(k => 0.5 / vt.fps > Math.abs(k.t - local)) : -1;
    const usable = p === 'position' ? (n.kind === 'pixel' || n.kind === 'group') && !n.background && !n.locks.position : p === 'style' ? !!n.style : true;
    const name = propLabel(p);
    return (
      <div key={p} style={ROW}>
        <span style={{ ...LABEL, paddingLeft: 22 }}>
          <button aria-label={t`Enable keyframe animation for ${name}`} title={t`Enable keyframe animation for ${name}`} aria-pressed={!!keys} disabled={playing || (!usable && !keys)}
            style={{ color: keys ? 'var(--accent, #e8a33c)' : undefined }} onClick={() => void run(null, () => client.call('setKeyframing', tr.id, p, !keys))}>
            <Timer {...SMALL} />
          </button>
          <span style={{ flex: 1 }}>{name}</span>
          {keys && (
            <button aria-label={here >= 0 ? t`Remove keyframe at playhead` : t`Add keyframe at playhead`} title={here >= 0 ? t`Remove keyframe at playhead` : t`Add keyframe at playhead`} disabled={playing}
              onClick={() => void run(null, () => (here >= 0 ? client.call('removeKeyframe', tr.id, p, here) : client.call('addKeyframe', tr.id, p)))}>
              <Diamond {...SMALL} fill={here >= 0 ? 'currentColor' : 'none'} />
            </button>
          )}
        </span>
        <div data-lane style={{ ...LANE, height: 14, background: 'none' }}>
          {keys?.flatMap((k, i) => spots(k.t).map((x, j) => {
            const sel = key?.id === tr.id && key.prop === p && key.index === i, at = timecode(x, fps);
            return (
              <div key={`${i}:${j}`} role="button" tabIndex={0} aria-pressed={sel} aria-label={t`Keyframe at ${at}`} title={k.interp === 'hold' ? t`Hold` : t`Linear`}
                style={{ position: 'absolute', left: `calc(${pct(x, D)} - 4px)`, top: 3, width: 8, height: 8, transform: k.interp === 'hold' ? undefined : 'rotate(45deg)',
                  background: sel ? 'var(--accent, #e8a33c)' : 'currentColor', cursor: 'ew-resize' }}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') setKey({ id: tr.id, prop: p, index: i }); }}
                onPointerDown={e => drag(e, D, a => setGhost(tryOp(() => vtl.moveKeyframe(vt, tr.id, p, i, a))), (a, _t0, moved) => {
                  setGhost(null);
                  if (!moved) { setKey({ id: tr.id, prop: p, index: i }); return; }
                  void run(null, () => client.call('moveKeyframe', tr.id, p, i, a));
                })} />
            );
          }))}
          {playhead}
        </div>
      </div>
    );
  }

  const workEdge = (edge: 'start' | 'end') => {
    const val = edge === 'start' ? v.workStart : v.workEnd;
    const next = (a: number) => tryOp(() => (edge === 'start' ? vtl.setWorkArea(vt, a, vt.workEnd) : vtl.setWorkArea(vt, vt.workStart, a)));
    return (
      <div key={edge} role="slider" tabIndex={0} aria-label={edge === 'start' ? t`Work area start` : t`Work area end`} aria-valuemin={0} aria-valuemax={D} aria-valuenow={val}
        style={{ position: 'absolute', left: `calc(${pct(val, D)} - 3px)`, width: 6, top: 0, bottom: 0, cursor: 'ew-resize', background: 'currentColor', borderRadius: 2 }}
        onPointerDown={e => drag(e, D, a => setGhost(next(a)), (a, _t0, moved) => {
          setGhost(null);
          const n = moved && next(a);
          if (n) void run(null, () => client.call('setWorkArea', n.workStart, n.workEnd));
        })} />
    );
  };

  return (
    <div className="timeline-video" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <div style={ROW}>
        <button aria-label={t`Go to first frame`} title={t`Go to first frame`} disabled={playing} onClick={() => void commit(vt.workStart)}><SkipBack {...ICON} /></button>
        <button aria-label={playing ? t`Stop playback` : t`Play`} title={playing ? t`Stop playback` : t`Play`} onClick={() => void play()}>
          {playing ? <Square {...ICON} /> : <Play {...ICON} />}
        </button>
        <span className="timeline-time">{timecode(time, fps)} / {timecode(D, fps)}</span>
        <span className="timeline-time" style={{ opacity: 0.7 }}>{fpsLabel(vt.fps)}</span>
        <span style={{ flex: 1 }} />
        <span style={{ position: 'relative' }}>
          <button aria-label={t`Timeline panel menu`} title={t`Timeline panel menu`} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(m => !m)}><Menu {...ICON} /></button>
          {menu && (
            <div role="menu" style={{ position: 'absolute', right: 0, top: '100%', zIndex: 20, display: 'flex', flexDirection: 'column', minWidth: 180, background: 'var(--panel, #2b2b2b)', border: '1px solid var(--panel-hi)' }}>
              <button role="menuitem" style={{ textAlign: 'left' }} onClick={() => { setMenu(false); setDialog('fps'); }}>{t`Set Timeline Frame Rate…`}</button>
              <button role="menuitem" style={{ textAlign: 'left' }} onClick={() => { setMenu(false); setDialog('settings'); }}>{t`Document Settings…`}</button>
            </div>
          )}
        </span>
      </div>
      {dialog && <TimelineSettings key={dialog} vt={vt} kind={dialog} run={run} onClose={() => setDialog(null)} />}
      <div style={ROW}>
        <span style={LABEL}><Trans>Work Area</Trans></span>
        <div data-lane style={{ ...LANE, height: 10, background: 'none' }}>
          <div aria-hidden style={{ position: 'absolute', left: pct(v.workStart, D), width: pct(v.workEnd - v.workStart, D), top: 3, bottom: 3, background: 'var(--accent, #4a90d9)', opacity: 0.6 }} />
          {workEdge('start')}
          {workEdge('end')}
        </div>
      </div>
      <div style={ROW}>
        <span style={LABEL} />
        <div data-lane role="slider" tabIndex={0} aria-label={t`Current time`} aria-valuemin={0} aria-valuemax={D} aria-valuenow={time} aria-valuetext={timecode(time, fps)}
          style={{ ...LANE, background: 'none', borderBottom: '1px solid var(--panel-hi)', cursor: 'pointer', fontSize: 10 }}
          onKeyDown={e => {
            const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
            if (step && !playing) { e.preventDefault(); void commit(Math.min(D, Math.max(0, time + step / vt.fps))); }
          }}
          onPointerDown={e => { if (!playing) drag(e, D, a => void preview(a), a => void commit(a)); }}>
          {Array.from({ length: Math.floor(D) + 1 }, (_, s) => <span key={s} style={{ position: 'absolute', left: pct(s, D), transform: 'translateX(-50%)', pointerEvents: 'none' }}>{s}s</span>)}
          {playhead}
        </div>
      </div>
      {tracks.map(({ n, tr }) => {
        const expanded = open.has(tr.id), name = n.name;
        const edge = (side: 'in' | 'out', index: number) => (
          <div aria-hidden style={{ position: 'absolute', [side === 'in' ? 'left' : 'right']: 0, top: 0, bottom: 0, width: 6, cursor: 'ew-resize', background: 'rgba(255,255,255,.25)' }}
            onPointerDown={e => drag(e, D, a => setGhost(tryOp(() => (side === 'in' ? vtl.trimIn(vt, tr.id, a, index) : vtl.trimOut(vt, tr.id, a, index)))), (a, _t0, moved) => {
              setGhost(null);
              setClip({ id: tr.id, index });
              if (moved) void run(null, () => client.call('trimClip', tr.id, side, a, index));
            })} />
        );
        const fade = (x: vtl.Transition | null, side: 'in' | 'out', len: number) => x && (
          <div title={transitionLabel(x.kind)} style={{ position: 'absolute', [side === 'in' ? 'left' : 'right']: 0, width: pct(x.duration, len), top: 0, bottom: 0, pointerEvents: 'none',
            background: `linear-gradient(${side === 'in' ? 90 : 270}deg, ${x.kind === 'fadeWhite' ? 'rgba(255,255,255,.7)' : 'rgba(0,0,0,.6)'}, transparent)` }} />
        );
        return (
          <div key={tr.id}>
            <div style={ROW}>
              <span style={LABEL}>
                <button aria-label={expanded ? t`Collapse track` : t`Expand track`} title={expanded ? t`Collapse track` : t`Expand track`} aria-expanded={expanded} onClick={() => toggle(tr.id)}>
                  {expanded ? <ChevronDown {...SMALL} /> : <ChevronRight {...SMALL} />}
                </button>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</span>
              </span>
              <div data-lane style={LANE}>
                {vtl.clipsOf(tr).map((c, index) => {
                  const len = c.out - c.in, sel = clip?.id === tr.id && clip.index === index;
                  return (
                    <div key={index} role="button" tabIndex={0} aria-label={t`Clip ${name}`} aria-pressed={sel}
                      style={{ position: 'absolute', left: pct(c.start, D), width: pct(len, D), top: 1, bottom: 1, borderRadius: 3, overflow: 'hidden', cursor: 'grab',
                        background: n.kind === 'group' ? '#5f74a8' : '#5d9470', outline: sel ? '2px solid var(--accent, #e8a33c)' : undefined }}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') setClip({ id: tr.id, index }); }}
                      onPointerDown={e => drag(e, D, (a, t0) => setGhost(tryOp(() => vtl.moveClip(vt, tr.id, c.start + a - t0, index))), (a, t0, moved) => {
                        setGhost(null);
                        setClip({ id: tr.id, index });
                        if (moved) void run(null, () => client.call('moveClip', tr.id, c.start + a - t0, index));
                      })}>
                      {fade(c.fadeIn, 'in', len)}
                      {fade(c.fadeOut, 'out', len)}
                      {edge('in', index)}
                      {edge('out', index)}
                    </div>
                  );
                })}
                {playhead}
              </div>
            </div>
            {expanded && PROPS.map(p => keyRow(n, tr, p))}
          </div>
        );
      })}
      {key && selKey && (
        <div style={ROW}>
          <span style={LABEL}><Trans>Keyframe</Trans></span>
          <select aria-label={t`Interpolation`} value={selKey.interp} disabled={key.prop === 'style'}
            onChange={e => { const interp = e.currentTarget.value as vtl.Interp; void run(null, () => client.call('setKeyframeInterpolation', key.id, key.prop, key.index, interp)); }}>
            <option value="linear">{t`Linear`}</option>
            <option value="hold">{t`Hold`}</option>
          </select>
          <button aria-label={t`Delete keyframe`} title={t`Delete keyframe`} onClick={() => void run(null, () => client.call('removeKeyframe', key.id, key.prop, key.index))}><Trash2 {...SMALL} /></button>
        </div>
      )}
      {selTrack && selClip && clip && (
        <div style={{ ...ROW, flexWrap: 'wrap' }}>
          <button aria-label={t`Split at Playhead`} title={t`Split at Playhead`} disabled={playing || !vtl.inClip(selTrack, time)}
            onClick={() => void run(null, () => client.call('splitClip', selTrack.id, time))}><Scissors {...SMALL} /></button>
          {(['in', 'out'] as const).map(side => {
            const x = side === 'in' ? selClip.fadeIn : selClip.fadeOut;
            const set = (y: vtl.Transition | null) => void run(null, () => client.call('setTransition', selTrack.id, side, y, clip.index));
            return (
              <label key={side} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 }}>
                {side === 'in' ? t`Transition at start` : t`Transition at end`}
                <select value={x?.kind ?? ''} onChange={e => { const kind = e.currentTarget.value as vtl.TransitionKind | ''; set(kind ? { kind, duration: x?.duration ?? 1 } : null); }}>
                  <option value="">{t`None`}</option>
                  {vtl.TRANSITIONS.map(k => <option key={k} value={k}>{transitionLabel(k)}</option>)}
                </select>
                {x && (
                  <input key={x.duration} type="number" min={0.01} max={3600} step={0.1} defaultValue={x.duration} style={{ width: 56 }}
                    aria-label={side === 'in' ? t`Start transition duration in seconds` : t`End transition duration in seconds`}
                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                    onBlur={e => { const d = Number(e.currentTarget.value); if (d > 0 && d !== x.duration) set({ kind: x.kind, duration: d }); }} />
                )}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Timeline panel menu > Set Timeline Frame Rate / Document Settings (duration and frame rate).
function TimelineSettings({ vt, kind, run, onClose }: { vt: vtl.VideoTimeline; kind: 'fps' | 'settings'; run: Run; onClose: () => void }) {
  const [fps, setFps] = useState(vt.fps);
  const [duration, setDuration] = useState(vt.duration);
  const rates: number[] = [...vtl.FRAME_RATES, ...(vtl.FRAME_RATES.includes(vt.fps as typeof vtl.FRAME_RATES[number]) ? [] : [vt.fps])];
  return (
    <form aria-label={kind === 'fps' ? t`Set Timeline Frame Rate` : t`Document Settings`} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 11, padding: '2px 0' }}
      onSubmit={e => {
        e.preventDefault();
        onClose();
        void run(null, () => client.call('setTimelineSettings', kind === 'fps' ? { fps } : { duration, fps }));
      }}>
      {kind === 'settings' && (
        <label>{t`Duration (seconds)`} <input type="number" min={0.1} max={3600} step={0.1} value={duration} style={{ width: 64 }} onChange={e => setDuration(Number(e.currentTarget.value))} /></label>
      )}
      <label>{t`Frame Rate`} <select value={fps} onChange={e => setFps(Number(e.currentTarget.value))}>{rates.map(r => <option key={r} value={r}>{fpsLabel(r)}</option>)}</select></label>
      <button type="submit"><Trans>OK</Trans></button>
      <button type="button" onClick={onClose}><Trans>Cancel</Trans></button>
    </form>
  );
}
