import assert from 'node:assert/strict';
import test from 'node:test';
import { addFrame, createAnimation, deleteFrame, frameAt, frameOps, framesTiming, frameTime, nextAfterDelete, setDelay, setLoop, syncAnimation, timecode, videoPlacement, type LayerLook } from './timeline.ts';

const looks = (): LayerLook[] => [
  { id: 1, visible: true, opacity: 1, box: [0, 0, 100, 100], movable: false },
  { id: 2, visible: true, opacity: 1, box: [10, 10, 20, 20], movable: true },
];

test('New Frame duplicates the selected frame and selects the copy', () => {
  const a = addFrame(createAnimation(looks()));
  assert.equal(a.frames.length, 2);
  assert.equal(a.current, 1);
  assert.deepEqual(a.frames[1].layers, a.frames[0].layers);
  assert.equal(a.loop, 0);
});

test('an edit with a frame selected lands in that frame only; applying a frame gives the ops back', () => {
  let a = addFrame(createAnimation(looks()));
  const edited: LayerLook[] = [{ ...looks()[0] }, { id: 2, visible: false, opacity: 0.5, box: [40, 15, 20, 20], movable: true }];
  a = syncAnimation(a, edited);
  assert.deepEqual(a.frames[1].layers[2], { visible: false, opacity: 0.5, dx: 30, dy: 5 });
  assert.deepEqual(a.frames[0].layers[2], { visible: true, opacity: 1, dx: 0, dy: 0 });
  // Going back to frame 1 undoes the move and restores visibility and opacity.
  assert.deepEqual(frameOps(a, 0, edited), [{ id: 2, visible: true, opacity: 1, dx: -30, dy: -5 }]);
  assert.deepEqual(frameOps(a, 1, edited), []);
});

test('a paint edit that changes the bounds size is not a move; new layers join every frame, deleted ones leave', () => {
  let a = addFrame(createAnimation(looks()));
  a = syncAnimation(a, [looks()[0], { ...looks()[1], box: [5, 10, 25, 20] }, { id: 3, visible: true, opacity: 0.8, box: null, movable: true }]);
  assert.equal(a.frames[1].layers[2].dx, 0);
  assert.deepEqual(a.frames.map(f => f.layers[3]), [{ visible: true, opacity: 0.8, dx: 0, dy: 0 }, { visible: true, opacity: 0.8, dx: 0, dy: 0 }]);
  a = syncAnimation(a, [looks()[0]]);
  assert.deepEqual(a.frames.map(f => Object.keys(f.layers)), [['1'], ['1']]);
});

test('Delete Frame keeps one frame and moves the selection', () => {
  let a = addFrame(addFrame(createAnimation(looks())));
  a = setDelay(a, [1], 0.5);
  assert.equal(nextAfterDelete(a, 2), 1);
  assert.equal(nextAfterDelete(a, 0), 1);
  a = deleteFrame(a, 0);
  assert.equal(a.frames.length, 2);
  assert.equal(a.current, 1);
  assert.equal(a.frames[0].delay, 0.5);
  a = deleteFrame(a, 1);
  assert.throws(() => deleteFrame(a, 0), /at least one frame/);
});

test('delay and loop validation', () => {
  const a = createAnimation(looks());
  assert.throws(() => setDelay(a, [0], -1));
  assert.equal(setLoop(a, 3).loop, 3);
  assert.throws(() => setLoop(a, 1.5));
});

test('video time maps to frame starts inside the clip', () => {
  assert.equal(frameTime(0.05, 2, 10), 0);
  assert.equal(frameTime(0.1, 2, 10), 0.1);
  assert.equal(frameTime(5, 2, 10), 1.9);
  assert.equal(frameTime(-1, 2, 10), 0);
  assert.equal(timecode(61.5, 30), '0:01:01:15');
  assert.deepEqual(videoPlacement(1920, 1080, 960, 960), { x: 0, y: 210, w: 960, h: 540 });
  assert.deepEqual(videoPlacement(100, 50, 200, 200), { x: 50, y: 75, w: 100, h: 50 });
});

test('frame timing: duration is the sum of the delays, the frame rate fits every delay, frameAt finds the frame at a time', () => {
  assert.deepEqual(framesTiming([0.5, 0.2, 0]), { duration: 0.7, fps: 10 });
  assert.deepEqual(framesTiming([1, 1]), { duration: 2, fps: 1 });
  assert.deepEqual(framesTiming([0, 0]), { duration: 0, fps: 30 });
  const d = [0.5, 0, 0.2];
  assert.deepEqual([0, 0.49, 0.5, 0.69, 0.7, 5].map(t => frameAt(d, t)), [0, 0, 2, 2, 2, 2]);
  assert.equal(frameAt([0, 0], 1), 1);
});
