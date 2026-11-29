// Edit > Presets > Preset Manager… and Export/Import Presets… over the preset model in app/presetManager.ts.
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { i18n } from './i18n/index.ts';
import {
  BUNDLE_EXT, KIND_LABEL, MAX_BUNDLE_BYTES, PRESET_KINDS, dropOrder, exportBundle, importBundle, loadFile, moveSelection, presetAdapters, saveSet,
  type PresetAdapter, type PresetEntry, type PresetKind, type PresetSourceProvider, type Preview,
} from './app/presetManager.ts';
import { openSwatchStore } from './shell/swatches.ts';
import { rgbToHex } from './shell/color.ts';
import { rampCss } from './gradients/gradient.ts';
import { resolvePreset } from './gradients/presets.ts';
import { pathData } from './app/svgcss.ts';
import { TipThumb } from './shell/BrushPanels.tsx';
import type { TipRecord } from './brushes/preset.ts';

export interface PresetDialogHandle { open(): void }
type Adapters = Partial<Record<PresetKind, PresetAdapter>>;
type View = 'text' | 'smallThumb' | 'largeThumb' | 'smallList' | 'largeList';

const VIEWS: [View, MessageDescriptor][] = [
  ['text', msg`Text Only`], ['smallThumb', msg`Small Thumbnail`], ['largeThumb', msg`Large Thumbnail`], ['smallList', msg`Small List`], ['largeList', msg`Large List`],
];
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function openAdapters(sources: PresetSourceProvider) {
  let swatches = null;
  try { swatches = await openSwatchStore(); } catch { /* the type is listed as unavailable */ }
  return presetAdapters({ ...sources(), swatches });
}

