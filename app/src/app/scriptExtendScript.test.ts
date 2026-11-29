import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareExtendScript, runExtendScript } from './scriptExtendScript.ts';
import { fakeHost } from './scriptTestHost.ts';

test('an ExtendScript adds, renames, fades and moves a layer, loops over the layers and alerts the count', () => {
  const h = fakeHost();
  runExtendScript(`#target photoshop
#targetengine "main"
#script "Shadow"
app.preferences.rulerUnits = Units.PIXELS;
var doc = app.activeDocument;
var layer = doc.artLayers.add();
layer.name = "Shadow";
layer.opacity = 50;
layer.blendMode = BlendMode.MULTIPLY;
layer.translate(5, -3);
var names = [];
for (var i = 0; i < doc.layers.length; i++) names.push(doc.layers[i].name);
if (doc.activeLayer.name != "Shadow" || layer.blendMode != BlendMode.MULTIPLY || layer.opacity != 50) throw new Error("state");
var b = layer.bounds;
alert(doc.layers.length + ": " + names.join(",") + " @" + b[0].as("px") + "," + b[1].value + " " + doc.width + "x" + doc.height);
`, h);
  assert.deepEqual(h.calls.filter(c => c[0] !== 'layersBounds'), [
    ['addLayer', 2],
    ['setProps', 3, { name: 'Shadow' }],
    ['setProps', 3, { opacity: 0.5 }],
    ['setProps', 3, { blend: 'multiply' }],
    ['transformAgain', 3, [1, 0, 0.25, 0, 1, -0.15, 0, 0, 1], 'bicubic'],
  ]);
  assert.deepEqual(h.alerts, ['3: Shadow,Layer 1,Background @15,7 100x80']);
});

test('executeAction runs a Gaussian Blur ActionDescriptor and descriptor events that map to ops', () => {
  const h = fakeHost();
  runExtendScript(`
var idGsnB = charIDToTypeID("GsnB");
if (stringIDToTypeID("gaussianBlur") !== idGsnB || typeIDToStringID(idGsnB) !== "gaussianBlur") throw new Error("ids");
var desc = new ActionDescriptor();
desc.putUnitDouble(charIDToTypeID("Rds "), charIDToTypeID("#Pxl"), 4.5);
executeAction(idGsnB, desc, DialogModes.NO);

var make = new ActionDescriptor(), ref = new ActionReference(), using = new ActionDescriptor();
ref.putClass(charIDToTypeID("Lyr "));
make.putReference(charIDToTypeID("null"), ref);
using.putString(charIDToTypeID("Nm  "), "Made");
make.putObject(charIDToTypeID("Usng"), charIDToTypeID("Lyr "), using);
var made = executeAction(charIDToTypeID("Mk  "), make, DialogModes.NO);

var set = new ActionDescriptor(), target = new ActionReference(), to = new ActionDescriptor();
target.putEnumerated(charIDToTypeID("Lyr "), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
set.putReference(charIDToTypeID("null"), target);
to.putUnitDouble(charIDToTypeID("Opct"), charIDToTypeID("#Prc"), 25);
set.putObject(charIDToTypeID("T   "), charIDToTypeID("Lyr "), to);
executeAction(charIDToTypeID("setd"), set, DialogModes.NO);

var hide = new ActionDescriptor(), list = new ActionList(), r2 = new ActionReference();
r2.putName(charIDToTypeID("Lyr "), "Layer 1");
list.putReference(r2);
hide.putList(charIDToTypeID("null"), list);
executeAction(charIDToTypeID("Hd  "), hide, DialogModes.NO);

var get = new ActionReference();
get.putEnumerated(charIDToTypeID("Lyr "), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
var info = executeActionGet(get);
alert(made.getInteger(stringIDToTypeID("layerID")) + " " + info.getString(charIDToTypeID("Nm  ")) + " " + info.getUnitDoubleValue(charIDToTypeID("Opct")));
`, h);
  assert.deepEqual(h.calls.filter(c => c[0] !== 'layersBounds'), [
    ['applyFilter', 2, 'pixels', { kind: 'gaussian_blur', params: { radius: 4.5 } }, 'Gaussian Blur'],
    ['addLayer', 2, 'Made'],
    ['setProps', 3, { opacity: 0.25 }],
    ['setVisibility', [2], false],
  ]);
  assert.deepEqual(h.alerts, ['3 Made 25']);
});

