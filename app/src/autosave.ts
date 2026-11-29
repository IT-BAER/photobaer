import { tileIds } from './project.ts';
import type { Animation } from './app/timeline.ts';
import type { VideoTimeline } from './app/videoTimeline.ts';
import { audioMeta, parseAudioMeta, withBytes, type AudioMeta, type StoredAudio } from './app/timelinePersist.ts';

// OPFS layout: autosave/session-0.json, session-1.json (alternating, highest valid seq wins), each listing every open
// document in tab order, and autosave/docs/<key>/<tileId>. Tile files are immutable (copy-on-write ids), so only new tiles are written.
// `anim`/`video`: the Window > Timeline frame animation or video timeline, unchecked JSON on load. `audio`: the audio
// track, each clip's bytes in docs/<key>/a<sha-256> (content-addressed, so written once).
interface SessionDoc { key: string; name: string; manifest: string; dirty: boolean; anim?: Animation; video?: VideoTimeline; audio?: AudioMeta }
interface Session { seq: number; active: string; docs: SessionDoc[] }
interface SyncHandle { truncate(n: number): void; write(d: Uint8Array, o: { at: number }): number; flush(): void; close(): void }

export async function writeFile(dir: FileSystemDirectoryHandle, name: string, data: Uint8Array) {
  const fh = await dir.getFileHandle(name, { create: true });
  const h = await (fh as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
  try {
    h.truncate(0);
    h.write(data, { at: 0 });
    h.flush();
  } finally {
    h.close();
  }
}

async function keys(dir: FileSystemDirectoryHandle) {
  const out: string[] = [];
  for await (const k of dir.keys()) out.push(k);
  return out;
}

// Also reads the single-document format of older builds ({ seq, key, name, manifest }) as one clean tab.
async function readSession(dir: FileSystemDirectoryHandle, name: string): Promise<Session | null> {
  try {
    const s = JSON.parse(await (await (await dir.getFileHandle(name)).getFile()).text());
    if (typeof s?.seq !== 'number') return null;
    if (typeof s.key === 'string' && typeof s.manifest === 'string') return { seq: s.seq, active: s.key, docs: [{ key: s.key, name: String(s.name), manifest: s.manifest, dirty: false }] };
    const ok = typeof s.active === 'string' && Array.isArray(s.docs) && s.docs.every((d: SessionDoc) => typeof d?.key === 'string' && typeof d.manifest === 'string');
    return ok ? s as Session : null;
  } catch {
    return null;
  }
}

const SESSIONS = ['session-0.json', 'session-1.json'];

export interface DocSave extends Omit<SessionDoc, 'audio'> { tile(id: number): Uint8Array; audio?: StoredAudio | null }
/** `sound()`: the audio track with its bytes (null without one); clips whose file is missing are named in `lost`. */
export interface RestoredDoc extends SessionDoc { tile(id: number): Promise<Uint8Array>; sound(): Promise<{ audio: StoredAudio | null; lost: string[] }> }

const hashes = new WeakMap<Uint8Array, string>();
async function blobName(b: Uint8Array) {
  let h = hashes.get(b);
  if (!h) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>));
    hashes.set(b, h = `a${[...d].map(x => x.toString(16).padStart(2, '0')).join('')}`);
  }
  return h;
}
const soundList = (a: AudioMeta | undefined) => a?.clips.map(c => String(c.ref)).join(',') ?? '';
// The files a listed document needs: its tiles and its audio clips.
const needed = (d: SessionDoc) => new Set<string>([...[...tileIds(d.manifest)].map(String), ...(d.audio?.clips.map(c => String(c.ref)) ?? [])]);
// `skipped`: names of documents whose tiles are incomplete.
export interface Restored { active: string; docs: RestoredDoc[]; skipped: string[] }

