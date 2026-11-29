// Builds the built-in U.S. SWOP CMYK profiles (engine/src/icc/swop-grade3.icc, swop-grade5.icc) from the
// characterization data of CGATS/SWOP TR 003-2007 (Grade 3 coated) and TR 005-2007 (Grade 5 coated):
//   node scripts/swop-profiles.mjs <TR003_Char_Data.csv> <TR005_Char_Data.csv> [accuracy-report.txt]
// The CSV files come with the Technical Reports (CGATS.17 text, IT8.7/4 target, D50 2 degree, white backing).
// Profiles: ICC v2 output class, Lab PCS, lut16 tables. A2B is a smooth least-squares fit of the patches on a
// regular grid; B2A inverts it per Lab grid node with medium gray component replacement and the SWOP ink limits.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const D50 = [0.9642, 1, 0.8249];
// A2B: CMYK grid points per axis; B2A: Lab grid points per axis.
const A2B_GRID = 11;
const B2A_GRID = 33;
const SHAPER_ENTRIES = 1024;
// Smoothness weight of the grid fit (second differences between neighbouring nodes, in Lab units).
const SMOOTH = 0.02;
// SWOP total area coverage and black limit (fractions); TR 003 / TR 005 give characterization data only.
const TAC = 3.0;
const K_MAX = 1.0;
const K_AIM_MAX = 0.85;
// Medium GCR: black starts where the gray component of the CMY-only separation passes GCR_START.
const GCR_START = 0.25;
const GCR_POWER = 1.5;
// How strongly the separation keeps to the black aim, per unit of black, against Lab error.
const K_WEIGHT = 2.0;

const PROFILES = [
  {
    file: 'swop-grade3.icc',
    name: 'U.S. SWOP Coated Grade 3 (CGATS TR 003)',
    report: 'CGATS/SWOP TR 003-2007',
    paper: 'U.S. Grade 3 coated',
  },
  {
    file: 'swop-grade5.icc',
    name: 'U.S. SWOP Coated Grade 5 (CGATS TR 005)',
    report: 'CGATS/SWOP TR 005-2007',
    paper: 'U.S. Grade 5 coated',
  },
];

// ---------- color math ----------

const labF = t => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
const labFInv = t => (t > 6 / 29 ? t * t * t : (116 * t - 16) / (24389 / 27));

function xyzToLab(x) {
  const f = [0, 1, 2].map(i => labF(x[i] / D50[i]));
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
}

function labToXyz([l, a, b]) {
  const fy = (l + 16) / 116;
  return [labFInv(fy + a / 500) * D50[0], labFInv(fy) * D50[1], labFInv(fy - b / 200) * D50[2]];
}

function deltaE2000(p, q) {
  const [l1, a1, b1] = p, [l2, a2, b2] = q;
  const rad = Math.PI / 180;
  const c1 = Math.hypot(a1, b1), c2 = Math.hypot(a2, b2);
  const cm = (c1 + c2) / 2;
  const g = 0.5 * (1 - Math.sqrt(cm ** 7 / (cm ** 7 + 25 ** 7)));
  const a1p = a1 * (1 + g), a2p = a2 * (1 + g);
  const c1p = Math.hypot(a1p, b1), c2p = Math.hypot(a2p, b2);
  const h = (b, a) => { if (a === 0 && b === 0) return 0; const v = Math.atan2(b, a) / rad; return v < 0 ? v + 360 : v; };
  const h1 = h(b1, a1p), h2 = h(b2, a2p);
  const dl = l2 - l1, dc = c2p - c1p;
  let dh = 0;
  if (c1p * c2p !== 0) { dh = h2 - h1; if (dh > 180) dh -= 360; else if (dh < -180) dh += 360; }
  const dH = 2 * Math.sqrt(c1p * c2p) * Math.sin(dh * rad / 2);
  const lm = (l1 + l2) / 2, cmp = (c1p + c2p) / 2;
  let hm = h1 + h2;
  if (c1p * c2p !== 0) { hm = Math.abs(h1 - h2) > 180 ? (h1 + h2 < 360 ? (h1 + h2 + 360) / 2 : (h1 + h2 - 360) / 2) : (h1 + h2) / 2; }
  const t = 1 - 0.17 * Math.cos((hm - 30) * rad) + 0.24 * Math.cos(2 * hm * rad) + 0.32 * Math.cos((3 * hm + 6) * rad) - 0.2 * Math.cos((4 * hm - 63) * rad);
  const sl = 1 + 0.015 * (lm - 50) ** 2 / Math.sqrt(20 + (lm - 50) ** 2);
  const sc = 1 + 0.045 * cmp, sh = 1 + 0.015 * cmp * t;
  const rt = -2 * Math.sqrt(cmp ** 7 / (cmp ** 7 + 25 ** 7)) * Math.sin(60 * Math.exp(-(((hm - 275) / 25) ** 2)) * rad);
  return Math.sqrt((dl / sl) ** 2 + (dc / sc) ** 2 + (dH / sh) ** 2 + rt * (dc / sc) * (dH / sh));
}

