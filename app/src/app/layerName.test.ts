import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { i18n } from '../i18n/index.ts';
import { poEntries } from '../i18n/catalogCheck.ts';
import { layerLabel } from './layerName.ts';

const messageId = (message: string, context = '') => createHash('sha256').update(`${message}\u001f${context}`).digest('base64url').slice(0, 6);

test('the Background layer shows in the UI language, every other name as stored', () => {
  const de = poEntries(readFileSync(new URL('../locales/de/messages.po', import.meta.url), 'utf8'));
  i18n.load('de', Object.fromEntries(de.filter(e => e.str).map(e => [messageId(e.id, e.context), e.str])));
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  assert.equal(layerLabel({ name: 'Background', background: true }), 'Background');
  i18n.activate('de');
  try {
    assert.equal(layerLabel({ name: 'Background', background: true }), 'Hintergrund');
    assert.equal(layerLabel({ name: 'Hintergrund', background: true }), 'Hintergrund', 'a localized PSD name is kept');
    assert.equal(layerLabel({ name: 'My base', background: true }), 'My base', 'a renamed Background');
    assert.equal(layerLabel({ name: 'Background' }), 'Background', 'a normal layer called Background');
  } finally {
    i18n.loadAndActivate({ locale: 'en', messages: {} });
  }
});
