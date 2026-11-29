import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPsd, writePsd, type Psd } from 'ag-psd';
import { initSync, Engine } from '../engine-pkg/photobaer_engine.js';
import { importPsd, exportPsd } from '../psd.ts';
import { psdResources, psdWithResource } from '../app/iccFiles.ts';
import { wavBytes, type StoredAudio } from '../app/timelinePersist.ts';
import type { Track, VideoTimeline } from '../app/videoTimeline.ts';
import { TIMELINE_RESOURCE, timelineIn } from './timeline.ts';

initSync({ module: readFileSync(new URL('../engine-pkg/photobaer_engine_bg.wasm', import.meta.url)) });

// Background, A and B: two top-level pixel layers over the Background.
function doc() {
  const e = new Engine(16, 16, 8);
  e.fill(1, 'pixels', 200, 200, 200, 255);
  const square = new Uint8Array(256 * 256 * 4);
  for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) square.set([255, 0, 0, 255], (y * 256 + x) * 4);
  const a = e.add_layer('A', 1), b = e.add_layer('B', a);
  e.set_tile_rgba8(a, 0, 0, square);
  e.set_tile_rgba8(b, 0, 0, square);
  return { e, ids: { Background: 1, A: a, B: b } as Record<string, number> };
}

const none = () => ({ position: null, opacity: null, style: null });
// Two keyed tracks (A a video clip with transitions, B a trimmed still), a work area and the playhead at 2 s.
function timeline(ids: Record<string, number>): VideoTimeline {
  const tracks: Track[] = [
    { id: ids.Background, start: 0, in: 0, out: 6, length: null, pos: [0, 0], box: null, keys: none(), fadeIn: null, fadeOut: null },
    {
      id: ids.A, start: 1, in: 0.5, out: 4, length: 7.25, pos: [3, -2], box: [5, 0, 4, 4],
      keys: {
        position: [{ t: 0.5, v: [0, 0], interp: 'linear' }, { t: 2, v: [3, -2], interp: 'hold' }],
        opacity: [{ t: 1, v: 0.25, interp: 'linear' }, { t: 3, v: 1, interp: 'linear' }], style: null,
      },
      fadeIn: { kind: 'crossFade', duration: 0.5 }, fadeOut: { kind: 'fadeBlack', duration: 1 },
    },
    {
      id: ids.B, start: 0.2, in: -0.5, out: 2, length: null, pos: [0, 0], box: [2, 2, 4, 4],
      keys: { position: null, opacity: null, style: [{ t: 0, v: true, interp: 'hold' }, { t: 1, v: false, interp: 'hold' }] },
      fadeIn: null, fadeOut: { kind: 'fade', duration: 0.25 },
    },
  ];
  return { duration: 6, fps: 30, workStart: 1, workEnd: 4.5, time: 2, tracks };
}

function audio(): StoredAudio {
  const pcm = [new Float32Array([0, 0.5, -0.5, 1]), new Float32Array([0.25, 0, -1, 0])];
  const bytes = wavBytes({ numberOfChannels: 2, sampleRate: 48000, length: 4, getChannelData: c => pcm[c] });
  return { volume: 0.8, mute: false, clips: [{ name: 'beep.wav', type: 'audio/wav', bytes, start: 0.75, in: 0.1, out: 1.4, volume: 0.5, mute: false, fadeIn: 0.2, fadeOut: 0.3 }] };
}

const namesOf = (e: Engine) => Object.fromEntries((JSON.parse(e.layers_json()) as { id: number; name: string }[]).map(n => [n.name, n.id]));
// Tracks keyed by layer name, for documents with different ids.
const byName = (vt: VideoTimeline, ids: Record<string, number>) => {
  const name = new Map(Object.entries(ids).map(([n, id]) => [id, n]));
  return { ...vt, tracks: vt.tracks.map(({ id, ...tr }) => ({ name: name.get(id), ...tr })) };
};
const withoutResource = (b: Uint8Array, rid: number) => {
  const r = [...psdResources(b)].find(([id]) => id === rid)!;
  const out = b.slice();
  out[r[1] + 4] = 0x0f; out[r[1] + 5] = 0xff;
  return out;
};

test('a video timeline with two keyed tracks, transitions, a work area and an audio clip round trips through PSD', () => {
  const { e, ids } = doc();
  const vt = timeline(ids), au = audio();
  const { bytes, warnings } = exportPsd(e, { video: vt, audio: au });
  e.free();
  assert.deepEqual(warnings, []);
  const r = importPsd(bytes);
  try {
    assert.equal(r.animation, null);
    assert.ok(r.video, 'the timeline is read back');
    assert.deepEqual(byName(r.video, namesOf(r.engine)), byName(vt, ids));
    assert.deepEqual(r.audio, au);
    assert.deepEqual(r.warnings, []);
  } finally {
    r.engine.free();
  }
});

