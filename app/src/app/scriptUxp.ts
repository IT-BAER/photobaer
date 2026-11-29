// UXP script (.psjs, or .js that requires 'photoshop') runtime: require('photoshop') gives the script DOM with
// promise-returning methods, batchPlay over the same descriptor events as executeAction, and executeAsModal;
// require('uxp') gives the file dialogs. The script body is an async function, so top-level await works.
import { createDom, NotSupported, playDescriptor, type Desc, type ScriptHost } from './scriptDom.ts';
import type { PickedFile } from './scriptExtendScript.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type V = any;

export interface UxpOptions { log?: (s: string) => void }

const missing = (name: string) => new Proxy(function () {}, {
  get: (_, k) => { if (k === 'then' || k === Symbol.toPrimitive) return undefined; throw new NotSupported(`${name}.${String(k)}`); },
  apply: () => { throw new NotSupported(name); },
});

export async function runUxp(text: string, host: ScriptHost, opts: UxpOptions = {}): Promise<void> {
  const { dom, app } = createDom(host, 'uxp');
  const entry = (p: PickedFile | { name: string; token?: string }) => ({
    name: p.name, nativePath: p.name, isFile: true, isFolder: false, isEntry: true, _token: p.token,
    read: async (o?: { format?: unknown }) => {
      if (!p.token) throw new Error(`Cannot read "${p.name}": it was not picked.`);
      if (o?.format === 'binary') throw new NotSupported('reading a file as binary');
      return String(host.request('readFile', null, [p.token]));
    },
    write: async () => { throw new NotSupported('File.write'); },
    delete: async () => { throw new NotSupported('File.delete'); },
    toString: () => p.name,
  });
  const localFileSystem = {
    getFileForOpening: async (o?: { types?: string[]; allowMultiple?: boolean }) => {
      const picked = host.request('openDialog', null, ['', (o?.types ?? []).map(t => `.${t}`).join(','), !!o?.allowMultiple]) as PickedFile[] | null;
      const files = (picked ?? []).map(entry);
      return o?.allowMultiple ? files : files[0] ?? null;
    },
    getFileForSaving: async (suggestedName?: unknown) => {
      const name = host.request('saveDialog', null, ['', suggestedName == null ? '' : String(suggestedName)]) as string | null;
      return name ? entry({ name }) : null;
    },
    getFolder: async () => { throw new NotSupported('getFolder'); },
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
      // Each descriptor runs in order; an unsupported or failing one rejects the whole call with its error.
      batchPlay: async (descriptors: Desc[], _options?: unknown) => {
        if (!Array.isArray(descriptors)) throw new Error('batchPlay: expected an array of descriptors.');
        return descriptors.map(d => playDescriptor(dom, d));
      },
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
  await fn(require, module, module.exports, con);
}
