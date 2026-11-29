// A synchronous stand-in for the page side of a script (tests only): a tiny layer model answering the ops the
// script DOM sends, the editor's active layer, colors, actions and history, a folder of text files, and a log of
// every request.
import type { ScriptHost } from './scriptDom.ts';
import type { ActionSet } from '../actions.ts';
import { findAction } from './scripting.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Node { id: number; name: string; kind: string; visible: boolean; opacity: number; fill: number; blend: string; clipping: boolean; background?: boolean; children?: Node[]; text?: any; locks: { transparency: boolean; pixels: boolean; position: boolean } }
type Rgb = [number, number, number];
interface FakeDoc {
  name: string; key: string; width: number; height: number; resolution: number; layers: Node[]; selection: { bounds: number[] } | null; dirty: boolean;
  channels: { id: number; name: string; spot: null }[]; paths: { id: number; name: string; work: boolean; path: any }[];
}

export interface FakeHost extends ScriptHost {
  calls: unknown[][]; alerts: string[]; saved: unknown[][]; log: unknown[][];
  doc: FakeDoc | null;
  bounds: Map<number, number[]>;
  answers: Record<string, unknown>;
  // The editor's active layer (null: none) and colors; the Actions panel; the files a script wrote or may pick.
  selected: number | null; colors: { fg: Rgb; bg: Rgb }; actionSets: ActionSet[]; files: Record<string, string>;
  // History: the document after each step; labels[i] made states[i + 1].
  states: FakeDoc[]; labels: string[]; current: number;
}

// Read-only ops: no history step.
const READS = new Set(['layersBounds', 'typeLayout']);

