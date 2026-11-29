import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { runExtendScript } from './scriptExtendScript.ts';
import { fakeHost } from './scriptTestHost.ts';
import { layoutStyle, parseResource, windowState, type UiAnswer, type UiEvent, type UiNode, type UiRequest, type UiWindow } from './scriptUi.ts';
import { scriptSession, type ScriptDeps } from './scripting.ts';
import type { ScriptStart } from './script.worker.ts';
import type { DocInfo } from '../worker/types.ts';
import type { ScriptHost } from './scriptDom.ts';

const find = (n: UiNode, f: (n: UiNode) => boolean): UiNode | undefined => f(n) ? n : n.children?.map(c => find(c, f)).find(Boolean);
const named = (n: UiNode, name: string) => { const r = find(n, x => x.name === name || x.text === name); if (!r) throw new Error(`no element ${name}`); return r; };

// A fake page: `answer` gets every ui request and returns the events the user produced.
function uiHost(answer: (r: UiRequest, i: number) => Partial<UiEvent>[] | UiEvent[]) {
  const base = fakeHost(), requests: UiRequest[] = [];
  const host: ScriptHost & { requests: UiRequest[]; base: typeof base } = {
    requests, base,
    request(kind, op, args = []) {
      if (kind !== 'ui') return base.request(kind, op, args);
      const r = structuredClone(args[0]) as UiRequest;
      requests.push(r);
      return { events: answer(r, requests.length - 1) as UiEvent[] } satisfies UiAnswer;
    },
  };
  return host;
}

test('a dialog blocks in show(), takes the typed text and returns 1 for OK', () => {
  const h = uiHost(r => {
    if (!r.wait) return [];
    const w = r.windows[0], name = named(w, 'name'), ok = named(w, 'OK');
    return [
      { win: w.id, id: name.id, type: 'changing', state: { [name.id]: 'Shad' } },
      { win: w.id, id: ok.id, type: 'click', state: { [name.id]: 'Shadow' } },
    ];
  });
  runExtendScript(`
var w = new Window("dialog", "Rename", undefined, { closeButton: true });
w.orientation = "column"; w.alignChildren = ["fill", "top"];
var g = w.add("group");
g.add("statictext", undefined, "Name:");
var e = g.add("edittext", [0, 0, 200, 22], "Layer", { name: "name" });
e.characters = 20; e.helpTip = "New name";
var seen = [];
e.onChanging = function () { seen.push(this.text); };
var buttons = w.add("group"); buttons.alignment = "right";
buttons.add("button", undefined, "OK");
buttons.add("button", undefined, "Cancel", { name: "cancel" });
var r = w.show();
alert(r + " " + e.text + " " + seen.join("|") + " " + (e.parent === g) + " " + (e.window === w) + " " + w.children.length);
`, h);
  assert.deepEqual(h.base.alerts, ['1 Shadow Shad true true 2']);
  const first = h.requests.find(r => r.wait)!.windows[0];
  assert.equal(first.kind, 'dialog');
  assert.equal(first.text, 'Rename');
  const e = named(first, 'name');
  assert.deepEqual([e.type, e.value, e.bounds, e.characters, e.helpTip, e.on], ['edittext', 'Layer', [0, 0, 200, 22], 20, 'New name', ['changing']]);
  assert.equal(first.defaultId, named(first, 'OK').id);
  assert.equal(first.cancelId, named(first, 'Cancel').id);
  // The last request removes the window from the page.
  assert.deepEqual(h.requests.at(-1)!.windows, []);
});

