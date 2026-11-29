// Lens Correction profiles the user imports as lensfun XML or downloads on demand (no database ships with the
// app), kept in IndexedDB, matched on the document's camera data and interpolated at its focal length.
import { t } from '@lingui/core/macro';
import '../i18n/index.ts'; // activates English before `t` runs outside the app (node tests)

export interface Distortion { focal: number; model: 'ptlens' | 'poly3' | 'poly5'; k: [number, number, number] }
export interface Tca { focal: number; v: [number, number, number, number, number, number] }
export interface Vignetting { focal: number; aperture: number; distance: number; k: [number, number, number] }
export interface Lens { maker: string; model: string; mounts: string[]; crop: number; distortion: Distortion[]; tca: Tca[]; vignetting: Vignetting[] }
export interface Camera { maker: string; model: string; mount: string; crop: number }
export interface LensLibrary { lenses: Lens[]; cameras: Camera[] }
export interface ProfileParam {
  name: string; model: 'none' | Distortion['model']; k: number[]; tca: number[]; vig: number[];
  geometric: boolean; chromatic: boolean; vignette: boolean;
}

interface Node { name: string; attrs: Record<string, string>; kids: Node[]; text: string }

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e] ?? m);

// A small XML reader for the lensfun format: elements, attributes and text; comments, the prolog and
// doctype skipped. Throws on unbalanced tags.
function parseXml(xml: string): Node {
  const root: Node = { name: '#root', attrs: {}, kids: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|</g;
  for (let m; (m = re.exec(xml));) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += decode(m[6]);
    else if (m[3]) {
      if (m[2]) {
        if (stack.length < 2 || top.name !== m[3]) throw new Error('unbalanced tags');
        stack.pop();
        continue;
      }
      const attrs: Record<string, string> = {};
      for (const a of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decode(a[2] ?? a[3]);
      const node: Node = { name: m[3], attrs, kids: [], text: '' };
      top.kids.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[0] === '<') throw new Error('stray <');
  }
  if (stack.length !== 1) throw new Error('unclosed tags');
  return root;
}

const kid = (n: Node, name: string) => n.kids.filter(k => k.name === name);
// The untranslated value of a field (lensfun adds lang="xx" variants).
const field = (n: Node, name: string) => (kid(n, name).find(k => !k.attrs.lang) ?? kid(n, name)[0])?.text.trim() ?? '';
const num = (s: string | undefined, d = 0) => { const v = Number(s); return s !== undefined && s.trim() !== '' && Number.isFinite(v) ? v : d; };

/** The lenses and cameras of a lensfun XML file. Throws when the file is no lensfun database. */
export function parseLensfun(xml: string): LensLibrary {
  const db = parseXml(xml).kids.find(k => k.name === 'lensdatabase');
  if (!db) throw new Error('no lensdatabase element');
  const lenses = kid(db, 'lens').map((l): Lens => {
    const cal = kid(l, 'calibration').flatMap(c => c.kids);
    const at = (c: Node, k: string, d = 0) => num(c.attrs[k], d);
    return {
      maker: field(l, 'maker'), model: field(l, 'model'), mounts: kid(l, 'mount').map(m => m.text.trim()), crop: num(field(l, 'cropfactor'), 1),
      distortion: cal.filter(c => c.name === 'distortion' && ['ptlens', 'poly3', 'poly5'].includes(c.attrs.model)).map(c => ({
        focal: at(c, 'focal'), model: c.attrs.model as Distortion['model'],
        k: c.attrs.model === 'ptlens' ? [at(c, 'a'), at(c, 'b'), at(c, 'c')] : [at(c, 'k1'), at(c, 'k2'), 0],
      })),
      tca: cal.filter(c => c.name === 'tca' && (c.attrs.model === 'linear' || c.attrs.model === 'poly3')).map(c => ({
        focal: at(c, 'focal'),
        v: c.attrs.model === 'linear' ? [at(c, 'kr', 1), 0, 0, at(c, 'kb', 1), 0, 0] : [at(c, 'vr', 1), at(c, 'cr'), at(c, 'br'), at(c, 'vb', 1), at(c, 'cb'), at(c, 'bb')],
      })),
      vignetting: cal.filter(c => c.name === 'vignetting' && c.attrs.model === 'pa').map(c => ({
        focal: at(c, 'focal'), aperture: at(c, 'aperture'), distance: at(c, 'distance', 1000), k: [at(c, 'k1'), at(c, 'k2'), at(c, 'k3')],
      })),
    };
  }).filter(l => l.model);
  const cameras = kid(db, 'camera').map(c => ({ maker: field(c, 'maker'), model: field(c, 'model'), mount: field(c, 'mount'), crop: num(field(c, 'cropfactor'), 1) })).filter(c => c.model);
  return { lenses, cameras };
}

const words = (s: string) => s.toLowerCase().replace(/([a-z])(\d)/g, '$1 $2').replace(/(\d)([a-z])/g, '$1 $2').replace(/[^a-z0-9.]+/g, ' ').trim().split(' ').filter(Boolean);

// The share of `want`'s words found in `have`.
function overlap(want: string, have: string) {
  const w = words(want), h = new Set(words(have));
  return w.length ? w.filter(x => h.has(x)).length / w.length : 0;
}

// EXIF rationals ("180/10") and plain numbers.
export function exifNumber(v: string | undefined): number | null {
  if (!v) return null;
  const [n, d] = v.trim().split(/\s+/)[0].split('/').map(Number);
  const x = d === undefined ? n : d ? n / d : NaN;
  return Number.isFinite(x) && x > 0 ? x : null;
}

/** Lenses of `lib` for the camera data, best first: by LensModel, else the fixed lens of the matched camera. */
export function matchLenses(lib: LensLibrary, cam: Record<string, string>): Lens[] {
  const lensModel = cam.LensModel ?? '', make = cam.Make ?? '', model = cam.Model ?? '';
  const camera = lib.cameras.map(c => ({ c, s: overlap(c.model, model) + (overlap(c.maker, make) > 0 ? 0.1 : 0) })).filter(x => x.s >= 1).sort((a, b) => b.s - a.s)[0]?.c;
  const scored = lib.lenses.map(l => {
    let s = 0;
    if (lensModel) {
      const exact = words(l.model).join(' ') === words(lensModel).join(' ');
      s = exact ? 2 : Math.min(overlap(l.model, lensModel), overlap(lensModel, `${l.maker} ${l.model}`));
    } else if (camera && l.mounts.some(m => m.toLowerCase() === camera.mount.toLowerCase())) s = 1;
    if (s && camera && l.mounts.some(m => m.toLowerCase() === camera.mount.toLowerCase())) s += 0.05;
    return { l, s };
  });
  return scored.filter(x => x.s >= 0.75).sort((a, b) => b.s - a.s).map(x => x.l);
}

// Linear interpolation of `get` between the entries just below and above `focal` (clamped at the ends).
function between<T extends { focal: number }>(list: T[], focal: number, get: (t: T) => number[]): number[] | null {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a.focal - b.focal);
  const hi = s.findIndex(e => e.focal >= focal);
  if (hi <= 0) return get(s[hi === 0 ? 0 : s.length - 1]);
  const a = s[hi - 1], b = s[hi], t = (focal - a.focal) / (b.focal - a.focal || 1);
  return get(a).map((v, i) => v + (get(b)[i] - v) * t);
}