test('ExtendScript globals: $, confirm, prompt, File and #include of picked files', () => {
  const h = fakeHost(), lines: string[] = [];
  const src = prepareExtendScript('#include "lib/helpers.jsx"\n//@include "more.jsxinc"\nalert(twice(2) + more);', new Map([['helpers.jsx', 'function twice(n) { return n * 2; }'], ['more.jsxinc', 'var more = "!";']]));
  runExtendScript(src, h, { log: s => lines.push(s) });
  assert.deepEqual(h.alerts, ['4!']);
  runExtendScript(`$.writeln("hi " + (typeof $.os)); $.write("x");
var ok = confirm("Go?"), name = prompt("Name", "a");
var f = new File(Folder.desktop + "/out.jpg");
alert(ok + " " + name + " " + f.name + " " + (typeof $.version));`, h, { log: s => lines.push(s) });
  assert.deepEqual(lines, ['hi string', 'x']);
  assert.equal(h.alerts[1], 'true typed out.jpg string');
  assert.throws(() => prepareExtendScript('#include "missing.jsx"', new Map()), /#include "missing\.jsx": pick that file together with the script/);
});

test('saveAs picks the format from the options and unsupported members fail with a clear message', () => {
  const h = fakeHost();
  runExtendScript(`var doc = app.activeDocument;
var o = new JPEGSaveOptions(); o.quality = 12;
doc.saveAs(new File("~/Desktop/result.png"), o, true);
doc.saveAs(new File("/tmp/layers"), new PhotoshopSaveOptions());
doc.resizeImage(UnitValue(50, "px"), null, null, ResampleMethod.BICUBIC);`, h);
  assert.deepEqual(h.saved, [['download', 'result.jpg', 'image/jpeg', 1], ['save', 'layers.psd']]);
  assert.deepEqual(h.calls.at(-1), ['imageSize', 50, 40, 'bicubic', true, null]);
  assert.throws(() => runExtendScript('app.activeDocument.countItems.add();', h), { message: 'not supported in photobaer: Document.countItems' });
  assert.throws(() => runExtendScript('executeAction(charIDToTypeID("Plc "), new ActionDescriptor(), DialogModes.NO);', h), { message: 'not supported in photobaer: action "placeEvent"' });
  assert.throws(() => runExtendScript('app.doAction("Vignette", "Default Actions");', h), /The object “action “Vignette” of set “Default Actions”” is not currently available/);
  assert.throws(() => runExtendScript('app.open(new File("/c/x.png"));', h), /photobaer opens only files you picked/);
});

test('BridgeTalk runs a message to photoshop or photobaer as a script here and fails every other target', () => {
  const h = fakeHost();
  runExtendScript(`
var out = [BridgeTalk.appName, BridgeTalk.getSpecifier("photoshop") !== null, BridgeTalk.isRunning("photoshop"), BridgeTalk.getSpecifier("illustrator"),
  BridgeTalk.isRunning("bridge"), BridgeTalk.launch("indesign"), BridgeTalk.getStatus("photobaer"), BridgeTalk.getStatus("bridge")];
BridgeTalk.bringToFront("photoshop");
var bt = new BridgeTalk();
bt.target = "photoshop";
bt.body = "var n = app.activeDocument.layers.length; app.activeDocument.name + ' ' + (n + 1);";
var got = [];
bt.onReceived = function (m) { got.push("received " + (m === bt)); };
bt.onResult = function (m) { got.push("result " + m.body); };
bt.onError = function (m) { got.push("error " + m.body); };
var sent = bt.send();
var bad = new BridgeTalk(); bad.target = "illustrator-27"; bad.body = "1";
bad.onError = function (m) { got.push("error " + m.body); };
var badSent = bad.send();
var boom = new BridgeTalk(); boom.target = "photobaer"; boom.body = "throw new Error('inside')";
boom.onError = function (m) { got.push("error " + m.body); };
boom.send();
alert(out.join(",") + " | " + got.join(" ; ") + " | " + sent + " " + badSent);
`, h);
  assert.deepEqual(h.alerts, ['photoshop,true,true,,false,false,IDLE,ISNOTINSTALLED | received true ; result a.psd 3 ; error "illustrator-27": application is not available in photobaer ; error inside | true false']);
});