const de76 = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
const clamp01 = v => Math.min(1, Math.max(0, v));

// ---------- CGATS.17 ----------

function parseCgats(text) {
  const lines = text.split(/\r?\n/);
  let fields = null, wantFields = false, inData = false;
  const rows = [];
  for (const line of lines) {
    const first = line.split(',')[0].trim();
    if (wantFields) { fields = first.split(/\s+/); wantFields = false; continue; }
    if (first === 'BEGIN_DATA_FORMAT') { wantFields = true; continue; }
    if (first === 'BEGIN_DATA') { inData = true; continue; }
    if (first === 'END_DATA') break;
    if (!inData || !fields) continue;
    const cells = line.includes(',') ? line.split(',') : line.trim().split(/\s+/);
    const v = Object.fromEntries(fields.map((f, i) => [f, Number(cells[i])]));
    if (!Number.isFinite(v.CMYK_C)) continue;
    rows.push({
      cmyk: [v.CMYK_C, v.CMYK_M, v.CMYK_Y, v.CMYK_K].map(x => x / 100),
      xyz: [v.XYZ_X, v.XYZ_Y, v.XYZ_Z].map(x => x / 100),
      lab: [v.LAB_L, v.LAB_A, v.LAB_B],
    });
  }
  if (!fields || rows.length === 0) throw new Error('no CGATS data found');
  return rows;
}

// ---------- engine-equal table evaluation ----------

const u16 = v => Math.round(clamp01(v) * 65535);

function interp(table, t) {
  const n = table.length;
  const x = clamp01(t) * (n - 1);
  const i = Math.min(Math.floor(x), n - 2);
  return table[i] + (table[i + 1] - table[i]) * (x - i);
}

// lut16 Lab encoding (ICC v2): L 0..100 -> 0..0xff00, a and b -128..127.996 -> 0..0xffff.
const encodeLab = ([l, a, b]) => [Math.round(Math.min(65280, Math.max(0, l * 652.8))), Math.round(Math.min(65535, Math.max(0, (a + 128) * 256))), Math.round(Math.min(65535, Math.max(0, (b + 128) * 256)))];
// As the engine decodes a v2 lut16 Lab value read as v / 65535.
const decodeLab = e => [e[0] * 256 / 255 * 100, e[1] * 256 - 128, e[2] * 256 - 128];

function multilinearCorners(u, g) {
  const base = [], frac = [];
  for (let a = 0; a < 4; a++) {
    const c = clamp01(u[a]) * (g - 1);
    const i = Math.min(Math.floor(c), g - 2);
    base.push(i);
    frac.push(c - i);
  }
  const idx = new Int32Array(16), w = new Float64Array(16);
  for (let corner = 0; corner < 16; corner++) {
    let weight = 1, n = 0;
    for (let a = 0; a < 4; a++) {
      const h = (corner >> (3 - a)) & 1;
      weight *= h ? frac[a] : 1 - frac[a];
      n = n * g + base[a] + h;
    }
    idx[corner] = n;
    w[corner] = weight;
  }
  return { idx, w };
}

// ---------- A2B: shapers and the grid fit ----------