test('the file carries Photoshop\'s Timeline Information resource and per-layer timeline metadata', () => {
  const { e, ids } = doc();
  const { bytes } = exportPsd(e, { video: timeline(ids), audio: audio() });
  e.free();
  const psd = readPsd(bytes, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true, throwForMissingFeatures: true });
  const F = (n: number) => ({ numerator: n, denominator: 600 });
  const ti = psd.imageResources!.timelineInformation!;
  assert.deepEqual({ ...ti, audioClipGroups: undefined }, {
    enabled: true, frameStep: F(20), frameRate: 30, time: F(1200), duration: F(3600), workInTime: F(600), workOutTime: F(2700),
    repeats: 1, hasMotion: true, globalTracks: [], audioClipGroups: undefined,
  });
  const clip = ti.audioClipGroups![0].audioClips[0];
  assert.equal(ti.audioClipGroups![0].muted, false);
  assert.deepEqual([clip.start, clip.inTime, clip.outTime, clip.muted, clip.audioLevel], [F(390), F(60), F(840), false, 0.5]);
  assert.deepEqual(clip.frameReader.link, { name: 'beep.wav', fullPath: 'beep.wav', relativePath: 'beep.wav' });
  const [bg, a, b] = psd.children!;
  assert.deepEqual([bg.timeline!.start, bg.timeline!.inTime, bg.timeline!.outTime, bg.timeline!.tracks], [F(0), F(0), F(3600), []]);
  assert.deepEqual([a.timeline!.start, a.timeline!.duration, a.timeline!.inTime, a.timeline!.outTime], [F(300), F(4350), F(300), F(2400)]);
  assert.deepEqual(a.timeline!.tracks!.map(t => [t.type, t.keys.map(k => [k.time.numerator, k.interpolation, k.type === 'opacity' ? k.value : k.type === 'position' ? [k.x, k.y] : null])]), [
    ['opacity', [[600, 'linear', 0.25], [1800, 'linear', 1]]],
    ['sheetPosition', [[300, 'linear', [0, 0]], [1200, 'hold', [3, -2]]]],
  ]);
  // A still clip trimmed before its content starts is stored from its in point.
  assert.deepEqual([b.timeline!.start, b.timeline!.duration, b.timeline!.inTime, b.timeline!.outTime], [F(120), F(1500), F(0), F(1500)]);
  assert.deepEqual(b.timeline!.tracks!.map(t => [t.type, t.keys.map(k => [k.time.numerator, k.type === 'style' ? !k.style?.disabled : null])]), [['style', [[300, true], [900, false]]]]);
  assert.ok([...psdResources(bytes)].some(([id]) => id === TIMELINE_RESOURCE), 'the photobaer block is written');
});

test('without the photobaer block the timeline opens from Photoshop\'s structures, frame accurate, without transitions or audio', () => {
  const { e, ids } = doc();
  const { bytes } = exportPsd(e, { video: timeline(ids), audio: audio() });
  e.free();
  const r = importPsd(withoutResource(bytes, TIMELINE_RESOURCE));
  try {
    const v = byName(r.video!, namesOf(r.engine));
    assert.deepEqual({ ...v, tracks: [] }, { duration: 6, fps: 30, workStart: 1, workEnd: 4.5, time: 2, tracks: [] });
    assert.deepEqual(v.tracks, [
      { name: 'Background', start: 0, in: 0, out: 6, length: null, pos: [0, 0], box: null, keys: none(), fadeIn: null, fadeOut: null },
      { name: 'A', start: 1, in: 0.5, out: 4, length: null, pos: [2, -1], box: null, keys: timeline(ids).tracks[1].keys, fadeIn: null, fadeOut: null },
      { name: 'B', start: 0.2, in: 0, out: 2.5, length: null, pos: [0, 0], box: null, keys: { position: null, opacity: null, style: [{ t: 0.5, v: true, interp: 'hold' }, { t: 1.5, v: false, interp: 'hold' }] }, fadeIn: null, fadeOut: null },
    ]);
    assert.equal(r.audio, null);
  } finally {
    r.engine.free();
  }
});

test('a PSD from another writer, with Photoshop\'s default Timeline Information but no timeline, opens without one', () => {
  const F = (n: number) => ({ numerator: n, denominator: 600 });
  const psd: Psd = {
    width: 8, height: 8,
    imageResources: { timelineInformation: { enabled: false, frameStep: F(20), frameRate: 30, time: F(0), duration: F(6000), workInTime: F(0), workOutTime: F(6000), repeats: 1, hasMotion: false, globalTracks: [], audioClipGroups: [] } },
    children: [{ name: 'L', left: 0, top: 0, right: 0, bottom: 0 }, { name: 'M', left: 0, top: 0, right: 0, bottom: 0 }],
  };
  const r = importPsd(new Uint8Array(writePsd(psd, { generateThumbnail: false })));
  try {
    assert.equal(r.video, null);
    assert.equal(r.audio, null);
    assert.deepEqual(r.warnings.filter(w => /timeline/.test(w)), []);
  } finally {
    r.engine.free();
  }
  const { e } = doc();
  const own = importPsd(exportPsd(e).bytes);
  e.free();
  assert.equal(own.video, null);
  own.engine.free();
});