function download(file: { name: string; type: string; bytes: Uint8Array }) {
  const url = URL.createObjectURL(new Blob([file.bytes.slice().buffer], { type: file.type }));
  const a = document.createElement('a');
  a.href = url; a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function Canvas({ size, draw }: { size: number; draw: (ctx: CanvasRenderingContext2D) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => { const ctx = ref.current?.getContext('2d'); if (ctx) { ctx.clearRect(0, 0, size, size); draw(ctx); } });
  return <canvas ref={ref} width={size} height={size} aria-hidden />;
}

function Thumb({ preview, size, tip }: { preview?: Preview; size: number; tip: (ref: string) => TipRecord | undefined }) {
  if (!preview) return <span className="preset-thumb-empty" style={{ width: size, height: size }} aria-hidden />;
  if ('rgb' in preview) return <span className="preset-thumb" style={{ width: size, height: size, background: rgbToHex(preview.rgb) }} aria-hidden />;
  if ('gradient' in preview) {
    const g = resolvePreset(preview.gradient, [0, 0, 0], [255, 255, 255]);
    return <span className="preset-thumb" style={{ width: size, height: size, backgroundImage: `${rampCss(g, g.interpolation)}, var(--checker)` }} aria-hidden />;
  }
  if ('tip' in preview) return <TipThumb tip={preview.tip} tipBitmap={tip} size={size} />;
  if ('path' in preview) {
    const path = preview.path;
    return <Canvas size={size} draw={ctx => { ctx.setTransform(size - 4, 0, 0, size - 4, 2, 2); ctx.fillStyle = '#e8e8e8'; ctx.fill(new Path2D(pathData(path)), path.fill_rule); }} />;
  }
  const p = preview.pattern;
  return <Canvas size={size} draw={ctx => {
    const rgba = new Uint8ClampedArray(p.width * p.height * 4);
    if (p.channels === 4) rgba.set(p.data);
    else for (let i = 0; i < p.width * p.height; i++) rgba.set([p.data[i], p.data[i], p.data[i], 255], i * 4);
    const tile = new OffscreenCanvas(p.width, p.height);
    tile.getContext('2d')!.putImageData(new ImageData(rgba, p.width, p.height), 0, 0);
    ctx.fillStyle = ctx.createPattern(tile, 'repeat')!;
    ctx.fillRect(0, 0, size, size);
  }} />;
}

export function PresetManagerDialog({ ref, sources }: { ref: Ref<PresetDialogHandle>; sources: PresetSourceProvider }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [adapters, setAdapters] = useState<Adapters>({});
  const [kind, setKind] = useState<PresetKind>('brushes');
  const [view, setView] = useState<View>('smallThumb');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [, setVersion] = useState(0);
  const dragging = useRef(false);

  useImperativeHandle(ref, () => ({
    open() {
      setSelected(new Set()); setRenaming([]); setStatus(null);
      void openAdapters(sources).then(setAdapters, e => setStatus(errorText(e)));
      dialog.current?.showModal();
    },
  }));

  const a = adapters[kind];
  const entries = a?.list() ?? [];
  const chosen = entries.filter(e => selected.has(e.id));
  const size = view === 'largeThumb' || view === 'largeList' ? 64 : 32;
  const tip = (r: string) => sources().brushes?.tip(r);

  async function act(fn: () => (Promise<void | string>), keepSelection = false) {
    setBusy(true);
    try { const message = await fn(); setStatus(message || null); if (!keepSelection) setSelected(new Set()); }
    catch (e) { setStatus(errorText(e)); }
    finally { setBusy(false); setVersion(v => v + 1); }
  }
  function pick(e: PresetEntry, ev: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) {
    const next = new Set(ev.ctrlKey || ev.metaKey ? selected : []);
    if (ev.shiftKey && anchor) {
      const ids = entries.map(x => x.id), i = ids.indexOf(anchor), j = ids.indexOf(e.id);
      if (i >= 0) for (const id of ids.slice(Math.min(i, j), Math.max(i, j) + 1)) next.add(id);
    } else if (next.has(e.id)) next.delete(e.id);
    else next.add(e.id);
    if (!ev.shiftKey) setAnchor(e.id);
    setSelected(next);
  }
  const startRename = () => { const ids = chosen.filter(e => !e.locked).map(e => e.id); if (ids.length) { setRenaming(ids); setName(entries.find(e => e.id === ids[0])!.name); } };
  function renameNext(apply: boolean) {
    const [id, ...rest] = renaming;
    if (!a || !id) return;
    const go = () => { setRenaming(rest); if (rest[0]) setName(entries.find(e => e.id === rest[0])?.name ?? ''); };
    if (!apply) { go(); return; }
    void act(async () => { await a.rename(id, name); go(); }, true);
  }
  function remove() {
    if (!a || !chosen.length) return;
    const count = chosen.length;
    if (count > 1 && !confirm(plural(count, { one: 'Delete # preset?', other: 'Delete # presets?' }))) return;
    void act(() => a.remove(chosen.map(e => e.id)));
  }
  // Some adapters use list positions as ids, so the selection is carried over by new position.
  const reorder = (order: string[]) => {
    if (!a) return;
    const at = order.flatMap((id, i) => (selected.has(id) ? [i] : []));
    void act(async () => { await a.reorder(order); const ids = a.list().filter(e => !e.fixed).map(e => e.id); setSelected(new Set(at.map(i => ids[i]))); }, true);
  };
  const move = (dir: -1 | 1) => { const order = moveSelection(entries, selected, dir); if (order) reorder(order); };
  const drop = (before: string | null) => { if (dragging.current) reorder(dropOrder(entries, selected, before)); dragging.current = false; };
  async function load(f: File) {
    if (!a) return;
    if (f.size > MAX_BUNDLE_BYTES) { setStatus(t`The preset file is too large.`); return; }
    await act(async () => {
      const r = await loadFile(a, f.name, new Uint8Array(await f.arrayBuffer()));
      const fileName = f.name, count = plural(r.added, { one: '# preset', other: '# presets' }), warnings = r.warnings.join('; ');
      return r.warnings.length ? t`Loaded ${count} from ${fileName}; ${warnings}` : t`Loaded ${count} from ${fileName}.`;
    });
  }
  const movable = !!a?.ordered && chosen.length > 0 && chosen.every(e => !e.fixed);
  const accept = a ? [BUNDLE_EXT, ...a.loads].map(x => `.${x}`).join(',') : '';
  const list = view === 'smallList' || view === 'largeList' || view === 'text';

  return (
    <dialog ref={dialog} className="preset-manager" aria-label={t`Preset Manager`}>
      <h2><Trans>Preset Manager</Trans></h2>
      <div className="preset-manager-top">
        <label><Trans>Preset Type:</Trans> <select value={kind} onChange={e => { setKind(e.currentTarget.value as PresetKind); setSelected(new Set()); setRenaming([]); setStatus(null); }}>
          {PRESET_KINDS.map(k => <option key={k} value={k} disabled={!adapters[k]}>{i18n._(KIND_LABEL[k])}</option>)}
        </select></label>
        <label><Trans>View:</Trans> <select value={view} onChange={e => setView(e.currentTarget.value as View)}>
          {VIEWS.map(([v, label]) => <option key={v} value={v}>{i18n._(label)}</option>)}
        </select></label>
      </div>
      <div className="preset-manager-body">
        <div className={`preset-manager-list ${list ? 'rows' : 'grid'}`} role="listbox" aria-multiselectable aria-label={t`Presets`}
          onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); drop(null); }}>
          {entries.map(e => (
            <div key={e.id} role="option" aria-selected={selected.has(e.id)} tabIndex={0} title={e.name} className={selected.has(e.id) ? 'selected' : ''}
              draggable={!!a?.ordered && !e.fixed} onDragStart={() => { if (!selected.has(e.id)) setSelected(new Set([e.id])); dragging.current = true; }}
              onDragOver={ev => ev.preventDefault()} onDrop={ev => { ev.preventDefault(); ev.stopPropagation(); if (!e.fixed) drop(e.id); }}
              onClick={ev => pick(e, ev)} onKeyDown={ev => { if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); pick(e, ev); } }}>
              {view !== 'text' && <Thumb preview={e.preview} size={size} tip={tip} />}
              {(list || !e.preview) && <span className="preset-name">{e.name}</span>}
            </div>
          ))}
          {!entries.length && <p className="adjustment-note">{a ? <Trans>No presets.</Trans> : <Trans>This preset type is not available.</Trans>}</p>}
        </div>
        <div className="preset-manager-buttons">
          <button type="button" className="primary" onClick={() => dialog.current?.close()}><Trans>Done</Trans></button>
          <button type="button" disabled={!a || busy} onClick={() => file.current?.click()}><Trans>Load…</Trans></button>
          <button type="button" disabled={!a || busy || !chosen.length} onClick={() => a && download(saveSet(a, chosen.map(e => e.id)))}><Trans>Save Set…</Trans></button>
          <button type="button" disabled={busy || !chosen.some(e => !e.locked)} onClick={startRename}><Trans>Rename…</Trans></button>
          <button type="button" disabled={busy || !chosen.length || chosen.some(e => e.locked)} onClick={remove}><Trans>Delete</Trans></button>
          <button type="button" disabled={busy || !movable} onClick={() => move(-1)}><Trans>Move Up</Trans></button>
          <button type="button" disabled={busy || !movable} onClick={() => move(1)}><Trans>Move Down</Trans></button>
        </div>
      </div>
      {renaming.length > 0 && (
        <form className="preset-manager-rename" onSubmit={e => { e.preventDefault(); renameNext(true); }}>
          <label><Trans>Name:</Trans> <input autoFocus value={name} onChange={e => setName(e.currentTarget.value)} /></label>
          <button type="button" onClick={() => renameNext(false)}><Trans>Skip</Trans></button>
          <button type="submit" className="primary" disabled={!name.trim()}><Trans>OK</Trans></button>
        </form>
      )}
      {status && <p className="adjustment-note" role="status">{status}</p>}
      <input ref={file} type="file" hidden accept={accept} onChange={e => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) void load(f); }} />
    </dialog>
  );
}

