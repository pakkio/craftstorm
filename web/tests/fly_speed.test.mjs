import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createFlySpeedEstimator, observeFlySample, resetFlySpeed,
  MAX_PLAUSIBLE_SPEED,
} from '../assets/fly_speed.js';

const WALK = 2.4576; // MOVE_SPEED, the seed and the floor

test('starts at the walk speed, so behaviour before any measurement is unchanged', () => {
  const e = createFlySpeedEstimator(WALK);
  assert.equal(e.horizontal, WALK);
  assert.equal(e.vertical, WALK);
  assert.equal(e.samples, 0);
});

test('converges on the speed the sim actually moved us', () => {
  const e = createFlySpeedEstimator(WALK);
  // 10Hz ticks, sim flying us forward at 12 m/s.
  for (let i = 0; i < 12; i++) {
    observeFlySample(e, { dt: 100, dh: 1.2, dv: 0, movingH: true, movingV: false });
  }
  assert.ok(Math.abs(e.horizontal - 12) < 0.1, `got ${e.horizontal}`);
  assert.equal(e.vertical, WALK, 'vertical had no key held, so it must not move');
});

test('converges within a second of real flight', () => {
  const e = createFlySpeedEstimator(WALK);
  for (let i = 0; i < 10; i++) {
    observeFlySample(e, { dt: 100, dh: 1.0, dv: 0, movingH: true, movingV: false });
  }
  assert.ok(e.horizontal > 9, `after 1s expected close to 10, got ${e.horizontal}`);
});

test('horizontal and vertical are tracked independently', () => {
  const e = createFlySpeedEstimator(WALK);
  for (let i = 0; i < 12; i++) {
    observeFlySample(e, { dt: 100, dh: 1.5, dv: 0.6, movingH: true, movingV: true });
  }
  assert.ok(Math.abs(e.horizontal - 15) < 0.2, `h=${e.horizontal}`);
  assert.ok(Math.abs(e.vertical - 6) < 0.2, `v=${e.vertical}`);
});

test('hovering does not drag the estimate down', () => {
  const e = createFlySpeedEstimator(WALK);
  for (let i = 0; i < 12; i++) observeFlySample(e, { dt: 100, dh: 1.2, dv: 0, movingH: true, movingV: false });
  const learned = e.horizontal;
  // Key released: the sim reports us barely moving, but with movingH false
  // those ticks carry no information about fly speed.
  for (let i = 0; i < 20; i++) observeFlySample(e, { dt: 100, dh: 0.001, dv: 0, movingH: false, movingV: false });
  assert.equal(e.horizontal, learned);
});

test('never predicts below the walk speed', () => {
  const e = createFlySpeedEstimator(WALK);
  for (let i = 0; i < 20; i++) {
    observeFlySample(e, { dt: 100, dh: 0.05, dv: 0, movingH: true, movingV: false });
  }
  assert.equal(e.horizontal, WALK, 'a sim slower than walking must not slow prediction further');
});

test('teleports, region crossings and snap corrections are rejected', () => {
  const e = createFlySpeedEstimator(WALK);
  for (let i = 0; i < 12; i++) observeFlySample(e, { dt: 100, dh: 1.2, dv: 0, movingH: true, movingV: false });
  const learned = e.horizontal;
  observeFlySample(e, { dt: 100, dh: 250, dv: 0, movingH: true, movingV: false });
  assert.equal(e.horizontal, learned, `a ${MAX_PLAUSIBLE_SPEED}+ m/s jump must be ignored`);
});

test('stalled and duplicate ticks are ignored', () => {
  const e = createFlySpeedEstimator(WALK);
  for (const dt of [0, 10, 5000, -100]) {
    observeFlySample(e, { dt, dh: 40, dv: 40, movingH: true, movingV: true });
  }
  assert.equal(e.horizontal, WALK);
  assert.equal(e.vertical, WALK);
  assert.equal(e.samples, 0);
});

test('reset returns to the seed for a new region', () => {
  const e = createFlySpeedEstimator(WALK);
  for (let i = 0; i < 12; i++) observeFlySample(e, { dt: 100, dh: 2, dv: 0, movingH: true, movingV: false });
  assert.ok(e.horizontal > WALK);
  resetFlySpeed(e);
  assert.equal(e.horizontal, WALK);
  assert.equal(e.vertical, WALK);
  assert.equal(e.samples, 0);
});
