import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDom, SolidColor, UnitValue } from './scriptDom.ts';
import { fakeHost } from './scriptTestHost.ts';

test('UnitValue converts between units with the document resolution', () => {
  const u = new UnitValue('2 in');
  assert.equal(u.as('px'), 144);
  assert.equal(new UnitValue(72, 'pt').as('in'), 1);
  assert.equal(new UnitValue(25.4, 'mm').as('cm'), 2.54);
  assert.equal(String(new UnitValue(3, 'px')), '3 px');
  assert.equal(new UnitValue(10, 'px').valueOf() + 5, 15);
});

test('SolidColor keeps RGB, HSB, hex and CMYK views in step', () => {
  const c = new SolidColor();
  c.rgb.hexValue = 'FF8000';
  assert.deepEqual([c.rgb.red, c.rgb.green, c.rgb.blue], [255, 128, 0]);
  assert.equal(Math.round(c.hsb.hue), 30);
  c.hsb.saturation = 0;
  assert.equal(c.rgb.hexValue, 'FFFFFF');
  c.cmyk.black = 100;
  assert.deepEqual([c.rgb.red, c.rgb.green, c.rgb.blue], [0, 0, 0]);
});

test('layers list top first; move, duplicate, ruler units and canvas members map to ops', () => {
  const h = fakeHost();
  const { app, globals } = createDom(h, 'es');
  const doc = app.activeDocument;
  assert.deepEqual(doc.layers.map((l: { name: string }) => l.name), ['Layer 1', 'Background']);
  assert.equal(doc.layers[1].isBackgroundLayer, true);
  assert.equal(doc.artLayers.getByName('Layer 1').typename, 'ArtLayer');
  const set = doc.layerSets.add();
  assert.equal(set.typename, 'LayerSet');
  doc.layers.getByName('Layer 1').move(set, globals.ElementPlacement.INSIDE);
  assert.deepEqual(h.calls.at(-1), ['moveNode', 2, 3, 0]);
  set.layers[0].duplicate();
  assert.deepEqual(h.calls.at(-1), ['duplicateNode', 2]);
  app.preferences.rulerUnits = globals.Units.INCHES;
  doc.resizeCanvas(2, 1, globals.AnchorPosition.TOPLEFT);
  assert.deepEqual(h.calls.at(-1), ['canvasSize', 144, 72, -1, -1, [1, 1, 1, 1]]);
  assert.equal(doc.width.as('px'), 144);
  assert.equal(doc.width.type, 'in');
  doc.trim(globals.TrimType.TRANSPARENT, true, false, true, false);
  assert.deepEqual(h.calls.at(-1), ['trim', 'transparent', true, true, false, false]);
  doc.rotateCanvas(90);
  doc.flipCanvas(globals.Direction.VERTICAL);
  assert.deepEqual(h.calls.slice(-2), [['rotateCanvas', 'cw'], ['rotateCanvas', 'flipV']]);
  doc.selection.select([[0, 0], [1, 0], [1, 1], [0, 1]]);
  assert.deepEqual(h.calls.at(-1), ['select', { kind: 'rect', x: 0, y: 0, w: 72, h: 72 }, 'new', true, 0, 'Rectangular Marquee']);
  const red = new SolidColor(); red.rgb.red = 255; red.rgb.green = 0; red.rgb.blue = 0;
  doc.selection.fill(red, globals.ColorBlendMode.MULTIPLY, 50);
  assert.deepEqual(h.calls.at(-1), ['fillEx', 4, 'pixels', { source: 'solid', rgba: [255, 0, 0, 255], mode: 'multiply', opacity: 0.5, preserveTransparency: false }, 'Fill']);
  assert.throws(() => doc.historyStates, { message: 'not supported in photobaer: Document.historyStates' });
});
