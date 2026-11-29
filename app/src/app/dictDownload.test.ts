import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DICTIONARIES, dictionaryUrl, downloadDictionary, defaultDictionary, type DictionaryStore, type StoredDictionary } from './dictStore.ts';

const latin1 = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));

function memoryStore(): DictionaryStore & { map: Map<string, StoredDictionary> } {
  const map = new Map<string, StoredDictionary>();
  return { map, all: async () => [...map.values()], put: async d => void map.set(d.name, d), remove: async n => void map.delete(n) };
}

function fakeFetch(files: Record<string, Uint8Array | number>) {
  const calls: string[] = [];
  const f = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    assert.equal(init?.credentials, 'omit');
    const body = files[u];
    if (typeof body === 'number') return new Response(null, { status: body });
    if (!body) return new Response(null, { status: 404 });
    return new Response(body as Uint8Array<ArrayBuffer>);
  };
  return { f: f as typeof fetch, calls };
}

test('every language has a pinned exact version, a license name and urls on jsDelivr npm', () => {
  for (const [code, d] of Object.entries(DICTIONARIES)) {
    assert.match(d.version, /^\d+\.\d+\.\d+$/, code);
    assert.ok(d.license, code);
    assert.equal(dictionaryUrl(code, 'aff'), `https://cdn.jsdelivr.net/npm/dictionary-${code.toLowerCase()}@${d.version}/index.aff`);
    assert.equal(dictionaryUrl(code, 'dic'), `https://cdn.jsdelivr.net/npm/dictionary-${code.toLowerCase()}@${d.version}/index.dic`);
  }
});

test('the UI language picks the default dictionary', () => {
  assert.equal(defaultDictionary('de'), 'de');
  assert.equal(defaultDictionary('pt-BR'), 'pt');
  assert.equal(defaultDictionary('en-GB'), 'en-GB');
  assert.equal(defaultDictionary('zh-Hans'), 'en');
  assert.equal(defaultDictionary('en'), 'en');
});

test('downloads the aff and dic, decodes them by the SET line and stores them', async () => {
  const store = memoryStore();
  const { f, calls } = fakeFetch({
    [dictionaryUrl('de', 'aff')]: latin1('SET ISO8859-1\n'),
    [dictionaryUrl('de', 'dic')]: latin1('2\nM\xfcnchen\nHaus\n'),
  });
  const d = await downloadDictionary('de', store, f);
  assert.deepEqual(calls.sort(), [dictionaryUrl('de', 'aff'), dictionaryUrl('de', 'dic')].sort());
  assert.equal(d.name, 'de');
  assert.ok(d.dic.includes('München'));
  assert.deepEqual(store.map.get('de'), d);
});

test('a stored dictionary is used without any request', async () => {
  const store = memoryStore();
  store.map.set('de', { name: 'de', aff: 'SET UTF-8', dic: '1\nHaus' });
  const { f, calls } = fakeFetch({});
  assert.equal((await downloadDictionary('de', store, f)).dic, '1\nHaus');
  assert.equal(calls.length, 0);
});

test('a failed request stores nothing and reports the HTTP status', async () => {
  const store = memoryStore();
  const { f } = fakeFetch({ [dictionaryUrl('fr', 'aff')]: latin1('SET UTF-8\n'), [dictionaryUrl('fr', 'dic')]: 503 });
  await assert.rejects(downloadDictionary('fr', store, f), /503/);
  assert.equal(store.map.size, 0);
});

test('an unknown language code is rejected', async () => {
  const { f } = fakeFetch({});
  await assert.rejects(downloadDictionary('xx', memoryStore(), f));
});