function shaperGamma(rows, channel) {
  const ramp = rows.filter(r => r.cmyk.every((v, i) => i === channel || v === 0)).sort((p, q) => p.cmyk[channel] - q.cmyk[channel]);
  const pts = [];
  let s = 0;
  for (let i = 0; i < ramp.length; i++) {
    if (i > 0) s += de76(ramp[i].lab, ramp[i - 1].lab);
    pts.push([ramp[i].cmyk[channel], s]);
  }
  const total = s;
  // Half perceptual (Delta E along the ramp), half linear, so dark overprints keep grid nodes too.
  const target = pts.map(([v, d]) => [v, 0.5 * d / total + 0.5 * v]);
  let best = [Infinity, 1];
  for (let gm = 0.3; gm <= 1.0001; gm += 0.005) {
    const err = target.reduce((e, [v, t]) => e + (v ** gm - t) ** 2, 0);
    if (err < best[0]) best = [err, gm];
  }
  return best[1];
}

function fitGrid(samples, g, smooth) {
  const n = g ** 4;
  const strides = [g ** 3, g ** 2, g, 1];
  const coord = node => [0, 1, 2, 3].map(a => Math.floor(node / strides[a]) % g);
  // A x = B^T B x + smooth * sum_a D_a^T D_a x, with D_a the second difference along axis a.
  const apply = (x, out) => {
    out.fill(0);
    for (const s of samples) {
      let p0 = 0, p1 = 0, p2 = 0;
      for (let c = 0; c < 16; c++) { const j = s.idx[c] * 3, w = s.w[c]; p0 += w * x[j]; p1 += w * x[j + 1]; p2 += w * x[j + 2]; }
      for (let c = 0; c < 16; c++) { const j = s.idx[c] * 3, w = s.w[c]; out[j] += w * p0; out[j + 1] += w * p1; out[j + 2] += w * p2; }
    }
    for (let node = 0; node < n; node++) {
      const cd = coord(node);
      for (let a = 0; a < 4; a++) {
        if (cd[a] === 0 || cd[a] === g - 1) continue;
        const st = strides[a], lo = (node - st) * 3, mid = node * 3, hi = (node + st) * 3;
        for (let k = 0; k < 3; k++) {
          const r = smooth * (x[lo + k] - 2 * x[mid + k] + x[hi + k]);
          out[lo + k] += r; out[mid + k] -= 2 * r; out[hi + k] += r;
        }
      }
    }
  };
  const rhs = new Float64Array(n * 3);
  const diag = new Float64Array(n * 3);
  for (const s of samples) {
    for (let c = 0; c < 16; c++) {
      const j = s.idx[c] * 3, w = s.w[c];
      for (let k = 0; k < 3; k++) { rhs[j + k] += w * s.lab[k]; diag[j + k] += w * w; }
    }
  }
  for (let node = 0; node < n; node++) {
    const cd = coord(node);
    let d = 0;
    for (let a = 0; a < 4; a++) {
      if (cd[a] > 0 && cd[a] < g - 1) d += 4;
      if (cd[a] > 1) d += 1;
      if (cd[a] < g - 2) d += 1;
    }
    for (let k = 0; k < 3; k++) diag[node * 3 + k] += smooth * d;
  }
  // Preconditioned conjugate gradients from mid gray.
  const x = new Float64Array(n * 3);
  for (let node = 0; node < n; node++) x[node * 3] = 50;
  const ax = new Float64Array(n * 3);
  apply(x, ax);
  const r = rhs.map((v, i) => v - ax[i]);
  const z = r.map((v, i) => v / diag[i]);
  const p = Float64Array.from(z);
  let rz = r.reduce((s, v, i) => s + v * z[i], 0);
  const r0 = Math.sqrt(r.reduce((s, v) => s + v * v, 0));
  const ap = new Float64Array(n * 3);
  for (let it = 0; it < 20000; it++) {
    apply(p, ap);
    const alpha = rz / p.reduce((s, v, i) => s + v * ap[i], 0);
    let rr = 0;
    for (let i = 0; i < x.length; i++) { x[i] += alpha * p[i]; r[i] -= alpha * ap[i]; rr += r[i] * r[i]; }
    if (Math.sqrt(rr) < 1e-9 * r0) break;
    let rzNew = 0;
    for (let i = 0; i < x.length; i++) { z[i] = r[i] / diag[i]; rzNew += r[i] * z[i]; }
    const beta = rzNew / rz;
    rz = rzNew;
    for (let i = 0; i < x.length; i++) p[i] = z[i] + beta * p[i];
  }
  return x;
}

