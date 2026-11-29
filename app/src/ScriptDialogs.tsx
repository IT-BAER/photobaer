// File > Scripts > Image Processor and Load Files into Stack, and the windows of running scripts.
import { useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type CSSProperties, type Ref } from 'react';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { X } from 'lucide-react';
import { actions } from './app/actionsStore.ts';
import { editable, layoutStyle, paintStyle, windowState, type UiAnswer, type UiEvent, type UiImage, type UiKeys, type UiNode, type UiRequest, type UiValue, type UiWindow } from './app/scriptUi.ts';
import { NumberInput } from './shell/NumberInput.tsx';
import { i18n } from './i18n/index.ts';
import { STACK_STATS, type StackStat } from './statistics.ts';

const ACCEPT = 'image/*,.psd,.psb,.exr,.hdr,.svg,.ico';
type DirPicker = { showDirectoryPicker?: (o: object) => Promise<FileSystemDirectoryHandle> };
const IMAGE = /\.(png|jpe?g|webp|gif|bmp|avif|tiff?|psd|psb|exr|hdr|svg|ico)$/i;

function pick(multiple: boolean, done: (files: File[]) => void) {
  const input = Object.assign(document.createElement('input'), { type: 'file', multiple, accept: ACCEPT });
  input.onchange = () => done([...input.files ?? []]);
  input.click();
}
const count = (n: number) => (n ? plural(n, { one: '# file', other: '# files' }) : '');

export interface Fit { on: boolean; w: number; h: number }
export interface ImageProcessorOptions {
  source: 'opened' | 'files'; files: File[];
  // `same`: the type folders go into `sourceDir`, the folder the files were read from.
  dest: 'folder' | 'download' | 'same'; folder: FileSystemDirectoryHandle | null; sourceDir: FileSystemDirectoryHandle | null;
  jpeg: { on: boolean; quality: number; srgb: boolean; fit: Fit };
  psd: { on: boolean; fit: Fit };
  tiff: { on: boolean; lzw: boolean; fit: Fit };
  png: { on: boolean; fit: Fit };
  action: { on: boolean; setId: string; actionId: string };
  copyright: string; icc: boolean;
}
export interface ScriptDialogHandle { open(): void }

function FitFields({ fit, set, label }: { fit: Fit; set: (f: Fit) => void; label: string }) {
  return (
    <div className="row">
      <label className="radio"><input type="checkbox" checked={fit.on} onChange={e => set({ ...fit, on: e.currentTarget.checked })} /> <Trans>Resize to Fit</Trans></label>
      <label><Trans>W</Trans> <NumberInput aria-label={t`${label} width`} min={1} max={300000} value={fit.w} disabled={!fit.on} onValue={v => set({ ...fit, w: Math.max(1, v || 1) })} /> px</label>
      <label><Trans>H</Trans> <NumberInput aria-label={t`${label} height`} min={1} max={300000} value={fit.h} disabled={!fit.on} onValue={v => set({ ...fit, h: Math.max(1, v || 1) })} /> px</label>
    </div>
  );
}