test('Cancel returns 2, Escape clicks the cancel element, close(n) from a handler returns n, onClose can refuse', () => {
  const run = (src: string, answer: (w: UiWindow, i: number) => Partial<UiEvent>[]) => {
    let n = 0;
    const h = uiHost(r => (r.wait ? answer(r.windows.at(-1)!, n++) : []));
    runExtendScript(src, h);
    return h.base.alerts;
  };
  const dlg = `var w = new Window("dialog"); var ok = w.add("button", undefined, "OK"); var c = w.add("button", undefined, "Cancel");`;
  assert.deepEqual(run(`${dlg} alert(w.show());`, w => [{ win: w.id, id: named(w, 'Cancel').id, type: 'click' }]), ['2']);
  assert.deepEqual(run(`${dlg} alert(w.show());`, w => [{ win: w.id, id: 0, type: 'escape' }]), ['2']);
  assert.deepEqual(run(`${dlg} alert(w.show());`, w => [{ win: w.id, id: 0, type: 'enter' }]), ['1']);
  assert.deepEqual(run(`${dlg} ok.onClick = function () { w.close(7); }; alert(w.show());`, w => [{ win: w.id, id: named(w, 'OK').id, type: 'click' }]), ['7']);
  // An OK handler that does not close keeps the dialog open (ScriptUI leaves closing to the handler).
  assert.deepEqual(run(`${dlg} var clicks = 0; ok.onClick = function () { clicks++; if (clicks == 2) w.close(1); }; alert(w.show() + " " + clicks);`,
    w => [{ win: w.id, id: named(w, 'OK').id, type: 'click' }]), ['1 2']);
  assert.deepEqual(run(`${dlg} var asked = 0; w.onClose = function () { asked++; return asked > 1; }; alert(w.show() + " " + asked);`,
    w => [{ win: w.id, id: 0, type: 'close' }]), ['2 2']);
  // A handler error ends show() and the script with that error.
  assert.throws(() => run(`${dlg} ok.onClick = function () { throw new Error("bad"); }; w.show();`, w => [{ win: w.id, id: named(w, 'OK').id, type: 'click' }]), { message: 'bad' });
});

test('resource strings build named trees with layout properties', () => {
  let tree: UiWindow | undefined;
  const h = uiHost(r => { if (r.wait) { tree = r.windows[0]; return [{ win: tree.id, id: 0, type: 'escape' }]; } return []; });
  runExtendScript(`
var res = "dialog { text: 'Export', orientation: 'row', alignChildren: ['left', 'top'], spacing: 6, margins: [4, 8, 4, 8], \\
  opts: Panel { text: 'Options', orientation: 'column', alignChildren: 'fill', \\
    q: Slider { minvalue: 0, maxvalue: 12, value: 8, preferredSize: [160, -1] }, \\
    fmt: DropDownList { properties: { items: ['JPEG', 'PNG', '-', 'WebP'] } }, \\
    note: EditText { text: 'a\\\\nb', properties: { multiline: true, readonly: true } } \\
  }, \\
  btns: Group { orientation: 'column', ok: Button { text: 'OK' }, cancel: Button { text: 'Cancel' } } \\
}";
var w = new Window(res);
w.opts.fmt.selection = 1;
w.opts.q.preferredSize.width = 180;
alert(w.opts.q.value + " " + w.opts.fmt.selection.text + " " + w.opts.fmt.items.length + " " + w.btns.ok.text + " " + (w.findElement("note") === w.opts.note) + " " + w.show());
`, h);
  assert.deepEqual(h.base.alerts, ['8 PNG 4 OK true 2']);
  const w = tree!;
  assert.deepEqual([w.orientation, w.alignChildren, w.spacing, w.margins], ['row', ['left', 'top'], 6, [4, 8, 4, 8]]);
  const q = named(w, 'q'), fmt = named(w, 'fmt'), note = named(w, 'note');
  assert.deepEqual([q.type, q.value, q.min, q.max, q.size], ['slider', 8, 0, 12, [180, 0]]);
  assert.deepEqual(fmt.items!.map(i => (i.sep ? '-' : i.text)), ['JPEG', 'PNG', '-', 'WebP']);
  assert.equal(fmt.value, 1);
  assert.deepEqual([note.multiline, note.readonly, note.value], [true, true, 'a\nb']);
  assert.throws(() => parseResource("dialog { text: 'x' "), /resource string/);
});

