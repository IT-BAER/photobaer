import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDom, SolidColor, UnitValue } from './scriptDom.ts';
import { fakeHost } from './scriptTestHost.ts';
import { runExtendScript } from './scriptExtendScript.ts';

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
  assert.throws(() => doc.countItems, { message: 'not supported in photobaer: Document.countItems' });
});

test('the active layer is the editor selection; activeLayer = and new layers select in the editor', () => {
  const h = fakeHost();
  h.selected = 1;
  const { app } = createDom(h, 'es');
  const doc = app.activeDocument;
  assert.equal(doc.activeLayer.name, 'Background');
  doc.activeLayer = doc.layers[0];
  assert.equal(h.selected, 2);
  assert.equal(doc.activeLayer.name, 'Layer 1');
  const l = doc.artLayers.add();
  assert.equal(h.selected, l.id);
  h.selected = 1;
  assert.equal(doc.activeLayer.name, 'Background');
  h.selected = 99;
  assert.equal(doc.activeLayer.name, l.name);
});

test('foregroundColor and backgroundColor read and write the editor colors in every color model', () => {
  const h = fakeHost();
  h.colors = { fg: [255, 0, 0], bg: [0, 0, 255] };
  const { app, globals } = createDom(h, 'es');
  assert.equal(app.foregroundColor.rgb.hexValue, 'FF0000');
  assert.equal(Math.round(app.backgroundColor.hsb.hue), 240);
  assert.equal(Math.round(app.foregroundColor.cmyk.magenta), 100);
  assert.equal(Math.round(app.foregroundColor.lab.l), 53);
  const c = new SolidColor();
  c.hsb.brightness = 100; c.hsb.saturation = 100; c.hsb.hue = 120;
  app.foregroundColor = c;
  assert.deepEqual(h.colors.fg, [0, 255, 0]);
  const g = new globals.SolidColor(); g.rgb.hexValue = '808080';
  app.backgroundColor = g;
  assert.deepEqual(h.colors, { fg: [0, 255, 0], bg: [128, 128, 128] });
  app.activeDocument.artLayers[0].applyClouds();
  assert.deepEqual(h.calls.at(-1), ['applyFilter', 2, 'pixels', { kind: 'render.clouds', params: { foreground: '#00ff00', background: '#808080' } }, 'Clouds']);
});

test('app.doAction plays an action of the Actions panel; an unknown one throws the page error', () => {
  const h = fakeHost();
  h.actionSets = [{ id: 's', name: 'Set 1', actions: [{ id: 'a', name: 'Hide', steps: [{ id: 'x', label: 'Hide', enabled: true, calls: [{ op: 'setVisibility', args: [[2], false] }] }] }] }];
  const { app } = createDom(h, 'es');
  app.doAction('Hide', 'Set 1');
  assert.deepEqual(h.calls, [['setVisibility', [2], false]]);
  assert.equal(app.activeDocument.layers[0].visible, false);
  assert.throws(() => app.doAction('Nope', 'Set 1'), /The object “action “Nope” of set “Set 1”” is not currently available/);
});

const textModel = (text: string) => ({
  text, runs: [{ length: text.length, family: 'Noto Sans', style: 'Regular', postscript_name: 'NotoSans-Regular', size: 24, color: [10, 20, 30] }],
  paragraphs: [{ length: text.length, alignment: 'center' }], shape: { type: 'point' }, orientation: 'horizontal', transform: [1, 0, 0, 1, 15, 40], warp: null, psd: null,
});
const textLayer = (id: number, name: string, text: string) =>
  ({ id, name, kind: 'text', visible: true, opacity: 1, fill: 1, blend: 'normal', clipping: false, locks: { transparency: false, pixels: false, position: false }, text: textModel(text) });

