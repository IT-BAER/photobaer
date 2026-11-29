import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CMYK_SPACES, COLOR_PRESETS, DEFAULT_COLOR_SETTINGS, GRAY_SPACES, RGB_SPACES, matchPreset, openAction, parseColorSettings, pasteAction } from './colorSettings.ts';

const SWOP3 = 'U.S. SWOP Coated Grade 3 (CGATS TR 003)';
const SWOP5 = 'U.S. SWOP Coated Grade 5 (CGATS TR 005)';

test('the SWOP profiles are CMYK working spaces after the analytic default', () => {
  assert.deepEqual(CMYK_SPACES, ['Coated Offset CMYK (analytic)', 'Uncoated Offset CMYK (analytic)', SWOP3, SWOP5]);
  assert.equal(DEFAULT_COLOR_SETTINGS.cmyk, 'Coated Offset CMYK (analytic)');
  assert.equal(parseColorSettings(JSON.stringify({ ...DEFAULT_COLOR_SETTINGS, cmyk: SWOP5 })).cmyk, SWOP5);
});

test('legacy presets: older Photoshop settings with the closest available working spaces', () => {
  assert.deepEqual(COLOR_PRESETS.filter(p => !p.legacy).map(p => p.name),
    ['North America General Purpose 2', 'North America Prepress 2', 'North America Web/Internet', 'Monitor Color']);
  const legacy = COLOR_PRESETS.filter(p => p.legacy);
  assert.deepEqual(legacy.map(p => p.name), [
    'Emulate Photoshop 4', 'Photoshop 5 Default Spaces', 'U.S. Prepress Defaults', 'Web Graphics Defaults',
    'Europe Prepress Defaults', 'Japan Prepress Defaults', 'Color Management Off',
  ]);
  const of = (name: string) => {
    const s = legacy.find(p => p.name === name)!.settings;
    return [s.rgb, s.cmyk, s.gray, s.rgbPolicy, s.grayPolicy, s.askWhenOpening, s.askWhenPasting, s.askWhenMissing, s.intent];
  };
  const srgb = 'sRGB IEC61966-2.1', adobe = 'Adobe RGB (1998)';
  assert.deepEqual(of('Emulate Photoshop 4'), [srgb, SWOP5, 'Gray Gamma 1.8', 'off', 'off', false, false, false, 'relativeColorimetric']);
  assert.deepEqual(of('Photoshop 5 Default Spaces'), [srgb, SWOP5, 'Gray Gamma 2.2', 'preserveEmbedded', 'preserveEmbedded', true, false, false, 'relativeColorimetric']);
  assert.deepEqual(of('U.S. Prepress Defaults'), [adobe, SWOP5, 'Dot Gain 20%', 'preserveEmbedded', 'preserveEmbedded', true, true, true, 'relativeColorimetric']);
  assert.deepEqual(of('Web Graphics Defaults'), [srgb, SWOP5, 'Gray Gamma 2.2', 'preserveEmbedded', 'preserveEmbedded', false, false, false, 'relativeColorimetric']);
  assert.deepEqual(of('Europe Prepress Defaults'), [adobe, SWOP3, 'Dot Gain 15%', 'preserveEmbedded', 'preserveEmbedded', true, true, true, 'relativeColorimetric']);
  assert.deepEqual(of('Japan Prepress Defaults'), [adobe, SWOP3, 'Dot Gain 15%', 'preserveEmbedded', 'preserveEmbedded', true, true, true, 'perceptual']);
  assert.deepEqual(of('Color Management Off'), [srgb, SWOP5, 'Gray Gamma 2.2', 'off', 'off', false, false, false, 'relativeColorimetric']);
  for (const p of COLOR_PRESETS) {
    assert.equal(matchPreset(p.settings), p.name, `${p.name} is recognized as itself`);
    assert.deepEqual(parseColorSettings(JSON.stringify(p.settings)), p.settings, `${p.name} uses only known spaces`);
    assert.ok(RGB_SPACES.includes(p.settings.rgb) && CMYK_SPACES.includes(p.settings.cmyk) && GRAY_SPACES.includes(p.settings.gray));
  }
});

test('open policies: keep, convert, discard and the ask cases', () => {
  const s = { ...DEFAULT_COLOR_SETTINGS, rgb: 'sRGB IEC61966-2.1' };
  assert.equal(openAction({ ...s, rgbPolicy: 'preserveEmbedded' }, 'Adobe RGB (1998)'), 'keep');
  assert.equal(openAction({ ...s, rgbPolicy: 'convertToWorking' }, 'Adobe RGB (1998)'), 'convert');
  assert.equal(openAction({ ...s, rgbPolicy: 'off' }, 'Adobe RGB (1998)'), 'discard');
  assert.equal(openAction({ ...s, rgbPolicy: 'off' }, 'sRGB IEC61966-2.1'), 'keep', 'a profile equal to the working space stays');
  assert.equal(openAction({ ...s, askWhenOpening: true }, 'Adobe RGB (1998)'), 'ask');
  assert.equal(openAction({ ...s, askWhenOpening: true }, 'sRGB IEC61966-2.1'), 'keep');
  assert.equal(openAction(s, null), 'leave');
  assert.equal(openAction({ ...s, askWhenMissing: true }, null), 'ask');
  assert.equal(openAction({ ...s, askWhenMissing: true, rgbPolicy: 'off' }, null), 'leave');
  assert.equal(openAction({ ...s, askWhenOpening: true, rgbPolicy: 'convertToWorking' }, 'Adobe RGB (1998)', false), 'convert', 'without asking, the policy decides');
  assert.equal(openAction({ ...s, askWhenMissing: true }, null, false), 'leave');
});

