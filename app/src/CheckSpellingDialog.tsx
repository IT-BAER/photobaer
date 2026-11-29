// Edit > Check Spelling and Edit > Preferences > Dictionaries: spell checking of type layers with Hunspell
// dictionaries the user loads, plus the user dictionary that Add fills.
import { useImperativeHandle, useRef, useState, type Ref } from 'react';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { client } from './client.ts';
import { findMatches } from './app/findReplace.ts';
import { defaultDictionary, DICTIONARIES, dictionaryPackageUrl, downloadDictionary, forgetSpeller, openDictionaryStore, readDictionaryFiles, saveUserWords, spellerFor, userWords, type StoredDictionary } from './app/dictStore.ts';
import { i18n } from './i18n/index.ts';
import { nextMisspelling } from './app/spell.ts';
import type { Run } from './app/helpers.ts';

export interface DialogHandle { open(): void }
type Cursor = { id: number; start: number; end: number };
const LANG = 'photobaer.spellLanguage';

// Download of a Hunspell dictionary on demand: the license is shown before the choice is fetched.
function DictionaryDownload({ onLoaded }: { onLoaded: (d: StoredDictionary) => void }) {
  const [code, setCode] = useState(() => defaultDictionary(i18n.locale));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const names = new Intl.DisplayNames([i18n.locale], { type: 'language' });
  const license = DICTIONARIES[code].license, href = dictionaryPackageUrl(code);
  const download = async () => {
    const store = await openDictionaryStore();
    if (!store) { setStatus(t`This browser cannot store dictionaries.`); return; }
    setBusy(true); setStatus('');
    try {
      const d = await downloadDictionary(code, store);
      forgetSpeller(d.name);
      onLoaded(d);
    } catch (e) { setStatus((e as Error).message); }
    setBusy(false);
  };
  return (
    <div className="fields">
      <label><Trans>Download a dictionary:</Trans>{' '}
        <select value={code} onChange={e => setCode(e.currentTarget.value)} disabled={busy}>
          {Object.keys(DICTIONARIES).map(k => <option key={k} value={k}>{names.of(k) ?? k}</option>)}
        </select>
      </label>
      <p className="hint"><Trans>License: <a href={href} target="_blank" rel="noreferrer">{license}</a></Trans></p>
      <button type="button" disabled={busy} onClick={() => void download()}><Trans>Download</Trans></button>
      <p className="hint" role="status">{status}</p>
    </div>
  );
}