export class Autosave {
  #root: FileSystemDirectoryHandle;
  #docs: FileSystemDirectoryHandle;
  #seq = 0;
  // Per document key: tile ids on disk, and the manifest of the last committed session.
  #written = new Map<string, Set<number>>();
  #committed = new Map<string, string>();
  // Per document key: audio files on disk, and the audio file list of the last committed session.
  #sounds = new Map<string, Set<string>>();
  #committedSound = new Map<string, string>();
  // Listed documents that did not restore: every later session lists them again and keeps their folders, so a
  // later reload can retry; only clear() drops them.
  #lost: SessionDoc[] = [];

  private constructor(root: FileSystemDirectoryHandle, docs: FileSystemDirectoryHandle) {
    this.#root = root;
    this.#docs = docs;
  }

  // Null when OPFS is missing or another tab owns the autosave (Web Lock held for the worker's lifetime).
  static async open(): Promise<Autosave | null> {
    if (!navigator.storage?.getDirectory || !navigator.locks) return null;
    const got = await new Promise<boolean>(res => {
      navigator.locks.request('photobaer-autosave', { ifAvailable: true }, lock => {
        res(!!lock);
        return lock ? new Promise<void>(() => {}) : undefined;
      });
    });
    if (!got) return null;
    return Autosave.fromRoot(await navigator.storage.getDirectory());
  }

  static async fromRoot(opfs: FileSystemDirectoryHandle) {
    const root = await opfs.getDirectoryHandle('autosave', { create: true });
    return new Autosave(root, await root.getDirectoryHandle('docs', { create: true }));
  }

