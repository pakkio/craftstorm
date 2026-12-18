import test from 'node:test';
import assert from 'node:assert/strict';
import { meshLodLevel } from '../assets/screen_lod.js';

test('Firestorm thresholds: a 1 m object at LOD factor 2', () => {
  // tan = 2 * 1 / d: high above 0.24 (d < 8.3), medium to 0.06 (33 m), low to 0.03 (67 m).
  assert.equal(meshLodLevel(1, 6, 2, 60), 3);
  assert.equal(meshLodLevel(1, 20, 2, 60), 2);
  assert.equal(meshLodLevel(1, 50, 2, 60), 1);
  assert.equal(meshLodLevel(1, 100, 2, 60), 0);
});

test('bigger objects and a higher LOD factor keep detail further out', () => {
  assert.equal(meshLodLevel(10, 60, 2, 60), 3);
  assert.equal(meshLodLevel(1, 15, 4, 60), 3);
});

test('close up is always high detail', () => {
  assert.equal(meshLodLevel(0.1, 1, 2, 60), 3);
  assert.equal(meshLodLevel(0.5, 0, 2, 60), 3);
});

test('hysteresis holds the current level near a boundary', () => {
  // boundary high/medium for r=1 at d = 8.33
  assert.equal(meshLodLevel(1, 8.6, 2, 60), 2);
  assert.equal(meshLodLevel(1, 8.6, 2, 60, 3), 3);
  assert.equal(meshLodLevel(1, 10, 2, 60, 3), 2);
});
