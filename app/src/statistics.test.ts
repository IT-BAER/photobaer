import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STACK_STATS, stackStatistics, statistic } from './statistics.ts';

test('statistics reduce a pixel stack per mode', () => {
  const v = [10, 20, 60];
  assert.deepEqual(['mean', 'median', 'minimum', 'maximum', 'range', 'summation'].map(m => statistic(m as 'mean', v)), [30, 20, 10, 60, 50, 90]);
  assert.equal(statistic('median', [10, 20, 30, 50]), 25);
  assert.equal(statistic('variance', [0, 10]), 25);
  assert.equal(statistic('standard_deviation', [0, 10]), 5);
  assert.equal(statistic('summation', [200, 200]), 255, 'clamped');
});

test('shape statistics are neutral for a constant stack and tell the skew direction', () => {
  assert.equal(statistic('skewness', [5, 5, 5]), 128);
  assert.equal(statistic('kurtosis', [5, 5, 5]), 128);
  assert.ok(statistic('skewness', [0, 0, 0, 100]) > 128);
  assert.ok(statistic('skewness', [0, 100, 100, 100]) < 128);
  assert.equal(statistic('entropy', [7, 7, 7]), 0);
  assert.equal(statistic('entropy', [1, 2, 3, 4]), 255);
  for (const m of STACK_STATS) assert.ok(statistic(m, [3, 90, 200]) >= 0 && statistic(m, [3, 90, 200]) <= 255);
});

test('a stack is reduced per pixel over the layers that cover it', () => {
  const solid = (n: number, c: number[]) => new Uint8Array(n * 4).map((_, i) => [c[0]!, c[1]!, c[2]!, 255][i % 4]!);
  // 2x1 canvas: A covers both pixels, B (1x1) only the right one.
  const out = stackStatistics('mean', [{ x: 0, y: 0, w: 2, h: 1, rgba: solid(2, [100, 0, 0]) }, { x: 1, y: 0, w: 1, h: 1, rgba: solid(1, [200, 100, 0]) }], 2, 1);
  assert.deepEqual([...out], [100, 0, 0, 255, 150, 50, 0, 255]);
  assert.deepEqual([...stackStatistics('mean', [{ x: 0, y: 0, w: 1, h: 1, rgba: solid(1, [9, 9, 9]) }], 2, 1)], [9, 9, 9, 255, 0, 0, 0, 0]);
});
