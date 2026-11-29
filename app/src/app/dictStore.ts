// Hunspell dictionaries loaded in Preferences > Dictionaries or downloaded on demand, kept per browser in
// IndexedDB (already decoded to text); the user dictionary (Check Spelling's Add) lives in localStorage.
import { t } from '@lingui/core/macro';
import '../i18n/index.ts'; // activates English before `t` runs outside the app (node tests)
import { affEncoding, decodeDictionary, Speller } from './spell.ts';

export interface StoredDictionary { name: string; aff: string; dic: string }
export interface DictionaryStore { all(): Promise<StoredDictionary[]>; put(d: StoredDictionary): Promise<void>; remove(name: string): Promise<void> }

// Null without IndexedDB or when storage is blocked.
export function openDictionaryStore(): Promise<DictionaryStore | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(res => {
    const open = indexedDB.open('photobaer-dictionaries', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('loaded', { keyPath: 'name' });
    open.onerror = () => res(null);
    open.onsuccess = () => {
      const db = open.result;
      const run = <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>) => new Promise<T>((ok, no) => {
        const tx = db.transaction('loaded', mode);
        const r = f(tx.objectStore('loaded'));
        tx.oncomplete = () => ok(r.result);
        tx.onerror = tx.onabort = () => no(tx.error);
      });
      res({
        all: () => run('readonly', s => s.getAll() as IDBRequest<StoredDictionary[]>),
        put: async d => { await run('readwrite', s => s.put(d)); },
        remove: async name => { await run('readwrite', s => s.delete(name)); },
      });
    };
  });
}

// A dictionary from a picked .aff and .dic pair, named after the .dic file (en_US.dic: en_US); null without both.
export async function readDictionaryFiles(files: { name: string; arrayBuffer(): Promise<ArrayBuffer> }[]): Promise<StoredDictionary | null> {
  const aff = files.find(f => /\.aff$/i.test(f.name)), dic = files.find(f => /\.dic$/i.test(f.name));
  if (!aff || !dic) return null;
  const affBytes = new Uint8Array(await aff.arrayBuffer());
  const enc = affEncoding(affBytes);
  return { name: dic.name.replace(/\.dic$/i, ''), aff: decodeDictionary(affBytes, enc), dic: decodeDictionary(new Uint8Array(await dic.arrayBuffer()), enc) };
}

// Dictionaries downloaded on demand from the dictionary-<code> npm packages of wooorm/dictionaries (index.aff and
// index.dic) via jsDelivr, at an exact version each. `license` is the package's SPDX expression.
const CDN = 'https://cdn.jsdelivr.net/npm';
export const DICTIONARIES: Record<string, { version: string; license: string }> = {
  'en': { version: '4.0.0', license: 'MIT AND BSD' },
  'en-GB': { version: '3.0.0', license: 'MIT AND BSD' },
  'de': { version: '3.0.0', license: 'GPL-2.0 OR GPL-3.0' },
  'fr': { version: '3.0.0', license: 'MPL-2.0' },
  'es': { version: '4.0.0', license: 'GPL-3.0 OR LGPL-3.0 OR MPL-1.1' },
  'it': { version: '2.0.0', license: 'GPL-3.0' },
  'pt': { version: '4.0.0', license: 'LGPL-3.0 OR MPL-2.0' },
  'ru': { version: '3.0.0', license: 'BSD-3-Clause' },
  'pl': { version: '2.0.0', license: 'GPL-3.0 OR LGPL-3.0 OR MPL-2.0' },
  'tr': { version: '2.0.0', license: 'MIT' },
  'ko': { version: '2.0.0', license: 'GPL-2.0 OR LGPL-2.1 OR MPL-1.1' },
};

// npm package names are lower case (dictionary-en-gb).
export const dictionaryUrl = (code: string, file: 'aff' | 'dic') => `${CDN}/dictionary-${code.toLowerCase()}@${DICTIONARIES[code].version}/index.${file}`;
export const dictionaryPackageUrl = (code: string) => `https://www.npmjs.com/package/dictionary-${code.toLowerCase()}/v/${DICTIONARIES[code].version}`;

// The dictionary for a UI locale: the same tag, else its language, else English.
export function defaultDictionary(locale: string): string {
  const keys = Object.keys(DICTIONARIES);
  return keys.find(k => k.toLowerCase() === locale.toLowerCase()) ?? keys.find(k => k === locale.split('-')[0]) ?? 'en';
}

// The dictionary `code`, from `store` when downloaded before, else fetched, decoded and stored under its code.
export async function downloadDictionary(code: string, store: DictionaryStore, fetcher: typeof fetch = fetch): Promise<StoredDictionary> {
  if (!(code in DICTIONARIES)) throw new Error(`Unknown dictionary ${code}`);
  const have = (await store.all()).find(d => d.name === code);
  if (have) return have;
  const get = async (file: 'aff' | 'dic') => {
    const r = await fetcher(dictionaryUrl(code, file), { credentials: 'omit' });
    const status = r.status;
    if (!r.ok) throw new Error(t`The dictionary download failed (HTTP ${status}).`);
    return new Uint8Array(await r.arrayBuffer());
  };
  const [aff, dic] = await Promise.all([get('aff'), get('dic')]);
  const enc = affEncoding(aff);
  const d = { name: code, aff: decodeDictionary(aff, enc), dic: decodeDictionary(dic, enc) };
  await store.put(d);
  return d;
}

const USER = 'photobaer.userDictionary';

export function userWords(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(USER) ?? '[]');
    return Array.isArray(v) ? v.filter((w): w is string => typeof w === 'string') : [];
  } catch { return []; }
}

export function saveUserWords(words: string[]) {
  try { localStorage.setItem(USER, JSON.stringify([...new Set(words)].sort())); } catch { /* not stored this time */ }
}

// Parsed spellers by dictionary name, built once per session (parsing a large .dic takes a moment).
const spellers = new Map<string, Speller>();
export function spellerFor(d: StoredDictionary): Speller {
  let s = spellers.get(d.name);
  if (!s) {
    s = new Speller(d.aff, d.dic);
    for (const w of userWords()) s.add(w);
    spellers.set(d.name, s);
  }
  return s;
}
export function forgetSpeller(name: string) { spellers.delete(name); }