// `activeId`: the only layer checked without Check All Layers; `select` makes the layer with the word active.
export function CheckSpellingDialog({ ref, activeId, select, run, openDictionaries }: { ref: Ref<DialogHandle>; activeId: number | null; select: (id: number) => void; run: Run; openDictionaries: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [dicts, setDicts] = useState<StoredDictionary[] | null>(null);
  const [lang, setLang] = useState('');
  const [all, setAll] = useState(true);
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [word, setWord] = useState('');
  const [change, setChange] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [status, setStatus] = useState('');
  const ignored = useRef(new Set<string>());

  const speller = (list = dicts, name = lang) => { const d = list?.find(x => x.name === name) ?? list?.[0]; return d ? spellerFor(d) : null; };
  const layers = async (checkAll = all) => {
    const l = await client.call('typeTexts');
    return checkAll ? l : l.filter(x => x.id === activeId);
  };
  const findNext = async (from: Cursor | null, list = dicts, name = lang, checkAll = all) => {
    const s = speller(list, name);
    if (!s) return;
    const texts = await layers(checkAll);
    const c = nextMisspelling(texts, w => ignored.current.has(w) || s.check(w), from);
    setCursor(c);
    if (!c) { setWord(''); setChange(''); setSuggestions([]); setStatus(t`The spelling check is complete.`); return; }
    const w = texts.find(x => x.id === c.id)!.text.slice(c.start, c.end);
    const sug = s.suggest(w);
    select(c.id);
    setWord(w); setSuggestions(sug); setChange(sug[0] ?? w); setStatus('');
  };
  useImperativeHandle(ref, () => ({
    async open() {
      ignored.current = new Set();
      setCursor(null); setWord(''); setSuggestions([]); setStatus('');
      dialog.current?.showModal();
      const list = (await (await openDictionaryStore())?.all()) ?? [];
      const saved = localStorage.getItem(LANG) ?? '';
      const name = list.some(d => d.name === saved) ? saved : list[0]?.name ?? '';
      setDicts(list); setLang(name);
      await findNext(null, list, name);
    },
  }));
  const skip = () => cursor && findNext({ ...cursor, start: cursor.end });
  const changeOne = async () => {
    if (!cursor) return;
    await run(null, () => client.call('typeReplace', [{ id: cursor.id, ranges: [[cursor.start, cursor.end]] }], change, 'Check Spelling'));
    const at = cursor.start + change.length;
    await findNext({ id: cursor.id, start: at, end: at });
  };
  const changeAll = async () => {
    if (!cursor) return;
    const o = { caseSensitive: true, wholeWord: true, ignoreAccents: false };
    const edits = (await layers()).map(l => ({ id: l.id, ranges: findMatches(l.text, word, o) })).filter(e => e.ranges.length);
    if (edits.length) await run(null, () => client.call('typeReplace', edits, change, 'Check Spelling'));
    await findNext({ id: cursor.id, start: cursor.start + change.length, end: cursor.start + change.length });
  };
  const add = async () => {
    if (!cursor) return;
    saveUserWords([...userWords(), word]);
    for (const d of dicts ?? []) spellerFor(d).add(word);
    await skip();
  };
  const loaded = async (d: StoredDictionary) => {
    const list = [...(dicts ?? []).filter(x => x.name !== d.name), d];
    setDicts(list); setLang(d.name);
    try { localStorage.setItem(LANG, d.name); } catch { /* not remembered */ }
    await findNext(null, list, d.name);
  };
  const none = dicts !== null && !dicts.length;
  return (
    <dialog ref={dialog} className="find-replace-dialog" aria-labelledby="check-spelling-title">
      <form onSubmit={e => { e.preventDefault(); void changeOne(); }}>
        <h2 id="check-spelling-title"><Trans>Check Spelling</Trans></h2>
        {none ? (
          <div className="find-replace">
            <div className="fields">
              <p className="hint"><Trans>No dictionary is loaded. Load a Hunspell dictionary (an .aff and a .dic file) in Preferences &gt; Dictionaries.</Trans></p>
            </div>
            <DictionaryDownload onLoaded={d => void loaded(d)} />
            <div className="buttons">
              <button type="button" onClick={() => dialog.current?.close()}><Trans>Done</Trans></button>
              <button type="button" className="primary" onClick={() => { dialog.current?.close(); openDictionaries(); }}><Trans>Dictionaries…</Trans></button>
            </div>
          </div>
        ) : (
          <div className="find-replace">
            <div className="fields">
              <label><Trans>Not in Dictionary:</Trans> <input value={word} readOnly /></label>
              <label><Trans>Change To:</Trans> <input value={change} onChange={e => setChange(e.currentTarget.value)} disabled={!cursor} /></label>
              <label><Trans>Suggestions:</Trans>
                <select size={6} value={suggestions.includes(change) ? change : ''} onChange={e => setChange(e.currentTarget.value)} disabled={!cursor}>
                  {suggestions.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
              <label><Trans>Language:</Trans>{' '}
                <select value={lang} onChange={e => { const v = e.currentTarget.value; setLang(v); try { localStorage.setItem(LANG, v); } catch { /* not remembered */ } void findNext(cursor && { ...cursor, end: cursor.start }, dicts, v); }}>
                  {(dicts ?? []).map(d => <option key={d.name} value={d.name}>{d.name}</option>)}
                </select>
              </label>
              <label><input type="checkbox" checked={all} onChange={e => { const v = e.currentTarget.checked; setAll(v); void findNext(null, dicts, lang, v); }} /> <Trans>Check All Layers</Trans></label>
              <p className="hint" role="status">{status}</p>
            </div>
            <DictionaryDownload onLoaded={d => void loaded(d)} />
            <div className="buttons">
              <button type="button" onClick={() => dialog.current?.close()}><Trans>Done</Trans></button>
              <button type="button" disabled={!cursor} onClick={() => void skip()}><Trans>Ignore</Trans></button>
              <button type="button" disabled={!cursor} onClick={() => { ignored.current.add(word); void skip(); }}><Trans>Ignore All</Trans></button>
              <button type="submit" className="primary" disabled={!cursor}><Trans>Change</Trans></button>
              <button type="button" disabled={!cursor} onClick={() => void changeAll()}><Trans>Change All</Trans></button>
              <button type="button" disabled={!cursor} onClick={() => void add()}><Trans>Add</Trans></button>
            </div>
          </div>
        )}
      </form>
    </dialog>
  );
}

// Edit > Preferences > Dictionaries: load or remove Hunspell dictionaries and edit the user dictionary.
export function DictionariesDialog({ ref }: { ref: Ref<DialogHandle> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [dicts, setDicts] = useState<StoredDictionary[]>([]);
  const [words, setWords] = useState<string[]>([]);
  const [status, setStatus] = useState('');
  const refresh = async () => { setDicts((await (await openDictionaryStore())?.all()) ?? []); setWords(userWords()); };
  useImperativeHandle(ref, () => ({ open() { setStatus(''); void refresh(); dialog.current?.showModal(); } }));
  const load = async (files: File[]) => {
    const d = await readDictionaryFiles(files);
    if (!d) { setStatus(t`Choose an .aff file and a .dic file together.`); return; }
    const store = await openDictionaryStore();
    if (!store) { setStatus(t`This browser cannot store dictionaries.`); return; }
    await store.put(d);
    forgetSpeller(d.name);
    const name = d.name;
    setStatus(t`Loaded ${name}.`);
    await refresh();
  };
  const remove = async (name: string) => { await (await openDictionaryStore())?.remove(name); forgetSpeller(name); await refresh(); };
  const removeWord = (w: string) => {
    const next = words.filter(x => x !== w);
    saveUserWords(next);
    for (const d of dicts) forgetSpeller(d.name);
    setWords(next);
  };
  return (
    <dialog ref={dialog} className="mode-dialog" aria-labelledby="dictionaries-title">
      <form method="dialog">
        <h2 id="dictionaries-title"><Trans>Dictionaries</Trans></h2>
        <fieldset>
          <legend><Trans>Hunspell Dictionaries</Trans></legend>
          {dicts.length ? <ul>{dicts.map(d => <li key={d.name}>{d.name} <button type="button" onClick={() => void remove(d.name)}><Trans>Remove</Trans></button></li>)}</ul>
            : <p className="hint"><Trans>No dictionary is loaded.</Trans></p>}
          <label><Trans>Load (.aff and .dic):</Trans> <input type="file" multiple accept=".aff,.dic" onChange={e => { const f = [...(e.currentTarget.files ?? [])]; e.currentTarget.value = ''; void load(f); }} /></label>
          <p className="hint" role="status">{status}</p>
          <DictionaryDownload onLoaded={d => { const name = d.name; setStatus(t`Loaded ${name}.`); void refresh(); }} />
        </fieldset>
        <fieldset>
          <legend><Trans>User Dictionary</Trans></legend>
          {words.length ? <ul>{words.map(w => <li key={w}>{w} <button type="button" onClick={() => removeWord(w)}><Trans>Remove</Trans></button></li>)}</ul>
            : <p className="hint"><Trans>Words you add in Check Spelling appear here.</Trans></p>}
        </fieldset>
        <div className="buttons"><button className="primary"><Trans>OK</Trans></button></div>
      </form>
    </dialog>
  );
}