/** The profile param for `lens` at the focal length and aperture of the shot. */
export function profileAt(lens: Lens, focal: number | null, aperture: number | null, on = { geometric: true, chromatic: true, vignette: true }): ProfileParam {
  const f = focal ?? lens.distortion[0]?.focal ?? lens.tca[0]?.focal ?? lens.vignetting[0]?.focal ?? 0;
  // Distortion entries of the model calibrated nearest to the focal length.
  const near = [...lens.distortion].sort((a, b) => Math.abs(a.focal - f) - Math.abs(b.focal - f))[0];
  const dist = near ? between(lens.distortion.filter(d => d.model === near.model), f, d => d.k) : null;
  // Vignetting at the calibrated aperture nearest the shot's (log scale), farthest distance per focal length.
  const ap = aperture ?? 8;
  const apNear = [...lens.vignetting].sort((a, b) => Math.abs(Math.log(a.aperture / ap)) - Math.abs(Math.log(b.aperture / ap)))[0]?.aperture;
  const vigs = lens.vignetting.filter(v => v.aperture === apNear).sort((a, b) => b.distance - a.distance).filter((v, i, all) => all.findIndex(o => o.focal === v.focal) === i);
  const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
  return {
    name: `${lens.model}`.slice(0, 256), model: near?.model ?? 'none', k: (dist ?? [0, 0, 0]).map(r6),
    tca: (between(lens.tca, f, t => t.v) ?? [1, 0, 0, 1, 0, 0]).map(r6), vig: (between(vigs, f, v => v.k) ?? [0, 0, 0]).map(r6), ...on,
  };
}

export const NO_PROFILE: ProfileParam = { name: '', model: 'none', k: [0, 0, 0], tca: [1, 0, 0, 1, 0, 0], vig: [0, 0, 0], geometric: true, chromatic: true, vignette: true };

