import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import { pickMain, scriptHost, scriptRuntime, scriptSession, scriptSource, syncAnswer, type ScriptDeps } from './scripting.ts';
import type { ActionSet } from '../actions.ts';
import type { ScriptStart } from './script.worker.ts';
import { fakeHost } from './scriptTestHost.ts';
import type { DocInfo } from '../worker/types.ts';

function deps(doc: object | null = { name: 'a', layers: [{ id: 1 }] }) {
  const calls: unknown[][] = [], alerts: string[] = [], downloads: unknown[][] = [], docs: unknown[][] = [];
  const d: ScriptDeps = {
    doc: () => doc as DocInfo | null,
    call: async (op, args) => { calls.push([op, ...args]); return { ok: op }; },
    alert: m => { alerts.push(m); },
    download: async (...a) => { downloads.push(a); },
    open: async (name, bytes) => { docs.push(['open', name, [...bytes]]); return { name } as DocInfo; },
    save: async name => { docs.push(['save', name]); },
    close: async () => { docs.push(['close']); return null; },
    confirm: () => true,
    prompt: () => null,
    activate: async () => null,
    newDoc: async () => null,
    pickFiles: async () => null,
    askName: async () => null,
    activeLayer: () => null,
    setActiveLayer: () => {},
    colors: () => ({ fg: [0, 0, 0], bg: [255, 255, 255] }),
    setColors: () => {},
    actionSets: () => [],
    playAction: async () => true,
    saveHandle: null,
    folderHandle: null,
    downloadFile: (...a) => { downloads.push(['file', ...a]); },
    saveTo: async () => {},
  };
  return { d, calls, alerts, downloads, docs };
}

// Runs a script's source as its worker would, answering requests with scriptHost.
function run(text: string, d: ScriptDeps) {
  return new Promise<string | undefined>(resolve => {
    const ctx: Record<string, unknown> = {};
    ctx.postMessage = async (m: { id?: number; kind?: string; op?: unknown; args?: unknown; done?: boolean; error?: string }) => {
      if (m.done) { resolve(m.error); return; }
      const reply = await scriptHost(String(m.kind), m.op, m.args, d).then(result => ({ id: m.id, result }), (e: Error) => ({ id: m.id, error: e.message }));
      (ctx.onmessage as (e: { data: unknown }) => void)({ data: reply });
    };
    vm.runInNewContext(scriptSource(text), ctx);
  });
}

test('a script reads the document, calls edits and alerts through app', async () => {
  const { d, calls, alerts, downloads } = deps();
  const err = await run(`
    const doc = await app.document();
    const r = await app.call('command', 'invert', doc.layers[0].id, 'pixels');
    await app.alert(doc.name + ' ' + r.ok);
    await app.download('out.jpg', 'image/jpeg', 2);
  `, d);
  assert.equal(err, undefined);
  assert.deepEqual(calls, [['command', 'invert', 1, 'pixels']]);
  assert.deepEqual(alerts, ['a command']);
  assert.deepEqual(downloads, [['out.jpg', 'image/jpeg', 1]]);
});

test('a script cannot call app-level ops and its errors end it with the message', async () => {
  const { d, calls } = deps();
  for (const op of ['openFile', 'closeDoc', 'undo', 'playAction', 'constructor', '__proto__', 'Foo']) {
    assert.equal(await run(`await app.call(${JSON.stringify(op)})`, d), `"${op}" cannot run in a script.`);
  }
  assert.equal(await run('throw new Error("boom")', d), 'boom');
  assert.equal(await run('await app.download("x.gif", "image/gif")', d), 'Unsupported type "image/gif": use image/png, image/jpeg or image/webp.');
  assert.equal(calls.length, 0);
  assert.equal(await run('await app.call("addLayer", 1)', deps(null).d), 'Open a document first.');
});