  // Newest session with at least one document whose tiles are all present, or null; its incomplete documents are
  // skipped. Newer unusable sessions are deleted, because new tiles may reuse their ids with different pixels.
  async load(): Promise<Restored | null> {
    const found = (await Promise.all(SESSIONS.map(async n => ({ n, s: await readSession(this.#root, n) }))))
      .filter((x): x is { n: string; s: Session } => !!x.s).sort((a, b) => b.s.seq - a.s.seq);
    for (const [i, { s }] of found.entries()) {
      const docs: { d: SessionDoc; dir: FileSystemDirectoryHandle; ids: Set<number> }[] = [], skipped: string[] = [];
      for (const d of s.docs) {
        try {
          const dir = await this.#docs.getDirectoryHandle(d.key);
          const names = new Set(await keys(dir));
          const ids = tileIds(d.manifest);
          if ([...ids].every(id => names.has(String(id)))) { docs.push({ d, dir, ids }); continue; }
        } catch { /* missing folder or bad manifest */ }
        skipped.push(d.name);
      }
      if (!docs.length) continue;
      this.#lost = s.docs.filter(d => !docs.some(x => x.d === d));
      for (const newer of found.slice(0, i)) await this.#root.removeEntry(newer.n);
      this.#seq = s.seq;
      this.#written = new Map(docs.map(x => [x.d.key, x.ids]));
      this.#committed = new Map([...docs.map(x => x.d), ...this.#lost].map(d => [d.key, d.manifest]));
      const files = new Map(await Promise.all(docs.map(async x => [x.d.key, new Set(await keys(x.dir))] as const)));
      this.#sounds = new Map(docs.map(x => [x.d.key, new Set([...files.get(x.d.key)!].filter(n => n.startsWith('a')))]));
      this.#committedSound = new Map([...docs.map(x => x.d), ...this.#lost].map(d => [d.key, soundList(d.audio)]));
      const read = async (dir: FileSystemDirectoryHandle, n: string) => new Uint8Array(await (await (await dir.getFileHandle(n)).getFile()).arrayBuffer());
      return {
        active: s.active, skipped,
        docs: docs.map(({ d, dir }) => ({
          key: d.key, name: d.name, manifest: d.manifest, dirty: !!d.dirty, anim: d.anim, video: d.video, audio: d.audio,
          tile: id => read(dir, String(id)),
          async sound() {
            const meta = d.audio === undefined ? null : parseAudioMeta(d.audio);
            if (!meta) return { audio: null, lost: d.audio === undefined ? [] : ['the audio track'] };
            const got = new Map<string, Uint8Array>();
            for (const c of meta.clips) {
              const n = String(c.ref);
              if (!got.has(n) && files.get(d.key)!.has(n)) got.set(n, await read(dir, n));
            }
            return withBytes(meta, ref => got.get(String(ref)) ?? null);
          },
        })),
      };
    }
    return null;
  }

  // Names of the documents that did not restore.
  get lost() { return this.#lost.map(d => d.name); }

  // Keeps a loaded document the worker could not open (corrupt data, out of memory) like an incomplete one.
  keep(d: SessionDoc) {
    this.#lost.push({ key: d.key, name: d.name, manifest: d.manifest, dirty: d.dirty, anim: d.anim, video: d.video, audio: d.audio });
  }

  // Commits a session listing `docs` in tab order; only documents whose manifest changed since the last commit
  // write their new tiles. alive() turns false when a listed document closed mid-save; the save then stops uncommitted.
  async save(docs: DocSave[], active: string, alive: () => boolean) {
    // Audio clips become content-addressed files; only files not on disk yet are written.
    const listed: SessionDoc[] = [], blobs = new Map<string, Map<string, Uint8Array>>();
    for (const { tile: _, audio, ...d } of docs) {
      const clips = audio?.clips ?? [], names = await Promise.all(clips.map(c => blobName(c.bytes)));
      blobs.set(d.key, new Map(clips.map((c, i) => [names[i], c.bytes])));
      listed.push({ ...d, audio: audio && clips.length ? audioMeta(audio, (_c, i) => names[i]) : undefined });
    }
    const changed = listed.filter(d => this.#committed.get(d.key) !== d.manifest || (this.#committedSound.get(d.key) ?? '') !== soundList(d.audio));
    for (const d of changed) {
      const src = docs.find(x => x.key === d.key)!;
      let written = this.#written.get(d.key), sounds = this.#sounds.get(d.key);
      if (!written) this.#written.set(d.key, written = new Set());
      if (!sounds) this.#sounds.set(d.key, sounds = new Set());
      const dir = await this.#docs.getDirectoryHandle(d.key, { create: true });
      for (const id of tileIds(d.manifest)) {
        if (written.has(id)) continue;
        if (!alive()) return false;
        await writeFile(dir, String(id), src.tile(id));
        written.add(id);
      }
      for (const [n, bytes] of blobs.get(d.key)!) {
        if (sounds.has(n)) continue;
        if (!alive()) return false;
        await writeFile(dir, n, bytes);
        sounds.add(n);
      }
    }
    if (!alive()) return false;
    const seq = ++this.#seq;
    const all = [...listed, ...this.#lost];
    await writeFile(this.#root, `session-${seq % 2}.json`, new TextEncoder().encode(JSON.stringify({ seq, active, docs: all } satisfies Session)));
    this.#committed = new Map(all.map(d => [d.key, d.manifest]));
    this.#committedSound = new Map(all.map(d => [d.key, soundList(d.audio)]));
    // Garbage, only after the commit: files the committed documents no longer reference, and folders of closed documents.
    for (const d of changed) {
      const keep = needed(d), written = this.#written.get(d.key)!, sounds = this.#sounds.get(d.key)!;
      const dir = await this.#docs.getDirectoryHandle(d.key);
      for (const n of await keys(dir)) {
        if (!keep.has(n)) { await dir.removeEntry(n); written.delete(Number(n)); sounds.delete(n); }
      }
    }
    for (const k of await keys(this.#docs)) {
      if (!this.#committed.has(k)) { await this.#docs.removeEntry(k, { recursive: true }); this.#written.delete(k); this.#sounds.delete(k); }
    }
    return true;
  }

  // Documents that did not restore survive: the session then lists only them.
  async clear() {
    if (this.#lost.length) { await this.save([], '', () => true); return; }
    for (const n of SESSIONS) await this.#root.removeEntry(n).catch(() => {});
    for (const k of await keys(this.#docs)) await this.#docs.removeEntry(k, { recursive: true });
    this.#written = new Map();
    this.#committed = new Map();
    this.#sounds = new Map();
    this.#committedSound = new Map();
    this.#lost = [];
  }
}