test('textItem reads and edits contents, size, font, color, position and justification through typeSet', () => {
  const h = fakeHost();
  h.doc!.layers.push(textLayer(7, 'Title', 'Hi'));
  h.doc!.resolution = 144;
  const { app, globals } = createDom(h, 'es');
  const ti = app.activeDocument.layers[0].textItem;
  assert.equal(ti.contents, 'Hi');
  assert.equal(String(ti.size), '24 pt');
  assert.equal(ti.font, 'NotoSans-Regular');
  assert.equal(ti.color.rgb.blue, 30);
  assert.deepEqual(ti.position.map((v: UnitValue) => v.as('px')), [15, 40]);
  assert.equal(ti.justification, globals.Justification.CENTER);
  assert.equal(ti.kind, globals.TextType.POINTTEXT);
  ti.contents = 'Hello\rWorld';
  let t = h.doc!.layers.at(-1)!.text;
  assert.deepEqual([t.text, t.runs[0].length, t.paragraphs.map((p: { length: number }) => p.length)], ['Hello\nWorld', 11, [11]]);
  assert.equal(ti.contents, 'Hello\rWorld');
  ti.size = new UnitValue(48, 'px');
  ti.font = 'ArialMT';
  const red = new SolidColor(); red.rgb.red = 255;
  ti.color = red;
  app.preferences.rulerUnits = globals.Units.PIXELS;
  ti.position = [5, 6];
  ti.justification = globals.Justification.RIGHT;
  t = h.doc!.layers.at(-1)!.text;
  assert.deepEqual([t.runs[0].size, t.runs[0].family, t.runs[0].postscript_name, t.runs[0].color, t.transform.slice(4), t.paragraphs[0].alignment], [24, 'ArialMT', 'ArialMT', [255, 0, 0], [5, 6], 'right']);
  assert.deepEqual(h.calls.map(c => c[0]), ['typeSet', 'typeSet', 'typeSet', 'typeSet', 'typeSet', 'typeSet']);
  assert.equal(h.calls[0][3], 'Edit Type Layer');
  assert.throws(() => app.activeDocument.layers[1].textItem, /not a text layer/);
});

test('an empty art layer becomes a text layer with kind = LayerKind.TEXT', () => {
  const h = fakeHost();
  const { app, globals } = createDom(h, 'es');
  const l = app.activeDocument.artLayers.add();
  h.bounds.set(l.id, [0, 0, 0, 0]);
  l.kind = globals.LayerKind.TEXT;
  l.textItem.contents = 'New';
  assert.equal(l.kind, globals.LayerKind.TEXT);
  assert.deepEqual(h.calls.filter(c => c[0] !== 'layersBounds').map(c => c[0]), ['addLayer', 'typeBegin', 'typeCommit', 'setProps', 'deleteNode', 'typeSet']);
  assert.equal(l.name, 'Layer 3');
  assert.equal(h.selected, l.id);
  assert.deepEqual(app.activeDocument.layers.map((x: { name: string }) => x.name), ['Layer 3', 'Layer 1', 'Background']);
  h.bounds.set(2, [0, 0, 5, 5]);
  assert.throws(() => { app.activeDocument.layers[1].kind = globals.LayerKind.TEXT; }, /empty/);
});

test('channels list the color channels and alpha channels; add, rename, remove, store and load the selection', () => {
  const h = fakeHost();
  const { app, globals } = createDom(h, 'es');
  const doc = app.activeDocument;
  assert.deepEqual(doc.channels.map((c: { name: string }) => c.name), ['Red', 'Green', 'Blue']);
  assert.equal(doc.channels[0].kind, globals.ChannelType.COMPONENT);
  assert.equal(doc.componentChannels.length, 3);
  const a = doc.channels.add();
  assert.equal(a.name, 'Alpha 1');
  assert.equal(a.kind, globals.ChannelType.MASKEDAREA);
  a.name = 'Mask';
  assert.equal(doc.channels.getByName('Mask').typename, 'Channel');
  doc.selection.store(a, globals.SelectionType.EXTEND);
  doc.selection.load(a, globals.SelectionType.INTERSECT, true);
  doc.selection.load(a);
  a.remove();
  assert.deepEqual(h.calls, [['newChannel'], ['renameChannel', 3, 'Mask'], ['saveSelection', null, 3, 'add'], ['loadSelection', 3, true, 'intersect'], ['loadSelection', 3, false, 'new'], ['deleteChannel', 3]]);
  assert.equal(doc.channels.length, 3);
  assert.throws(() => doc.channels[0].remove(), /not supported in photobaer/);
});

