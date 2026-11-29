// Lens Correction and Adaptive Wide Angle tools over the stage while their docked dialog is open:
// the grid and the Straighten tool (drag a line to level it), the lens profiles of the Auto Correction
// tab, and Adaptive Wide Angle constraint lines (drag to add, Shift for horizontal or vertical, drag a
// handle to fit the arc, Delete removes the selected one).
import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { client } from '../client.ts';
import type { Viewer } from '../viewer.ts';
import type { Box } from './gallery.ts';
import type { ParamValue } from './lastFilter.ts';
import { constraintShapes, gridLines, moveHandle, newConstraint, solveFocal, straightenAngle, type Constraint, type Pt } from './lensGeometry.ts';
import { downloadLensfun, exifNumber, LENSFUN, matchLenses, NO_PROFILE, openLensStore, parseLensfun, profileAt, type LensLibrary, type ProfileParam } from './lensProfiles.ts';

type Params = Record<string, ParamValue>;
export type LensTab = 'auto' | 'custom';
export const LENS_TOOLS = new Set(['tool.lens_correction', 'tool.adaptive_wide_angle']);
const HIT = 8;

// Imports of this session, for browsers without IndexedDB.
const session: { name: string; lib: LensLibrary }[] = [];

export function LensTools({ kind, params, set, box, viewer, tab, setTab, setError, onCancel }: {
  kind: string; params: Params; set: (f: (p: Params) => Params) => void; box: Box | null; viewer: RefObject<Viewer | null>;
  tab: LensTab; setTab: (t: LensTab) => void; setError: (m: string) => void; onCancel: () => void;
}) {
  const awa = kind === 'tool.adaptive_wide_angle';
  const [grid, setGrid] = useState({ show: false, size: 64, color: '#808080' });
  const [libs, setLibs] = useState<{ name: string; lib: LensLibrary }[]>(session);
  const [camera, setCamera] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const prof = (params.profile as unknown as ProfileParam | undefined) ?? NO_PROFILE;
  const lib: LensLibrary = { lenses: libs.flatMap(l => l.lib.lenses), cameras: libs.flatMap(l => l.lib.cameras) };
  const matches = awa ? [] : matchLenses(lib, camera);
  const focal = exifNumber(camera.FocalLength), fnum = exifNumber(camera.FNumber);

  useEffect(() => {
    if (awa) return;
    let live = true;
    (async () => {
      const store = await openLensStore();
      const stored = store ? await store.all() : [];
      const info = await client.call('fileInfo');
      if (!live) return;
      setLibs([...stored, ...session.filter(s => !stored.some(x => x.name === s.name))]);
      setCamera(info?.camera ?? {});
    })().catch(e => setError((e as Error).message));
    return () => { live = false; };
  }, [awa]);

  // A fresh dialog (no profile chosen yet) takes the best match.
  useEffect(() => {
    if (!awa && !prof.name && matches[0]) set(q => ({ ...q, profile: profileAt(matches[0], focal, fnum, flags(prof)) as unknown as ParamValue }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libs, camera]);

  const flags = (p: ProfileParam) => ({ geometric: p.geometric, chromatic: p.chromatic, vignette: p.vignette });
  const setProfile = (p: ProfileParam) => set(q => ({ ...q, profile: p as unknown as ParamValue }));
  const pick = (name: string) => {
    const lens = matches.find(l => l.model === name);
    setProfile(lens ? profileAt(lens, focal, fnum, flags(prof)) : { ...NO_PROFILE, ...flags(prof) });
  };
  const importFiles = async (files: FileList | null) => {
    const added: { name: string; lib: LensLibrary }[] = [];
    for (const f of files ?? []) {
      try {
        added.push({ name: f.name, lib: parseLensfun(await f.text()) });
      } catch {
        const file = f.name;
        setError(t`${file} is not a lensfun lens profile file.`);
      }
    }
    const store = await openLensStore();
    for (const a of added) {
      if (store) await store.put(a.name, a.lib); else session.push(a);
    }
    setLibs(l => [...l.filter(x => !added.some(a => a.name === x.name)), ...added]);
  };
  const { license, licenseUrl } = LENSFUN;
  const [done, total] = progress ?? [0, 0];
  const download = async () => {
    setProgress([0, LENSFUN.files.length]);
    try {
      const store = await openLensStore();
      const added = await downloadLensfun(store, undefined, (d, n) => setProgress([d, n]));
      if (!store) for (const a of added) if (!session.some(x => x.name === a.name)) session.push(a);
      setLibs(l => [...l.filter(x => !added.some(a => a.name === x.name)), ...added]);
    } catch (e) { setError((e as Error).message); }
    setProgress(null);
  };

  return (
    <>
      {box && <Overlay awa={awa} params={params} set={set} box={box} viewer={viewer} grid={grid} onCancel={onCancel} onStraighten={() => setTab('custom')} />}
      {awa ? (
        <p className="hint"><Trans>Drag on the image to add a constraint; Shift-drag for a horizontal or vertical one. Drag the middle handle onto the curved edge.</Trans></p>
      ) : (
        <>
          <div className="row" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'auto'} onClick={() => setTab('auto')}><Trans>Auto Correction</Trans></button>
            <button type="button" role="tab" aria-selected={tab === 'custom'} onClick={() => setTab('custom')}><Trans>Custom</Trans></button>
          </div>
          {tab === 'auto' && (
            <>
              <label className="adjustment-field"><span><Trans>Lens Profile</Trans></span>
                <select value={matches.some(l => l.model === prof.name) ? prof.name : ''} onChange={e => pick(e.currentTarget.value)}>
                  <option value="">{matches.length ? t`None` : t`No matching lens profile`}</option>
                  {matches.map(l => <option key={l.model} value={l.model}>{l.model}</option>)}
                </select>
              </label>
              <label className="adjustment-field"><span><Trans>Import Profiles…</Trans></span>
                <input type="file" accept=".xml,text/xml" multiple onChange={e => { importFiles(e.currentTarget.files).catch(err => setError((err as Error).message)); e.currentTarget.value = ''; }} />
              </label>
              <p className="hint"><Trans>lensfun database, <a href={licenseUrl} target="_blank" rel="noreferrer">{license}</a></Trans></p>
              <button type="button" disabled={!!progress} onClick={() => void download()}>
                {progress ? t`Downloading… ${done} of ${total}` : t`Download lensfun database`}
              </button>
              {([['geometric', t`Geometric Distortion`], ['chromatic', t`Chromatic Aberration`], ['vignette', t`Vignette`]] as const).map(([k, label]) => (
                <label key={k} className="adjustment-check"><input type="checkbox" checked={prof[k]} onChange={e => setProfile({ ...prof, [k]: e.currentTarget.checked })} /> {label}</label>
              ))}
            </>
          )}
          <label className="adjustment-check"><input type="checkbox" checked={grid.show} onChange={e => setGrid({ ...grid, show: e.currentTarget.checked })} /> <Trans>Show Grid</Trans></label>
          <label className="adjustment-field"><span><Trans>Size</Trans></span>
            <input type="number" min={4} max={1000} value={grid.size} onChange={e => setGrid({ ...grid, size: Math.min(1000, Math.max(4, Number(e.currentTarget.value) || 4)) })} />
          </label>
          <label className="adjustment-field"><span><Trans>Color</Trans></span>
            <input type="color" value={grid.color} onChange={e => setGrid({ ...grid, color: e.currentTarget.value })} />
          </label>
        </>
      )}
    </>
  );
}

function Overlay({ awa, params, set, box, viewer, grid, onCancel, onStraighten }: {
  awa: boolean; params: Params; set: (f: (p: Params) => Params) => void; box: Box; viewer: RefObject<Viewer | null>;
  grid: { show: boolean; size: number; color: string }; onCancel: () => void; onStraighten: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ from: Pt; to: Pt; handle?: [number, number] } | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const stage = document.querySelector('.stage');
  const [w, h] = [box[2], box[3]];
  // Layer px <-> screen px.
  const screen = (p: Pt): Pt => viewer.current?.docToScreen(p[0] + box[0], p[1] + box[1]) ?? p;
  const layer = (s: Pt): Pt => { const d = viewer.current?.screenToDoc(s[0], s[1]) ?? s; return [d[0] - box[0], d[1] - box[1]]; };
  const list = (params.constraints as unknown as Constraint[] | undefined) ?? [];
  const setConstraints = (next: Constraint[]) => set(q => {
    const p = { ...q, constraints: next as unknown as ParamValue };
    const f = solveFocal(p, w, h);
    return f === null ? p : { ...p, focalLength: Math.min(500, Math.max(1, f)) };
  });

  // Repainted every frame: the view can pan or zoom under the open dialog.
  useEffect(() => {
    let raf = 0;
    const paint = () => {
      raf = requestAnimationFrame(paint);
      const c = canvas.current, g = c?.getContext('2d'), v = viewer.current;
      if (!c || !g || !v) return;
      const dpr = v.dpr, cw = Math.round(c.clientWidth * dpr), ch = Math.round(c.clientHeight * dpr);
      if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, c.clientWidth, c.clientHeight);
      const line = (pts: Pt[], color: string, width: number) => {
        g.strokeStyle = color;
        g.lineWidth = width;
        g.beginPath();
        pts.map(screen).forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
        g.stroke();
      };
      if (!awa && grid.show) for (const l of gridLines([0, 0, w, h], grid.size)) line(l, grid.color, 1);
      if (awa) {
        constraintShapes(params, w, h).forEach((s, i) => {
          const color = list[i]?.dir === 'horizontal' ? '#ff0' : list[i]?.dir === 'vertical' ? '#f0f' : '#0ff';
          line(s.line, '#000a', 3);
          line(s.line, color, 1.5);
          s.handles.forEach((hd, k) => {
            const [x, y] = screen(hd);
            g.fillStyle = sel === i ? '#4af' : k === 1 ? color : '#fff';
            g.strokeStyle = '#000';
            g.lineWidth = 1;
            g.beginPath();
            g.arc(x, y, 4.5, 0, Math.PI * 2);
            g.fill();
            g.stroke();
          });
        });
      }
      const d = drag.current;
      if (d && !d.handle) { line([d.from, d.to], '#000a', 3); line([d.from, d.to], '#fff', 1); }
    };
    paint();
    return () => cancelAnimationFrame(raf);
  });

  if (!stage) return null;
  const local = (e: React.PointerEvent): Pt => {
    const r = e.currentTarget.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const hitHandle = (s: Pt): [number, number] | undefined => {
    const shapes = awa ? constraintShapes(params, w, h) : [];
    for (let i = shapes.length - 1; i >= 0; i--) {
      const k = shapes[i].handles.findIndex(hd => { const [x, y] = screen(hd); return Math.hypot(s[0] - x, s[1] - y) <= HIT; });
      if (k >= 0) return [i, k];
    }
  };

  return createPortal(
    <canvas ref={canvas} className="overlay gallery-overlay" tabIndex={0} aria-label={awa ? t`Constraint Tool` : t`Straighten Tool`}
      onPointerDown={e => {
        if (e.button !== 0) return;
        e.currentTarget.focus();
        const s = local(e), handle = hitHandle(s);
        drag.current = { from: layer(s), to: layer(s), handle };
        setSel(handle ? handle[0] : null);
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const d = drag.current;
        if (!d) return;
        d.to = layer(local(e));
        if (d.handle) setConstraints(moveHandle(params, w, h, d.handle[0], d.handle[1], d.to));
      }}
      onPointerUp={e => {
        const d = drag.current;
        drag.current = null;
        if (!d || d.handle || Math.hypot(d.to[0] - d.from[0], d.to[1] - d.from[1]) < 4) return;
        if (awa) {
          setConstraints([...list, newConstraint(params, w, h, d.from, d.to, e.shiftKey)]);
          setSel(list.length);
        } else {
          set(q => ({ ...q, angle: straightenAngle(Number(q.angle), d.from, d.to) }));
          onStraighten();
        }
      }}
      onPointerCancel={() => { drag.current = null; }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Escape') onCancel();
        if ((e.key === 'Delete' || e.key === 'Backspace') && sel !== null) {
          setConstraints(list.filter((_, i) => i !== sel));
          setSel(null);
        }
      }}
      onWheel={e => stage.querySelector('canvas')?.dispatchEvent(new WheelEvent('wheel', e.nativeEvent))} />,
    stage,
  );
}