export function ImageProcessorDialog({ ref, start }: { ref: Ref<ScriptDialogHandle>; start: (o: ImageProcessorOptions) => void }) {
  useSyncExternalStore(actions.subscribe, actions.version);
  const dialog = useRef<HTMLDialogElement>(null);
  const canFolder = !!(window as unknown as DirPicker).showDirectoryPicker;
  const fit = { on: false, w: 1024, h: 1024 };
  const [o, setO] = useState<ImageProcessorOptions>({
    source: 'opened', files: [], dest: canFolder ? 'folder' : 'download', folder: null, sourceDir: null,
    jpeg: { on: true, quality: 5, srgb: true, fit }, psd: { on: false, fit }, tiff: { on: false, lzw: true, fit }, png: { on: false, fit },
    action: { on: false, setId: '', actionId: '' }, copyright: '', icc: true,
  });
  const set = actions.sets.find(s => s.id === o.action.setId);

  useImperativeHandle(ref, () => ({
    open() {
      const s = actions.set ?? actions.sets[0];
      setO(p => ({ ...p, files: [], folder: null, sourceDir: null, dest: p.dest === 'same' ? 'folder' : p.dest, action: { ...p.action, setId: s?.id ?? '', actionId: s?.actions[0]?.id ?? '' } }));
      dialog.current?.showModal();
    },
  }));
  async function pickFolder() {
    try {
      const folder = await (window as unknown as DirPicker).showDirectoryPicker!({ mode: 'readwrite' });
      setO(p => ({ ...p, dest: 'folder', folder }));
    } catch { /* cancelled */ }
  }

  async function pickSourceFolder() {
    try {
      const dir = await (window as unknown as DirPicker).showDirectoryPicker!({ mode: 'readwrite' });
      const files: File[] = [];
      for await (const h of (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
        if (h.kind === 'file' && IMAGE.test(h.name)) files.push(await (h as FileSystemFileHandle).getFile());
      }
      setO(p => ({ ...p, source: 'files', files, sourceDir: dir }));
    } catch { /* cancelled */ }
  }

  const ready = (o.source === 'opened' || o.files.length > 0) && (o.dest !== 'folder' || !!o.folder) && (o.dest !== 'same' || !!o.sourceDir) && (o.jpeg.on || o.psd.on || o.tiff.on || o.png.on)
    && (!o.action.on || !!set?.actions.some(a => a.id === o.action.actionId));
  return (
    <dialog ref={dialog} className="mode-dialog batch-dialog" aria-label={t`Image Processor`}>
      <form onSubmit={e => { e.preventDefault(); if (!ready) return; dialog.current?.close(); start(o); }}>
        <h2><Trans>Image Processor</Trans></h2>
        <fieldset>
          <legend><Trans>Select the images to process</Trans></legend>
          <label className="radio"><input type="radio" name="ip-source" checked={o.source === 'opened'} onChange={() => setO({ ...o, source: 'opened' })} /> <Trans>Use Open Images</Trans></label>
          <div className="row">
            <label className="radio"><input type="radio" name="ip-source" checked={o.source === 'files'} onChange={() => setO({ ...o, source: 'files' })} /> <Trans>Files</Trans></label>
            <button type="button" onClick={() => pick(true, files => setO(p => ({ ...p, source: 'files', files, sourceDir: null, dest: p.dest === 'same' ? 'folder' : p.dest })))}><Trans>Choose…</Trans></button>
            {canFolder && <button type="button" onClick={() => void pickSourceFolder()}><Trans>Choose Folder…</Trans></button>}
            <span className="hint">{count(o.files.length)}</span>
          </div>
        </fieldset>
        <fieldset>
          <legend><Trans>Select location to save processed images</Trans></legend>
          {canFolder && <div className="row">
            <label className="radio"><input type="radio" name="ip-dest" checked={o.dest === 'folder'} onChange={() => setO({ ...o, dest: 'folder' })} /> <Trans>Folder</Trans></label>
            <button type="button" onClick={() => void pickFolder()}><Trans>Choose…</Trans></button>
            <span className="hint">{o.folder?.name ?? ''}</span>
          </div>}
          {canFolder && <label className="radio"><input type="radio" name="ip-dest" checked={o.dest === 'same'} disabled={!o.sourceDir} onChange={() => setO({ ...o, dest: 'same' })} /> <Trans>Save in Same Location</Trans></label>}
          <label className="radio"><input type="radio" name="ip-dest" checked={o.dest === 'download'} onChange={() => setO({ ...o, dest: 'download' })} /> <Trans>Downloads</Trans></label>
          <p className="hint"><Trans>In a folder each type goes into a subfolder named JPEG, PSD, TIFF or PNG.</Trans></p>
        </fieldset>
        <fieldset>
          <legend><Trans>File Type</Trans></legend>
          <div className="row">
            <label className="radio"><input type="checkbox" checked={o.jpeg.on} onChange={e => setO({ ...o, jpeg: { ...o.jpeg, on: e.currentTarget.checked } })} /> <Trans>Save as JPEG</Trans></label>
            <label><Trans>Quality</Trans> <NumberInput aria-label={t`JPEG quality`} min={0} max={12} value={o.jpeg.quality} onValue={v => setO({ ...o, jpeg: { ...o.jpeg, quality: Math.min(12, Math.max(0, Math.round(v) || 0)) } })} /></label>
            <label className="radio"><input type="checkbox" checked={o.jpeg.srgb} onChange={e => setO({ ...o, jpeg: { ...o.jpeg, srgb: e.currentTarget.checked } })} /> <Trans>Convert Profile to sRGB</Trans></label>
          </div>
          <FitFields label="JPEG" fit={o.jpeg.fit} set={f => setO({ ...o, jpeg: { ...o.jpeg, fit: f } })} />
          <label className="radio"><input type="checkbox" checked={o.psd.on} onChange={e => setO({ ...o, psd: { ...o.psd, on: e.currentTarget.checked } })} /> <Trans>Save as PSD</Trans></label>
          <FitFields label="PSD" fit={o.psd.fit} set={f => setO({ ...o, psd: { ...o.psd, fit: f } })} />
          <div className="row">
            <label className="radio"><input type="checkbox" checked={o.tiff.on} onChange={e => setO({ ...o, tiff: { ...o.tiff, on: e.currentTarget.checked } })} /> <Trans>Save as TIFF</Trans></label>
            <label className="radio"><input type="checkbox" checked={o.tiff.lzw} onChange={e => setO({ ...o, tiff: { ...o.tiff, lzw: e.currentTarget.checked } })} /> <Trans>LZW Compression</Trans></label>
          </div>
          <FitFields label="TIFF" fit={o.tiff.fit} set={f => setO({ ...o, tiff: { ...o.tiff, fit: f } })} />
          <label className="radio"><input type="checkbox" checked={o.png.on} onChange={e => setO({ ...o, png: { ...o.png, on: e.currentTarget.checked } })} /> <Trans>Save as PNG</Trans></label>
          <FitFields label="PNG" fit={o.png.fit} set={f => setO({ ...o, png: { ...o.png, fit: f } })} />
        </fieldset>
        <fieldset>
          <legend><Trans>Preferences</Trans></legend>
          <div className="row">
            <label className="radio"><input type="checkbox" checked={o.action.on} disabled={!actions.sets.length} onChange={e => setO({ ...o, action: { ...o.action, on: e.currentTarget.checked } })} /> <Trans>Run Action</Trans></label>
            <select aria-label={t`Set`} value={o.action.setId} disabled={!o.action.on} onChange={e => { const s = actions.sets.find(x => x.id === e.currentTarget.value); setO({ ...o, action: { ...o.action, setId: e.currentTarget.value, actionId: s?.actions[0]?.id ?? '' } }); }}>
              {actions.sets.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <select aria-label={t`Action`} value={o.action.actionId} disabled={!o.action.on} onChange={e => setO({ ...o, action: { ...o.action, actionId: e.currentTarget.value } })}>
              {set?.actions.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          <div className="row">
            <label><Trans>Copyright Info</Trans> <input aria-label={t`Copyright Info`} value={o.copyright} maxLength={1000} onChange={e => setO({ ...o, copyright: e.currentTarget.value })} /></label>
          </div>
          <label className="radio"><input type="checkbox" checked={o.icc} onChange={e => setO({ ...o, icc: e.currentTarget.checked })} /> <Trans>Include ICC Profile</Trans></label>
          <p className="hint"><Trans>Errors are written to a report and the other images go on.</Trans></p>
        </fieldset>
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}><Trans>Cancel</Trans></button>
          <button type="submit" className="primary" disabled={!ready}><Trans>Run</Trans></button>
        </div>
      </form>
    </dialog>
  );
}

// File > Scripts > Browse: photobaer .js, ExtendScript .jsx (with the files it #includes) and UXP .psjs.
export const SCRIPT_ACCEPT = '.js,.jsx,.jsxinc,.psjs,text/javascript';

export interface ScriptFileHandle {
  pick(o: { title: string; accept: string; multiple: boolean }): Promise<File[] | null>;
  name(o: { title: string; name: string }): Promise<string | null>;
  // A File System Access picker (`run`, the save or folder picker) behind a click; null when cancelled.
  handle(o: { title: string; save: boolean; run(): Promise<FileSystemHandle> }): Promise<FileSystemHandle | null>;
}
type Ask = { kind: 'open'; title: string; accept: string; multiple: boolean; done: (f: File[] | null) => void } | { kind: 'save'; title: string; done: (n: string | null) => void }
  | { kind: 'handle'; title: string; save: boolean; run(): Promise<FileSystemHandle>; done: (h: FileSystemHandle | null) => void };

// A running script's open and save dialogs (File.openDialog, saveDlg, getFileForOpening/Saving): the file picker
// needs a click on the page, so the script waits behind this dialog.
export function ScriptFileDialog({ ref }: { ref: Ref<ScriptFileHandle> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [name, setName] = useState('');
  const finish = (v: File[] | string | FileSystemHandle | null) => {
    if (!ask) return;
    if (ask.kind === 'open') ask.done(v as File[] | null); else if (ask.kind === 'save') ask.done(v as string | null); else ask.done(v as FileSystemHandle | null);
    setAsk(null);
    dialog.current?.close();
  };
  useImperativeHandle(ref, () => ({
    pick: o => new Promise(done => { setAsk({ kind: 'open', ...o, done }); dialog.current?.showModal(); }),
    name: o => new Promise(done => { setName(o.name); setAsk({ kind: 'save', title: o.title, done }); dialog.current?.showModal(); }),
    handle: o => new Promise(done => { setAsk({ kind: 'handle', ...o, done }); dialog.current?.showModal(); }),
  }));
  function choose() {
    if (ask?.kind === 'handle') { ask.run().then(finish, () => finish(null)); return; }
    if (ask?.kind !== 'open') return;
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: ask.multiple, accept: ask.accept });
    input.onchange = () => finish(input.files?.length ? [...input.files] : null);
    input.click();
  }
  return (
    <dialog ref={dialog} className="mode-dialog" aria-label={t`Scripts`} onCancel={() => finish(null)}>
      <form onSubmit={e => { e.preventDefault(); if (ask?.kind === 'save' && name.trim()) finish(name.trim()); }}>
        <h2>{ask?.kind === 'save' || (ask?.kind === 'handle' && ask.save) ? <Trans>Save As…</Trans> : ask?.kind === 'handle' ? <Trans>Choose Folder…</Trans> : <Trans>Open…</Trans>}</h2>
        {ask?.title && <p className="hint">{ask.title}</p>}
        {ask?.kind === 'save'
          ? <label><Trans>Name</Trans> <input aria-label={t`Name`} value={name} maxLength={255} onChange={e => setName(e.currentTarget.value)} autoFocus /></label>
          : ask?.kind === 'handle' && !ask.save ? <p className="hint"><Trans>The script asks for a folder.</Trans></p> : <p className="hint"><Trans>The script asks for a file.</Trans></p>}
        <div className="actions">
          <button type="button" onClick={() => finish(null)}><Trans>Cancel</Trans></button>
          {ask?.kind === 'save'
            ? <button type="submit" className="primary" disabled={!name.trim()}><Trans>Save</Trans></button>
            : <button type="button" className="primary" onClick={choose}><Trans>Choose…</Trans></button>}
        </div>
      </form>
    </dialog>
  );
}

// ExtendScript ScriptUI windows (app/scriptUi.ts): the script sends every open window with each `ui` request; a
// waiting request is answered with the next user events, which carry the window's edited values.
type TokenFile = { (token: string): File | undefined };
export interface ScriptUiHandle {
  request(r: UiRequest, file: TokenFile): Promise<UiAnswer>;
  // Closes every window (the script ended or was stopped).
  reset(): void;
}

interface UiCtx {
  win: UiWindow;
  value(n: UiNode): UiValue;
  set(n: UiNode, v: UiValue): void;
  emit(n: UiNode | null, type: UiEvent['type'], keys?: UiKeys): void;
  // Reports a change event when the value differs from the last one reported.
  commit(n: UiNode): void;
  src(img: UiImage): string | undefined;
  // Whether the script still lists the window.
  listed(): boolean;
  // Stops the script (a modal window makes the menu inert).
  stop(): void;
}

interface Mods { shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }
const keysOf = (e: Mods): UiKeys => ({ shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey });

export function ScriptUiWindows({ ref, stop }: { ref: Ref<ScriptUiHandle>; stop: () => void }) {
  const [wins, setWins] = useState<UiWindow[]>([]);
  const [, setTick] = useState(0);
  const winsRef = useRef<UiWindow[]>([]);
  const drafts = useRef(new Map<string, UiValue>());
  const sent = useRef(new Map<string, string>());
  const committed = useRef(new Map<string, string>());
  const queue = useRef<UiEvent[]>([]);
  const waiter = useRef<((a: UiAnswer) => void) | null>(null);
  const file = useRef<TokenFile>(() => undefined);
  const urls = useRef(new Map<string, string>());

  useImperativeHandle(ref, () => ({
    request(r, f) {
      file.current = f;
      // A value the script changed replaces the page's edit; an unchanged one keeps what the user typed since.
      const next = new Map<string, string>();
      const walk = (w: UiWindow, n: UiNode) => {
        if (editable(n)) {
          const k = `${w.id}:${n.id}`, v = JSON.stringify(n.value ?? null);
          next.set(k, v);
          if (sent.current.get(k) !== v) { drafts.current.delete(k); committed.current.set(k, v); }
        }
        n.children?.forEach(c => walk(w, c));
      };
      r.windows.forEach(w => walk(w, w));
      for (const m of [drafts.current, committed.current]) for (const k of [...m.keys()]) if (!next.has(k)) m.delete(k);
      sent.current = next;
      const ids = new Set(r.windows.map(w => w.id));
      queue.current = queue.current.filter(e => ids.has(e.win));
      winsRef.current = r.windows;
      setWins(r.windows);
      if (!r.wait || queue.current.length || !r.windows.length) return Promise.resolve({ events: queue.current.splice(0) });
      return new Promise<UiAnswer>(resolve => { waiter.current = resolve; });
    },
    reset() {
      waiter.current?.({ events: [] });
      waiter.current = null;
      queue.current = [];
      for (const m of [drafts.current, sent.current, committed.current]) m.clear();
      for (const u of urls.current.values()) URL.revokeObjectURL(u);
      urls.current.clear();
      winsRef.current = [];
      setWins([]);
    },
  }));

  const ctx = (win: UiWindow): UiCtx => {
    const key = (n: UiNode) => `${win.id}:${n.id}`;
    const c: UiCtx = {
      win,
      value: n => (drafts.current.has(key(n)) ? drafts.current.get(key(n))! : n.value ?? null),
      set: (n, v) => { drafts.current.set(key(n), v); setTick(x => x + 1); },
      emit: (n, type, keys) => {
        const w = winsRef.current.find(x => x.id === win.id);
        if (!w) return;
        if (n && editable(n) && (type === 'change' || type === 'click')) committed.current.set(key(n), JSON.stringify(c.value(n)));
        queue.current.push({ win: win.id, id: n?.id ?? 0, type, state: windowState(w, drafts.current), keys });
        const resolve = waiter.current;
        if (resolve) { waiter.current = null; resolve({ events: queue.current.splice(0) }); }
      },
      commit: n => { if (committed.current.get(key(n)) !== JSON.stringify(c.value(n))) c.emit(n, 'change'); },
      src: img => {
        if (img.data) return img.data;
        if (!img.token) return undefined;
        let u = urls.current.get(img.token);
        if (!u) {
          const f = file.current(img.token);
          if (!f) return undefined;
          u = URL.createObjectURL(f);
          urls.current.set(img.token, u);
        }
        return u;
      },
      listed: () => winsRef.current.some(x => x.id === win.id),
      stop,
    };
    return c;
  };
  return <>{wins.map(w => <ScriptUiWindow key={w.id} c={ctx(w)} />)}</>;
}

function ScriptUiWindow({ c }: { c: UiCtx }) {
  const w = c.win;
  const dialog = useRef<HTMLDialogElement>(null);
  const open = () => {
    const d = dialog.current;
    if (!d || d.open || !d.isConnected) return;
    if (w.kind === 'dialog') d.showModal(); else d.show();
  };
  useEffect(open, [w.kind]);
  const at: CSSProperties = w.kind !== 'dialog' && w.location ? { left: w.location[0], top: w.location[1], right: 'auto' } : {};
  return (
    <dialog ref={dialog} className={w.kind === 'dialog' ? 'script-ui' : 'script-ui script-ui-palette'} aria-label={w.text || t`Scripts`} style={at}
      onCancel={e => { e.preventDefault(); c.emit(null, 'escape'); }}
      // The browser may close it anyway (a cancel it does not let the page prevent): it stays open while listed.
      onClose={() => { if (c.listed()) open(); }}
      onKeyDown={e => {
        if (e.key !== 'Enter') return;
        const tag = (e.target as HTMLElement).tagName;
        if (tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT' || (e.target as HTMLElement).getAttribute('role') === 'listbox') return;
        e.preventDefault();
        c.emit(null, 'enter', keysOf(e));
      }}>
      <div className="script-ui-title">
        {w.text && <h2>{w.text}</h2>}
        {w.kind !== 'dialog' && <button type="button" className="script-ui-close" aria-label={t`Close`} onClick={() => c.emit(null, 'close')}><X size={14} /></button>}
        {w.kind === 'dialog' && <button type="button" style={{ margin: '0 0 12px auto' }} onClick={c.stop}><Trans>Stop Script</Trans></button>}
      </div>
      <div style={{ ...layoutStyle(w, null), ...paintStyle(w) } as CSSProperties}>
        {w.children?.map(k => <UiControl key={k.id} n={k} parent={w} c={c} off={!w.enabled} />)}
      </div>
    </dialog>
  );
}

function UiPicture({ img, c }: { img?: UiImage; c: UiCtx }) {
  if (!img) return null;
  const src = c.src(img);
  return src ? <img src={src} alt={img.name ?? ''} draggable={false} /> : <span className="sui-missing">{img.name}</span>;
}

function UiControl({ n, parent, c, off }: { n: UiNode; parent: UiNode; c: UiCtx; off: boolean }) {
  const dis = off || !n.enabled;
  const style = { ...layoutStyle(n, parent), ...paintStyle(n) } as CSSProperties;
  const tip = n.helpTip || undefined;
  const label = n.helpTip || n.name || undefined;
  const v = c.value(n);
  const kids = (p: UiNode) => p.children?.map(k => <UiControl key={k.id} n={k} parent={p} c={c} off={dis} />);
  switch (n.type) {
    case 'group': return <div style={style} title={tip}>{kids(n)}</div>;
    case 'panel': return <fieldset className="sui-panel" style={style} title={tip} disabled={dis}>{n.text && <legend>{n.text}</legend>}{kids(n)}</fieldset>;
    case 'tab': return <div style={style} title={tip}>{kids(n)}</div>;
    case 'tabbedpanel': {
      const tabs = n.children ?? [], sel = Math.max(0, Math.min(tabs.length - 1, Number(v) || 0));
      return (
        <div className="sui-tabbed" style={style} title={tip}>
          <div role="tablist" className="sui-tabs">
            {tabs.map((tb, i) => <button key={tb.id} type="button" role="tab" aria-selected={i === sel} disabled={dis || !tb.enabled} onClick={() => { if (i !== sel) { c.set(n, i); c.emit(n, 'change'); } }}>{tb.text}</button>)}
          </div>
          {tabs.map((tb, i) => <div key={tb.id} role="tabpanel" style={{ ...layoutStyle(tb, null), ...(i === sel ? {} : { display: 'none' }) } as CSSProperties}>{kids(tb)}</div>)}
        </div>
      );
    }
    case 'statictext': return <span className="sui-text" style={{ whiteSpace: n.multiline ? 'pre-wrap' : 'pre', opacity: dis ? 0.5 : undefined, ...style }} title={tip}>{n.text}</span>;
    case 'edittext': {
      const common = {
        'aria-label': label, value: String(v ?? ''), readOnly: n.readonly, disabled: dis, title: tip, style, autoFocus: n.active,
        onBlur: () => { if (!n.readonly) c.commit(n); },
      };
      const change = (text: string) => { c.set(n, text); if (n.on.includes('changing')) c.emit(n, 'changing'); };
      return n.multiline
        ? <textarea {...common} onChange={e => change(e.currentTarget.value)} />
        : <input {...common} type={n.noecho ? 'password' : 'text'} onChange={e => change(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter' && !n.readonly) c.commit(n); }} />;
    }
    case 'button': return <button type="button" className={n.id === c.win.defaultId ? 'primary' : undefined} style={style} title={tip} disabled={dis} autoFocus={n.active} onClick={e => c.emit(n, 'click', keysOf(e))}><UiPicture img={n.image} c={c} />{n.text}</button>;
    case 'iconbutton': return <button type="button" className="sui-icon" style={style} title={tip} aria-label={n.text || label || n.image?.name} aria-pressed={n.toggle ? !!v : undefined} disabled={dis} onClick={e => { if (n.toggle) c.set(n, !v); c.emit(n, 'click', keysOf(e)); }}><UiPicture img={n.image} c={c} />{n.text}</button>;
    case 'checkbox': return <label className="radio" style={style} title={tip}><input type="checkbox" checked={!!v} disabled={dis} onChange={e => { c.set(n, e.currentTarget.checked); c.emit(n, 'click'); }} /> {n.text}</label>;
    case 'radiobutton': return (
      <label className="radio" style={style} title={tip}>
        <input type="radio" checked={!!v} disabled={dis} onChange={() => { for (const s of parent.children ?? []) if (s.type === 'radiobutton' && s.id !== n.id) c.set(s, false); c.set(n, true); c.emit(n, 'click'); }} /> {n.text}
      </label>
    );
    case 'dropdownlist': {
      const sel = typeof v === 'number' ? v : -1;
      const select = (
        <select value={String(sel)} disabled={dis} title={tip} aria-label={n.text || label} style={n.text ? undefined : style} onChange={e => { c.set(n, Number(e.currentTarget.value)); c.emit(n, 'change'); }}>
          {sel < 0 && <option value="-1" hidden />}
          {n.items?.map((it, i) => (it.sep ? <option key={i} disabled>{'─'.repeat(8)}</option> : <option key={i} value={String(i)}>{it.text}</option>))}
        </select>
      );
      return n.text ? <label style={style}>{n.text} {select}</label> : select;
    }
    case 'listbox': return <UiListBox n={n} c={c} dis={dis} style={style} />;
    case 'slider': case 'scrollbar': {
      const vertical = n.type === 'scrollbar' && (n.bounds?.[3] ?? n.size?.[1] ?? 0) > (n.bounds?.[2] ?? n.size?.[0] ?? 0);
      return (
        <input type="range" min={n.min} max={n.max} step="any" value={Number(v ?? n.min ?? 0)} disabled={dis} title={tip} aria-label={label}
          style={vertical ? { ...style, writingMode: 'vertical-lr' } : style}
          onChange={e => { c.set(n, Number(e.currentTarget.value)); if (n.on.includes('changing')) c.emit(n, 'changing'); }}
          onPointerUp={() => c.commit(n)} onKeyUp={() => c.commit(n)} onBlur={() => c.commit(n)} />
      );
    }
    case 'progressbar': return <progress style={style} title={tip} max={Math.max(1e-9, (n.max ?? 100) - (n.min ?? 0))} value={Number(v ?? 0) - (n.min ?? 0)} />;
    case 'image': return <span className="sui-image" style={style} title={tip}><UiPicture img={n.image} c={c} /></span>;
    default: return null;
  }
}

function UiListBox({ n, c, dis, style }: { n: UiNode; c: UiCtx; dis: boolean; style: CSSProperties }) {
  const anchor = useRef(-1);
  const v = c.value(n), count = n.items?.length ?? 0;
  const sel = Array.isArray(v) ? v : typeof v === 'number' ? [v] : [];
  const pick = (i: number, e: Mods) => {
    if (dis || i < 0 || i >= count) return;
    let next = [i];
    if (n.multiselect && (e.ctrlKey || e.metaKey)) next = sel.includes(i) ? sel.filter(x => x !== i) : [...sel, i].sort((a, b) => a - b);
    else if (n.multiselect && e.shiftKey && anchor.current >= 0) next = Array.from({ length: Math.abs(i - anchor.current) + 1 }, (_, k) => Math.min(i, anchor.current) + k);
    if (!(n.multiselect && e.shiftKey)) anchor.current = i;
    c.set(n, n.multiselect ? (next.length ? next : null) : next[0]);
    c.emit(n, 'change', keysOf(e));
  };
  return (
    <div role="listbox" tabIndex={dis ? -1 : 0} className="sui-list" style={style} title={n.helpTip || undefined} aria-label={n.text || n.helpTip || n.name || undefined}
      aria-multiselectable={n.multiselect || undefined} aria-disabled={dis || undefined}
      onKeyDown={e => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        pick(Math.max(0, Math.min(count - 1, (sel.at(-1) ?? -1) + (e.key === 'ArrowDown' ? 1 : -1))), { shiftKey: e.shiftKey, ctrlKey: false, altKey: false, metaKey: false });
      }}>
      {n.columns && <div className="sui-list-head">{n.columns.map((h, i) => <span key={i}>{h}</span>)}</div>}
      {n.items?.map((it, i) => (
        <div key={i} role="option" aria-selected={sel.includes(i)} onClick={e => pick(i, e)} onDoubleClick={() => { if (n.on.includes('dblclick')) c.emit(n, 'dblclick'); }}>
          <UiPicture img={it.image} c={c} />
          {[it.text, ...it.sub ?? []].map((s, j) => <span key={j}>{s}</span>)}
        </div>
      ))}
    </div>
  );
}

type OpenFiles = { (): Thenable };
interface Thenable { then(f: (files: File[]) => unknown): unknown }
const STAT_NAMES: Record<StackStat, MessageDescriptor> = {
  mean: msg`Mean`, median: msg`Median`, minimum: msg`Minimum`, maximum: msg`Maximum`, range: msg`Range`, summation: msg`Summation`,
  standard_deviation: msg`Standard Deviation`, variance: msg`Variance`, entropy: msg`Entropy`, kurtosis: msg`Kurtosis`, skewness: msg`Skewness`,
};

// Load Files into Stack, and with `statistics` File > Scripts > Statistics (a stack mode instead of the alignment and smart object options).
// `openFiles` gives the open documents as files.
export function LoadStackDialog({ ref, start, openFiles, statistics }: { ref: Ref<ScriptDialogHandle>; start: (files: File[], align: boolean, smart: boolean, mode: StackStat) => void; openFiles: OpenFiles; statistics?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [align, setAlign] = useState(false);
  const [smart, setSmart] = useState(false);
  const [mode, setMode] = useState<StackStat>('mean');
  useImperativeHandle(ref, () => ({ open() { setFiles([]); dialog.current?.showModal(); } }));
  return (
    <dialog ref={dialog} className="mode-dialog batch-dialog" aria-label={statistics ? t`Statistics` : t`Load Layers`}>
      <form onSubmit={e => { e.preventDefault(); if (!files.length) return; dialog.current?.close(); start(files, align, smart, mode); }}>
        <h2>{statistics ? <Trans>Statistics</Trans> : <Trans>Load Layers</Trans>}</h2>
        {statistics && <label><Trans>Choose Stack Mode</Trans> <select aria-label={t`Stack Mode`} value={mode} onChange={e => setMode(e.currentTarget.value as StackStat)}>{STACK_STATS.map(m => <option key={m} value={m}>{i18n._(STAT_NAMES[m])}</option>)}</select></label>}
        <div className="row">
          <button type="button" onClick={() => pick(true, f => setFiles(p => [...p, ...f]))}><Trans>Browse…</Trans></button>
          <button type="button" onClick={() => void openFiles().then(f => setFiles(p => [...p, ...f]))}><Trans>Add Open Files</Trans></button>
          <button type="button" disabled={!files.length} onClick={() => setFiles([])}><Trans>Remove All</Trans></button>
          <span className="hint">{count(files.length)}</span>
        </div>
        {files.length > 0 && <ol className="hint">{files.map((f, i) => <li key={i}>{f.name}</li>)}</ol>}
        {!statistics && <label className="radio"><input type="checkbox" checked={align} onChange={e => setAlign(e.currentTarget.checked)} /> <Trans>Attempt to Automatically Align Source Images</Trans></label>}
        {!statistics && <label className="radio"><input type="checkbox" checked={smart} onChange={e => setSmart(e.currentTarget.checked)} /> <Trans>Create Smart Object after Loading Layers</Trans></label>}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}><Trans>Cancel</Trans></button>
          <button type="submit" className="primary" disabled={!files.length}><Trans>OK</Trans></button>
        </div>
      </form>
    </dialog>
  );
}