test('pathItems: add from points, list, fill, stroke, make a selection, remove', () => {
  const h = fakeHost();
  h.colors.fg = [1, 2, 3];
  const { app, globals } = createDom(h, 'es');
  const doc = app.activeDocument;
  const pt = (x: number, y: number) => { const p = new globals.PathPointInfo(); p.kind = globals.PointKind.CORNERPOINT; p.anchor = [x, y]; p.leftDirection = [x, y]; p.rightDirection = [x, y]; return p; };
  const sub = new globals.SubPathInfo();
  sub.operation = globals.ShapeOperation.SHAPEXOR; sub.closed = true; sub.entireSubPath = [pt(0, 0), pt(10, 0), pt(10, 10)];
  const path = doc.pathItems.add('Tri', [sub]);
  assert.equal(path.name, 'Tri');
  assert.equal(path.kind, globals.PathKind.NORMALPATH);
  assert.equal(doc.pathItems.getByName('Tri').subPathItems[0].pathPoints[1].anchor[0], 10);
  assert.equal(doc.pathItems[0].subPathItems[0].operation, globals.ShapeOperation.SHAPEXOR);
  path.fillPath();
  path.strokePath(globals.ToolType.BRUSH);
  path.makeSelection(2, true, globals.SelectionType.REPLACE);
  path.remove();
  assert.deepEqual(h.calls, [
    ['newPath'],
    ['setPath', 'document', 3, { fill_rule: 'nonzero', subpaths: [{ closed: true, op: 'exclude', points: [[0, 0, 0, 0, 0, 0], [10, 0, 10, 0, 10, 0], [10, 10, 10, 10, 10, 10]] }] }, 'New Path'],
    ['renamePath', 3, 'Tri'],
    ['fillPath', 'document', 3, 2, [1, 2, 3]],
    ['strokePath', 'document', 3, 2, [1, 2, 3], 1],
    ['makeSelectionFromPath', 'document', 3, 'new'],
    ['selectCommand', 'feather', 2],
    ['deletePath', 3],
  ]);
  assert.equal(doc.pathItems.length, 0);
});

test('historyStates list the steps; setting activeHistoryState goes to that state', () => {
  const h = fakeHost();
  const { app } = createDom(h, 'es');
  const doc = app.activeDocument;
  doc.artLayers.add();
  doc.layers[0].name = 'Renamed';
  assert.deepEqual(doc.historyStates.map((s: { name: string }) => s.name), ['Open', 'addLayer', 'setProps']);
  assert.equal(doc.activeHistoryState.name, 'setProps');
  doc.activeHistoryState = doc.historyStates[doc.historyStates.length - 2];
  assert.equal(doc.activeHistoryState.name, 'addLayer');
  assert.equal(doc.layers[0].name, 'Layer 3');
  assert.equal(doc.historyStates.length, 3);
  assert.equal(doc.historyStates[0].snapshot, false);
});

test('ExtendScript File writes text through the page; saveDialog and Folder.selectDialog give writable files', () => {
  const h = fakeHost();
  runExtendScript(`
var f = new File("~/Desktop/log.txt");
f.encoding = "UTF-8"; f.lineFeed = "Windows";
if (!f.open("w")) throw new Error("open");
f.write("a\\nb"); f.writeln("c"); f.writeln(1);
f.close();
var s = File.saveDialog("Save the list", "*.txt");
s.open("w"); s.write("\\u00e9"); s.close();
s.open("a"); s.write("!"); s.close();
s.open("r"); var back = s.read(); s.close();
var dir = Folder.selectDialog("Where?");
var g = new File(dir + "/notes.txt");
g.encoding = "BINARY"; g.open("w"); g.write("\\u00e9x"); g.close();
alert(back + " " + dir.getFiles("*.txt").length + " " + s.exists);
app.activeDocument.saveAs(s);
app.activeDocument.saveAs(new File("~/x.png"));
var jo = new JPEGSaveOptions(); jo.quality = 6;
app.activeDocument.saveAs(new File(dir + "/shot.png"), jo);
var p = new File("picked.psd").saveDlg("Save");
app.activeDocument.saveAs(p, jo);
app.activeDocument.saveAs(p);
`, h);
  // A picked file receives only its own format: picked.txt and picked.psd with JPEG options save under the format's name.
  assert.deepEqual(h.saved, [
    ['save', 'picked.psd'], ['download', 'x.png', 'image/png', 0.92],
    ['saveTo', null, 'dir', 'shot.jpg', 'image/jpeg', 0.5],
    ['download', 'picked.jpg', 'image/jpeg', 0.5], ['saveTo', 'f:picked.psd', null, 'picked.psd', null, null],
  ]);
  assert.equal(h.files['log.txt'], 'a\r\nbc\r\n1\r\n');
  assert.deepEqual(h.log.filter(l => l[0] === 'writeFile').map(l => [l[2], l[3], l[4], [...(l[5] as Uint8Array)]]), [
    [null, null, 'log.txt', [...new TextEncoder().encode('a\r\nbc\r\n1\r\n')]],
    ['f:picked.txt', null, 'picked.txt', [0xc3, 0xa9]],
    ['f:picked.txt', null, 'picked.txt', [0xc3, 0xa9, 0x21]],
    [null, 'dir', 'notes.txt', [0xe9, 0x78]],
  ]);
  assert.deepEqual(h.alerts, ['é! 3 true']);
});

