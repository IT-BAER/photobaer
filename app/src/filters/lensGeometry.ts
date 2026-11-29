// Lens Correction straighten and grid, and the Adaptive Wide Angle constraint geometry in layer px
// (the plane the engine filters). Mirrors wide_angle_k and the constraint warp in engine/src/filters.
import type { ParamValue } from './lastFilter.ts';

export type Pt = [number, number];
export type Dir = 'free' | 'horizontal' | 'vertical';
export interface Frac { x: number; y: number }
export interface Constraint { a: Frac; m: Frac; b: Frac; dir: Dir }
type Params = Record<string, ParamValue>;

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

// The Lens Correction angle after a straighten line from p to q: the line turns to the nearest
// horizontal or vertical (a positive angle turns the image clockwise on screen).
export function straightenAngle(current: number, p: Pt, q: Pt): number {
  if (Math.hypot(q[0] - p[0], q[1] - p[1]) < 2) return current;
  const a = (Math.atan2(q[1] - p[1], q[0] - p[0]) * 180) / Math.PI;
  let next = current - (a - Math.round(a / 90) * 90);
  while (next > 180) next -= 360;
  while (next < -180) next += 360;
  return Math.round(next * 100) / 100;
}

// Grid lines over the rect (x, y, w, h) every `size` px from its top-left corner.
export function gridLines(r: readonly number[], size: number): [Pt, Pt][] {
  const out: [Pt, Pt][] = [];
  const s = Math.max(4, size);
  for (let x = r[0]; x <= r[0] + r[2]; x += s) out.push([[x, r[1]], [x, r[1] + r[3]]]);
  for (let y = r[1]; y <= r[1] + r[3]; y += s) out.push([[r[0], y], [r[0] + r[2], y]]);
  return out;
}

// Source radius over output radius; `fov` is the half angle of the diagonal.
function wideAngleK(model: string, r: number, fov: number): number {
  if (r === 0) return 1;
  const fish = Math.atan(r * Math.tan(fov)) / Math.max(fov, 1e-6) / r;
  if (model === 'fisheye') return fish;
  if (model === 'fullSpherical') return Math.tan(Math.min(r * fov, Math.PI / 2 - 0.001)) / Math.max(Math.tan(fov), 1e-6) / r;
  if (model === 'perspective') return 1;
  return fish * 0.5 + 0.5;
}

const fovOf = (focal: number, crop: number) => Math.atan(21.63 / Math.max(1, focal * Math.max(0.01, crop)));