// Imported libraries per file name, in IndexedDB; null without it (imports then last for the session).
export interface LensStore { all(): Promise<{ name: string; lib: LensLibrary }[]>; put(name: string, lib: LensLibrary): Promise<void> }
export function openLensStore(): Promise<LensStore | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(res => {
    const open = indexedDB.open('photobaer-lens-profiles', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('files', { keyPath: 'name' });
    open.onerror = () => res(null);
    open.onsuccess = () => {
      const db = open.result;
      const run = <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>) => new Promise<T>((ok, no) => {
        const tx = db.transaction('files', mode);
        const r = f(tx.objectStore('files'));
        tx.oncomplete = () => ok(r.result);
        tx.onerror = tx.onabort = () => no(tx.error);
      });
      res({ all: () => run('readonly', s => s.getAll() as IDBRequest<{ name: string; lib: LensLibrary }[]>), put: async (name, lib) => { await run('readwrite', s => s.put({ name, lib })); } });
    };
  });
}

// The lensfun database (CC-BY-SA 3.0) downloaded on demand from jsDelivr at a pinned tag: data/db/*.xml.
export const LENSFUN = {
  tag: 'v0.3.4',
  license: 'CC-BY-SA 3.0',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/',
  files: [
    '6x6.xml', 'actioncams.xml', 'compact-canon.xml', 'compact-casio.xml', 'compact-fujifilm.xml',
    'compact-kodak.xml', 'compact-konica-minolta.xml', 'compact-leica.xml', 'compact-nikon.xml',
    'compact-olympus.xml', 'compact-panasonic.xml', 'compact-pentax.xml', 'compact-ricoh.xml', 'compact-samsung.xml',
    'compact-sigma.xml', 'compact-sony.xml', 'contax.xml', 'generic.xml', 'mil-canon.xml', 'mil-fujifilm.xml',
    'mil-leica.xml', 'mil-nikon.xml', 'mil-olympus.xml', 'mil-panasonic.xml', 'mil-pentax.xml', 'mil-samsung.xml',
    'mil-samyang.xml', 'mil-sigma.xml', 'mil-sony.xml', 'mil-tamron.xml', 'mil-tokina.xml', 'mil-zeiss.xml',
    'misc.xml', 'om-system.xml', 'rf-leica.xml', 'slr-canon.xml', 'slr-hasselblad.xml', 'slr-konica-minolta.xml',
    'slr-leica.xml', 'slr-nikon.xml', 'slr-olympus.xml', 'slr-panasonic.xml', 'slr-pentax.xml', 'slr-ricoh.xml',
    'slr-samsung.xml', 'slr-samyang.xml', 'slr-schneider.xml', 'slr-sigma.xml', 'slr-soligor.xml', 'slr-sony.xml',
    'slr-tamron.xml', 'slr-tokina.xml', 'slr-ussr.xml', 'slr-vivitar.xml', 'slr-zeiss.xml',
  ],
} as const;

export const lensfunUrl = (file: string) => `https://cdn.jsdelivr.net/gh/lensfun/lensfun@${LENSFUN.tag}/data/db/${file}`;

const lensfunName = (file: string) => `lensfun-${LENSFUN.tag}/${file}`;

// Fetches the database files not yet in `store`, parses and stores each (the store is the cache), and returns every
// file's library. A file missing at the tag (404) is skipped; any other failure aborts. Without a store the result
// lasts for the session.
export async function downloadLensfun(store: LensStore | null, fetcher: typeof fetch = fetch, progress?: (done: number, total: number) => void): Promise<{ name: string; lib: LensLibrary }[]> {
  const total = LENSFUN.files.length;
  const have = new Map((store ? await store.all() : []).map(x => [x.name, x.lib]));
  const out: { name: string; lib: LensLibrary }[] = [];
  let done = 0;
  const one = async (file: string) => {
    const name = lensfunName(file);
    let lib = have.get(name);
    if (!lib) {
      const r = await fetcher(lensfunUrl(file), { credentials: 'omit' });
      const status = r.status;
      if (status === 404) { progress?.(++done, total); return; }
      if (!r.ok) throw new Error(t`The lens profile download failed (HTTP ${status}).`);
      lib = parseLensfun(await r.text());
      if (store) await store.put(name, lib);
    }
    out.push({ name, lib });
    progress?.(++done, total);
  };
  const queue = [...LENSFUN.files];
  await Promise.all(Array.from({ length: 4 }, async () => { for (let f; (f = queue.shift());) await one(f); }));
  if (!out.length) throw new Error(t`The lens profile download returned no files.`);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