// ---------- B2A: separation ----------

// Euclidean projection onto 0 <= x <= hi and sum(x) <= cap.
function project(x, hi, cap) {
  const c = x.map((v, i) => Math.min(hi[i], Math.max(0, v)));
  if (c.reduce((s, v) => s + v, 0) <= cap) return c;
  let lo = 0, up = Math.max(...x);
  for (let it = 0; it < 60; it++) {
    const t = (lo + up) / 2;
    const s = x.reduce((a, v, i) => a + Math.min(hi[i], Math.max(0, v - t)), 0);
    if (s > cap) lo = t; else up = t;
  }
  return x.map((v, i) => Math.min(hi[i], Math.max(0, v - up)));
}

function solve4(n, a) {
  // Gaussian elimination with partial pivoting on an n x n system `a` (rows with the right side appended).
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    if (Math.abs(a[c][c]) < 1e-15) return null;
    for (let r = c + 1; r < n; r++) {
      const f = a[r][c] / a[c][c];
      for (let k = c; k <= n; k++) a[r][k] -= f * a[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = a[r][n];
    for (let k = r + 1; k < n; k++) s -= a[r][k] * x[k];
    x[r] = s / a[r][r];
  }
  return x;
}

// Levenberg-Marquardt on the projected variables: `res(x)` returns the residual vector.
function minimize(res, x0, hi, cap) {
  let x = project(x0, hi, cap);
  let r = res(x);
  let cost = r.reduce((s, v) => s + v * v, 0);
  let mu = 1e-3;
  const n = x.length;
  for (let it = 0; it < 60; it++) {
    const jac = [];
    for (let i = 0; i < n; i++) {
      const h = x[i] > hi[i] - 1e-3 ? -1e-4 : 1e-4;
      const xh = x.slice();
      xh[i] += h;
      const rh = res(xh);
      jac.push(rh.map((v, k) => (v - r[k]) / h));
    }
    const jtj = [...Array(n)].map((_, i) => [...Array(n)].map((__, j) => jac[i].reduce((s, v, k) => s + v * jac[j][k], 0)));
    const jtr = [...Array(n)].map((_, i) => jac[i].reduce((s, v, k) => s + v * r[k], 0));
    let improved = false;
    for (let tries = 0; tries < 8; tries++) {
      const m = jtj.map((row, i) => [...row.map((v, j) => v + (i === j ? mu * (1 + v) : 0)), -jtr[i]]);
      const d = solve4(n, m);
      if (!d) { mu *= 10; continue; }
      const xn = project(x.map((v, i) => v + d[i]), hi, cap);
      const rn = res(xn);
      const cn = rn.reduce((s, v) => s + v * v, 0);
      if (cn < cost - 1e-12) {
        const gain = cost - cn;
        x = xn; r = rn; cost = cn; mu = Math.max(mu / 3, 1e-7); improved = true;
        if (gain < 1e-10) return { x, cost };
        break;
      }
      mu *= 4;
    }
    if (!improved) break;
  }
  return { x, cost };
}

function buildProfile(rows, meta) {
  const paperRows = rows.filter(r => r.cmyk.every(v => v === 0));
  const paper = [0, 1, 2].map(i => paperRows.reduce((s, r) => s + r.xyz[i], 0) / paperRows.length);
  const relLab = xyz => xyzToLab(xyz.map((v, i) => v * D50[i] / paper[i]));
  const absLab = lab => xyzToLab(labToXyz(lab).map((v, i) => v * paper[i] / D50[i]));

  const gammas = [0, 1, 2, 3].map(c => shaperGamma(rows, c));
  const shaperU16 = gammas.map(gm => Array.from({ length: SHAPER_ENTRIES }, (_, i) => u16((i / (SHAPER_ENTRIES - 1)) ** gm)));
  const shapers = shaperU16.map(t => t.map(v => v / 65535));
  const shape = cmyk => cmyk.map((v, i) => interp(shapers[i], v));

  const g = A2B_GRID;
  const samples = rows.map(r => ({ ...multilinearCorners(shape(r.cmyk), g), lab: relLab(r.xyz) }));
  const fit = fitGrid(samples, g, SMOOTH);
  const a2bU16 = new Uint16Array(fit.length);
  for (let node = 0; node < fit.length / 3; node++) a2bU16.set(encodeLab([fit[node * 3], fit[node * 3 + 1], fit[node * 3 + 2]]), node * 3);
  const a2b = Float64Array.from(a2bU16, v => v / 65535);
  // Device CMYK -> relative Lab exactly as the engine evaluates the written A2B table.
  const forward = cmyk => {
    const { idx, w } = multilinearCorners(shape(cmyk), g);
    const e = [0, 0, 0];
    for (let c = 0; c < 16; c++) if (w[c] !== 0) for (let k = 0; k < 3; k++) e[k] += w[c] * a2b[idx[c] * 3 + k];
    return decodeLab(e);
  };

  const patchDe = rows.map(r => deltaE2000(absLab(forward(r.cmyk)), r.lab));

  // Lab -> CMYK with medium GCR under the ink limits.
  const kAim = gray => K_AIM_MAX * Math.min(1, Math.max(0, (gray - GCR_START) / (1 - GCR_START))) ** GCR_POWER;
  let warm = [0.3, 0.3, 0.3];
  const separate = target => {
    const res3 = x => { const l = forward([x[0], x[1], x[2], 0]); return [l[0] - target[0], l[1] - target[1], l[2] - target[2]]; };
    const guess = clamp01((100 - target[0]) / 75);
    const a = minimize(res3, warm, [1, 1, 1], 3);
    const b = minimize(res3, [guess, guess, guess], [1, 1, 1], 3);
    const cmy = a.cost <= b.cost ? a.x : b.x;
    warm = cmy;
    const k = kAim(Math.min(...cmy));
    const res4 = x => { const l = forward(x); return [l[0] - target[0], l[1] - target[1], l[2] - target[2], K_WEIGHT * (x[3] - k)]; };
    const start = [...cmy.map(v => clamp01(v - 0.8 * k)), k];
    return minimize(res4, start, [1, 1, 1, K_MAX], TAC).x;
  };

  const gb = B2A_GRID;
  const lOfNode = i => i / (gb - 1) * 100;
  const abOfNode = i => (i / (gb - 1)) * 65535 / 256 - 128;
  const b2aU16 = new Uint16Array(gb ** 3 * 4);
  for (let i = 0; i < gb; i++) {
    for (let j = 0; j < gb; j++) {
      warm = [0.3, 0.3, 0.3];
      for (let k = 0; k < gb; k++) {
        const target = [lOfNode(i), abOfNode(j), abOfNode(k)];
        const d = target[0] >= 100 ? [0, 0, 0, 0] : separate(target);
        b2aU16.set(d.map(u16), ((i * gb + j) * gb + k) * 4);
      }
    }
  }
  const b2a = Float64Array.from(b2aU16, v => v / 65535);
  // L input curve: legacy L 100 (0xff00) lands on the last grid node.
  const lCurveU16 = Array.from({ length: 256 }, (_, i) => u16(Math.min(1, i / 255 * 65535 / 65280)));
  const lCurve = lCurveU16.map(v => v / 65535);
  // Relative Lab -> CMYK exactly as the engine evaluates the written B2A table (tetrahedral).
  const inverse = lab => {
    const e = encodeLab(lab).map(v => v / 65535);
    const x = [interp(lCurve, e[0]), e[1], e[2]];
    const r = gb - 1;
    const b = [], f = [], b1 = [];
    for (let a = 0; a < 3; a++) { const c = clamp01(x[a]) * r; const i = Math.min(Math.floor(c), r - 1); b.push(i); f.push(c - i); b1.push(Math.min(i + 1, r)); }
    const at = (i, j, k) => ((i * gb + j) * gb + k) * 4;
    const [rx, ry, rz] = f;
    const c0 = at(b[0], b[1], b[2]);
    let p1, p2, p3, w1, w2, w3;
    if (rx >= ry && ry >= rz) [p1, p2, p3, w1, w2, w3] = [at(b1[0], b[1], b[2]), at(b1[0], b1[1], b[2]), at(b1[0], b1[1], b1[2]), rx, ry, rz];
    else if (rx >= rz && rz >= ry) [p1, p2, p3, w1, w2, w3] = [at(b1[0], b[1], b[2]), at(b1[0], b[1], b1[2]), at(b1[0], b1[1], b1[2]), rx, rz, ry];
    else if (rz >= rx && rx >= ry) [p1, p2, p3, w1, w2, w3] = [at(b[0], b[1], b1[2]), at(b1[0], b[1], b1[2]), at(b1[0], b1[1], b1[2]), rz, rx, ry];
    else if (ry >= rx && rx >= rz) [p1, p2, p3, w1, w2, w3] = [at(b[0], b1[1], b[2]), at(b1[0], b1[1], b[2]), at(b1[0], b1[1], b1[2]), ry, rx, rz];
    else if (ry >= rz && rz >= rx) [p1, p2, p3, w1, w2, w3] = [at(b[0], b1[1], b[2]), at(b[0], b1[1], b1[2]), at(b1[0], b1[1], b1[2]), ry, rz, rx];
    else [p1, p2, p3, w1, w2, w3] = [at(b[0], b[1], b1[2]), at(b[0], b1[1], b1[2]), at(b1[0], b1[1], b1[2]), rz, ry, rx];
    return [0, 1, 2, 3].map(c => b2a[c0 + c] + (b2a[p1 + c] - b2a[c0 + c]) * w1 + (b2a[p2 + c] - b2a[p1 + c]) * w2 + (b2a[p3 + c] - b2a[p2 + c]) * w3);
  };

  // Round trip of printable colors: CMYK within the ink limit -> Lab -> B2A -> A2B.
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const trip = [];
  while (trip.length < 4000) {
    const d = [rnd(), rnd(), rnd(), rnd()];
    if (d.reduce((s, v) => s + v, 0) > TAC) continue;
    const lab = forward(d);
    trip.push(deltaE2000(lab, forward(inverse(lab))));
  }
  const neutral = [90, 75, 60, 50, 40, 25].map(l => ({ l, cmyk: inverse([l, 0, 0]) }));
  const black = forward(inverse([0, 0, 0]));

  const icc = writeIcc(meta, paper, { shaperU16, grid: g, clut: a2bU16 }, { lCurveU16, grid: gb, clut: b2aU16 });
  return { icc, patchDe, trip, gammas, neutral, black, paper };
}

// ---------- ICC writing ----------

class Buf {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 255); }
  u16(v) { this.u8(v >> 8); this.u8(v); }
  u32(v) { this.u16(v >>> 16); this.u16(v & 0xffff); }
  sig(s) { for (const c of s) this.u8(c.charCodeAt(0)); }
  s15(v) { this.u32(Math.round(v * 65536) >>> 0); }
  ascii(s) { for (const c of s) this.u8(c.charCodeAt(0)); }
  pad() { while (this.b.length % 4) this.u8(0); }
  bytes() { return Uint8Array.from(this.b); }
}

