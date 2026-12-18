import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gestureOf } from './routes.ts';

test('a live gesture is logged as the tap, long press or swipe it made', () => {
  const t0 = 1_000;
  assert.deepEqual(gestureOf({ x0: 100, y0: 200, x: 104, y: 203, t0 }, t0 + 120), { action: 'tap', x: 100, y: 200 });
  assert.deepEqual(gestureOf({ x0: 100, y0: 200, x: 110, y: 205, t0 }, t0 + 1_500), { action: 'longPress', x: 100, y: 200, durationMs: 1_500 });
  assert.deepEqual(gestureOf({ x0: 540, y0: 2000, x: 540, y: 800, t0 }, t0 + 300), { action: 'swipe', x1: 540, y1: 2000, x2: 540, y2: 800, durationMs: 300 });
});