test('a script opens, saves and closes documents', async () => {
  const { d, docs } = deps();
  const err = await run(`
    const o = await app.open(new Uint8Array([1, 2, 3]), 'a.png');
    await app.save('out.psd');
    await app.close();
    if (o.name !== 'a.png') throw new Error('open returned ' + o.name);
  `, d);
  assert.equal(err, undefined);
  assert.deepEqual(docs, [['open', 'a.png', [1, 2, 3]], ['save', 'out.psd'], ['close']]);
  assert.equal(await run('await app.open(new Uint8Array(0), "e.png")', d), 'There is nothing to open.');
  assert.equal(await run('await app.save("x.psd")', deps(null).d), 'There is no document to save.');
  assert.equal(await run('await app.close()', deps(null).d), 'There is no document to close.');
});

test('the runtime follows the extension and content; jsxbin is refused; the main script is the one nobody includes', () => {
  assert.equal(scriptRuntime('a.jsx', 'alert(1)'), 'extendscript');
  assert.equal(scriptRuntime('a.psjs', ''), 'uxp');
  assert.equal(scriptRuntime('a.js', "const { app } = require('photoshop');"), 'uxp');
  assert.equal(scriptRuntime('a.js', 'await app.document()'), 'js');
  assert.throws(() => scriptRuntime('a.jsxbin', ''), /\.jsxbin\) cannot run in photobaer/);
  assert.throws(() => scriptRuntime('a.jsx', '@JSXBIN@ES@2.0@MyBbyBn0'), /\.jsxbin\) cannot run in photobaer/);
  const lib = { name: 'lib.jsx', text: 'var x = 1;' }, main = { name: 'main.jsx', text: '#include "lib.jsx"\nalert(x);' };
  assert.equal(pickMain([lib, main]), main);
  assert.throws(() => pickMain([lib, { name: 'other.jsx', text: '' }]), /Pick one script/);
});

test('confirm, prompt, activate and newDoc requests reach the deps', async () => {
  const { d } = deps({ name: 'a', layers: [], docs: [{ key: 'k1' }, { key: 'k2' }] });
  const seen: unknown[][] = [];
  Object.assign(d, {
    confirm: (m: string) => { seen.push(['confirm', m]); return false; },
    prompt: (m: string, v: string) => { seen.push(['prompt', m, v]); return 'x'; },
    activate: async (k: string) => { seen.push(['activate', k]); return null; },
    newDoc: async (...a: unknown[]) => { seen.push(['newDoc', ...a]); return null; },
  });
  assert.equal(await scriptHost('confirm', null, ['Go?'], d), false);
  assert.equal(await scriptHost('prompt', null, ['Name', 'a'], d), 'x');
  await scriptHost('activate', null, ['k2'], d);
  await scriptHost('newDoc', null, [10, 20, 72, 'n', 'rgb', null], d);
  assert.deepEqual(seen, [['confirm', 'Go?'], ['prompt', 'Name', 'a'], ['activate', 'k2'], ['newDoc', 10, 20, 72, 'n', 'rgb', null]]);
  await assert.rejects(scriptHost('activate', null, ['nope'], d), /no open document/);
  await assert.rejects(scriptHost('newDoc', null, [0, 20, 72, '', 'rgb', null], d), /width/);
});

test('active layer, colors and history states reach the editor; ids and states are checked', async () => {
  const doc = { name: 'a', layers: [{ id: 1, name: 'L' }], docs: [], history: { labels: ['A', 'B'], current: 2 } };
  const { d, calls } = deps(doc);
  const seen: unknown[][] = [];
  Object.assign(d, {
    activeLayer: () => 1, setActiveLayer: (id: number) => seen.push(['layer', id]),
    colors: () => ({ fg: [1, 2, 3], bg: [4, 5, 6] }), setColors: (fg: unknown, bg: unknown) => seen.push(['colors', fg, bg]),
  });
  assert.equal(await scriptHost('activeLayer', null, [], d), 1);
  await scriptHost('setActiveLayer', null, [1], d);
  await assert.rejects(scriptHost('setActiveLayer', null, [9], d), /no layer with that id/);
  assert.deepEqual(await scriptHost('colors', null, [], d), { fg: [1, 2, 3], bg: [4, 5, 6] });
  await scriptHost('setColors', null, [[300, 12.4, -1], null], d);
  assert.deepEqual(seen, [['layer', 1], ['colors', [255, 12, 0], null]]);
  await scriptHost('historyGoto', null, [1], d);
  assert.deepEqual(calls, [['historyGoto', 1]]);
  await assert.rejects(scriptHost('historyGoto', null, [3], d), /no such history state/);
  await assert.rejects(scriptHost('call', 'historyGoto', [0], d), /cannot run in a script/);
});