function descTag(text) {
  const b = new Buf();
  b.sig('desc'); b.u32(0);
  b.u32(text.length + 1); b.ascii(text); b.u8(0);
  b.u32(0); b.u32(0);
  b.u16(0); b.u8(0);
  for (let i = 0; i < 67; i++) b.u8(0);
  return b.bytes();
}

function textTag(text) {
  const b = new Buf();
  b.sig('text'); b.u32(0); b.ascii(text); b.u8(0);
  return b.bytes();
}

function xyzTag(x) {
  const b = new Buf();
  b.sig('XYZ '); b.u32(0); x.forEach(v => b.s15(v));
  return b.bytes();
}

function lut16(ins, outs, grid, inTables, clut, outTables) {
  const b = new Buf();
  b.sig('mft2'); b.u32(0);
  b.u8(ins); b.u8(outs); b.u8(grid); b.u8(0);
  [1, 0, 0, 0, 1, 0, 0, 0, 1].forEach(v => b.s15(v));
  b.u16(inTables[0].length); b.u16(outTables[0].length);
  inTables.forEach(t => t.forEach(v => b.u16(v)));
  clut.forEach(v => b.u16(v));
  outTables.forEach(t => t.forEach(v => b.u16(v)));
  return b.bytes();
}

function writeIcc(meta, paper, a2b, b2a) {
  const identity = [0, 65535];
  const a2bTag = lut16(4, 3, a2b.grid, a2b.shaperU16, a2b.clut, [identity, identity, identity]);
  // lut16 input tables share one length.
  const ramp = b2a.lCurveU16.map((_, i, t) => u16(i / (t.length - 1)));
  const b2aTag = lut16(3, 4, b2a.grid, [b2a.lCurveU16, ramp, ramp], b2a.clut, [identity, identity, identity, identity]);
  const tags = [
    ['desc', descTag(meta.name)],
    ['cprt', textTag(`Built by photobaer from the characterization data of ${meta.report} (ANSI CGATS and SWOP Committee, ${meta.paper} paper). Source of the characterization data: ${meta.report}.`)],
    ['wtpt', xyzTag(paper)],
    ['A2B0', a2bTag], ['A2B1', a2bTag], ['A2B2', a2bTag],
    ['B2A0', b2aTag], ['B2A1', b2aTag], ['B2A2', b2aTag],
  ];
  const base = 128 + 4 + 12 * tags.length;
  const data = new Buf();
  const table = [];
  const stored = new Map();
  for (const [sig, d] of tags) {
    if (!stored.has(d)) { stored.set(d, base + data.b.length); for (const v of d) data.u8(v); data.pad(); }
    table.push([sig, stored.get(d), d.length]);
  }
  const total = base + data.b.length;
  const h = new Buf();
  h.u32(total); h.u32(0); h.u32(0x02100000);
  h.sig('prtr'); h.sig('CMYK'); h.sig('Lab ');
  [2026, 11, 29, 0, 0, 0].forEach(v => h.u16(v));
  h.sig('acsp');
  h.u32(0); h.u32(0); h.u32(0); h.u32(0); h.u32(0); h.u32(0);
  h.u32(0);
  D50.forEach(v => h.s15(v));
  while (h.b.length < 128) h.u8(0);
  h.u32(tags.length);
  for (const [sig, off, len] of table) { h.sig(sig); h.u32(off); h.u32(len); }
  return Uint8Array.from([...h.b, ...data.b]);
}

