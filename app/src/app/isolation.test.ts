import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { reloadForIsolation, type IsolationEnv } from './isolation.ts';

// The service worker is a classic script; run it with a stub `self` and read its isolate().
function loadSw() {
  const self = { addEventListener: () => {}, location: { origin: 'https://x.test' } };
  const ctx = vm.createContext({ self, location: self.location, Headers, Response, caches: {}, URL });
  vm.runInContext(readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8') + '\nthis.isolate = isolate;', ctx);
  return ctx as unknown as { isolate(r: Response): Response };
}

test('isolate adds COOP, COEP and CORP and keeps status, body and other headers', async () => {
  const { isolate } = loadSw();
  const r = isolate(new Response('hi', { status: 201, statusText: 'Made', headers: { 'Content-Type': 'text/html', 'Cross-Origin-Embedder-Policy': 'unsafe-none' } }));
  assert.equal(r.status, 201);
  assert.equal(r.statusText, 'Made');
  assert.equal(await r.text(), 'hi');
  assert.equal(r.headers.get('Content-Type'), 'text/html');
  assert.equal(r.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
  assert.equal(r.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
  assert.equal(r.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
});

test('isolate passes opaque responses through and keeps redirects', () => {
  const { isolate } = loadSw();
  const opaque = { status: 0 } as Response;
  assert.equal(isolate(opaque), opaque);
  const redirect = isolate(new Response(null, { status: 302, headers: { Location: '/a' } }));
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('Location'), '/a');
});

function env(over: Partial<IsolationEnv> = {}) {
  const store = new Map<string, string>(), calls = { reload: 0 };
  const e: IsolationEnv = { isolated: false, controlled: true, get: k => store.get(k) ?? null, set: (k, v) => void store.set(k, v), remove: k => void store.delete(k), reload: () => { calls.reload++; }, ...over };
  return { e, calls, store };
}

test('reloads once when controlled but not isolated', () => {
  const { e, calls } = env();
  assert.equal(reloadForIsolation(e), true);
  assert.equal(calls.reload, 1);
});

test('does not reload a second time when isolation still fails', () => {
  const { e, calls } = env();
  reloadForIsolation(e);
  assert.equal(reloadForIsolation(e), false);
  assert.equal(calls.reload, 1);
});

test('does nothing when already isolated, and re-arms the guard', () => {
  const { e, calls, store } = env();
  reloadForIsolation(e);
  assert.equal(reloadForIsolation({ ...e, isolated: true }), false);
  assert.equal(store.size, 0);
  assert.equal(reloadForIsolation(e), true);
  assert.equal(calls.reload, 2);
});

test('does nothing while no worker controls the page', () => {
  const { e, calls } = env({ controlled: false });
  assert.equal(reloadForIsolation(e), false);
  assert.equal(calls.reload, 0);
});