test('controls: checkbox, radio group, listbox multiselect, slider clamp, progressbar, tabs, image and iconbutton', () => {
  let tree: UiWindow | undefined;
  const h = uiHost(r => {
    if (!r.wait) return [];
    const w = tree = r.windows[0], cb = named(w, 'Flatten'), list = named(w, 'list'), tabs = named(w, 'tabs');
    return [
      { win: w.id, id: cb.id, type: 'click', state: { [cb.id]: true } },
      { win: w.id, id: list.id, type: 'change', state: { [list.id]: [0, 2] } },
      { win: w.id, id: tabs.id, type: 'change', state: { [tabs.id]: 1 } },
      { win: w.id, id: named(w, 'OK').id, type: 'click' },
    ];
  });
  runExtendScript(`
var w = new Window("dialog", "Controls");
var cb = w.add("checkbox", undefined, "Flatten"); var cbClicks = 0; cb.onClick = function () { cbClicks++; };
var g = w.add("panel", undefined, "Mode");
var r1 = g.add("radiobutton", undefined, "A"), r2 = g.add("radiobutton", undefined, "B");
r1.value = true; r2.value = true;
var list = w.add("listbox", undefined, ["x", "y", "z"], { multiselect: true, name: "list" });
var changes = 0; list.onChange = function () { changes++; };
var s = w.add("slider", undefined, 50, 0, 100); s.value = 150;
var p = w.add("progressbar", undefined, 0, 10); p.value = 4;
var tabs = w.add("tabbedpanel", undefined, undefined, { name: "tabs" });
var t1 = tabs.add("tab", undefined, "One"), t2 = tabs.add("tab", undefined, "Two");
var img = w.add("image", undefined, ScriptUI.newImage("missing.png"));
var ib = w.add("iconbutton", undefined, "missing.png", { style: "toolbutton", toggle: true });
w.add("button", undefined, "OK");
var r = w.show();
alert([r, cb.value, cbClicks, r1.value, r2.value, list.selection.length, list.selection[1].text, changes, s.value, p.value, tabs.selection.text, typeof ScriptUI.version, ScriptUI.environment.keyboardState.shiftKey].join(","));
`, h);
  assert.deepEqual(h.base.alerts, ['1,true,1,false,true,2,z,1,100,4,Two,string,false']);
  const w = tree!;
  assert.deepEqual([named(w, 'A').value, named(w, 'B').value], [false, true]);
  assert.deepEqual([named(w, 'list').multiselect, named(w, 'list').value], [true, null]);
  assert.deepEqual(named(w, 'tabs').value, 0);
  const pb = find(w, n => n.type === 'progressbar')!;
  assert.deepEqual([pb.value, pb.max], [4, 10]);
  assert.deepEqual(find(w, n => n.type === 'image')!.image, { name: 'missing.png' });
  assert.equal(find(w, n => n.type === 'iconbutton')!.toggle, true);
  assert.throws(() => runExtendScript('new Window("dialog").add("treeview");', fakeHost()), { message: 'not supported in photobaer: ScriptUI element "treeview"' });
  assert.throws(() => runExtendScript('new Window("modal");', fakeHost()), /dialog, palette or window/);
});

test('a palette does not block: show() returns, update() delivers its events, close() and the script end remove it', () => {
  const h = uiHost((r, i) => {
    const w = r.windows[0];
    // The user clicks Stop while the script works.
    return w && i === 2 ? [{ win: w.id, id: named(w, 'Stop').id, type: 'click' }] : [];
  });
  runExtendScript(`
var w = new Window("palette", "Progress");
var bar = w.add("progressbar", undefined, 0, 5);
var stop = false;
w.add("button", undefined, "Stop").onClick = function () { stop = true; };
var shown = w.show();
var i = 0;
for (; i < 5 && !stop; i++) { bar.value = i + 1; w.update(); app.activeDocument.artLayers.add(); }
bar.value = 5;
var name = app.activeDocument.name;
alert(shown + " " + i + " " + stop);
var p2 = new Window("window", "Info"); p2.add("statictext", undefined, "left open"); p2.show();
`, h);
  assert.deepEqual(h.base.alerts, ['undefined 2 true']);
  assert.ok(h.requests.every(r => !r.wait));
  assert.equal(h.requests[0].windows[0].kind, 'palette');
  // Property changes reach the page before the next editor request.
  const bars = h.requests.map(r => r.windows[0] && find(r.windows[0], n => n.type === 'progressbar')?.value);
  assert.deepEqual(bars.slice(0, 4), [0, 1, 2, 5]);
  assert.deepEqual(h.requests.at(-2)!.windows.map(x => x.text), ['Progress', 'Info']);
  assert.deepEqual(h.requests.at(-1)!.windows, []);
});

