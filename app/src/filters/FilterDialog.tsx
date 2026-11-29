// The generic filter dialog built from the schema, also used for Edit > Fade (docs/M5.md section 2).
import { useEffect, useImperativeHandle, useRef, useState, type Ref, type RefObject } from 'react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { client } from '../client.ts';
import { choiceLabel } from '../i18n/choices.ts';
import type { FieldSpec } from '../adjustments.ts';
import { BLEND_MODES } from '../layers.ts';
import { setIn } from '../layerStyle.ts';
import { ValueInput } from '../LevelsCurvesBody.tsx';
import { Field } from '../PropertiesPanel.tsx';
import type { Viewer } from '../viewer.ts';
import type { DocInfo, SmartFilterKind } from '../worker/types.ts';
import { applyFilter, type CurvePoint, type GalleryLayer, type Light, type ParamValue, type PathPoint } from './lastFilter.ts';
import { BlurGalleryOverlay } from './BlurGalleryOverlay.tsx';
import { snap, type Box } from './gallery.ts';
import { GalleryStack, localFields } from './GalleryStack.tsx';
import { engineLabel } from './labels.ts';
import { LENS_TOOLS, LensTools, type LensTab } from './LensTools.tsx';
import { FlamePath, LightsEditor } from './RenderEditors.tsx';
import { ShearCurve } from './ShearCurve.tsx';
import { backgroundRgb, defaults, previewScale, visibleParams, type FilterSpec } from './schema.ts';

type Target = 'pixels' | 'mask' | 'selection';
type Show = (d: DocInfo | null) => void;
type Params = Record<string, ParamValue>;
type FadeParams = { opacity: number; mode: string };
// `fid`: re-edits that smart filter of layer `id`, starting from `init`.
export type FilterRequest = { type: 'filter'; spec: FilterSpec; id: number; target: Target; fid?: number; init?: Params } | { type: 'fade'; id: number; step: string };
export interface FilterDialogHandle { open(r: FilterRequest): void }

const FADE_DEFAULTS: Params = { opacity: 100, mode: 'normal' };
const fadeFields = (): FieldSpec[] => [
  { type: 'number', label: t`Opacity (%)`, path: 'opacity', min: 0, max: 100, step: 1 },
  { type: 'select', label: t`Mode`, path: 'mode', options: BLEND_MODES.map(m => [m, m === 'linear dodge' ? t`Linear Dodge` : choiceLabel(m)]) },
];

