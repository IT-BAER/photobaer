// A synchronous stand-in for the page side of a script (tests only): a tiny layer model answering the ops the
// script DOM sends, and a log of every request.
import type { ScriptHost } from './scriptDom.ts';

interface Node { id: number; name: string; kind: string; visible: boolean; opacity: number; fill: number; blend: string; clipping: boolean; background?: boolean; children?: Node[]; locks: { transparency: boolean; pixels: boolean; position: boolean } }

export interface FakeHost extends ScriptHost {
  calls: unknown[][]; alerts: string[]; saved: unknown[][]; log: unknown[][];
  doc: { name: string; key: string; width: number; height: number; resolution: number; layers: Node[]; selection: { bounds: number[] } | null; dirty: boolean } | null;
  bounds: Map<number, number[]>;
  answers: Record<string, unknown>;
}

export function fakeHost(withDoc = true): FakeHost {
  let next = 3;
  const layer = (id: number, name: string, extra: Partial<Node> = {}): Node =>
    ({ id, name, kind: 'pixel', visible: true, opacity: 1, fill: 1, blend: 'normal', clipping: false, locks: { transparency: false, pixels: false, position: false }, ...extra });
  const h: FakeHost = {
    calls: [], alerts: [], saved: [], log: [], bounds: new Map(), answers: {},
    doc: withDoc ? { name: 'a.psd', key: 'k1', width: 100, height: 80, resolution: 72, dirty: false, selection: null, layers: [layer(1, 'Background', { background: true }), layer(2, 'Layer 1')] } : null,
    request(kind, op, args = []) {
      h.log.push([kind, op ?? null, ...args]);
      if (kind in h.answers) return h.answers[kind];
      const d = h.doc;
      const info = () => d && structuredClone({ ...d, docId: 1, version: 1, depth: 8, gray: false, mode: null, profile: { name: 'sRGB IEC61966-2.1', builtin: true }, docs: [{ key: d.key, name: d.name, active: true, dirty: d.dirty }] });
      if (kind === 'document') return info();
      if (kind === 'alert') { h.alerts.push(String(args[0])); return null; }
      if (kind === 'confirm') return true;
      if (kind === 'prompt') return 'typed';
      if (kind === 'save' || kind === 'download') { h.saved.push([kind, ...args]); return null; }
      if (kind === 'newDoc') {
        h.doc = { name: String(args[3] || 'Untitled'), key: 'k2', width: Number(args[0]), height: Number(args[1]), resolution: Number(args[2]), dirty: false, selection: null, layers: [layer(next++, 'Background', { background: true })] };
        return h.request('document');
      }
      if (kind !== 'call') throw new Error(`unexpected request ${kind}`);
      if (!d) throw new Error('Open a document first.');
      h.calls.push([op, ...args]);
      d.dirty = true;
      const find = (id: number, list = d.layers, parent = 0): { list: Node[]; index: number; parent: number } | null => {
        for (let i = 0; i < list.length; i++) {
          if (list[i].id === id) return { list, index: i, parent };
          const r = list[i].children && find(id, list[i].children, list[i].id);
          if (r) return r;
        }
        return null;
      };
      const at = (id: unknown) => { const r = find(Number(id)); if (!r) throw new Error(`no layer ${String(id)}`); return r; };
      let created: number | undefined;
      switch (op) {
        case 'addLayer': case 'addGroup': {
          const r = at(args[0]); created = next++;
          r.list.splice(r.index + 1, 0, layer(created, String(args[1] ?? (op === 'addGroup' ? `Group ${created}` : `Layer ${created}`)), op === 'addGroup' ? { kind: 'group', children: [], blend: 'pass through' } : {}));
          break;
        }
        case 'deleteNode': { const r = at(args[0]); r.list.splice(r.index, 1); break; }
        case 'duplicateNode': { const r = at(args[0]); created = next++; r.list.splice(r.index + 1, 0, { ...structuredClone(r.list[r.index]), id: created, name: `${r.list[r.index].name} copy` }); break; }
        case 'setProps': { const r = at(args[0]); Object.assign(r.list[r.index], args[1]); break; }
        case 'setVisibility': for (const id of args[0] as number[]) { const r = at(id); r.list[r.index].visible = Boolean(args[1]); } break;
        case 'moveNode': {
          const r = at(args[0]); const [n] = r.list.splice(r.index, 1);
          const parent = Number(args[1]), dest = parent ? at(parent).list[at(parent).index].children! : d.layers;
          dest.splice(Number(args[2]), 0, n);
          break;
        }
        case 'layersBounds': return h.bounds.get((args[0] as number[])[0]) ?? [10, 10, 20, 20];
        case 'transformAgain': {
          const b = h.bounds.get(Number(args[0])) ?? [10, 10, 20, 20], n = args[1] as number[];
          // Translation part of the normalized matrix, back in px (only translations keep w and h).
          h.bounds.set(Number(args[0]), [b[0] + n[2] * b[2], b[1] + n[5] * b[3], b[2], b[3]]);
          break;
        }
        case 'imageSize': d.width = Number(args[0]); d.height = Number(args[1]); if (args[4] != null) d.resolution = Number(args[4]); break;
        case 'canvasSize': d.width = Number(args[0]); d.height = Number(args[1]); break;
        case 'selectCommand': d.selection = args[0] === 'deselect' ? null : args[0] === 'all' ? { bounds: [0, 0, d.width, d.height] } : d.selection; break;
        case 'select': { const s = args[0] as { x: number; y: number; w: number; h: number }; d.selection = { bounds: [s.x, s.y, s.w, s.h] }; break; }
        case 'mergeNodes': if (args[1] === 'flatten') d.layers = [layer(next++, 'Background', { background: true })]; break;
        default: break;
      }
      const out = info()!;
      return created === undefined ? out : { ...out, created };
    },
  };
  return h;
}
