// Hunspell dictionaries loaded in Preferences > Dictionaries, kept per browser in IndexedDB (already decoded
// to text); the user dictionary (Check Spelling's Add) lives in localStorage.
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