export function FilterDialog({ ref, viewer, show, setError }: {
  ref: Ref<FilterDialogHandle>; viewer: RefObject<Viewer | null>; show: Show; setError: (msg: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [req, setReq] = useState<FilterRequest | null>(null);
  const [params, setParams] = useState<Params>({});
  const [previewOn, setPreviewOn] = useState(true);
  const [alt, setAlt] = useState(false);
  // Blur Gallery dialogs stay non-modal so the canvas overlay takes the pointer; handles map onto the layer bounds.
  const [box, setBox] = useState<Box | null>(null);
  const [lensTab, setLensTab] = useState<LensTab>('auto');
  // `gen` drops scheduled renders once params change or the dialog closes; `session`: a worker preview is open.
  const st = useRef({ gen: 0, session: false, closing: false, chain: Promise.resolve() as Promise<unknown>, timers: [] as ReturnType<typeof setTimeout>[] });

  const enqueue = (fn: () => Promise<unknown>) => {
    st.current.chain = st.current.chain.then(fn).catch(e => setError((e as Error).message));
  };
  const stop = () => { st.current.gen++; st.current.timers.forEach(clearTimeout); st.current.timers = []; };
  const preview = (r: FilterRequest, p: Params, view: number[], scale: number) => {
    st.current.session = true;
    if (r.type === 'filter' && r.fid !== undefined) return client.call('setSmartFilter', r.id, r.fid, { filter: { kind: r.spec.id, params: p } as SmartFilterKind }, 'Smart Filter', true);
    return r.type === 'filter'
      ? client.call('applyFilter', r.id, r.target, { kind: r.spec.id, params: p }, r.spec.label, true, view, scale, backgroundRgb())
      : client.call('fade', r.id, p as FadeParams, true);
  };
  const endSession = async (commit: boolean) => {
    if (!st.current.session) return;
    st.current.session = false;
    show(await client.call('previewEnd', commit));
  };
  const reset = (r: FilterRequest) => setParams(r.type === 'filter' ? r.init ?? defaults(r.spec) : FADE_DEFAULTS);

  useImperativeHandle(ref, () => ({
    open(r) {
      stop();
      st.current.closing = false;
      setReq(r);
      reset(r);
      setAlt(false);
      setBox(null);
      setLensTab('auto');
      if (r.type === 'filter' && (r.spec.group === 'blurGallery' || LENS_TOOLS.has(r.spec.id))) {
        dialog.current?.show();
        client.call('movingBounds', r.id).then(b => setBox(b as Box | null)).catch(e => setError((e as Error).message));
      } else dialog.current?.showModal();
    },
  }), []);

  // Each change restarts the render 16 ms later: a proxy render first when the view is large, then full resolution.
  useEffect(() => {
    if (!req || st.current.closing) return;
    stop();
    const g = st.current.gen, r = req, p = params;
    if (!previewOn || (r.type === 'filter' && !r.spec.preview)) { enqueue(() => endSession(false)); return; }
    st.current.timers.push(setTimeout(() => {
      // A whole-layer spec (scale, warps) previews the document, not the visible rect.
      const rect = r.type !== 'filter' ? null : r.spec.whole ? viewer.current?.docRect() ?? null : viewer.current?.visibleRect() ?? null;
      const whole = r.type === 'filter' && r.spec.whole;
      const view = rect && !whole ? [...rect] : [], scale = rect ? previewScale(rect[2], rect[3]) : 1;
      enqueue(async () => {
        if (g !== st.current.gen) return;
        show(await preview(r, p, view, scale));
        if (scale < 1 && g === st.current.gen) {
          st.current.timers.push(setTimeout(() => enqueue(async () => { if (g === st.current.gen) show(await preview(r, p, view, 1)); }), 350));
        }
      });
    }, 16));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req, params, previewOn]);

  // OK renders the whole target at full resolution: inside the open preview session, or as a plain step.
  function ok() {
    if (!req) return;
    if (stacked && !(params.stack as GalleryLayer[]).some(l => l.enabled)) { setError(t`The filter stack is empty.`); return; }
    stop();
    st.current.closing = true;
    dialog.current?.close();
    const r = req, p = params;
    enqueue(async () => {
      try {
        if (r.type === 'fade') {
          if (st.current.session) { await preview(r, p, [], 1); await endSession(true); } else show(await client.call('fade', r.id, p as FadeParams));
          return;
        }
        if (r.fid !== undefined) {
          if (st.current.session) { await preview(r, p, [], 1); await endSession(true); } else show(await client.call('setSmartFilter', r.id, r.fid, { filter: { kind: r.spec.id, params: p } as SmartFilterKind }, 'Smart Filter'));
          return;
        }
        await applyFilter(async f => {
          if (st.current.session) { await preview(r, f.params, [], 1); await endSession(true); }
          else show(await client.call('applyFilter', r.id, r.target, { kind: f.kind, params: f.params }, f.label, false, [], 1, backgroundRgb()));
        }, { kind: r.spec.id, params: p, label: r.spec.label });
      } catch (e) {
        await endSession(false);
        throw e;
      } finally {
        setReq(q => (q === r ? null : q));
      }
    });
  }

  function cancel() {
    stop();
    if (st.current.closing) return;
    st.current.closing = true;
    // A filter opened while this cancel waits in the queue keeps its request.
    const r = req;
    enqueue(() => endSession(false).finally(() => setReq(q => (q === r ? null : q))));
  }

  const step = req?.type === 'fade' ? req.step : '';
  const title = req ? (req.type === 'fade' ? t`Fade ${step}` : engineLabel(req.spec.label)) : t`Filter`;
  const fields = req?.type === 'filter' ? localFields(req.spec) : fadeFields();
  const gallery = req?.type === 'filter' && req.spec.group === 'blurGallery' ? req.spec.id.replace('blur_gallery.', '') : null;
  const stacked = req?.type === 'filter' && req.spec.params.some(p => p.kind === 'stack');
  const lens = req?.type === 'filter' && LENS_TOOLS.has(req.spec.id) ? req.spec.id : null;
  // Lens Correction: Auto Scale Image and Edge on the Auto Correction tab, the rest on Custom.
  const tabbed = (path: string) => lens !== 'tool.lens_correction' || (path === 'autoScale' || path === 'edgeMode') === (lensTab === 'auto');
  return (
    <dialog ref={dialog} className={gallery || lens ? 'filter-dialog docked' : stacked ? 'filter-dialog wide' : 'filter-dialog'} aria-label={title} onClose={cancel}
      onKeyDown={e => { setAlt(e.altKey); if ((gallery || lens) && e.key === 'Escape') dialog.current?.close(); }} onKeyUp={e => setAlt(e.altKey)}>
      {gallery && box && (
        <BlurGalleryOverlay kind={gallery} params={params} box={box} viewer={viewer}
          onChange={patch => setParams(q => ({ ...q, ...snap(req?.type === 'filter' ? req.spec.params : [], patch) }))} onCancel={() => dialog.current?.close()} />
      )}
      <form onSubmit={e => { e.preventDefault(); ok(); }}>
        <h2>{title}</h2>
        {req?.type === 'filter' && req.spec.params.filter(p => p.kind === 'curve').map(p => (
          <ShearCurve key={p.key} value={params[p.key] as CurvePoint[]} onChange={v => setParams(q => ({ ...q, [p.key]: v }))} />
        ))}
        {stacked && <GalleryStack value={params.stack as GalleryLayer[]} onChange={v => setParams(q => ({ ...q, stack: v }))} />}
        {req?.type === 'filter' && req.spec.params.filter(p => p.kind === 'lights' || p.kind === 'path').map(p => p.kind === 'lights'
          ? <LightsEditor key={p.key} value={params[p.key] as Light[]} onChange={v => setParams(q => ({ ...q, [p.key]: v }))} />
          : <FlamePath key={p.key} value={params[p.key] as PathPoint[]} onChange={v => setParams(q => ({ ...q, [p.key]: v }))} />)}
        {lens && <LensTools kind={lens} params={params} set={setParams} box={box} viewer={viewer} tab={lensTab} setTab={setLensTab} setError={setError} onCancel={() => dialog.current?.close()} />}
        {req && fields.filter(f => !f.path.startsWith('kernel.') && tabbed(f.path)).map(f => <Field key={f.path} spec={f} params={params} onChange={(path, v) => setParams(q => setIn(q, path, v as ParamValue))} />)}
        {req?.type === 'filter' && req.spec.params.some(p => p.kind === 'kernel') && (
          <div className="kernel-grid">
            {fields.filter(f => f.path.startsWith('kernel.')).map(f => f.type === 'number' && (
              <ValueInput key={f.path} label={f.label} min={f.min} max={f.max} step={f.step} value={Number((params.kernel as number[])[Number(f.path.slice(7))])}
                set={v => setParams(q => setIn(q, f.path, Math.min(f.max, Math.max(f.min, v)) as ParamValue))} />
            ))}
          </div>
        )}
        {(req?.type === 'fade' || req?.spec.preview) && (
          <label className="adjustment-check"><input type="checkbox" checked={previewOn} onChange={e => setPreviewOn(e.currentTarget.checked)} /> <Trans>Preview</Trans></label>
        )}
        <div className="actions">
          {alt
            ? <button type="button" onClick={() => req && reset(req)}><Trans>Reset</Trans></button>
            : <button type="button" onClick={() => dialog.current?.close()}><Trans>Cancel</Trans></button>}
          <button type="submit" className="primary"><Trans>OK</Trans></button>
        </div>
      </form>
    </dialog>
  );
}

// A filter command: runs at once without visible params, else opens the dialog.
export function runFilter(spec: FilterSpec, id: number, target: Target, dialog: FilterDialogHandle | null, show: Show) {
  if (visibleParams(spec).length) { dialog?.open({ type: 'filter', spec, id, target }); return Promise.resolve(); }
  return applyFilter(async f => show(await client.call('applyFilter', id, target, { kind: f.kind, params: f.params }, f.label, false, [], 1, backgroundRgb())),
    { kind: spec.id, params: defaults(spec), label: spec.label });
}