test('gray files follow the Gray policy and working Gray', () => {
  const s = { ...DEFAULT_COLOR_SETTINGS, gray: 'Dot Gain 20%', rgbPolicy: 'off' as const };
  assert.equal(openAction(s, 'Dot Gain 20%', true, 'gray'), 'keep');
  assert.equal(openAction({ ...s, grayPolicy: 'preserveEmbedded' }, 'Gray Gamma 2.2', true, 'gray'), 'keep');
  assert.equal(openAction({ ...s, grayPolicy: 'convertToWorking' }, 'Gray Gamma 2.2', true, 'gray'), 'convert');
  assert.equal(openAction({ ...s, grayPolicy: 'off', rgbPolicy: 'preserveEmbedded' }, 'Gray Gamma 2.2', true, 'gray'), 'discard');
  assert.equal(openAction({ ...s, askWhenOpening: true }, 'Gray Gamma 2.2', true, 'gray'), 'ask');
  assert.equal(openAction({ ...s, askWhenMissing: true }, null, true, 'gray'), 'ask', 'the Gray policy is on');
  assert.equal(openAction({ ...s, askWhenMissing: true, grayPolicy: 'off' }, null, true, 'gray'), 'leave');
});

test('paste policies: numbers kept unless both sides are managed and differ', () => {
  const s = DEFAULT_COLOR_SETTINGS;
  assert.equal(pasteAction(s, 'Adobe RGB (1998)', 'sRGB IEC61966-2.1'), 'convert');
  assert.equal(pasteAction(s, 'sRGB IEC61966-2.1', 'sRGB IEC61966-2.1'), 'keep');
  assert.equal(pasteAction(s, null, 'sRGB IEC61966-2.1'), 'keep', 'untagged source');
  assert.equal(pasteAction(s, 'Adobe RGB (1998)', null), 'keep', 'untagged document');
  assert.equal(pasteAction({ ...s, rgbPolicy: 'off' }, 'Adobe RGB (1998)', 'sRGB IEC61966-2.1'), 'keep');
  assert.equal(pasteAction({ ...s, rgbPolicy: 'off' }, 'Gray Gamma 2.2', 'Dot Gain 20%', true, 'gray'), 'convert', 'the Gray policy');
  assert.equal(pasteAction({ ...s, askWhenPasting: true }, 'Adobe RGB (1998)', 'sRGB IEC61966-2.1'), 'ask');
  assert.equal(pasteAction({ ...s, askWhenPasting: true }, 'Adobe RGB (1998)', 'sRGB IEC61966-2.1', false), 'convert');
});

test('stored settings are checked field by field and presets are recognized', () => {
  assert.deepEqual(parseColorSettings(null), DEFAULT_COLOR_SETTINGS);
  assert.deepEqual(parseColorSettings('{broken'), DEFAULT_COLOR_SETTINGS);
  const web = COLOR_PRESETS.find(p => p.name === 'North America Web/Internet')!;
  assert.deepEqual(parseColorSettings(JSON.stringify(web.settings)), web.settings);
  const bad = parseColorSettings(JSON.stringify({ ...web.settings, rgb: 'Nonexistent RGB', intent: 'loud', bpc: 'yes' }));
  assert.equal(bad.rgb, DEFAULT_COLOR_SETTINGS.rgb);
  assert.equal(bad.intent, DEFAULT_COLOR_SETTINGS.intent);
  assert.equal(bad.bpc, DEFAULT_COLOR_SETTINGS.bpc);
  const loaded = JSON.stringify({ ...web.settings, rgb: 'Display Q3', gray: 'Display Q3' });
  assert.equal(parseColorSettings(loaded, { rgb: ['Display Q3'] }).rgb, 'Display Q3', 'a loaded RGB profile is a working space');
  assert.equal(parseColorSettings(loaded, { rgb: ['Display Q3'] }).gray, DEFAULT_COLOR_SETTINGS.gray, 'but not as Gray');
  assert.equal(parseColorSettings(loaded).rgb, DEFAULT_COLOR_SETTINGS.rgb);
  const de = parseColorSettings(JSON.stringify({ ...web.settings, desaturateOn: true, desaturateBy: 35 }));
  assert.deepEqual([de.desaturateOn, de.desaturateBy], [true, 35]);
  assert.equal(parseColorSettings(JSON.stringify({ ...web.settings, desaturateBy: 0 })).desaturateBy, DEFAULT_COLOR_SETTINGS.desaturateBy, '1 to 100 %');
  const bg = parseColorSettings(JSON.stringify({ ...web.settings, blendGammaOn: true, blendGamma: 1.5, askWhenPasting: true }));
  assert.deepEqual([bg.blendGammaOn, bg.blendGamma, bg.askWhenPasting], [true, 1.5, true]);
  assert.equal(parseColorSettings(JSON.stringify({ ...web.settings, blendGamma: 2.5 })).blendGamma, 1, '1.00 to 2.20');
  assert.equal(matchPreset({ ...web.settings, blendGammaOn: true }), 'Custom');
  assert.equal(matchPreset(web.settings), web.name);
  assert.equal(matchPreset({ ...web.settings, dither: !web.settings.dither }), 'Custom');
});
