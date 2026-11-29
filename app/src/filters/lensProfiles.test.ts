import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exifNumber, matchLenses, parseLensfun, profileAt } from './lensProfiles.ts';

const XML = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE lensdatabase SYSTEM "lensfun-database.dtd">
<lensdatabase version="1">
  <!-- a body and two lenses -->
  <camera>
    <maker>Canon</maker>
    <model>Canon EOS 450D</model>
    <model lang="de">EOS 450D (de)</model>
    <mount>Canon EF-S</mount>
    <cropfactor>1.6</cropfactor>
  </camera>
  <camera>
    <maker>Ricoh</maker>
    <model>GR</model>
    <mount>ricohGR</mount>
    <cropfactor>1.5</cropfactor>
  </camera>
  <lens>
    <maker>Canon</maker>
    <model>Canon EF-S 18-55mm f/3.5-5.6 IS</model>
    <mount>Canon EF-S</mount>
    <cropfactor>1.611</cropfactor>
    <calibration>
      <distortion model="ptlens" focal="18" a="0.02" b="-0.06" c="0"/>
      <distortion model="ptlens" focal="55" a="0.0" b="0.01" c="0"/>
      <tca model="linear" focal="18" kr="1.0004" kb="0.9996"/>
      <tca model="poly3" focal="55" vr="1.0002" br="0.0001" vb="0.9998" bb="-0.0001"/>
      <vignetting model="pa" focal="18" aperture="3.5" distance="10" k1="-0.6" k2="0.2" k3="-0.1"/>
      <vignetting model="pa" focal="18" aperture="3.5" distance="1000" k1="-0.5" k2="0.1" k3="0"/>
      <vignetting model="pa" focal="18" aperture="8" distance="1000" k1="-0.2" k2="0" k3="0"/>
      <vignetting model="pa" focal="55" aperture="5.6" distance="1000" k1="-0.3" k2="0" k3="0"/>
    </calibration>
  </lens>
  <lens>
    <maker>Ricoh</maker>
    <model>fixed lens</model>
    <mount>ricohGR</mount>
    <calibration><distortion model="poly3" focal="18.3" k1="-0.01"/></calibration>
  </lens>
  <lens><maker>Sigma &amp; Co</maker><model>Sigma 10-20mm f/4-5.6 EX DC</model><mount>Canon EF</mount></lens>
</lensdatabase>`;

test('parses lensfun lenses, cameras and calibration models', () => {
  const lib = parseLensfun(XML);
  assert.equal(lib.cameras.length, 2);
  assert.equal(lib.cameras[0].model, 'Canon EOS 450D', 'the untranslated model');
  assert.equal(lib.lenses.length, 3);
  const [l] = lib.lenses;
  assert.deepEqual(l.distortion[0], { focal: 18, model: 'ptlens', k: [0.02, -0.06, 0] });
  assert.deepEqual(l.tca[0].v, [1.0004, 0, 0, 0.9996, 0, 0], 'linear TCA as poly3');
  assert.deepEqual(l.tca[1].v, [1.0002, 0, 0.0001, 0.9998, 0, -0.0001]);
  assert.equal(l.vignetting.length, 4);
  assert.deepEqual(lib.lenses[1].distortion[0].k, [-0.01, 0, 0]);
  assert.equal(lib.lenses[2].maker, 'Sigma & Co');
  assert.throws(() => parseLensfun('<lens><model>x</lens>'));
  assert.throws(() => parseLensfun('<profiles/>'), /lensdatabase/);
});

test('matches on LensModel, or the fixed lens of a matched camera', () => {
  const lib = parseLensfun(XML);
  assert.equal(matchLenses(lib, { Make: 'Canon', Model: 'Canon EOS 450D', LensModel: 'EF-S18-55mm f/3.5-5.6 IS' })[0]?.model, 'Canon EF-S 18-55mm f/3.5-5.6 IS');
  assert.equal(matchLenses(lib, { Make: 'Canon', Model: 'Canon EOS 450D', LensModel: 'Canon EF-S 18-55mm f/3.5-5.6 IS' })[0]?.model, 'Canon EF-S 18-55mm f/3.5-5.6 IS');
  assert.equal(matchLenses(lib, { Make: 'RICOH IMAGING COMPANY, LTD.', Model: 'GR' })[0]?.model, 'fixed lens');
  assert.deepEqual(matchLenses(lib, { Make: 'Nikon', Model: 'D750', LensModel: 'AF-S Nikkor 50mm f/1.8G' }), []);
  assert.deepEqual(matchLenses(lib, {}), [], 'no camera data, no match');
});

test('interpolates between calibrated focal lengths and picks the nearest aperture', () => {
  const [l] = parseLensfun(XML).lenses;
  const mid = profileAt(l, 36.5, 4);
  assert.equal(mid.model, 'ptlens');
  assert.deepEqual(mid.k, [0.01, -0.025, 0], 'halfway between 18 and 55 mm');
  assert.deepEqual(mid.tca, [1.0003, 0, 0.00005, 0.9997, 0, -0.00005]);
  assert.deepEqual(profileAt(l, 18, 4).vig, [-0.5, 0.1, 0], 'f/4 takes the f/3.5 entry at the farthest distance');
  assert.deepEqual(profileAt(l, 18, 11).vig, [-0.2, 0, 0], 'f/11 takes f/8');
  assert.deepEqual(profileAt(l, 10, null).k, [0.02, -0.06, 0], 'below the range: the shortest calibration');
  const off = profileAt(l, 18, 4, { geometric: false, chromatic: true, vignette: false });
  assert.equal(off.geometric, false);
  assert.equal(exifNumber('180/10'), 18);
  assert.equal(exifNumber('5.6'), 5.6);
  assert.equal(exifNumber('0/0'), null);
});
