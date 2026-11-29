// Layer > Duplicate Layer / Duplicate Group: the copy's name and Photoshop's Destination Document (an open
// document or New, which takes a name).
import { useImperativeHandle, useRef, useState, type Ref } from 'react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { docNameOr, peekUntitled } from './app/untitled.ts';

export interface DuplicateLayerChoice { name: string; dest: string; docName: string }
export interface DuplicateLayerHandle {
  // `source` names the layer (or the count of layers), `group`: Duplicate Group; `docs` are the open tabs.
  open(source: string, count: number, group: boolean, docs: { key: string; name: string; active: boolean }[]): void;
}

export function DuplicateLayerDialog({ ref, duplicate }: { ref: Ref<DuplicateLayerHandle>; duplicate: (c: DuplicateLayerChoice) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [source, setSource] = useState('');
  const [count, setCount] = useState(1);
  const [group, setGroup] = useState(false);
  const [docs, setDocs] = useState<{ key: string; name: string; active: boolean }[]>([]);
  const [name, setName] = useState('');
  const [dest, setDest] = useState('');
  const [docName, setDocName] = useState('');
  useImperativeHandle(ref, () => ({
    open(n, layers, g, list) {
      setSource(n); setCount(layers); setGroup(g); setDocs(list);
      setName(t`${n} copy`);
      setDest(list.find(d => d.active)?.key ?? 'new');
      setDocName(peekUntitled(t`Untitled`));
      dialog.current?.showModal();
    },
  }));
  const isNew = dest === 'new';
  return (
    <dialog ref={dialog} aria-labelledby="duplicate-layer-title">
      <form onSubmit={e => { e.preventDefault(); dialog.current?.close(); duplicate({ name: count === 1 ? name : '', dest, docName: isNew ? docNameOr(docName, t`Untitled`) : docName }); }}>
        <h2 id="duplicate-layer-title">{count > 1 ? <Trans>Duplicate Layers</Trans> : group ? <Trans>Duplicate Group</Trans> : <Trans>Duplicate Layer</Trans>}</h2>
        <p>{count > 1 ? <Trans>Duplicate: {count} layers</Trans> : <Trans>Duplicate: {source}</Trans>}</p>
        <label><Trans>As:</Trans> <input value={count === 1 ? name : ''} disabled={count > 1} onChange={e => setName(e.currentTarget.value)} autoFocus={count === 1} /></label>
        <fieldset>
          <legend><Trans>Destination</Trans></legend>
          <label><Trans>Document:</Trans>{' '}
            <select value={dest} onChange={e => setDest(e.currentTarget.value)}>
              {docs.map(d => <option key={d.key} value={d.key}>{d.name}</option>)}
              <option value="new">{t`New`}</option>
            </select>
          </label>
          <label><Trans>Name:</Trans> <input value={docName} disabled={!isNew} onChange={e => setDocName(e.currentTarget.value)} /></label>
        </fieldset>
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}><Trans>Cancel</Trans></button>
          <button type="submit" className="primary"><Trans>OK</Trans></button>
        </div>
      </form>
    </dialog>
  );
}
