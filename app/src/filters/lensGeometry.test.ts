import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constraintShapes, gridLines, newConstraint, solveFocal, straightenAngle, type Constraint, type Pt } from './lensGeometry.ts';

test('straighten turns the drawn line to the nearest horizontal or vertical', () => {
  assert.equal(straightenAngle(0, [0, 0], [100, 10]), -5.71, 'falling to the right: turn back');
  assert.equal(straightenAngle(0, [100, 10], [0, 0]), -5.71, 'the drag direction does not matter');
  assert.equal(straightenAngle(0, [0, 0], [10, -100]), -5.71, 'leaning right of vertical: turn back to vertical');
  assert.equal(straightenAngle(3, [0, 0], [100, 0]), 3, 'level stays');
  assert.equal(straightenAngle(178, [0, 0], [100, -10]), -176.29, 'wraps into -180..180');
  assert.equal(straightenAngle(7, [5, 5], [5.5, 5.5]), 7, 'a click is no line');
});

test('grid lines cover the rect every size px', () => {
  const l = gridLines([0, 0, 100, 50], 25);
  assert.equal(l.length, 5 + 3);
  assert.deepEqual(l[1], [[25, 0], [25, 50]]);
});

// A synthetic 400 x 300 fisheye at 12 mm: scene lines project through ray angle / fov.
const W = 400, H = 300, TRUE = 12;
function fisheye(P: [number, number, number]): Pt {
  const cx = (W - 1) / 2, cy = (H - 1) / 2, diag = Math.hypot(cx, cy), fov = Math.atan(21.63 / TRUE);
  const th = Math.atan2(Math.hypot(P[0], P[1]), P[2]), ph = Math.atan2(P[1], P[0]), rho = th / fov;
  return [cx + Math.cos(ph) * rho * diag, cy + Math.sin(ph) * rho * diag];
}
const frac = (s: Pt) => ({ x: s[0] / W, y: s[1] / H });
const sceneLine = (p: [number, number, number], d: [number, number, number]): Constraint => {
  const at = (t: number) => frac(fisheye([p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t]));
  return { a: at(-1), m: at(0), b: at(1), dir: 'free' };
};

test('constraints on a synthetic fisheye solve its focal length', () => {
  const constraints = [sceneLine([0, -1.2, 2], [1.6, 0, 0.3]), sceneLine([-1.1, 0.1, 2], [0, 1.5, 0])] as unknown as never;
  const p = { correction: 'fisheye', focalLength: 30, cropFactor: 1, scale: 100, constraints };
  const f = solveFocal(p, W, H);
  assert.ok(f !== null && Math.abs(f - TRUE) < 0.3, `solved ${f}`);
  // At the solved focal length each arc projects onto a straight line.
  for (const s of constraintShapes({ ...p, focalLength: f! }, W, H)) {
    const [a, m, b] = s.handles, len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    assert.ok(Math.abs(((b[0] - a[0]) * (m[1] - a[1]) - (b[1] - a[1]) * (m[0] - a[0])) / len) < 0.5);
  }
  assert.equal(solveFocal({ ...p, correction: 'perspective' }, W, H), null);
});

test('a new constraint follows the projection and Shift picks its axis', () => {
  const p = { correction: 'fisheye', focalLength: TRUE, cropFactor: 1, scale: 100, constraints: [] as never };
  const c = newConstraint(p, W, H, [60, 80], [340, 100], false);
  assert.equal(c.dir, 'free');
  assert.ok(Math.abs(solveFocal({ ...p, constraints: [c] as never }, W, H)! - TRUE) < 0.5, 'its arc point agrees with the current lens');
  const mid = { x: (c.a.x + c.b.x) / 2, y: (c.a.y + c.b.y) / 2 };
  assert.ok(c.m.y < mid.y - 0.01, `the arc bows toward the edge it is near: ${c.m.y} vs ${mid.y}`);
  assert.equal(newConstraint(p, W, H, [60, 80], [340, 100], true).dir, 'horizontal');
  assert.equal(newConstraint(p, W, H, [60, 80], [70, 250], true).dir, 'vertical');
});

test('a horizontal constraint draws level on the warped preview', () => {
  const p = { correction: 'perspective', focalLength: 24, cropFactor: 1, scale: 100, constraints: [] as never };
  const c = newConstraint(p, W, H, [50, 120], [350, 160], true);
  const [s] = constraintShapes({ ...p, constraints: [c] as never }, W, H);
  assert.ok(Math.abs(s.handles[0][1] - s.handles[2][1]) < 1, `ends at ${s.handles[0][1]} and ${s.handles[2][1]}`);
});