test('doAction plays a recorded action of the Actions panel; an unknown one fails with the Photoshop error', async () => {
  const { d } = deps();
  const sets: ActionSet[] = [{ id: 's1', name: 'My Set', actions: [{ id: 'a1', name: 'Tint', steps: [] }] }];
  const played: string[] = [];
  let finish = true;
  Object.assign(d, { actionSets: () => sets, playAction: async (s: ActionSet, a: { name: string }) => { played.push(`${s.name}/${a.name}`); return finish; } });
  assert.deepEqual(await scriptHost('actionTree', null, [], d), [{ name: 'My Set', actions: ['Tint'] }]);
  await scriptHost('doAction', null, ['Tint', 'My Set'], d);
  assert.deepEqual(played, ['My Set/Tint']);
  await assert.rejects(scriptHost('doAction', null, ['Tint', 'Default Actions'], d), {
    message: 'General Photoshop error occurred. This functionality may not be available in this version of Photoshop.\n- The object “action “Tint” of set “Default Actions”” is not currently available.',
  });
  finish = false;
  await assert.rejects(scriptHost('doAction', null, ['Tint', 'My Set'], d), { message: 'User cancelled the operation' });
});

// File System Access stand-ins: a folder of text files kept in `store`.
function fsStub(store: Record<string, string>) {
  const file = (name: string) => ({
    kind: 'file', name,
    getFile: async () => new File([store[name] ?? ''], name),
    createWritable: async () => {
      const parts: Blob[] = [];
      return { write: async (b: Blob) => { parts.push(b); }, close: async () => { store[name] = await new Blob(parts).text(); } };
    },
  }) as unknown as FileSystemFileHandle;
  const handles = new Map<string, FileSystemFileHandle>();
  const get = (name: string) => { if (!handles.has(name)) handles.set(name, file(name)); return handles.get(name)!; };
  const dir = {
    kind: 'directory', name: 'out',
    getFileHandle: async (name: string) => get(name),
    values: async function* () { for (const n of Object.keys(store)) yield get(n); },
  } as unknown as FileSystemDirectoryHandle;
  return { get, dir };
}

