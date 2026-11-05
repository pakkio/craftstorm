import assert from 'node:assert/strict';
import test from 'node:test';
import { sampleJoint, loopSeamU } from '../assets/anim_clip.js';

// Shaped like the stock walk: no key at 0, last key on the loop point, and a step
// between the last and first key.
const clip = { duration: 1, loop: true, loopIn: 0, loopOut: 1, joints: { j: {
  p: [[0.1, 0, 0, 0], [1, 1, 0, 0]],
} } };
const x = (t) => sampleJoint(clip, 'j', t, {}).p.x;

test('the wrap is continuous: no jump at the loop point', () => {
  assert.ok(Math.abs(x(0.999) - x(0)) < 0.02, 'last pose and pose just after the wrap match');
});

test('the gap before the first key moves instead of holding still', () => {
  assert.ok(Math.abs(x(0.05) - 0.5) < 1e-6, 'halfway across the gap, halfway between the keys');
  assert.equal(x(0.1), 0);
});

test('only looping clips with a real gap are affected', () => {
  const keys = clip.joints.j.p;
  assert.equal(loopSeamU({ ...clip, loop: false }, keys, 0.05), -1);
  assert.equal(loopSeamU(clip, keys, 0.5), -1, 'between keys is ordinary interpolation');
  assert.equal(loopSeamU(clip, [[0, 0, 0, 0], [1, 1, 0, 0]], 0.5), -1, 'keys on both ends: no gap');
});

test('a loop that starts after its intro leaves the intro alone', () => {
  const c = { duration: 2, loop: true, loopIn: 1, loopOut: 2 };
  assert.equal(loopSeamU(c, [[0.5, 0, 0, 0], [2, 1, 0, 0]], 0.2), -1);
});