function outRadius(model: string, rho: number, fov: number) {
  const src = (r: number) => r * wideAngleK(model, r, fov);
  let hi = 1;
  while (src(hi) < rho && hi < 1e4) hi *= 2;
  let lo = 0;
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (src(mid) < rho) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

// Level turn (radians) of direction (dx, dy) to the nearest horizontal or vertical.
function levelTurn(dx: number, dy: number, dir: Dir) {
  const a = Math.atan2(dy, dx) - (dir === 'vertical' ? Math.PI / 2 : 0);
  return -(a - Math.round(a / Math.PI) * Math.PI);
}

// The projection of one parameter set over a layer of w x h px, plus the constraint warp.
export function projection(p: Params, w: number, h: number, focal = Number(p.focalLength)) {
  const model = String(p.correction), scale = Math.max(0.01, Number(p.scale) / 100), fov = fovOf(focal, Number(p.cropFactor));
  const cx = (w - 1) / 2, cy = (h - 1) / 2, diag = Math.max(1, Math.hypot(cx, cy));
  const plane = (f: Frac): Pt => [f.x * w, f.y * h];
  const frac = (s: Pt): Frac => ({ x: r4(Math.min(1, Math.max(0, s[0] / w))), y: r4(Math.min(1, Math.max(0, s[1] / h))) });
  // Unwarped output px to source px and back.
  const toSource = (q: Pt): Pt => {
    const u = (q[0] - cx) / (diag * scale), v = (q[1] - cy) / (diag * scale), k = wideAngleK(model, Math.hypot(u, v), fov);
    return [cx + u * k * diag, cy + v * k * diag];
  };
  const toOut = (s: Pt): Pt => {
    const dx = s[0] - cx, dy = s[1] - cy, rho = Math.hypot(dx, dy) / diag;
    const z = rho === 0 ? scale : (outRadius(model, rho, fov) / rho) * scale;
    return [cx + dx * z, cy + dy * z];
  };
  const list = (p.constraints as unknown as Constraint[] | undefined) ?? [];
  const pairs: [Pt, Pt][] = [];
  for (const c of list.filter(c => c.dir !== 'free')) {
    const A = toOut(plane(c.a)), B = toOut(plane(c.b)), M: Pt = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
    const t = levelTurn(B[0] - A[0], B[1] - A[1], c.dir), cos = Math.cos(t), sin = Math.sin(t);
    for (let i = 0; i < 7; i++) {
      const s = i / 6, P: Pt = [A[0] + (B[0] - A[0]) * s, A[1] + (B[1] - A[1]) * s], dx = P[0] - M[0], dy = P[1] - M[1];
      const T: Pt = [M[0] + dx * cos - dy * sin, M[1] + dx * sin + dy * cos];
      pairs.push([T, [P[0] - T[0], P[1] - T[1]]]);
    }
  }
  const shift = fitWarp(pairs, diag * scale);
  // Warped output px to unwarped, and the reverse by fixed-point steps (the warp is smooth).
  const unwarp = (q: Pt): Pt => { const d = shift(q); return [q[0] + d[0], q[1] + d[1]]; };
  const warp = (P: Pt): Pt => {
    let q = P;
    for (let i = 0; i < 4; i++) { const d = shift(q); q = [P[0] - d[0], P[1] - d[1]]; }
    return q;
  };
  return { plane, frac, toSource, toOut, unwarp, warp, list };
}

// Gaussian radial basis displacement through (position, displacement) pairs, as the engine fits it.
function fitWarp(pairs: [Pt, Pt][], sigma: number): (q: Pt) => Pt {
  const n = pairs.length, s2 = Math.max(1, sigma * sigma);
  if (!n) return () => [0, 0];
  const phi = (p: Pt, q: Pt) => Math.exp(-((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) / s2);
  const m = pairs.map((a, i) => pairs.map((b, j) => phi(a[0], b[0]) + (i === j ? 1e-6 : 0)));
  const rhs = pairs.map(p => [...p[1]] as Pt);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r;
    [m[c], m[piv]] = [m[piv], m[c]];
    [rhs[c], rhs[piv]] = [rhs[piv], rhs[c]];
    const d = m[c][c];
    if (Math.abs(d) < 1e-12) continue;
    for (let r = c + 1; r < n; r++) {
      const f = m[r][c] / d;
      if (!f) continue;
      for (let k = c; k < n; k++) m[r][k] -= f * m[c][k];
      rhs[r] = [rhs[r][0] - f * rhs[c][0], rhs[r][1] - f * rhs[c][1]];
    }
  }
  const w: Pt[] = Array.from({ length: n }, () => [0, 0]);
  for (let c = n - 1; c >= 0; c--) {
    let [x, y] = rhs[c];
    for (let k = c + 1; k < n; k++) { x -= m[c][k] * w[k][0]; y -= m[c][k] * w[k][1]; }
    w[c] = Math.abs(m[c][c]) < 1e-12 ? [0, 0] : [x / m[c][c], y / m[c][c]];
  }
  return q => pairs.reduce<Pt>((acc, p, i) => { const g = phi(q, p[0]); return [acc[0] + w[i][0] * g, acc[1] + w[i][1] * g]; }, [0, 0]);
}

// A new constraint from two points on the warped preview: the arc point follows the projection
// (the middle of the projected straight line). Shift makes it horizontal or vertical, by its slope.
export function newConstraint(p: Params, w: number, h: number, from: Pt, to: Pt, shift: boolean): Constraint {
  const g = projection(p, w, h);
  const A = g.unwarp(from), B = g.unwarp(to);
  const dir: Dir = !shift ? 'free' : Math.abs(to[0] - from[0]) >= Math.abs(to[1] - from[1]) ? 'horizontal' : 'vertical';
  return { a: g.frac(g.toSource(A)), m: g.frac(g.toSource([(A[0] + B[0]) / 2, (A[1] + B[1]) / 2])), b: g.frac(g.toSource(B)), dir };
}

// The preview polyline of each constraint (layer px) and its three handles a, m, b.
export function constraintShapes(p: Params, w: number, h: number) {
  const g = projection(p, w, h);
  return g.list.map(c => {
    const A = g.toOut(g.plane(c.a)), B = g.toOut(g.plane(c.b)), M = g.toOut(g.plane(c.m));
    const line = Array.from({ length: 17 }, (_, i): Pt => g.warp([A[0] + ((B[0] - A[0]) * i) / 16, A[1] + ((B[1] - A[1]) * i) / 16]));
    return { line, handles: [g.warp(A), g.warp(M), g.warp(B)] as [Pt, Pt, Pt] };
  });
}

// Moves handle `k` (0 a, 1 m, 2 b) of constraint `i` to a point on the warped preview.
export function moveHandle(p: Params, w: number, h: number, i: number, k: number, to: Pt): Constraint[] {
  const g = projection(p, w, h), at = g.frac(g.toSource(g.unwarp(to)));
  return g.list.map((c, n) => (n === i ? { ...c, [(['a', 'm', 'b'] as const)[k]]: at } : c));
}

// The focal length (mm) whose projection puts every constraint's arc point on the straight line
// through its ends; null for the perspective model or without constraints.
export function solveFocal(p: Params, w: number, h: number): number | null {
  const list = (p.constraints as unknown as Constraint[] | undefined) ?? [];
  if (!list.length || p.correction === 'perspective') return null;
  const cost = (focal: number) => {
    const g = projection({ ...p, constraints: [] }, w, h, focal);
    return list.reduce((s, c) => {
      const [A, M, B] = [c.a, c.m, c.b].map(f => g.toOut(g.plane(f)));
      const len = Math.hypot(B[0] - A[0], B[1] - A[1]);
      if (len < 1) return s;
      const d = ((B[0] - A[0]) * (M[1] - A[1]) - (B[1] - A[1]) * (M[0] - A[0])) / len;
      return s + (d / len) ** 2;
    }, 0);
  };
  // A log-spaced scan, then a golden-section refinement around the best sample.
  const lo = Math.log(1), hi = Math.log(500), N = 120;
  let best = 0;
  const xs = Array.from({ length: N + 1 }, (_, i) => lo + ((hi - lo) * i) / N), cs = xs.map(x => cost(Math.exp(x)));
  cs.forEach((c, i) => { if (c < cs[best]) best = i; });
  let a = xs[Math.max(0, best - 1)], b = xs[Math.min(N, best + 1)];
  const gr = (Math.sqrt(5) - 1) / 2;
  for (let i = 0; i < 40; i++) {
    const c = b - gr * (b - a), d = a + gr * (b - a);
    if (cost(Math.exp(c)) < cost(Math.exp(d))) b = d; else a = c;
  }
  return Math.round(Math.exp((a + b) / 2) * 10) / 10;
}