test('a corrupt photobaer block or Timeline Information opens the document without the timeline and with a warning', () => {
  const { e, ids } = doc();
  const { bytes } = exportPsd(e, { video: timeline(ids), audio: audio() });
  e.free();
  for (const rid of [TIMELINE_RESOURCE, 1075]) {
    const bad = bytes.slice(), res = [...psdResources(bad)].find(([id]) => id === rid)!;
    bad.fill(0xff, res[3] + 8, res[3] + res[4]);
    const r = importPsd(bad);
    try {
      assert.equal(r.video, null, `resource ${rid}`);
      assert.equal(r.audio, null);
      assert.ok(r.warnings.some(w => /video timeline/.test(w)), r.warnings.join('; '));
      assert.deepEqual(Object.keys(namesOf(r.engine)), ['Background', 'A', 'B']);
    } finally {
      r.engine.free();
    }
  }
});

test('a photobaer block that no longer matches Photoshop\'s structures gives way to them', () => {
  const { e, ids } = doc();
  const { bytes } = exportPsd(e, { video: timeline(ids) });
  e.free();
  const psd = readPsd(bytes, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true });
  psd.imageResources!.timelineInformation!.duration = { numerator: 4800, denominator: 600 };
  const warnings: string[] = [];
  const r = timelineIn(psd, psd.children!.map((l, i) => [l, i + 10]), bytes, w => warnings.push(w));
  assert.equal(r?.video.duration, 8);
  assert.deepEqual(r?.video.tracks.map(t => [t.id, t.fadeOut]), [[10, null], [11, null], [12, null]]);
  assert.ok(warnings.some(w => /timeline/.test(w)));
});

test('fields the model does not know yet, like a clip list per track, survive the PSD round trip', () => {
  const { e, ids } = doc();
  const vt = timeline(ids) as VideoTimeline & { loop?: boolean };
  vt.loop = true;
  (vt.tracks[1] as Track & { clips?: unknown[] }).clips = [{ start: 1, in: 0.5, out: 4 }, { start: 5, in: 0, out: 1, label: 'x' }];
  const r = importPsd(exportPsd(e, { video: vt }).bytes);
  e.free();
  try {
    assert.deepEqual(byName(r.video!, namesOf(r.engine)), byName(vt, ids));
  } finally {
    r.engine.free();
  }
});

test('frame rates that do not divide 600 keep exact frame times', () => {
  const { e, ids } = doc();
  const vt = { ...timeline(ids), fps: 29.97, time: 61 / 29.97, workStart: 10 / 29.97 };
  const psd = readPsd(exportPsd(e, { video: vt }).bytes, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true });
  e.free();
  const ti = psd.imageResources!.timelineInformation!;
  assert.deepEqual([ti.frameStep, ti.time, ti.workInTime], [{ numerator: 1001, denominator: 30000 }, { numerator: 61061, denominator: 30000 }, { numerator: 10010, denominator: 30000 }]);
});

test('a photobaer block with a huge crafted sizes list is rejected quickly', () => {
  const { e, ids } = doc();
  const { bytes } = exportPsd(e, { video: timeline(ids), audio: audio() });
  e.free();
  const [, , , d, n] = [...psdResources(bytes)].find(([id]) => id === TIMELINE_RESOURCE)!;
  const block = bytes.subarray(d, d + n), jl = new DataView(block.buffer, block.byteOffset).getUint32(8);
  const json = JSON.parse(new TextDecoder().decode(block.subarray(12, 12 + jl)));
  json.audio.clips = [];
  json.sizes = new Array(1_000_000).fill(0);
  const j = new TextEncoder().encode(JSON.stringify(json)), crafted = new Uint8Array(12 + j.length);
  crafted.set(block.subarray(0, 8));
  new DataView(crafted.buffer).setUint32(8, j.length);
  crafted.set(j, 12);
  const file = psdWithResource(bytes, TIMELINE_RESOURCE, crafted);
  const psd = readPsd(file, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true });
  const warnings: string[] = [], t0 = performance.now();
  const r = timelineIn(psd, psd.children!.map((l, i) => [l, i + 10]), file, w => warnings.push(w));
  assert.ok(performance.now() - t0 < 2000, 'no quadratic scan of sizes');
  assert.equal(r, null);
  assert.ok(warnings.some(w => /video timeline/.test(w)), warnings.join('; '));
});

test('audio clips round trip through PSD when no track maps to a top-level layer', () => {
  const { e, ids } = doc();
  const vt = { ...timeline(ids), tracks: [] }, au = audio();
  const r = importPsd(exportPsd(e, { video: vt, audio: au }).bytes);
  e.free();
  try {
    assert.deepEqual(r.video, vt);
    assert.deepEqual(r.audio, au);
    assert.deepEqual(r.warnings, []);
  } finally {
    r.engine.free();
  }
});
