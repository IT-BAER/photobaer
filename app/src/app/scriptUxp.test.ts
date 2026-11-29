import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runUxp } from './scriptUxp.ts';
import { fakeHost } from './scriptTestHost.ts';

test('a UXP script runs batchPlay make and set inside executeAsModal and uses the async DOM', async () => {
  const h = fakeHost();
  await runUxp(`
const { app, core, action, constants } = require('photoshop');
await core.executeAsModal(async ctx => {
  const r = await action.batchPlay([
    { _obj: 'make', _target: [{ _ref: 'layer' }], using: { _obj: 'layer', name: 'Glow' } },
    { _obj: 'set', _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }], to: { _obj: 'layer', opacity: { _unit: 'percentUnit', _value: 30 }, mode: { _enum: 'blendMode', _value: 'screen' } } },
  ], {});
  const doc = app.activeDocument;
  const layer = doc.activeLayers[0];
  const p = layer.applyGaussianBlur(2);
  if (!(p instanceof Promise)) throw new Error('not async');
  await p;
  if (layer.blendMode !== constants.BlendMode.SCREEN || layer.kind !== constants.LayerKind.NORMAL) throw new Error('enums ' + layer.blendMode + ' ' + layer.kind);
  await app.showAlert(doc.layers.length + ' ' + layer.name + ' ' + r[0].layerID + ' ' + layer.opacity + ' ' + doc.width);
}, { commandName: 'Glow' });
`, h);
  assert.deepEqual(h.calls, [
    ['addLayer', 2, 'Glow'],
    ['setProps', 3, { opacity: 0.3, blend: 'screen' }],
    ['applyFilter', 3, 'pixels', { kind: 'gaussian_blur', params: { radius: 2 } }, 'Gaussian Blur'],
  ]);
  assert.deepEqual(h.alerts, ['3 Glow 3 30 100']);
});

test('UXP storage dialogs, saveAs and DOM methods; unsupported members reject with a clear message', async () => {
  const h = fakeHost();
  h.answers.saveDialog = { name: 'out.jpg' };
  await runUxp(`
const { app } = require('photoshop');
const { storage } = require('uxp');
const doc = app.activeDocument;
const entry = await storage.localFileSystem.getFileForSaving('result.jpg', { types: ['jpg'] });
await doc.saveAs.jpg(entry, { quality: 12 });
const g = await doc.createLayerGroup({ name: 'Set' });
const l = await doc.createLayer({ name: 'Inner' });
await l.move(g, require('photoshop').constants.ElementPlacement.PLACEINSIDE);
await doc.resizeImage(50);
`, h);
  assert.deepEqual(h.saved, [['download', 'out.jpg', 'image/jpeg', 1]]);
  assert.deepEqual(h.calls.map(c => c[0]), ['addGroup', 'addLayer', 'moveNode', 'imageSize']);
  assert.deepEqual(h.calls[2], ['moveNode', 4, 3, 0]);
  assert.deepEqual(h.calls[3], ['imageSize', 50, 40, 'bicubic', true, null]);
  await assert.rejects(runUxp(`await require('photoshop').app.activeDocument.guides`, h), { message: 'not supported in photobaer: Document.guides' });
  await assert.rejects(runUxp(`require('fs')`, h), { message: 'not supported in photobaer: require("fs")' });
});

test('batchPlay returns Photoshop error descriptors; continueOnError, synchronousExecution and dialogOptions display', async () => {
  const h = fakeHost();
  await runUxp(`
const { action, app } = require('photoshop');
const r = await action.batchPlay([{ _obj: 'placeEvent' }, { _obj: 'make', _target: [{ _ref: 'layer' }] }], {});
const r2 = await action.batchPlay([{ _obj: 'select', _target: [{ _ref: 'layer', _name: 'Nope' }] }, { _obj: 'make', _target: [{ _ref: 'layer' }] }], { continueOnError: true });
const r3 = action.batchPlay([{ _obj: 'get', _target: [{ _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' }] }], { synchronousExecution: true });
let thrown = '';
try { await action.batchPlay([{ _obj: 'placeEvent' }], { dialogOptions: 'display' }); } catch (e) { thrown = e.message; }
await app.showAlert(JSON.stringify([r, r2, Array.isArray(r3) && r3[0].title, thrown]));
`, h);
  assert.deepEqual(JSON.parse(h.alerts[0]), [
    [{ _obj: 'error', result: -25920, message: 'not supported in photobaer: action "placeEvent"' }],
    [{ _obj: 'error', result: -1, message: 'There is no layer named "Nope".' }, { _obj: 'make', layerID: 3 }],
    'a.psd',
    'not supported in photobaer: action "placeEvent"',
  ]);
  assert.deepEqual(h.calls.map(c => c[0]), ['addLayer']);
  await assert.rejects(runUxp(`await require('photoshop').action.batchPlay({ _obj: 'make' }, {})`, h), { message: 'batchPlay: expected an array of descriptors.' });
});

