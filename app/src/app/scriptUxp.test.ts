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
  h.answers.saveDialog = 'out.jpg';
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
  await assert.rejects(runUxp(`await require('photoshop').app.activeDocument.channels`, h), { message: 'not supported in photobaer: Document.channels' });
  await assert.rejects(runUxp(`await require('photoshop').action.batchPlay([{ _obj: 'placeEvent' }], {})`, h), { message: 'not supported in photobaer: action "placeEvent"' });
  await assert.rejects(runUxp(`require('fs')`, h), { message: 'not supported in photobaer: require("fs")' });
});
