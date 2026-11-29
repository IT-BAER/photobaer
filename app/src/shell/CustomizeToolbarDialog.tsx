// Edit > Toolbar…: drag tools between toolbar groups and Extra Tools; Restore Defaults, Clear Tools, Save and Load Preset.
import { useImperativeHandle, useRef, useState, type DragEvent, type Ref } from 'react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { i18n } from '../i18n/index.ts';
import { TOOLS } from './tools.ts';
import { ToolIcon } from './ToolBar.tsx';
import { clearTools, defaultLayout, layoutPreset, moveTool, readLayoutPreset, sameLayout, type ToolbarLayout, type ToolTarget } from './toolbarLayout.ts';

export interface CustomizeToolbarHandle { open(): void }
const DRAG_TYPE = 'application/x-photobaer-toolbar-tool';
const EXTRA = '\u0000extra', NEW = '\u0000new';

export function CustomizeToolbarDialog({ ref, layout, save, download, onError }: {
  ref: Ref<CustomizeToolbarHandle>; layout: ToolbarLayout; save: (l: ToolbarLayout | undefined) => void;
  download: (blob: Blob, name: string) => void; onError: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(layout);
  const [over, setOver] = useState<string | null>(null);
  useImperativeHandle(ref, () => ({ open() { setDraft(layout); setOver(null); dialog.current?.showModal(); } }));

  const move = (tool: string, to: ToolTarget) => setDraft(d => moveTool(d, tool, to));
  const dropProps = (key: string, to: ToolTarget) => ({
    onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes(DRAG_TYPE)) { e.preventDefault(); e.stopPropagation(); setOver(key); } },
    onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(o => (o === key ? null : o)); },
    onDrop: (e: DragEvent) => {
      const tool = e.dataTransfer.getData(DRAG_TYPE);
      setOver(null);
      if (!tool) return;
      e.preventDefault();
      e.stopPropagation();
      move(tool, to);
    },
  });
  const name = (id: string) => i18n._(TOOLS[id].label);
  const groupName = (tools: string[], n: number) => { const first = name(tools[0]); return t`Group ${n}: ${first}`; };

  const row = (tool: string, at: ToolTarget, key: string) => (
    <li key={tool} draggable className={`tb-tool${over === key ? ' drop-before' : ''}`} {...dropProps(key, at)}
      onDragStart={e => { e.dataTransfer.setData(DRAG_TYPE, tool); e.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => setOver(null)}>
      <ToolIcon id={tool} size={16} /><span>{name(tool)}</span>
      <select aria-label={t`Move ${name(tool)} to`} value="" onChange={e => {
        const v = e.currentTarget.value;
        move(tool, v === EXTRA ? { extra: true } : v === NEW ? { newGroupAt: draft.groups.length } : { group: v });
      }}>
        <option value="" disabled>{t`Move to…`}</option>
        {draft.groups.map((g, n) => <option key={g.id} value={g.id}>{groupName(g.tools, n + 1)}</option>)}
        <option value={NEW}>{t`New Group`}</option>
        <option value={EXTRA}>{t`Extra Tools`}</option>
      </select>
    </li>
  );

  const loadPreset = async (f: File) => {
    const l = readLayoutPreset(await f.text());
    if (l) setDraft(l);
    else { const fileName = f.name; onError(t`${fileName} is not a toolbar preset.`); }
  };

  return (
    <dialog ref={dialog} className="customize-toolbar" aria-labelledby="customize-toolbar-title" style={{ width: 'min(720px, calc(100vw - 32px))' }}>
      <form method="dialog" onSubmit={e => { e.preventDefault(); save(sameLayout(draft, defaultLayout()) ? undefined : draft); dialog.current?.close(); }}>
        <h2 id="customize-toolbar-title"><Trans>Customize Toolbar</Trans></h2>
        <p className="hint"><Trans>Drag tools or groups between the Toolbar list view and the Extra Tools list view to customize your toolbar.</Trans></p>
        <div className="tb-columns">
          <section aria-label={t`Toolbar`}>
            <h3><Trans>Toolbar</Trans></h3>
            <ol className="tb-groups">
              {draft.groups.map((g, n) => (
                <li key={g.id}>
                  <div className={`tb-gap${over === `gap${n}` ? ' active' : ''}`} {...dropProps(`gap${n}`, { newGroupAt: n })} />
                  <ul className={`tb-group${over === `end${g.id}` ? ' drop-end' : ''}`} aria-label={groupName(g.tools, n + 1)} {...dropProps(`end${g.id}`, { group: g.id })}>
                    {g.tools.map((tool, k) => row(tool, { group: g.id, index: k }, `t${tool}`))}
                  </ul>
                </li>
              ))}
              <li><div className={`tb-gap last${over === 'gapEnd' ? ' active' : ''}`} {...dropProps('gapEnd', { newGroupAt: draft.groups.length })} /></li>
            </ol>
          </section>
          <section aria-label={t`Extra Tools`}>
            <h3><Trans>Extra Tools</Trans></h3>
            <ul className={`tb-extra${over === 'extra' ? ' drop-end' : ''}`} {...dropProps('extra', { extra: true })}>
              {draft.extra.map((tool, k) => row(tool, { extra: true, index: k }, `t${tool}`))}
            </ul>
          </section>
        </div>
        <div className="row">
          <button type="button" onClick={() => setDraft(defaultLayout())}><Trans>Restore Defaults</Trans></button>
          <button type="button" onClick={() => setDraft(clearTools)}><Trans>Clear Tools</Trans></button>
          <button type="button" onClick={() => download(new Blob([layoutPreset(draft)], { type: 'application/json' }), 'toolbar.json')}><Trans>Save Preset…</Trans></button>
          <button type="button" onClick={() => file.current?.click()}><Trans>Load Preset…</Trans></button>
          <input ref={file} type="file" hidden accept=".json,application/json" aria-label={t`Load Preset…`}
            onChange={e => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) void loadPreset(f); }} />
        </div>
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}><Trans>Cancel</Trans></button>
          <button type="submit" className="primary"><Trans>Done</Trans></button>
        </div>
      </form>
    </dialog>
  );
}
