// File > Scripts > Browse: a user script runs in its own Worker (no DOM). A photobaer .js script gets `app`, a
// proxy whose calls the page answers through `scriptHost`; ExtendScript (.jsx) and UXP (.psjs) scripts run in
// script.worker.ts over the Photoshop DOM, blocking on the page's answers (scriptBridge.ts). See docs/scripting.md.
import { NO_RECORD, type Action, type ActionSet } from '../actions.ts';
import { nodeById } from '../layers.ts';
import type { DocInfo } from '../worker/types.ts';
import { syncServer, type BridgeMessage } from './scriptBridge.ts';
import type { ScriptStart } from './script.worker.ts';
import type { UiAnswer, UiRequest } from './scriptUi.ts';

export interface ScriptDeps {
  doc(): DocInfo | null;
  call(op: string, args: unknown[]): Promise<unknown>;
  alert(message: string): void;
  download(name: string, type: string, quality: number): Promise<void>;
  open(name: string, bytes: Uint8Array): Promise<DocInfo | null>;
  save(name: string): Promise<void>;
  close(): Promise<DocInfo | null>;
  confirm(message: string): boolean | Promise<boolean>;
  prompt(message: string, value: string): string | null | Promise<string | null>;
  // Makes the open document `key` the active one; returns it.
  activate(key: string): Promise<DocInfo | null>;
  newDoc(width: number, height: number, resolution: number, name: string, mode: 'rgb' | 'gray' | 'cmyk' | 'lab' | 'bitmap', bg: [number, number, number, number] | null): Promise<DocInfo | null>;
  // The script's open and save dialogs: picked files (null: cancelled) and a file name.
  pickFiles(o: { title: string; accept: string; multiple: boolean }): Promise<File[] | null>;
  askName(o: { title: string; name: string }): Promise<string | null>;
  // ExtendScript ScriptUI windows (scriptUi.ts); `file` gives a picked file by token for images.
  ui?(req: UiRequest, file: (token: string) => File | undefined): Promise<UiAnswer>;
  // The editor's active layer (Layers panel) and its foreground and background colors.
  activeLayer(): number | null;
  setActiveLayer(id: number): void;
  colors(): { fg: Rgb; bg: Rgb };
  setColors(fg: Rgb | null, bg: Rgb | null): void;
  // The Actions panel's sets; playAction plays one action on the active document (false: a stop ended it).
  actionSets(): ActionSet[];
  playAction(set: ActionSet, action: Action): Promise<boolean>;
  // File System Access pickers, null when the browser has none; they resolve to null when cancelled.
  saveHandle: { (o: { title: string; name: string }): Promise<FileSystemFileHandle | null> } | null;
  folderHandle: { (o: { title: string }): Promise<FileSystemDirectoryHandle | null> } | null;
  // Downloads bytes as a file; writes the active document into a picked file (the name's extension picks the format).
  downloadFile(name: string, data: Blob): void;
  // `image`: write that image type (JPEG/PNG/WebP export) instead of the document format the name picks.
  saveTo(h: FileSystemFileHandle, image?: { type: string; quality: number }): Promise<void>;
}
type Rgb = [number, number, number];

// Photoshop's error for app.doAction / a play descriptor naming an action the Actions panel does not have.
export function findAction(sets: ActionSet[], action: string, set: string): { set: ActionSet; action: Action } {
  const s = sets.find(x => x.name === set), a = s?.actions.find(x => x.name === action);
  if (!s || !a) throw new Error(`General Photoshop error occurred. This functionality may not be available in this version of Photoshop.
- The object “action “${action}” of set “${set}”” is not currently available.`);
  return { set: s, action: a };
}
const rgbArg = (v: unknown, what: string): Rgb | null => {
  if (v == null) return null;
  if (!Array.isArray(v) || v.length < 3) throw new Error(`${what}: expected [r, g, b].`);
  return v.slice(0, 3).map(c => Math.min(255, Math.max(0, Math.round(Number(c) || 0)))) as Rgb;
};

