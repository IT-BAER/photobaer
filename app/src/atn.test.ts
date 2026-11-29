import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ATN_MENU, readAtn } from './atn.ts';

// Big-endian writers for a synthetic action file.
class W {
  out: number[] = [];
  u8(x: number) { this.out.push(x & 255); return this; }
  u16(x: number) { return this.u8(x >> 8).u8(x); }
  i32(x: number) { return this.u16((x >>> 16) & 0xffff).u16(x & 0xffff); }
  ascii(s: string) { for (const c of s) this.u8(c.charCodeAt(0)); return this; }
  unicode(s: string) { this.i32(s.length + 1); for (const c of s) this.u16(c.charCodeAt(0)); return this.u16(0); }
  id(s: string) { return s.length === 4 ? this.i32(0).ascii(s) : this.i32(s.length).ascii(s); }
  f64(x: number) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, x); for (const v of b) this.u8(v); return this; }
  bytes() { return Uint8Array.from(this.out); }
}
type Item = { event: string; text?: boolean; name: string; enabled?: boolean; desc?: (w: W) => void };
function atn(set: string, actions: { name: string; fkey?: number; shift?: boolean; items: Item[] }[]) {
  const w = new W().i32(16).unicode(set).u8(1).i32(actions.length);
  for (const a of actions) {
    w.u16(a.fkey ?? 0).u8(a.shift ? 1 : 0).u8(0).u16(0).unicode(a.name).u8(1).i32(a.items.length);
    for (const it of a.items) {
      w.u8(0).u8(it.enabled === false ? 0 : 1).u8(0).u8(0);
      if (it.text) w.ascii('TEXT').i32(it.event.length).ascii(it.event); else w.ascii('long').ascii(it.event);
      w.i32(it.name.length).ascii(it.name);
      if (it.desc) { w.i32(-1); it.desc(w); } else w.i32(0);
    }
  }
  return w.bytes();
}
let n = 0;
const uid = () => `id${++n}`;

test('an .atn set imports known events as steps and unknown ones as disabled steps with their name', () => {
  const bytes = atn('Default Actions', [{
    name: 'Prep', fkey: 5, shift: true, items: [
      { event: 'FltI', name: 'Flatten Image' },
      // Gaussian Blur with a Radius unit float: the descriptor is read past, the step opens the filter.
      { event: 'GsnB', name: 'Gaussian Blur', desc: w => w.unicode('').id('GsnB').i32(1).id('Rds ').ascii('UntF').ascii('#Pxl').f64(2.5) },
      // Select All: set (null = selection channel property) to (enum Ordn All).
      { event: 'setd', name: 'Set Selection', desc: w => w.unicode('').id('null').i32(2)
        .id('null').ascii('obj ').i32(1).ascii('prop').unicode('').id('Chnl').id('fsel')
        .id('T   ').ascii('enum').id('Ordn').id('Al  ') },
      { event: 'Stop', name: 'Stop', desc: w => w.unicode('').id('null').i32(2).id('Msge').ascii('TEXT').unicode('Check it').id('Cntn').ascii('bool').u8(1) },
      { event: 'someFancyThing', text: true, name: 'Fancy Thing', desc: w => w.unicode('').id('null').i32(3)
        .id('list').ascii('VlLs').i32(2).ascii('long').i32(4).ascii('doub').f64(1)
        .id('obj').ascii('Objc').unicode('').id('Clr ').i32(1).id('Rd  ').ascii('doub').f64(255)
        .id('raw').ascii('tdta').i32(3).u8(1).u8(2).u8(3) },
      { event: 'Rtte', name: 'Rotate', enabled: false, desc: w => w.unicode('').id('null').i32(2)
        .id('null').ascii('obj ').i32(1).ascii('Enmr').unicode('').id('Dcmn').id('Ordn').id('Frst')
        .id('Angl').ascii('UntF').ascii('#Ang').f64(-90) },
    ],
  }, { name: 'Empty', items: [] }]);
  const set = readAtn(bytes, uid);
  assert.equal(set.name, 'Default Actions');
  assert.deepEqual(set.actions.map(a => [a.name, a.key, a.steps.length]), [['Prep', 'Shift+F5', 6], ['Empty', undefined, 0]]);
  const s = set.actions[0].steps;
  assert.deepEqual(s[0].menu?.path, ['Layer', 'Flatten Image']);
  assert.deepEqual(s[1].menu?.path, ['Filter', 'Blur', 'Gaussian Blur…']);
  assert.deepEqual(s[2].menu?.path, ['Select', 'All']);
  assert.deepEqual(s[3].stop, { message: 'Check it', allowContinue: true });
  assert.deepEqual([s[4].label, s[4].enabled, s[4].menu, s[4].calls], ['Fancy Thing', false, undefined, []]);
  assert.deepEqual([s[5].menu?.path, s[5].enabled], [['Image', 'Image Rotation', '90° Counter Clockwise'], false]);
});

test('a damaged or foreign file is refused', () => {
  assert.throws(() => readAtn(new W().i32(12).bytes(), uid), /version 16/);
  const ok = atn('S', [{ name: 'A', items: [{ event: 'FltI', name: 'Flatten Image' }] }]);
  assert.throws(() => readAtn(ok.subarray(0, ok.length - 3), uid), /ends too early/);
});

test('every mapped event opens a menu item that exists', () => {
  const tree = JSON.parse(readFileSync(new URL('./app/menuTree.en.json', import.meta.url), 'utf8')) as { menus: Record<string, unknown[]> };
  const has = (path: string[]) => {
    let items: unknown[] | undefined = tree.menus[path[0]];
    for (const id of path.slice(1)) {
      const it = items?.find(i => Array.isArray(i) && i[0] === id) as unknown[] | undefined;
      if (!it) return false;
      items = it.find(x => Array.isArray(x) && x.some(Array.isArray)) as unknown[] | undefined;
    }
    return true;
  };
  for (const path of [...Object.values(ATN_MENU), ['Select', 'All'], ['Select', 'Deselect'], ['Image', 'Image Rotation', '180°'], ['Image', 'Image Rotation', '90° Clockwise'], ['Image', 'Image Rotation', 'Flip Canvas Horizontal'], ['Image', 'Image Rotation', 'Flip Canvas Vertical']]) assert.ok(has(path), path.join(' > '));
});
