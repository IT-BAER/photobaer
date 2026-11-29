import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LENSFUN, lensfunUrl, downloadLensfun, type LensLibrary, type LensStore } from './lensProfiles.ts';

const xml = (model: string) => `<?xml version="1.0"?><lensdatabase version="2"><lens><maker>Acme</maker><model>${model}</model><mount>M</mount><cropfactor>1</cropfactor><calibration><distortion model="poly3" focal="50" k1="0.01"/></calibration></lens></lensdatabase>`;

function memoryStore(): LensStore & { map: Map<string, LensLibrary> } {
  const map = new Map<string, LensLibrary>();
  return { map, all: async () => [...map].map(([name, lib]) => ({ name, lib })), put: async (name, lib) => void map.set(name, lib) };
}

function fakeFetch(missing: string[] = [], status = 404) {
  const calls: string[] = [];
  const f = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    assert.equal(init?.credentials, 'omit');
    return missing.some(m => u.endsWith(m)) ? new Response(null, { status }) : new Response(xml(u.split('/').pop()!));
  };
  return { f: f as typeof fetch, calls };
}

test('files are pinned to a tag and fetched from jsDelivr gh', () => {
  assert.match(LENSFUN.tag, /^v\d+\.\d+\.\d+$/);
  assert.ok(LENSFUN.files.length > 10);
  assert.ok(LENSFUN.files.every(f => /^[a-z0-9-]+\.xml$/.test(f)));
  assert.equal(new Set(LENSFUN.files).size, LENSFUN.files.length);
  assert.equal(lensfunUrl('slr-canon.xml'), `https://cdn.jsdelivr.net/gh/lensfun/lensfun@${LENSFUN.tag}/data/db/slr-canon.xml`);
  assert.equal(LENSFUN.license, 'CC-BY-SA 3.0');
  assert.match(LENSFUN.licenseUrl, /^https:\/\//);
});

test('downloads every file, parses and caches it in the lens store, reporting progress', async () => {
  const store = memoryStore(), { f, calls } = fakeFetch(), seen: number[] = [];
  const libs = await downloadLensfun(store, f, (done, total) => { assert.equal(total, LENSFUN.files.length); seen.push(done); });
  assert.equal(calls.length, LENSFUN.files.length);
  assert.equal(libs.length, LENSFUN.files.length);
  assert.equal(store.map.size, LENSFUN.files.length);
  assert.equal(libs[0].lib.lenses[0].model, `${LENSFUN.files[0]}`);
  assert.equal(seen.at(-1), LENSFUN.files.length);
});

test('cached files are not fetched again', async () => {
  const store = memoryStore(), { f, calls } = fakeFetch();
  await downloadLensfun(store, f);
  calls.length = 0;
  const libs = await downloadLensfun(store, f);
  assert.equal(calls.length, 0);
  assert.equal(libs.length, LENSFUN.files.length);
});

test('a file the tag does not have (404) is skipped; other failures abort', async () => {
  const store = memoryStore();
  const libs = await downloadLensfun(store, fakeFetch([LENSFUN.files[2]]).f);
  assert.equal(libs.length, LENSFUN.files.length - 1);
  assert.equal(store.map.size, LENSFUN.files.length - 1);
  await assert.rejects(downloadLensfun(memoryStore(), fakeFetch([LENSFUN.files[2]], 503).f), /503/);
});

test('without a store the libraries are returned for this session', async () => {
  const libs = await downloadLensfun(null, fakeFetch().f);
  assert.equal(libs.length, LENSFUN.files.length);
});

test('nothing downloaded is an error', async () => {
  await assert.rejects(downloadLensfun(memoryStore(), fakeFetch([...LENSFUN.files]).f));
});