// The script's `app` object; the user text runs as the body of an async function.
const PRELUDE = `"use strict";
const pending = new Map(); let next = 0;
const ask = (kind, op, args) => new Promise((resolve, reject) => { const id = ++next; pending.set(id, { resolve, reject }); postMessage({ id, kind, op, args }); });
onmessage = e => { const m = e.data, p = pending.get(m.id); if (!p) return; pending.delete(m.id); if (m.error !== undefined) p.reject(new Error(m.error)); else p.resolve(m.result); };
const app = Object.freeze({
  document: () => ask('document'),
  call: (op, ...args) => ask('call', op, args),
  alert: message => ask('alert', null, [String(message)]),
  download: (name, type = 'image/png', quality = 0.92) => ask('download', null, [String(name), String(type), Number(quality)]),
  open: async (source, name) => {
    const bytes = typeof source === 'string' ? new Uint8Array(await (await fetch(source)).arrayBuffer()) : new Uint8Array(source);
    return ask('open', null, [String(name ?? (typeof source === 'string' ? source.split(/[?#]/)[0].split('/').pop() : 'Untitled')), bytes]);
  },
  save: name => ask('save', null, [String(name)]),
  close: () => ask('close'),
});
`;

export function scriptSource(text: string) {
  return `${PRELUDE}(async () => {\n${text}\n})().then(() => postMessage({ done: true }), e => postMessage({ done: true, error: e instanceof Error ? e.message : String(e) }));\n`;
}

const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

// One request from a script. `call` runs the ones an action may record: no files, tabs, history or app settings; open, save and close are their own requests.
export async function scriptHost(kind: string, op: unknown, args: unknown, deps: ScriptDeps): Promise<unknown> {
  const a = Array.isArray(args) ? args : [];
  if (kind === 'document') return deps.doc();
  if (kind === 'alert') { deps.alert(String(a[0])); return null; }
  if (kind === 'download') {
    if (!deps.doc()) throw new Error('There is no document to download.');
    if (!TYPES.has(String(a[1]))) throw new Error(`Unsupported type "${String(a[1])}": use image/png, image/jpeg or image/webp.`);
    const q = Number(a[2]);
    await deps.download(String(a[0]), String(a[1]), Number.isFinite(q) ? Math.min(1, Math.max(0, q)) : 0.92);
    return null;
  }
  if (kind === 'open') {
    if (!ArrayBuffer.isView(a[1]) || !a[1].byteLength) throw new Error('There is nothing to open.');
    return deps.open(String(a[0]), new Uint8Array(a[1].buffer, a[1].byteOffset, a[1].byteLength));
  }
  if (kind === 'save') {
    if (!deps.doc()) throw new Error('There is no document to save.');
    await deps.save(String(a[0]));
    return null;
  }
  if (kind === 'close') {
    if (!deps.doc()) throw new Error('There is no document to close.');
    return deps.close();
  }
  if (kind === 'confirm') return !!await deps.confirm(String(a[0]));
  if (kind === 'prompt') { const r = await deps.prompt(String(a[0]), a[1] == null ? '' : String(a[1])); return r == null ? null : String(r); }
  if (kind === 'activate') {
    if (!deps.doc()?.docs.some(t => t.key === a[0])) throw new Error('There is no open document with that key.');
    return deps.activate(String(a[0]));
  }
  if (kind === 'newDoc') {
    const [w, h, res] = [a[0], a[1], a[2]].map(Number);
    const size = (v: number, what: string) => { if (!Number.isInteger(v) || v < 1 || v > 300000) throw new Error(`New document ${what}: 1 to 300000 px.`); };
    size(w, 'width'); size(h, 'height');
    if (!(res > 0 && res <= 10000)) throw new Error('New document resolution: 1 to 10000 ppi.');
    const mode = (['rgb', 'gray', 'cmyk', 'lab', 'bitmap'] as const).find(m => m === a[4]) ?? 'rgb';
    const bg = Array.isArray(a[5]) && a[5].length === 4 ? a[5].map(v => Math.min(255, Math.max(0, Number(v) || 0))) as [number, number, number, number] : null;
    return deps.newDoc(w, h, res, String(a[3] ?? ''), mode, bg);
  }
  if (kind === 'activeLayer') return deps.doc() ? deps.activeLayer() : null;
  if (kind === 'setActiveLayer') {
    const d = deps.doc(), id = Number(a[0]);
    if (!d || !nodeById(d.layers, id)) throw new Error('There is no layer with that id.');
    deps.setActiveLayer(id);
    return null;
  }
  if (kind === 'colors') return deps.colors();
  if (kind === 'setColors') { deps.setColors(rgbArg(a[0], 'foregroundColor'), rgbArg(a[1], 'backgroundColor')); return null; }
  if (kind === 'actionTree') return deps.actionSets().map(s => ({ name: s.name, actions: s.actions.map(x => x.name) }));
  if (kind === 'doAction') {
    const hit = findAction(deps.actionSets(), String(a[0]), String(a[1]));
    if (!await deps.playAction(hit.set, hit.action)) throw new Error('User cancelled the operation');
    return deps.doc();
  }
  if (kind === 'historyGoto') {
    const d = deps.doc(), n = Number(a[0]);
    if (!d) throw new Error('Open a document first.');
    if (!Number.isInteger(n) || n < 0 || n > d.history.labels.length) throw new Error('There is no such history state.');
    return deps.call('historyGoto', [n]);
  }
  if (kind !== 'call') throw new Error(`Unknown request "${kind}".`);
  if (typeof op !== 'string' || !/^[a-z][A-Za-z0-9]*$/.test(op) || op in Object.prototype || NO_RECORD.has(op)) throw new Error(`"${String(op)}" cannot run in a script.`);
  if (!deps.doc()) throw new Error('Open a document first.');
  return deps.call(op, a);
}

