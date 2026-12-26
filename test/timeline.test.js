'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTimeline, moveTimelineRange, moveTimelineBoundary, xToTime, timeToX, zoomAt } from '../lib/timeline.js';

test('maps viewport x and time using the zoomed timeline', () => {
  const state = { startSec: 0, endSec: 1000, zoom: 2, scrollSec: 100, playheadSec: 0 };
  assert.equal(xToTime(100, 1000, state, 1000), 150);
  assert.equal(timeToX(150, 1000, state, 1000), 100);
});

test('zoomAt preserves the time under the anchor', () => {
  const state = { startSec: 0, endSec: 1000, zoom: 2, scrollSec: 100, playheadSec: 0 };
  assert.equal(zoomAt(state, 4, 200, 1000, 1000).scrollSec, 150);
});

test('normalizeTimeline clamps scroll to the zoomed duration', () => {
  const result = normalizeTimeline({ startSec: 0, endSec: 1000, zoom: 4, scrollSec: 999, playheadSec: 0 }, 1000);
  assert.equal(result.scrollSec, 750);
});

test('normalizeTimeline enforces the minimum selection gap', () => {
  const result = normalizeTimeline({ startSec: 100, endSec: 100, zoom: 1, scrollSec: 0, playheadSec: 100 }, 1000);
  assert.equal(result.startSec, 100);
  assert.equal(result.endSec, 100.05);
});

test('rejects nonpositive duration and width', () => {
  const state = { startSec: 0, endSec: 1, zoom: 1, scrollSec: 0, playheadSec: 0 };
  assert.throws(() => normalizeTimeline(state, 0), RangeError);
  assert.throws(() => xToTime(0, 0, state, 1), RangeError);
  assert.throws(() => timeToX(0, 0, state, 1), RangeError);
  assert.throws(() => zoomAt(state, 2, 0, 0, 1), RangeError);
});

test('normalization does not mutate its input', () => {
  const state = { startSec: 100, endSec: 100, zoom: 4, scrollSec: 999, playheadSec: 100 };
  const original = { ...state };
  normalizeTimeline(state, 1000);
  assert.deepEqual(state, original);
});

test('moveTimelineRange clamps to both duration edges and preserves range length', () => {
  const state = { startSec: 20, endSec: 40, zoom: 4, scrollSec: 5, playheadSec: 30 };
  const right = moveTimelineRange(state, 100, 90);
  assert.equal(right.startSec, 80); assert.equal(right.endSec, 100);
  assert.equal(right.endSec - right.startSec, 20);
  assert.equal(right.zoom, 4); assert.equal(right.scrollSec, 5); assert.equal(right.playheadSec, 30);
  const left = moveTimelineRange(state, 100, -90);
  assert.equal(left.startSec, 0); assert.equal(left.endSec, 20);
  const partial = moveTimelineRange(state, 100, 7);
  assert.equal(partial.startSec, 27); assert.equal(partial.endSec, 47);
});

test('moveTimelineBoundary clamps each edge without crossing and uses short-video gap', () => {
  const state = { startSec: 20, endSec: 40, zoom: 1, scrollSec: 0, playheadSec: 0 };
  assert.deepEqual([moveTimelineBoundary(state, 100, 'startSec', 50).startSec,
    moveTimelineBoundary(state, 100, 'endSec', -50).endSec], [39.95, 20.05]);
  assert.equal(moveTimelineBoundary(state, 100, 'startSec', -50).startSec, 0);
  assert.equal(moveTimelineBoundary(state, 100, 'endSec', 100).endSec, 100);
  const short = { startSec: 0, endSec: 0.2, zoom: 1, scrollSec: 0, playheadSec: 0 };
  const movedStart = moveTimelineBoundary(short, 0.2, 'startSec', 1);
  const movedEnd = moveTimelineBoundary(short, 0.2, 'endSec', -1);
  assert.ok(Math.abs(movedStart.startSec - 0.15) < 1e-12);
  assert.ok(Math.abs(movedEnd.endSec - 0.05) < 1e-12);
  assert.throws(() => moveTimelineBoundary(state, 100, 'playheadSec', 1), RangeError);
});
