// UXP script (.psjs, or .js that requires 'photoshop') runtime: require('photoshop') gives the script DOM with
// promise-returning methods, batchPlay over the same descriptor events as executeAction, and executeAsModal;
// require('uxp') gives the file dialogs and file writes. The script body is an async function, so top-level await works.
import { createDom, NotSupported, playDescriptor, type Desc, type Dom, type ScriptHost } from './scriptDom.ts';
import type { PickedFile } from './scriptExtendScript.ts';
import { encodeText, writeBytes } from './scriptFiles.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type V = any;

export interface UxpOptions { log?: (s: string) => void }

const missing = (name: string) => new Proxy(function () {}, {
  get: (_, k) => { if (k === 'then' || k === Symbol.toPrimitive) return undefined; throw new NotSupported(`${name}.${String(k)}`); },
  apply: () => { throw new NotSupported(name); },
});

// Photoshop's result for a descriptor that failed: -25920 for an event photobaer does not run.
export function errorDescriptor(e: unknown): Desc {
  return { _obj: 'error', result: e instanceof NotSupported ? -25920 : -1, message: e instanceof Error ? e.message : String(e) };
}

// batchPlay: descriptors run in order; a failed one gives an error descriptor and ends the call unless
// `continueOnError`. `dialogOptions: 'display'` shows the error the way Photoshop's dialog does: the call rejects.
export function batchPlay(dom: Dom, descriptors: Desc[], options?: { synchronousExecution?: boolean; continueOnError?: boolean; dialogOptions?: string }): Desc[] | Promise<Desc[]> {
  if (!Array.isArray(descriptors) || descriptors.some(d => !d || typeof d !== 'object')) {
    const err = new Error('batchPlay: expected an array of descriptors.');
    if (options?.synchronousExecution) throw err;
    return Promise.reject(err);
  }
  const out: Desc[] = [];
  try {
    for (const d of descriptors) {
      try {
        out.push(playDescriptor(dom, d));
      } catch (e) {
        if (options?.dialogOptions === 'display' || d._options?.dialogOptions === 'display') throw e;
        out.push(errorDescriptor(e));
        if (!options?.continueOnError) break;
      }
    }
  } catch (e) {
    if (options?.synchronousExecution) throw e;
    return Promise.reject(e);
  }
  return options?.synchronousExecution ? out : Promise.resolve(out);
}