// ---------- main ----------

const stats = v => {
  const s = [...v].sort((a, b) => a - b);
  return { mean: v.reduce((a, b) => a + b, 0) / v.length, p95: s[Math.floor(0.95 * (s.length - 1))], max: s[s.length - 1] };
};
const fmt = x => x.toFixed(3);

const [tr003, tr005, reportPath] = process.argv.slice(2);
if (!tr003 || !tr005) {
  console.error('usage: node scripts/swop-profiles.mjs <TR003_Char_Data.csv> <TR005_Char_Data.csv> [accuracy-report.txt]');
  process.exit(2);
}
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'engine', 'src', 'icc');
const lines = [`A2B grid ${A2B_GRID}^4, B2A grid ${B2A_GRID}^3, smoothing ${SMOOTH}, TAC ${TAC * 100}%, black limit ${K_MAX * 100}%, medium GCR from ${GCR_START * 100}% gray`];
for (const [meta, file] of [[PROFILES[0], tr003], [PROFILES[1], tr005]]) {
  const rows = parseCgats(readFileSync(file, 'latin1'));
  const r = buildProfile(rows, meta);
  writeFileSync(join(out, meta.file), r.icc);
  const p = stats(r.patchDe), t = stats(r.trip);
  lines.push(
    `${meta.name}: ${rows.length} patches, ${r.icc.length} bytes, shaper gammas ${r.gammas.map(g => g.toFixed(3)).join(' ')}`,
    `  A2B vs measured Lab (Delta E 2000): mean ${fmt(p.mean)}, 95th percentile ${fmt(p.p95)}, max ${fmt(p.max)}`,
    `  B2A -> A2B round trip, ${r.trip.length} printable colors (Delta E 2000): mean ${fmt(t.mean)}, 95th percentile ${fmt(t.p95)}, max ${fmt(t.max)}`,
    `  darkest printable (relative Lab): ${r.black.map(v => v.toFixed(2)).join(' ')}`,
    `  neutrals L* -> CMYK %: ${r.neutral.map(n => `${n.l}: ${n.cmyk.map(v => Math.round(v * 100)).join('/')}`).join(', ')}`,
  );
}
console.log(lines.join('\n'));
if (reportPath) writeFileSync(reportPath, lines.join('\n') + '\n');