// Runs `text` until it finishes; rejects with the script's error. `signal` stops it.
export function runScript(text: string, deps: ScriptDeps, signal?: AbortSignal): Promise<void> {
  const url = URL.createObjectURL(new Blob([scriptSource(text)], { type: 'text/javascript' }));
  const w = new Worker(url);
  URL.revokeObjectURL(url);
  return new Promise<void>((resolve, reject) => {
    const end = (err?: string) => { w.terminate(); if (err === undefined) resolve(); else reject(new Error(err)); };
    signal?.addEventListener('abort', () => end('The script was stopped.'));
    w.onerror = e => { e.preventDefault(); end(e.message || 'The script could not start.'); };
    w.onmessage = async e => {
      const m = e.data as { id?: number; kind?: string; op?: unknown; args?: unknown; done?: boolean; error?: string };
      if (m.done) { end(m.error); return; }
      try {
        w.postMessage({ id: m.id, result: await scriptHost(String(m.kind), m.op, m.args, deps) });
      } catch (err) {
        w.postMessage({ id: m.id, error: err instanceof Error ? err.message : String(err) });
      }
    };
  });
}

export type Runtime = 'js' | 'extendscript' | 'uxp';
const JSXBIN = 'Compiled ExtendScript (.jsxbin) cannot run in photobaer: use the .jsx source.';