test('layoutStyle maps ScriptUI layout to CSS and windowState collects the editable values', () => {
  const node = (o: Partial<UiNode>): UiNode => ({ id: 1, type: 'group', name: '', text: '', enabled: true, visible: true, helpTip: '', on: [], ...o });
  const col = node({ type: 'dialog', orientation: 'column', alignChildren: ['left', 'top'], spacing: 6, margins: [1, 2, 3, 4], children: [] });
  assert.deepEqual(layoutStyle(col, null), { display: 'flex', flexDirection: 'column', gap: 6, padding: '2px 3px 4px 1px' });
  const child = node({ type: 'button', alignment: 'fill', size: [120, 0] });
  assert.deepEqual(layoutStyle(child, col), { width: 120, alignSelf: 'stretch' });
  assert.deepEqual(layoutStyle(node({ type: 'button' }), col), { alignSelf: 'flex-start' });
  const row = node({ orientation: 'row', alignChildren: 'center', children: [] });
  assert.deepEqual(layoutStyle(node({ type: 'edittext', alignment: ['fill', 'bottom'] }), row), { alignSelf: 'flex-end', flex: '1 1 auto' });
  assert.deepEqual(layoutStyle(node({ type: 'button', alignment: 'right' }), row), { alignSelf: 'center', marginLeft: 'auto' });
  const stack = node({ orientation: 'stack', children: [] });
  assert.equal(layoutStyle(stack, null).display, 'grid');
  assert.deepEqual(layoutStyle(node({ type: 'statictext', visible: false }), stack), { gridArea: '1 / 1', justifySelf: 'center', alignSelf: 'center', display: 'none' });
  const abs = node({ orientation: 'column', children: [node({ id: 2, type: 'button', bounds: [10, 20, 80, 24] })] });
  assert.deepEqual(layoutStyle(abs, null), { position: 'relative', width: 90, height: 44, gap: 10, padding: '0px 0px 0px 0px' });
  assert.deepEqual(layoutStyle(abs.children![0], abs), { width: 80, height: 24, position: 'absolute', left: 10, top: 20 });

  const win = { ...node({ id: 1, type: 'dialog', children: [
    node({ id: 2, type: 'edittext', value: 'a' }), node({ id: 3, type: 'checkbox', value: false }), node({ id: 4, type: 'statictext', text: 'x' }),
    node({ id: 5, type: 'edittext', value: 'r', readonly: true }),
  ] }), kind: 'dialog', defaultId: null, cancelId: null, location: null } as UiWindow;
  assert.deepEqual(windowState(win, new Map([['1:2', 'typed']])), { 2: 'typed', 3: false });
});

// Runs a start message in a real worker thread, as scripting.test.ts does, with a page that answers ScriptUI requests.
function runInWorker(start: ScriptStart, d: ScriptDeps) {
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
      if (m.ready) onMessage = scriptSession(x => w.postMessage(x), start, d, new Map(), end);
      else onMessage?.(m as never);
    });
  });
}

test('end to end through the script worker: a dialog with an edittext and OK/Cancel returns the typed value and the show() code', async () => {
  for (const [button, code] of [['OK', 1], ['Cancel', 2]] as const) {
    const h = fakeHost(), seen: UiRequest[] = [];
    const deps = {
      doc: () => h.request('document') as DocInfo,
      call: async (op: string, args: unknown[]) => h.request('call', op, args),
      alert: (m: string) => { h.alerts.push(m); },
      // The page: waits like a user would, types into the field and clicks the button.
      ui: async (r: UiRequest) => {
        seen.push(r);
        if (!r.wait) return { events: [] };
        await new Promise(res => setTimeout(res, 5));
        const w = r.windows[0], field = named(w, 'field');
        return { events: [{ win: w.id, id: named(w, button).id, type: 'click', state: windowState(w, new Map([[`${w.id}:${field.id}`, 'from the page']])) }] };
      },
    } as unknown as ScriptDeps;
    const err = await runInWorker({ runtime: 'extendscript', name: 'ui.jsx', includes: [], files: [], text: `
var w = new Window("dialog", "Name");
var e = w.add("edittext", undefined, "start", { name: "field" });
var g = w.add("group");
g.add("button", undefined, "OK"); g.add("button", undefined, "Cancel");
var r = w.show();
alert(r + ":" + e.text);
` }, deps);
    assert.equal(err, undefined);
    assert.deepEqual(h.alerts, [`${code}:from the page`]);
    assert.equal(seen.filter(r => r.wait).length, 1);
    assert.deepEqual(seen.at(-1)!.windows, []);
  }
});