export function PresetTransferDialog({ ref, sources }: { ref: Ref<PresetDialogHandle>; sources: PresetSourceProvider }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [adapters, setAdapters] = useState<Adapters>({});
  const [mode, setMode] = useState<'export' | 'import'>('export');
  const [kinds, setKinds] = useState<Set<PresetKind>>(new Set(PRESET_KINDS));
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useImperativeHandle(ref, () => ({
    open() {
      setStatus(null);
      void openAdapters(sources).then(setAdapters, e => setStatus(errorText(e)));
      dialog.current?.showModal();
    },
  }));

  const chosen = PRESET_KINDS.filter(k => kinds.has(k) && adapters[k]);
  const toggle = (k: PresetKind) => setKinds(s => { const n = new Set(s); if (!n.delete(k)) n.add(k); return n; });
  function exportAll() {
    const text = exportBundle(adapters, chosen);
    download({ name: `Presets.${BUNDLE_EXT}`, type: 'application/json', bytes: new TextEncoder().encode(text) });
    setStatus(t`Presets exported.`);
  }
  async function importAll(f: File) {
    if (f.size > MAX_BUNDLE_BYTES) { setStatus(t`The preset file is too large.`); return; }
    setBusy(true);
    try {
      const counts = await importBundle(adapters, await f.text(), chosen);
      const parts = Object.entries(counts).map(([k, n]) => `${i18n._(KIND_LABEL[k as PresetKind])}: ${n}`).join(', ');
      const fileName = f.name;
      setStatus(parts ? t`Imported from ${fileName}: ${parts}` : t`${fileName} holds none of the selected preset types.`);
    } catch (e) {
      const fileName = f.name, reason = errorText(e);
      setStatus(t`Nothing was imported from ${fileName}: ${reason}`);
    } finally { setBusy(false); }
  }

  return (
    <dialog ref={dialog} className="preset-transfer" aria-label={t`Export/Import Presets`}>
      <form onSubmit={e => { e.preventDefault(); if (mode === 'export') exportAll(); else file.current?.click(); }}>
        <h2><Trans>Export/Import Presets</Trans></h2>
        <div role="radiogroup" className="preset-transfer-mode">
          <label><input type="radio" checked={mode === 'export'} onChange={() => setMode('export')} /> <Trans>Export Presets</Trans></label>
          <label><input type="radio" checked={mode === 'import'} onChange={() => setMode('import')} /> <Trans>Import Presets</Trans></label>
        </div>
        <fieldset>
          <legend><Trans>Preset Types</Trans></legend>
          {PRESET_KINDS.map(k => (
            <label key={k}><input type="checkbox" checked={kinds.has(k) && !!adapters[k]} disabled={!adapters[k]} onChange={() => toggle(k)} /> {i18n._(KIND_LABEL[k])}</label>
          ))}
        </fieldset>
        {status && <p className="adjustment-note" role="status">{status}</p>}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}><Trans>Done</Trans></button>
          <button type="submit" className="primary" disabled={busy || !chosen.length}>{mode === 'export' ? t`Export…` : t`Import…`}</button>
        </div>
      </form>
      <input ref={file} type="file" hidden accept={`.${BUNDLE_EXT},.json`} onChange={e => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) void importAll(f); }} />
    </dialog>
  );
}
