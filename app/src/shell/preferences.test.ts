import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyTheme, checkerCell, DEFAULT_PREFERENCES, getPreferences, loadPreferences, normalizePreferences, onPreferences, rgbFloats, setPreferences,
  smartQuote, themeVars, wheelZooms,
} from './preferences.ts';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
};

test('every page setting persists through save and load', () => {
  const changed = {
    ...DEFAULT_PREFERENCES, interpolation: 'bilinear', zoomWithWheel: false, zoomClickedToCenter: true, colorTheme: 'light', showTooltips: false,
    largeTabs: true, shiftToolSwitch: false, recentFiles: 25, gridSize: 'large', gridColor1: '#ff0000', gridColor2: '#00ff00', smartQuotes: false,
  } as const;
  let seen = null as unknown;
  const off = onPreferences(p => { seen = p; });
  setPreferences(changed);
  off();
  assert.deepEqual(seen, changed);
  assert.deepEqual(getPreferences(), changed);
  assert.deepEqual(loadPreferences(), changed);
});

test('a broken or foreign stored value keeps the default', () => {
  const p = normalizePreferences({ colorTheme: 'neon', gridSize: 3, gridColor1: 'red', recentFiles: 500, zoomWithWheel: 'yes', unknown: 1, interpolation: 'nearest' });
  assert.equal(p.colorTheme, DEFAULT_PREFERENCES.colorTheme);
  assert.equal(p.gridSize, DEFAULT_PREFERENCES.gridSize);
  assert.equal(p.gridColor1, DEFAULT_PREFERENCES.gridColor1);
  assert.equal(p.recentFiles, 100, 'clamped to the maximum');
  assert.equal(p.zoomWithWheel, true);
  assert.equal(p.interpolation, 'nearest');
  assert.equal('unknown' in p, false);
  assert.deepEqual(normalizePreferences(null), DEFAULT_PREFERENCES);
  assert.equal(normalizePreferences({ recentFiles: -3 }).recentFiles, 0);
});

test('Transparency & Gamut: grid size picks the checker cell, colors become floats', () => {
  assert.deepEqual(['none', 'small', 'medium', 'large'].map(s => checkerCell(s as 'none')), [0, 4, 8, 16]);
  assert.deepEqual(rgbFloats('#ff0080'), [1, 0, 128 / 255]);
});

test('Zoom with Scroll Wheel off: the wheel zooms only with Alt or Ctrl', () => {
  assert.equal(wheelZooms(true, { altKey: false, ctrlKey: false }), true);
  assert.equal(wheelZooms(false, { altKey: false, ctrlKey: false }), false);
  assert.equal(wheelZooms(false, { altKey: true, ctrlKey: false }), true);
  assert.equal(wheelZooms(false, { altKey: false, ctrlKey: true }), true);
});

test('Use Smart Quotes opens after space or start and closes after a letter', () => {
  assert.equal(smartQuote('', '"'), '“');
  assert.equal(smartQuote('say ', '"'), '“');
  assert.equal(smartQuote('word', '"'), '”');
  assert.equal(smartQuote('it', "'"), '’');
  assert.equal(smartQuote('(', "'"), '‘');
  assert.equal(smartQuote('x', 'a'), 'a');
});

test('Color Theme sets the shell colors and Darkest restores the stylesheet', () => {
  const vars = new Map<string, string>();
  const style = { setProperty: (k: string, v: string) => { vars.set(k, v); }, removeProperty: (k: string) => { vars.delete(k); } };
  applyTheme('light', style);
  assert.equal(vars.get('--text'), themeVars('light')['--text']);
  applyTheme('dark', style);
  assert.equal(vars.has('--text'), false, 'a variable the theme does not set falls back to the stylesheet');
  assert.equal(vars.get('--bg'), themeVars('dark')['--bg']);
  applyTheme('darkest', style);
  assert.equal(vars.size, 0);
});