export function fakeHost(withDoc = true): FakeHost {
  let next = 3;
  const layer = (id: number, name: string, extra: Partial<Node> = {}): Node =>
    ({ id, name, kind: 'pixel', visible: true, opacity: 1, fill: 1, blend: 'normal', clipping: false, locks: { transparency: false, pixels: false, position: false }, ...extra });
  const tokens = (name: string) => `f:${name}`;
  const h: FakeHost = {
    calls: [], alerts: [], saved: [], log: [], bounds: new Map(), answers: {},
    selected: null, colors: { fg: [0, 0, 0], bg: [255, 255, 255] }, actionSets: [], files: {},
    states: [], labels: [], current: 0,
    doc: withDoc ? {
      name: 'a.psd', key: 'k1', width: 100, height: 80, resolution: 72, dirty: false, selection: null,
      layers: [layer(1, 'Background', { background: true }), layer(2, 'Layer 1')], channels: [], paths: [],
    } : null,
    request(kind, op, args = []) {
      h.log.push([kind, op ?? null, ...args]);
      if (kind in h.answers) return h.answers[kind];
      const d = h.doc;
      if (d && !h.states.length) h.states = [structuredClone(d)];
      const info = () => d && structuredClone({
        ...d, docId: 1, version: 1, depth: 8, gray: false, mode: null, profile: { name: 'sRGB IEC61966-2.1', builtin: true },
        docs: [{ key: d.key, name: d.name, active: true, dirty: d.dirty }], history: { labels: h.labels, current: h.current },
      });
      switch (kind) {
        case 'document': return info();
        case 'alert': h.alerts.push(String(args[0])); return null;
        case 'confirm': return true;
        case 'prompt': return 'typed';
        case 'save': case 'download': h.saved.push([kind, ...args]); return null;
        case 'activeLayer': return h.selected;
        case 'setActiveLayer': h.selected = Number(args[0]); return null;
        case 'colors': return structuredClone(h.colors);
        case 'setColors': h.colors = { fg: (args[0] as Rgb) ?? h.colors.fg, bg: (args[1] as Rgb) ?? h.colors.bg }; return null;
        case 'actionTree': return h.actionSets.map(s => ({ name: s.name, actions: s.actions.map(a => a.name) }));
        // Plays each step's recorded calls on the fake document.
        case 'doAction': {
          const hit = findAction(h.actionSets, String(args[0]), String(args[1]));
          for (const s of hit.action.steps) for (const c of s.calls) h.request('call', c.op, c.args);
          return info();
        }
        case 'historyGoto': {
          const n = Number(args[0]);
          if (!d || !Number.isInteger(n) || n < 0 || n >= h.states.length) throw new Error('There is no such history state.');
          h.calls.push(['historyGoto', n]);
          Object.assign(d, structuredClone(h.states[n]));
          h.current = n;
          return info();
        }
        case 'saveDialog': { const name = String(args[1] || 'picked.txt'); return { token: tokens(name), name }; }
        case 'folderDialog': return { token: 'dir', name: 'out' };
        case 'listFolder': return Object.keys(h.files).map(name => ({ token: tokens(name), name, folder: false }));
        case 'readFile': case 'readBytes': {
          const name = String(args[0]).replace(/^f:/, '');
          if (!(name in h.files)) throw new Error('That file was not picked.');
          return kind === 'readBytes' ? new TextEncoder().encode(h.files[name]) : h.files[name];
        }
        case 'writeFile': {
          const name = args[0] ? String(args[0]).replace(/^f:/, '') : String(args[2]);
          h.files[name] = new TextDecoder().decode(args[3] as Uint8Array);
          return { token: tokens(name), name };
        }
        case 'saveTo': if (!String(args[0]).startsWith('f:') && args[1] !== 'dir') return null; h.saved.push(['saveTo', ...args]); return info();
        case 'newDoc':
          h.doc = { name: String(args[3] || 'Untitled'), key: 'k2', width: Number(args[0]), height: Number(args[1]), resolution: Number(args[2]), dirty: false, selection: null, layers: [layer(next++, 'Background', { background: true })], channels: [], paths: [] };
          h.states = [];
          return h.request('document');
        default: break;
      }
      if (kind !== 'call') throw new Error(`unexpected request ${kind}`);
      if (!d) throw new Error('Open a document first.');
      h.calls.push([op, ...args]);
      const find = (id: number, list = d.layers, parent = 0): { list: Node[]; index: number; parent: number } | null => {
        for (let i = 0; i < list.length; i++) {
          if (list[i].id === id) return { list, index: i, parent };
          const r = list[i].children && find(id, list[i].children, list[i].id);
          if (r) return r;
        }
        return null;
      };
      const at = (id: unknown) => { const r = find(Number(id)); if (!r) throw new Error(`no layer ${String(id)}`); return r; };
      let created: number | undefined, extra: object | null = null;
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
        case 'typeSet': { const r = at(args[0]); r.list[r.index].text = structuredClone(args[1]); break; }
        // A type session: the new layer exists at once; typeCommit ends it.
        case 'typeBegin': {
          const o = args[0] as { above: number; text: unknown }, r = at(o.above); created = next++;
          r.list.splice(r.index + 1, 0, layer(created, 'Type Layer', { kind: 'text', text: structuredClone(o.text) }));
          extra = { id: created, layout: '' };
          break;
        }
        case 'newChannel': created = next++; d.channels.push({ id: created, name: `Alpha ${d.channels.length + 1}`, spot: null }); break;
        case 'deleteChannel': d.channels = d.channels.filter(c => c.id !== Number(args[0])); break;
        case 'renameChannel': d.channels.find(c => c.id === Number(args[0]))!.name = String(args[1]); break;
        case 'newPath': created = next++; d.paths.push({ id: created, name: `Path ${d.paths.length + 1}`, work: false, path: { fill_rule: 'nonzero', subpaths: [] } }); break;
        case 'setPath': d.paths.find(p => p.id === Number(args[1]))!.path = structuredClone(args[2]); break;
        case 'renamePath': { const p = d.paths.find(x => x.id === Number(args[0]))!; p.name = String(args[1]); p.work = false; break; }
        case 'deletePath': d.paths = d.paths.filter(p => p.id !== Number(args[0])); break;
        default: break;
      }
      if (!READS.has(String(op))) {
        d.dirty = true;
        h.states = [...h.states.slice(0, h.current + 1), structuredClone(d)];
        h.labels = [...h.labels.slice(0, h.current), String(op)];
        h.current++;
      }
      const out = info()!;
      if (extra) return { ...extra, doc: out };
      return created === undefined ? out : { ...out, created };
    },
  };
  return h;
}
