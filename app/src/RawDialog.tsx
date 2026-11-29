// File > Open of a camera raw: the develop workspace with the Camera Raw Filter controls over the as-shot
// white balance and a preview; OK opens the developed image as a 16-bit document.
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { client } from './client.ts';
import { setIn } from './layerStyle.ts';
import { Field } from './PropertiesPanel.tsx';
import { localFields } from './filters/GalleryStack.tsx';
import type { ParamValue } from './filters/lastFilter.ts';
import { defaults, type FilterSpec } from './filters/schema.ts';

type Develop = Record<string, number>;
export interface RawDialogHandle {
  ask(file: File): Promise<Develop | null>;
}

const PREVIEW: [number, number] = [480, 360];

export function RawDialog({ ref, spec, setError }: { ref: Ref<RawDialogHandle>; spec: FilterSpec | undefined; setError: (msg: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const answer = useRef<((a: Develop | null) => void) | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [size, setSize] = useState<[number, number]>([0, 0]);
  const [params, setParams] = useState<Record<string, ParamValue>>({});

  useImperativeHandle(ref, () => ({
    async ask(f) {
      answer.current?.(null);
      try {
        const { width, height } = await client.call('rawOpen', f);
        setSize([width, height]);
      } catch (e) {
        setError((e as Error).message);
        return null;
      }
      setParams(spec ? defaults(spec) : {});
      setFile(f);
      dialog.current?.showModal();
      return new Promise(r => { answer.current = r; });
    },
  }), [spec, setError]);

  // Each change renders the preview 30 ms later; a newer change drops the older render.
  useEffect(() => {
    if (!file || !size[0]) return;
    const k = Math.min(1, PREVIEW[0] / size[0], PREVIEW[1] / size[1]);
    const w = Math.max(1, Math.round(size[0] * k)), h = Math.max(1, Math.round(size[1] * k));
    let live = true;
    const timer = setTimeout(() => {
      client.call('rawPreview', file, params as Develop, w, h).then(px => {
        const c = canvas.current;
        if (!live || !c) return;
        c.width = w;
        c.height = h;
        c.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(px), w, h), 0, 0);
      }).catch(e => setError((e as Error).message));
    }, 30);
    return () => { live = false; clearTimeout(timer); };
  }, [file, size, params, setError]);

  function close(a: Develop | null) {
    const r = answer.current;
    answer.current = null;
    dialog.current?.close();
    setFile(null);
    if (!a) void client.call('rawClose');
    r?.(a);
  }

  const name = file?.name ?? '', [w, h] = size;
  return (
    <dialog ref={dialog} className="filter-dialog wide" aria-label={t`Camera Raw`} onClose={() => { if (answer.current) close(null); }}>
      {file && (
        <form onSubmit={e => { e.preventDefault(); close(params as Develop); }}>
          <h2><Trans>Camera Raw</Trans></h2>
          <p className="hint"><Trans>{name}: {w} x {h} px, 16 bits/channel</Trans></p>
          <canvas ref={canvas} style={{ display: 'block', maxWidth: '100%', margin: '0 auto 8px' }} aria-label={t`Preview`} />
          {spec && localFields(spec).map(f => <Field key={f.path} spec={f} params={params} onChange={(path, v) => setParams(q => setIn(q, path, v as ParamValue))} />)}
          <div className="actions">
            <button type="button" onClick={() => close(null)}><Trans>Cancel</Trans></button>
            <button type="submit" className="primary"><Trans>OK</Trans></button>
          </div>
        </form>
      )}
    </dialog>
  );
}
