import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import { pickMain, scriptHost, scriptRuntime, scriptSession, scriptSource, type ScriptDeps } from './scripting.ts';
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

function fakeDeps(h = fakeHost()): ScriptDeps {
  return {
    ...deps().d,
    doc: () => h.request('document') as DocInfo,
    call: async (op, args) => h.request('call', op, args),
    alert: m => { h.alerts.push(m); },
    pickFiles: async () => [new File(['x'.repeat(200000)], 'big.txt')],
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
try { doc.channels; } catch (e) { caught = e.message; }
var f = File.openDialog("Pick", "", false); f.open("r");
alert(doc.layers.length + " " + made[2].name + " " + caught + " " + f.read().length);
` }, fakeDeps(h));
  assert.equal(err, undefined);
  assert.deepEqual(h.alerts, ['5 L2 not supported in photobaer: Document.channels 200000']);
});

test('a UXP script runs through the worker and a script error ends it with the message', async () => {
  const h = fakeHost();
  assert.equal(await runInWorker({ runtime: 'uxp', name: 'u.psjs', includes: [], files: [], text: `
const { app, action } = require('photoshop');
await action.batchPlay([{ _obj: 'make', _target: [{ _ref: 'layer' }], using: { _obj: 'layer', name: 'U' } }], {});
await app.showAlert(app.activeDocument.layers[0].name);` }, fakeDeps(h)), undefined);
  assert.deepEqual(h.alerts, ['U']);
  assert.equal(await runInWorker({ runtime: 'extendscript', name: 'e.jsx', includes: [], files: [], text: 'app.doAction("a", "b");' }, fakeDeps(h)), 'not supported in photobaer: app.doAction');
});