test('UXP plays recorded actions through a play descriptor and app.actionTree; the editor colors and selection are shared', async () => {
  const h = fakeHost();
  h.actionSets = [{ id: 's', name: 'Set 1', actions: [{ id: 'a', name: 'Hide', steps: [{ id: 'x', label: 'Hide', enabled: true, calls: [{ op: 'setVisibility', args: [[2], false] }] }] }] }];
  h.colors.fg = [9, 8, 7];
  h.selected = 1;
  await runUxp(`
const { action, app } = require('photoshop');
await action.batchPlay([{ _obj: 'play', _target: [{ _ref: 'action', _name: 'Hide' }, { _ref: 'actionSet', _name: 'Set 1' }] }], {});
const set = app.actionTree[0];
await set.actions[0].play();
const bad = await action.batchPlay([{ _obj: 'play', _target: [{ _ref: 'action', _name: 'X' }, { _ref: 'actionSet', _name: 'Set 1' }] }], {});
await app.showAlert(set.name + ' ' + set.actions[0].name + ' ' + app.foregroundColor.rgb.red + ' ' + app.activeDocument.activeLayers[0].name + ' ' + bad[0]._obj);
`, h);
  assert.deepEqual(h.calls, [['setVisibility', [2], false], ['setVisibility', [2], false]]);
  assert.deepEqual(h.alerts, ['Set 1 Hide 9 Background error']);
});

test('UXP entries write text to the save picker file and to files of a picked folder', async () => {
  const h = fakeHost();
  h.files['old.txt'] = 'x';
  await runUxp(`
const { localFileSystem: fs } = require('uxp').storage;
const f = await fs.getFileForSaving('report.txt');
await f.write('one');
await f.write('+two', { append: true });
const dir = await fs.getFolder();
const made = await dir.createFile('made.txt', { overwrite: true });
await made.write(new Uint8Array([104, 105]).buffer, { format: require('uxp').storage.formats.binary });
const names = (await dir.getEntries()).map(e => e.name).join(',');
const old = await dir.getEntry('old.txt');
await require('photoshop').app.showAlert(names + ' ' + await old.read() + ' ' + await f.read());
`, h);
  assert.equal(h.files['report.txt'], 'one+two');
  assert.equal(h.files['made.txt'], 'hi');
  assert.deepEqual(h.alerts, ['old.txt,report.txt,made.txt x one+two']);
});

test('UXP saveAs into a file of a picked folder writes there with the JPEG quality', async () => {
  const h = fakeHost();
  await runUxp(`
const { app } = require('photoshop');
const dir = await require('uxp').storage.localFileSystem.getFolder();
const f = await dir.createFile('shot.jpg', { overwrite: true });
await app.activeDocument.saveAs.jpg(f, { quality: 3 });
`, h);
  assert.deepEqual(h.saved, [['saveTo', null, 'dir', 'shot.jpg', 'image/jpeg', 0.25]]);
});

test('UXP append keeps the raw bytes of a binary file', async () => {
  const h = fakeHost();
  const old = new Uint8Array([0xff, 0x00, 0x80, 0xc3]);
  // The page's File.text() decodes lossily; the raw bytes are what the file holds.
  h.files['bin.dat'] = new TextDecoder().decode(old);
  h.answers.saveDialog = { token: 'f:bin.dat', name: 'bin.dat' };
  const request = h.request.bind(h);
  let written: Uint8Array | null = null;
  h.request = (kind, op, args = []) => {
    if (kind === 'readBytes') return old.slice();
    if (kind === 'writeFile') { written = (args[3] as Uint8Array).slice(); return { token: 'f:bin.dat', name: 'bin.dat' }; }
    return request(kind, op, args);
  };
  await runUxp(`
const f = await require('uxp').storage.localFileSystem.getFileForSaving('bin.dat');
await f.write(new Uint8Array([1, 2]).buffer, { append: true });
`, h);
  assert.deepEqual(written, new Uint8Array([0xff, 0x00, 0x80, 0xc3, 1, 2]));
});