// Two open documents; `activate` switches the editor's active one, like the page does.
function twoDocHost() {
  const docs: Record<string, { name: string; layers: { id: number; name: string; kind: string; visible: boolean; opacity: number; fill: number; blend: string; clipping: boolean; locks: object }[] }> = {
    k1: { name: 'a.psd', layers: [{ id: 1, name: 'A', kind: 'pixel', visible: true, opacity: 1, fill: 1, blend: 'normal', clipping: false, locks: {} }] },
    k2: { name: 'b.psd', layers: [{ id: 2, name: 'B', kind: 'pixel', visible: true, opacity: 1, fill: 1, blend: 'normal', clipping: false, locks: {} }] },
  };
  const h = { active: 'k1', activations: [] as string[] } as { active: string; activations: string[]; request: (k: string, op?: string | null, a?: unknown[]) => unknown; docs: typeof docs };
  h.docs = docs;
  const info = () => ({
    key: h.active, name: docs[h.active].name, docId: h.active === 'k1' ? 1 : 2, width: 10, height: 10, resolution: 72, depth: 8, gray: false, mode: null, dirty: false,
    selection: null, channels: [], paths: [], profile: null, layers: structuredClone(docs[h.active].layers), history: { labels: [], current: 0 },
    docs: Object.keys(docs).map(k => ({ key: k, name: docs[k].name, active: k === h.active, dirty: false })),
  });
  h.request = (kind, op, a = []) => {
    if (kind === 'document') return info();
    if (kind === 'activate') { h.active = String(a[0]); h.activations.push(h.active); return info(); }
    if (kind === 'activeLayer') return docs[h.active].layers[0].id;
    if (kind === 'newDoc') { docs.k3 = { name: 'c.psd', layers: [{ ...docs.k1.layers[0], id: 3, name: 'C' }] }; h.active = 'k3'; return info(); }
    if (kind === 'call' && op === 'setProps') { Object.assign(docs[h.active].layers.find(l => l.id === a[0])!, a[1]); return info(); }
    throw new Error(`unexpected request ${kind} ${op}`);
  };
  return h;
}

test('reading another document does not change the active document', () => {
  const h = twoDocHost();
  const { app } = createDom(h, 'es');
  const [a, b] = app.documents;
  app.activeDocument = a;
  assert.equal(b.name, 'b.psd');
  assert.equal(b.activeLayer.name, 'B');
  assert.equal(app.activeDocument.name, 'a.psd');
  app.activeDocument.activeLayer.name = 'A2';
  assert.deepEqual([h.docs.k1.layers[0].name, h.docs.k2.layers[0].name], ['A2', 'B']);
  b.activeLayer.name = 'B2';
  assert.equal(h.docs.k2.layers[0].name, 'B2');
  assert.equal(app.activeDocument.name, 'a.psd');
  app.documents.add(10, 10);
  assert.equal(app.activeDocument.name, 'c.psd');
});

test('an ExtendScript ends with the editor on the document the script made active', () => {
  const h = twoDocHost();
  runExtendScript('var a = app.documents[0], b = app.documents[1]; app.activeDocument = a; var n = b.activeLayer.name;', h as never);
  assert.equal(h.active, 'k1');
  assert.throws(() => runExtendScript('app.activeDocument = app.documents[0]; var n = app.documents[1].name; throw new Error("stop");', h as never), /stop/);
  assert.equal(h.active, 'k1');
});