test('script file requests: save picker, folder picker, listing, text writes and the download fallback', async () => {
  const store: Record<string, string> = { 'a.txt': 'old' };
  const fs = fsStub(store);
  const { d } = deps();
  const asked: unknown[] = [];
  Object.assign(d, { saveHandle: async (o: { name: string }) => { asked.push(o.name); return fs.get(o.name || 'picked.txt'); }, folderHandle: async () => fs.dir });
  const answer = syncAnswer(d, new Map());
  const bytes = (s: string) => new TextEncoder().encode(s);
  const saved = await answer('saveDialog', null, ['Save', 'log.txt']) as { token: string; name: string };
  assert.deepEqual(saved, { token: 'h1', name: 'log.txt' });
  assert.deepEqual(await answer('writeFile', null, [saved.token, null, 'log.txt', bytes('hello')]), saved);
  assert.equal(store['log.txt'], 'hello');
  assert.equal(await answer('readFile', null, [saved.token]), 'hello');
  const raw = new Map([['d1', new File([new Uint8Array([0xff, 0, 0x80])], 'b.bin')]]);
  assert.deepEqual(await syncAnswer(d, raw)('readBytes', null, ['d1']), new Uint8Array([0xff, 0, 0x80]));
  const folder = await answer('folderDialog', null, ['Pick']) as { token: string };
  const list = await answer('listFolder', null, [folder.token]) as { name: string; token: string }[];
  assert.deepEqual(list.map(e => e.name), ['a.txt', 'log.txt']);
  assert.equal(list[1].token, saved.token);
  await answer('writeFile', null, [null, folder.token, 'new.txt', bytes('n')]);
  assert.equal(store['new.txt'], 'n');
  await answer('writeFile', null, [null, null, 'other.txt', bytes('o')]);
  assert.deepEqual(asked, ['log.txt', 'other.txt']);
  assert.equal(store['other.txt'], 'o');
  const saves: unknown[] = [];
  d.saveTo = async (h, image) => { saves.push([h.name, image ?? null]); };
  assert.equal(await answer('saveTo', null, ['p1']), null);
  await answer('saveTo', null, [saved.token]);
  await answer('saveTo', null, [null, folder.token, 'shot.jpg', 'image/jpeg', 0.5]);
  assert.deepEqual(saves, [['log.txt', null], ['shot.jpg', { type: 'image/jpeg', quality: 0.5 }]]);
  for (const bad of ['..', '.', '', 'a/b.jpg', 'a\\b.jpg']) await assert.rejects(answer('saveTo', null, [null, folder.token, bad, null, null]), /file name/);
  const plain = deps();
  const fallback = syncAnswer(plain.d, new Map());
  assert.deepEqual(await fallback('writeFile', null, [null, null, 'x.txt', bytes('x')]), { name: 'x.txt' });
  assert.equal(await (plain.downloads[0][2] as Blob).text(), 'x');
  await assert.rejects(fallback('folderDialog', null, ['']), /File System Access API/);
  assert.equal(await fallback('saveDialog', null, ['', 'a.jpg']), null);
});

// Runs a start message in a real worker thread: the script blocks on Atomics.wait while this thread answers.
function runInWorker(start: ScriptStart, d: ScriptDeps, files = new Map<string, File>()) {
  const boot = `const { parentPort, workerData } = require('node:worker_threads');
globalThis.onmessage = null;
globalThis.postMessage = m => parentPort.postMessage(m);
parentPort.on('message', data => globalThis.onmessage && globalThis.onmessage({ data }));
import(workerData.url).then(() => parentPort.postMessage({ ready: true }));`;
  const w = new Worker(boot, { eval: true, workerData: { url: new URL('./script.worker.ts', import.meta.url).href } });
  return new Promise<string | undefined>((resolve, reject) => {
    const end = (err?: string) => { void w.terminate(); resolve(err); };
    let onMessage: ((m: never) => void) | null = null;
    w.on('error', reject);
    w.on('message', (m: { ready?: boolean }) => {
      if (m.ready) onMessage = scriptSession(x => w.postMessage(x), start, d, files, end);
      else onMessage?.(m as never);
    });
  });
}

// The page side over the fake document: action playback replays each step's calls, history goes to its states.
function fakeDeps(h = fakeHost()): ScriptDeps {
  return {
    ...deps().d,
    doc: () => h.request('document') as DocInfo,
    call: async (op, args) => op === 'historyGoto' ? h.request('historyGoto', null, args) : h.request('call', op, args),
    alert: m => { h.alerts.push(m); },
    pickFiles: async () => [new File(['x'.repeat(200000)], 'big.txt')],
    activeLayer: () => h.selected,
    setActiveLayer: id => { h.selected = id; },
    colors: () => h.colors,
    setColors: (fg, bg) => { h.colors = { fg: fg ?? h.colors.fg, bg: bg ?? h.colors.bg }; },
    actionSets: () => h.actionSets,
    playAction: async (_set, a) => { for (const s of a.steps) for (const c of s.calls) h.request('call', c.op, c.args); return true; },
  };
}

