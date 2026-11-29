// Edit > Check Spelling: a spell checker on Hunspell .aff/.dic dictionaries the user loads (Preferences >
// Dictionaries). Supports SET, FLAG (char, long, num, UTF-8), AF, TRY, REP, PFX/SFX with conditions and
// cross products, KEEPCASE, NOSUGGEST, FORBIDDENWORD, NEEDAFFIX and plain COMPOUNDFLAG/BEGIN/MIDDLE/END compounds.

interface Affix { flag: string; cross: boolean; strip: string; add: string; cont: Set<string>; cond: RegExp }
type Entry = Set<string>;

// The encoding named by the .aff SET line, as a TextDecoder label (Hunspell's default is ISO8859-1).
export function affEncoding(bytes: Uint8Array): string {
  const head = new TextDecoder('iso-8859-1').decode(bytes.subarray(0, 4096));
  const set = /^SET\s+(\S+)/m.exec(head)?.[1].toLowerCase();
  if (!set) return 'iso-8859-1';
  const label = set === 'utf-8' || set === 'utf8' ? 'utf-8' : set.replace(/^iso8859-/, 'iso-8859-').replace(/^microsoft-cp/, 'windows-');
  try { new TextDecoder(label); return label; } catch { return 'iso-8859-1'; }
}

export function decodeDictionary(bytes: Uint8Array, encoding: string): string {
  return new TextDecoder(encoding).decode(bytes).replace(/^﻿/, '');
}

// A Hunspell condition (characters, `.`, `[...]`, `[^...]`) as a regex anchored at the word's start or end.
function condition(c: string, suffix: boolean): RegExp {
  let src = '';
  for (let i = 0; i < c.length; i++) {
    if (c[i] === '[') {
      const end = c.indexOf(']', i);
      const body = c.slice(i + 1, end < 0 ? c.length : end);
      const neg = body.startsWith('^');
      src += `[${neg ? '^' : ''}${(neg ? body.slice(1) : body).replace(/[\\\]^-]/g, '\\$&')}]`;
      i = end < 0 ? c.length : end;
    } else src += c[i] === '.' ? '.' : c[i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(suffix ? `(?:${src})$` : `^(?:${src})`, 'u');
}

type Cap = 'lower' | 'init' | 'all' | 'mixed';
function capType(w: string): Cap {
  const up = [...w].filter(c => c !== c.toLowerCase()).length;
  if (!up) return 'lower';
  if (w === w.toUpperCase()) return 'all';
  return up === 1 && w[0] !== w[0].toLowerCase() ? 'init' : 'mixed';
}
const initCap = (w: string) => w ? String.fromCodePoint(w.codePointAt(0)!).toUpperCase() + w.slice(String.fromCodePoint(w.codePointAt(0)!).length) : w;

// Optimal string alignment distance, or `limit + 1` once it is certain to exceed `limit`.
export function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev2: number[] = [], prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      cur.push(d);
      best = Math.min(best, d);
    }
    if (best > limit) return limit + 1;
    prev2 = prev; prev = cur;
  }
  return Math.min(prev[b.length], limit + 1);
}

export class Speller {
  private words = new Map<string, Entry[]>();
  private pfx: Affix[] = [];
  private sfx: Affix[] = [];
  private flagMode = 'char';
  private aliases: string[] = [];
  private flags: Record<string, string> = {};
  private compoundMin = 3;
  private tryChars = '';
  private rep: [string, string][] = [];
  private ignore = '';