export async function runUxp(text: string, host: ScriptHost, opts: UxpOptions = {}): Promise<void> {
  const { dom, app } = createDom(host, 'uxp');
  // A file entry: a picked file (`token`), or a new file in a picked folder (`dir`) or for the save picker.
  const entry = (p: PickedFile | { name: string; token?: string; dir?: string }) => {
    const e = {
      name: p.name, nativePath: p.name, isFile: true, isFolder: false, isEntry: true, _token: p.token as string | undefined,
      _dir: 'dir' in p ? p.dir : undefined,
      read: async (o?: { format?: unknown }) => {
        if (!e._token) throw new Error(`Cannot read "${p.name}": it was not picked.`);
        if (o?.format === 'binary') throw new NotSupported('reading a file as binary');
        return String(host.request('readFile', null, [e._token]));
      },
      // A string writes UTF-8, an ArrayBuffer or typed array its bytes; `append` adds to the file's bytes. Returns the bytes written.
      write: async (data: unknown, o?: { append?: boolean }) => {
        let bytes = typeof data === 'string' ? encodeText(data) : data instanceof ArrayBuffer ? new Uint8Array(data)
          : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
        if (!bytes) throw new Error('write: expected a string or an ArrayBuffer.');
        if (o?.append && e._token) {
          const old = host.request('readBytes', null, [e._token]);
          if (!(old instanceof Uint8Array)) throw new Error(`Cannot append to "${p.name}": it could not be read.`);
          const all = new Uint8Array(old.length + bytes.length);
          all.set(old); all.set(bytes, old.length);
          bytes = all;
        }
        const w = writeBytes(host, { token: e._token, dir: 'dir' in p ? p.dir : null, name: p.name }, bytes);
        if (!w) throw new Error(`"${p.name}" was not saved.`);
        e._token = w.token ?? e._token;
        return bytes.length;
      },
      delete: async () => { throw new NotSupported('File.delete'); },
      toString: () => p.name,
    };
    return e;
  };
  const folder = (f: { token: string; name: string }): V => {
    const list = () => (host.request('listFolder', null, [f.token]) as { token: string; name: string; folder: boolean }[])
      .map(x => x.folder ? folder(x) : entry(x));
    const self = {
      name: f.name, nativePath: f.name, isFile: false, isFolder: true, isEntry: true, _token: f.token,
      getEntries: async () => list(),
      getEntry: async (name: unknown) => {
        const hit = list().find(x => x.name === String(name));
        if (!hit) throw new Error(`There is no entry named "${String(name)}" in "${f.name}".`);
        return hit;
      },
      createFile: async (name: unknown, o?: { overwrite?: boolean }) => {
        const hit = list().find(x => x.name === String(name));
        if (hit && !o?.overwrite) throw new Error(`"${String(name)}" already exists in "${f.name}".`);
        return entry({ name: String(name), dir: f.token });
      },
      createFolder: async () => { throw new NotSupported('Folder.createFolder'); },
      delete: async () => { throw new NotSupported('Folder.delete'); },
      toString: () => f.name,
    };
    return self;
  };
  const localFileSystem = {
    getFileForOpening: async (o?: { types?: string[]; allowMultiple?: boolean }) => {
      const picked = host.request('openDialog', null, ['', (o?.types ?? []).map(t => `.${t}`).join(','), !!o?.allowMultiple]) as PickedFile[] | null;
      const files = (picked ?? []).map(entry);
      return o?.allowMultiple ? files : files[0] ?? null;
    },
    getFileForSaving: async (suggestedName?: unknown) => {
      const got = host.request('saveDialog', null, ['', suggestedName == null ? '' : String(suggestedName)]) as { token?: string; name: string } | null;
      return got ? entry(got) : null;
    },
    getFolder: async () => {
      const got = host.request('folderDialog', null, ['']) as { token: string; name: string } | null;
      return got ? folder(got) : null;
    },
    getTemporaryFolder: async () => { throw new NotSupported('getTemporaryFolder'); },
    getDataFolder: async () => { throw new NotSupported('getDataFolder'); },
    getPluginFolder: async () => { throw new NotSupported('getPluginFolder'); },
    getEntryWithUrl: async () => { throw new NotSupported('getEntryWithUrl'); },
  };
  const context = {
    isCancelled: false, onCancel: null as unknown, reportProgress: () => {},
    hostControl: { suspendHistory: async () => 1, resumeHistory: async () => {}, registerAutoCloseDocument: async () => {}, unregisterAutoCloseDocument: async () => {} },
  };
  const photoshop = {
    app,
    constants: dom.E,
    action: {
      batchPlay: (descriptors: Desc[], options?: { synchronousExecution?: boolean; continueOnError?: boolean; dialogOptions?: string }) => batchPlay(dom, descriptors, options),
      addNotificationListener: async () => {},
      removeNotificationListener: async () => {},
    },
    core: {
      executeAsModal: async (fn: (ctx: typeof context, descriptor?: unknown) => unknown, o?: { descriptor?: unknown }) => fn(context, o?.descriptor),
      showAlert: async (o: { message?: unknown } | unknown) => { host.request('alert', null, [String(o && typeof o === 'object' && 'message' in o ? o.message : o)]); },
      suspendHistory: async () => 1,
      resumeHistory: async () => {},
      isModal: () => false,
    },
    imaging: missing('imaging'),
  };
  const uxp = {
    storage: { localFileSystem, formats: { utf8: 'utf8', binary: 'binary' }, domains: {}, modes: { readOnly: 'readOnly', readWrite: 'readWrite' }, types: { file: 'file', folder: 'folder' } },
    entrypoints: { setup: () => {} },
    host: { name: 'photobaer', version: '1.0.0', uiLocale: 'en_US' },
    versions: { uxp: 'photobaer', plugin: '1.0.0' },
    shell: missing('shell'),
  };
  const require = (m: unknown) => {
    if (m === 'photoshop') return photoshop;
    if (m === 'uxp') return uxp;
    throw new NotSupported(`require("${String(m)}")`);
  };
  const log = opts.log;
  const con = log ? { ...console, log: (...a: unknown[]) => log(a.map(String).join(' ')) } : console;
  const module = { exports: {} as V };
  // The user's own script, already running in its own worker (docs/scripting.md: run only scripts you trust).
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<unknown>;
  let fn: (...a: unknown[]) => Promise<unknown>;
  try {
    fn = new AsyncFunction('require', 'module', 'exports', 'console', text);
  } catch (e) {
    throw new Error(`Syntax error: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    await fn(require, module, module.exports, con);
  } catch (e) {
    try { dom.current(); } catch { /* the script's error wins */ }
    throw e;
  }
  dom.current();
}