// .jsx is ExtendScript, .psjs or a script that requires 'photoshop'/'uxp' is UXP, other .js the photobaer API.
export function scriptRuntime(name: string, text: string): Runtime {
  if (/\.jsxbin$/i.test(name) || text.startsWith('@JSXBIN@')) throw new Error(JSXBIN);
  if (/\.jsx(?:inc)?$/i.test(name)) return 'extendscript';
  if (/\.psjs$/i.test(name) || /\brequire\s*\(\s*['"](?:photoshop|uxp)['"]\s*\)/.test(text)) return 'uxp';
  return 'js';
}

const INCLUDES = /^[ \t]*(?:#|\/\/[ \t]*@)include[ \t]+(["']?)(.+?)\1[ \t]*;?[ \t]*$/gm;
const base = (p: string) => p.trim().replace(/^.*[\\/]/, '').toLowerCase();

// The script among the picked files: the one no other picked file #includes.
export function pickMain<T extends { name: string; text: string }>(files: T[]): T {
  if (files.length === 1) return files[0];
  const included = new Set(files.flatMap(f => [...f.text.matchAll(INCLUDES)].map(m => base(m[2]))));
  const mains = files.filter(f => !included.has(base(f.name)) && /\.(jsx|psjs|js)$/i.test(f.name));
  if (mains.length !== 1) throw new Error('Pick one script, plus the files it #includes.');
  return mains[0];
}

// The page side of a script worker's requests: picked files and File System Access handles by token, the
// script's dialogs and file writes, then scriptHost.
export function syncAnswer(deps: ScriptDeps, files: Map<string, File>) {
  const handles = new Map<string, FileSystemHandle>();
  const add = (f: File) => { const token = `d${files.size + 1}`; files.set(token, f); return { token, name: f.name }; };
  const addHandle = (h: FileSystemHandle) => {
    const hit = [...handles].find(([, x]) => x === h)?.[0];
    if (hit) return { token: hit, name: h.name };
    const token = `h${handles.size + 1}`;
    handles.set(token, h);
    return { token, name: h.name };
  };
  const fileHandle = (token: unknown) => { const h = handles.get(String(token)); return h?.kind === 'file' ? h as FileSystemFileHandle : null; };
  const picked = async (token: unknown): Promise<File> => {
    const f = files.get(String(token)) ?? await fileHandle(token)?.getFile();
    if (!f) throw new Error('That file was not picked.');
    return f;
  };
  const write = async (h: FileSystemFileHandle, data: Blob) => { const w = await h.createWritable(); await w.write(data); await w.close(); };
  return async (kind: string, op: string | null, args: unknown[]): Promise<unknown> => {
    if (kind === 'openFile') { const f = await picked(args[0]); return deps.open(f.name, new Uint8Array(await f.arrayBuffer())); }
    if (kind === 'readFile') return (await picked(args[0])).text();
    if (kind === 'readBytes') return new Uint8Array(await (await picked(args[0])).arrayBuffer());
    if (kind === 'openDialog') {
      const got = await deps.pickFiles({ title: String(args[0] ?? ''), accept: String(args[1] ?? ''), multiple: !!args[2] });
      return got ? got.map(add) : null;
    }
    if (kind === 'ui') {
      if (!deps.ui) throw new Error('ScriptUI windows need the photobaer page.');
      return deps.ui(args[0] as UiRequest, token => files.get(token));
    }
    if (kind === 'saveDialog') {
      const o = { title: String(args[0] ?? ''), name: String(args[1] ?? '') };
      if (deps.saveHandle) { const h = await deps.saveHandle(o); return h ? addHandle(h) : null; }
      const name = await deps.askName(o);
      return name ? { name } : null;
    }
    if (kind === 'folderDialog') {
      if (!deps.folderHandle) throw new Error('Folder.selectDialog needs a browser with the File System Access API (Chrome, Edge or Opera).');
      const h = await deps.folderHandle({ title: String(args[0] ?? '') });
      return h ? addHandle(h) : null;
    }
    if (kind === 'listFolder') {
      const dir = handles.get(String(args[0]));
      if (dir?.kind !== 'directory') throw new Error('That folder was not picked.');
      const out: { token: string; name: string; folder: boolean }[] = [];
      for await (const h of (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) out.push({ ...addHandle(h), folder: h.kind === 'directory' });
      return out;
    }
    // [file token | null, folder token | null, name, bytes]: a file without a handle goes through the save picker,
    // or downloads when the browser has none. Returns the written file, null when the picker was cancelled.
    if (kind === 'writeFile') {
      const name = String(args[2] ?? '');
      if (!ArrayBuffer.isView(args[3])) throw new Error('writeFile: expected bytes.');
      const data = new Blob([new Uint8Array(args[3].buffer, args[3].byteOffset, args[3].byteLength) as BlobPart]);
      let h = fileHandle(args[0]);
      const dir = args[1] == null ? undefined : handles.get(String(args[1]));
      if (!h && dir?.kind === 'directory') h = await (dir as FileSystemDirectoryHandle).getFileHandle(name, { create: true });
      if (!h && deps.saveHandle) h = await deps.saveHandle({ title: '', name });
      else if (!h) { deps.downloadFile(name, data); return { name }; }
      if (!h) return null;
      await write(h, data);
      return addHandle(h);
    }
    // [file token | null, folder token | null, name, image type | null, quality | null]: a file in a picked folder is created there.
    if (kind === 'saveTo') {
      let h = fileHandle(args[0]);
      const dir = args[1] == null ? undefined : handles.get(String(args[1]));
      if (!h && dir?.kind === 'directory') {
        const name = String(args[2] ?? '');
        if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) throw new Error(`"${name}" is not a file name in the picked folder.`);
        h = await (dir as FileSystemDirectoryHandle).getFileHandle(name, { create: true });
      }
      if (!h) return null;
      if (!deps.doc()) throw new Error('There is no document to save.');
      await deps.saveTo(h, args[3] ? { type: String(args[3]), quality: Number(args[4] ?? 0.92) } : undefined);
      return deps.doc();
    }
    return scriptHost(kind, op, args, deps);
  };
}

export type WorkerMessage = BridgeMessage | { done: true; error?: string };

// Starts `start` on a worker reached through `post`; returns the handler for the worker's messages.
export function scriptSession(post: (m: unknown) => void, start: ScriptStart, deps: ScriptDeps, files: Map<string, File>, end: (err?: string) => void) {
  const serve = syncServer(syncAnswer(deps, files));
  post({ start });
  return (m: WorkerMessage) => {
    if ('done' in m) end(m.error);
    else void serve(m);
  };
}

function runSync(start: ScriptStart, deps: ScriptDeps, files: Map<string, File>, signal?: AbortSignal): Promise<void> {
  if (typeof SharedArrayBuffer === 'undefined' || !globalThis.crossOriginIsolated) {
    return Promise.reject(new Error('ExtendScript and UXP scripts need a cross-origin isolated page (the COOP and COEP headers in README).'));
  }
  const w = new Worker(new URL('./script.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<void>((resolve, reject) => {
    const end = (err?: string) => { w.terminate(); if (err === undefined) resolve(); else reject(new Error(err)); };
    signal?.addEventListener('abort', () => end('The script was stopped.'));
    w.onerror = e => { e.preventDefault(); end(e.message || 'The script could not start.'); };
    const onMessage = scriptSession(m => w.postMessage(m), start, deps, files, end);
    w.onmessage = e => onMessage(e.data as WorkerMessage);
  });
}

// File > Scripts > Browse with the picked files: the main script runs, the others serve its #include and File reads.
export async function runScriptFiles(picked: File[], deps: ScriptDeps, signal?: AbortSignal): Promise<void> {
  const texts = await Promise.all(picked.map(async f => ({ name: f.name, text: await f.text(), file: f })));
  const main = pickMain(texts);
  try {
    const runtime = scriptRuntime(main.name, main.text);
    if (runtime === 'js') return await runScript(main.text, deps, signal);
    const files = new Map<string, File>();
    texts.forEach((t, i) => files.set(`p${i + 1}`, t.file));
    await runSync({
      runtime, name: main.name, text: main.text,
      includes: texts.filter(t => t !== main).map(t => [t.name, t.text]),
      files: [...files].map(([token, f]) => ({ token, name: f.name })),
    }, deps, files, signal);
  } catch (e) {
    throw new Error(`${main.name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