  constructor(aff: string, dic: string) {
    const lines = aff.split(/\r?\n/).map(l => l.replace(/^﻿/, '').trim()).filter(l => l && !l.startsWith('#'));
    const headers = new Map<string, number>();
    for (const line of lines) {
      const f = line.split(/\s+/);
      const [key] = f;
      if (key === 'FLAG') this.flagMode = f[1]?.toLowerCase() === 'utf-8' ? 'char' : f[1]?.toLowerCase() ?? 'char';
      else if (key === 'AF' && f.length > 1 && !/^\d+$/.test(f[1])) this.aliases.push(f[1]);
      else if (key === 'TRY') this.tryChars = f[1] ?? '';
      else if (key === 'IGNORE') this.ignore = f[1] ?? '';
      else if (key === 'REP' && f.length > 2) this.rep.push([f[1].replace(/_/g, ' '), f[2].replace(/_/g, ' ')]);
      else if (key === 'COMPOUNDMIN') this.compoundMin = Math.max(1, Number(f[1]) || 3);
      else if (['KEEPCASE', 'NOSUGGEST', 'FORBIDDENWORD', 'NEEDAFFIX', 'ONLYINCOMPOUND', 'COMPOUNDFLAG', 'COMPOUNDBEGIN', 'COMPOUNDMIDDLE', 'COMPOUNDEND'].includes(key) && f[1])
        this.flags[key] = this.parseFlags(f[1])[0];
      else if (key === 'PFX' || key === 'SFX') {
        const id = `${key} ${f[1]}`;
        if (!headers.has(id)) { headers.set(id, f[2] === 'Y' ? 1 : 0); continue; }
        if (f.length < 4) continue;
        const [add, cont = ''] = f[3].split('/');
        const suffix = key === 'SFX';
        (suffix ? this.sfx : this.pfx).push({
          flag: this.parseFlags(f[1])[0], cross: headers.get(id) === 1, strip: f[2] === '0' ? '' : f[2],
          add: this.strip(add === '0' ? '' : add), cont: new Set(this.parseFlags(cont)), cond: condition(f[4] ?? '.', suffix),
        });
      }
    }
    const dl = dic.split(/\r?\n/);
    for (let i = /^\s*\d+\s*$/.test(dl[0] ?? '') ? 1 : 0; i < dl.length; i++) {
      const line = dl[i].trim();
      if (!line || line.startsWith('#') || line.startsWith('\t')) continue;
      // `word/flags morphology`; `\/` is a slash in the word.
      const m = /^((?:\\.|[^/\s])+)(?:\/(\S*))?/.exec(line);
      if (m) this.addEntry(m[1].replace(/\\\//g, '/'), new Set(this.parseFlags(m[2] ?? '')));
    }
  }

  private strip(w: string) { return this.ignore ? [...w].filter(c => !this.ignore.includes(c)).join('') : w; }

  private parseFlags(s: string): string[] {
    if (!s) return [];
    if (this.aliases.length && /^\d+$/.test(s)) return this.parseRaw(this.aliases[Number(s) - 1] ?? '');
    return this.parseRaw(s);
  }
  private parseRaw(s: string): string[] {
    if (this.flagMode === 'long') return s.match(/[\s\S]{1,2}/g) ?? [];
    if (this.flagMode === 'num') return s.split(',').filter(Boolean);
    return [...s];
  }

  private addEntry(word: string, flags: Entry) {
    const w = this.strip(word);
    const list = this.words.get(w);
    if (list) list.push(flags); else this.words.set(w, [flags]);
  }

  // A user dictionary word: accepted as written and in the case forms a lowercase word allows.
  add(word: string) { this.addEntry(word, new Set()); }

  private has(e: Entry, key: string) { const f = this.flags[key]; return f !== undefined && e.has(f); }

  // The dictionary entry the word derives from (exact case), or null.
  private stem(w: string): Entry | null {
    const list = this.words.get(w) ?? [];
    if (list.some(e => this.has(e, 'FORBIDDENWORD'))) return null;
    const root = list.find(e => !this.has(e, 'NEEDAFFIX') && !this.has(e, 'ONLYINCOMPOUND'));
    if (root) return root;
    const ok = (e: Entry) => !this.has(e, 'FORBIDDENWORD') && !this.has(e, 'ONLYINCOMPOUND');
    for (const s of this.sfx) {
      const root = this.unSuffix(w, s);
      const e = root !== null && this.words.get(root)?.find(x => x.has(s.flag) && ok(x));
      if (e) return e;
    }
    for (const p of this.pfx) {
      if (!w.startsWith(p.add) || w.length <= p.add.length) continue;
      const rest = p.strip + w.slice(p.add.length);
      if (!p.cond.test(rest)) continue;
      const e = this.words.get(rest)?.find(x => x.has(p.flag) && ok(x));
      if (e) return e;
      if (!p.cross) continue;
      for (const s of this.sfx) {
        if (!s.cross) continue;
        const root = this.unSuffix(rest, s);
        const e = root !== null && this.words.get(root)?.find(x => x.has(s.flag) && (x.has(p.flag) || s.cont.has(p.flag)) && ok(x));
        if (e) return e;
      }
    }
    return null;
  }

  private unSuffix(w: string, s: Affix): string | null {
    if (!w.endsWith(s.add) || w.length <= s.add.length) return null;
    const root = w.slice(0, w.length - s.add.length) + s.strip;
    return s.cond.test(root) ? root : null;
  }

  private compound(w: string, first: boolean): boolean {
    const min = this.compoundMin, any = this.flags.COMPOUNDFLAG;
    if (any === undefined && this.flags.COMPOUNDBEGIN === undefined) return false;
    const part = (p: string, pos: 'COMPOUNDBEGIN' | 'COMPOUNDMIDDLE' | 'COMPOUNDEND') =>
      (this.words.get(p) ?? []).some(e => !this.has(e, 'FORBIDDENWORD') && ((any !== undefined && e.has(any)) || this.has(e, pos)));
    for (let k = min; k <= w.length - min; k++) {
      const head = w.slice(0, k), tail = w.slice(k);
      if (!part(head, first ? 'COMPOUNDBEGIN' : 'COMPOUNDMIDDLE')) continue;
      if (part(tail, 'COMPOUNDEND') || this.compound(tail, false)) return true;
    }
    return false;
  }

  // The entry behind a word in this exact case, with compounds; KEEPCASE matters only for case variants.
  private lookup(w: string): Entry | 'compound' | null {
    return this.stem(w) ?? (w.length >= 2 * this.compoundMin && this.compound(w, true) ? 'compound' : null);
  }

  check(word: string): boolean {
    const w = this.strip(word);
    if (!w) return true;
    if (this.lookup(w)) return true;
    const cap = capType(w), lower = w.toLowerCase();
    const variant = (v: string) => { const e = this.lookup(v); return !!e && (e === 'compound' || !this.has(e, 'KEEPCASE')); };
    if (cap === 'init') return variant(lower);
    if (cap === 'all') return variant(lower) || variant(initCap(lower));
    return false;
  }

  // A word worth suggesting: correct and not from a NOSUGGEST entry.
  private suggestable(w: string): boolean {
    const e = this.lookup(w);
    return !!e && (e === 'compound' || !this.has(e, 'NOSUGGEST'));
  }

  // Every form the dictionary word generates with its own flags (no compounds).
  expand(word: string): string[] {
    const out = new Set<string>();
    for (const e of this.words.get(word) ?? []) {
      if (this.has(e, 'FORBIDDENWORD')) continue;
      if (!this.has(e, 'NEEDAFFIX') && !this.has(e, 'ONLYINCOMPOUND')) out.add(word);
      const suffixed: [string, Affix][] = [];
      for (const s of this.sfx) {
        if (!e.has(s.flag) || !s.cond.test(word) || !word.endsWith(s.strip)) continue;
        const f = word.slice(0, word.length - s.strip.length) + s.add;
        if (f) { out.add(f); suffixed.push([f, s]); }
      }
      for (const p of this.pfx) {
        if (!p.cond.test(word) || !word.startsWith(p.strip)) continue;
        if (e.has(p.flag)) out.add(p.add + word.slice(p.strip.length));
        if (!p.cross) continue;
        for (const [f, s] of suffixed) {
          if (s.cross && (e.has(p.flag) || s.cont.has(p.flag)) && p.cond.test(f) && f.startsWith(p.strip)) out.add(p.add + f.slice(p.strip.length));
        }
      }
    }
    return [...out];
  }

  // Up to `max` corrections, best first, in the misspelled word's case.
  suggest(word: string, max = 8): string[] {
    const w = this.strip(word);
    if (this.check(w)) return [];
    const cap = capType(w), base = cap === 'init' || cap === 'all' ? w.toLowerCase() : w;
    const found = new Map<string, number>();
    const offer = (c: string, score: number) => {
      if (c === base || found.has(c)) return;
      const ok = c.includes(' ') ? c.split(' ').every(p => p && this.suggestable(p)) : this.suggestable(c);
      if (ok) found.set(c, score);
    };
    for (const [from, to] of this.rep) {
      for (let i = base.indexOf(from); i >= 0 && from; i = base.indexOf(from, i + 1)) offer(base.slice(0, i) + to + base.slice(i + from.length), 0);
    }
    const chars = [...new Set([...(this.tryChars || 'esianrtolcdugmphbyfvkwzxjq'), ...this.tryChars.toUpperCase()])].filter(c => cap === 'mixed' || c === c.toLowerCase());
    for (let i = 0; i + 1 < base.length; i++) offer(base.slice(0, i) + base[i + 1] + base[i] + base.slice(i + 2), 1);
    for (let i = 0; i < base.length; i++) offer(base.slice(0, i) + base.slice(i + 1), 1);
    for (let i = 0; i < base.length; i++) for (const c of chars) if (c !== base[i]) offer(base.slice(0, i) + c + base.slice(i + 1), 1);
    for (let i = 0; i <= base.length; i++) for (const c of chars) offer(base.slice(0, i) + c + base.slice(i), 1);
    for (let i = 1; i < base.length; i++) offer(`${base.slice(0, i)} ${base.slice(i)}`, 1.5);
    if (found.size < max) {
      // Dictionary words (and their forms) up to two edits away.
      const lw = base.toLowerCase();
      for (const root of this.words.keys()) {
        if (Math.abs(root.length - lw.length) > 4 || editDistance(root.toLowerCase(), lw.slice(0, root.length), 2) > 2) continue;
        for (const f of this.expand(root)) {
          const d = editDistance(f.toLowerCase(), lw, 2);
          if (d <= 2) offer(f, 1 + d);
        }
      }
    }
    const recase = (s: string) => cap === 'all' ? s.toUpperCase() : cap === 'init' ? initCap(s) : s;
    return [...found].sort((a, b) => a[1] - b[1]).slice(0, max).map(([s]) => recase(s));
  }
}

// [start, end) of each word to check (UTF-16 units): letters with inner apostrophes; words with digits are skipped.
export function spellWords(text: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu)) {
    if (!/\p{N}/u.test(m[0])) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

// The first word after `cursor` that `ok` refuses, in the layers' order; null at the end (no wrap-around).
export function nextMisspelling(layers: { id: number; text: string }[], ok: (word: string) => boolean, cursor: { id: number; start: number; end: number } | null) {
  const from = cursor ? layers.findIndex(l => l.id === cursor.id) : 0;
  for (let k = Math.max(0, from); k < layers.length; k++) {
    const l = layers[k], after = cursor && l.id === cursor.id ? cursor.end : 0;
    const hit = spellWords(l.text).find(([a, b]) => a >= after && !ok(l.text.slice(a, b)));
    if (hit) return { id: l.id, start: hit[0], end: hit[1] };
  }
  return null;
}