test('an ExtendScript blocks on the page through SharedArrayBuffer: loops, closures, try/catch, getters, large answers', async () => {
  const h = fakeHost();
  const err = await runInWorker({ runtime: 'extendscript', name: 's.jsx', includes: [], files: [], text: `
var doc = app.activeDocument;
function addNamed(n) { var l = doc.artLayers.add(); l.name = n; return l; }
var made = [];
for (var i = 0; i < 3; i++) made.push((function (k) { return addNamed("L" + k); })(i));
var caught = "";
try { doc.guides; } catch (e) { caught = e.message; }
var f = File.openDialog("Pick", "", false); f.open("r");
alert(doc.layers.length + " " + made[2].name + " " + caught + " " + f.read().length);
` }, fakeDeps(h));
  assert.equal(err, undefined);
  assert.deepEqual(h.alerts, ['5 L2 not supported in photobaer: Document.guides 200000']);
});

test('a UXP script runs through the worker and a script error ends it with the message', async () => {
  const h = fakeHost();
  assert.equal(await runInWorker({ runtime: 'uxp', name: 'u.psjs', includes: [], files: [], text: `
const { app, action } = require('photoshop');
await action.batchPlay([{ _obj: 'make', _target: [{ _ref: 'layer' }], using: { _obj: 'layer', name: 'U' } }], {});
await app.showAlert(app.activeDocument.layers[0].name);` }, fakeDeps(h)), undefined);
  assert.deepEqual(h.alerts, ['U']);
  assert.match(await runInWorker({ runtime: 'extendscript', name: 'e.jsx', includes: [], files: [], text: 'app.doAction("a", "b");' }, fakeDeps(h)) ?? '', /The object \u201Caction \u201Ca\u201D of set \u201Cb\u201D\u201D is not currently available/);
});

test('end to end: a .jsx plays a recorded action, edits a text layer, writes a text file through the save picker and steps back in history', async () => {
  const h = fakeHost();
  h.doc!.layers.push({
    id: 9, name: 'Caption', kind: 'text', visible: true, opacity: 1, fill: 1, blend: 'normal', clipping: false, locks: { transparency: false, pixels: false, position: false },
    text: { text: 'Old', runs: [{ length: 3, family: 'Noto Sans', size: 12, color: [0, 0, 0] }], paragraphs: [{ length: 3, alignment: 'left' }], shape: { type: 'point' }, transform: [1, 0, 0, 1, 0, 20] },
  });
  h.actionSets = [{ id: 's', name: 'Batch', actions: [{ id: 'a', name: 'Hide Layer 1', steps: [{ id: 'x', label: 'Hide', enabled: true, calls: [{ op: 'setVisibility', args: [[2], false] }] }] }] }];
  const store: Record<string, string> = {};
  const fs = fsStub(store);
  const d = { ...fakeDeps(h), saveHandle: async (o: { name: string }) => fs.get(o.name || 'picked.txt') };
  const err = await runInWorker({ runtime: 'extendscript', name: 'e2e.jsx', includes: [], files: [], text: `
var doc = app.activeDocument;
app.doAction("Hide Layer 1", "Batch");
var caption = doc.layers.getByName("Caption");
caption.textItem.contents = "New caption";
var out = File.saveDialog("Save the report");
out.open("w");
out.writeln(caption.textItem.contents);
out.write(doc.layers.getByName("Layer 1").visible);
out.close();
doc.activeHistoryState = doc.historyStates[doc.historyStates.length - 2];
alert(caption.textItem.contents + " | " + doc.activeHistoryState.name + " | " + doc.layers.getByName("Layer 1").visible);
` }, d);
  assert.equal(err, undefined);
  assert.equal(store['picked.txt'], 'New caption\nfalse');
  assert.deepEqual(h.alerts, ['Old | setVisibility | false']);
  assert.deepEqual(h.calls.map(c => c[0]), ['setVisibility', 'typeSet', 'historyGoto']);
});
