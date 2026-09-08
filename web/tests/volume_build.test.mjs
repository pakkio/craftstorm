import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ngonProfile, profileFor, hollowProfileFor, buildPath, volumeResolution,
  estimateVolumeTris, buildVolumePositions, computeSoupNormals, finishVolumePositions,
} from '../assets/volume_build.js';
import { boundingSphereOfPositions } from '../assets/sculpt_build.js';

const hollowBox = {
  pathCurve: 16, profileCurve: 1, profileBegin: 0, profileEnd: 1,
  profileHollow: 0.5, pathBegin: 0, pathEnd: 1, pathScaleX: 1, pathScaleY: 1,
  pathTwist: 0, pathTwistBegin: 0, shearX: 0, shearY: 0, taperX: 0, taperY: 0,
  radiusOffset: 0, skew: 0, revolutions: 1,
};

test('square profile closes the loop with a duplicated seam point', () => {
  const pts = ngonProfile(4, -0.375, 1, 0, 1);
  assert.equal(pts.length, 5);
  // First/last agree to ~1ulp (cos/sin of arguments 2PI apart) -- close the
  // loop geometrically, not bit-wise.
  assert.ok(Math.hypot(pts[0][0] - pts[4][0], pts[0][1] - pts[4][1]) < 1e-12);
  for (const [x, y] of pts) {
    assert.ok(Math.abs(Math.hypot(x, y) - 0.707107) < 1e-4);
  }
});

test('hollow scales the outer profile uniformly', () => {
  const outer = profileFor(1, 0, 1, 24);
  const inner = hollowProfileFor(1, 0.5, 24, 0, 1);
  assert.equal(inner.length, outer.length);
  for (let i = 0; i < outer.length; i++) {
    assert.ok(Math.abs(inner[i][0] - outer[i][0] * 0.5) < 1e-12);
    assert.ok(Math.abs(inner[i][1] - outer[i][1] * 0.5) < 1e-12);
  }
});

test('straight untwisted path resolves to a single step', () => {
  const { segs, steps, circular } = volumeResolution(hollowBox, 'high');
  assert.equal(segs, 24);
  assert.equal(steps, 1);
  assert.equal(circular, false);
  assert.equal(buildPath(hollowBox, steps).length, steps + 1);
});

test('cost estimate separates small sweeps from big ones', () => {
  const small = estimateVolumeTris(hollowBox, 'high');
  const big = estimateVolumeTris({ ...hollowBox, pathCurve: 0x20, revolutions: 4 }, 'high');
  assert.ok(small < 4000, `small=${small}`);
  assert.ok(big >= 4000, `big=${big}`);
});

test('hollow-box sweep is deterministic triangle soup', () => {
  const a = buildVolumePositions(hollowBox, 'high');
  const b = buildVolumePositions(hollowBox, 'high');
  assert.ok(!a.error);
  assert.equal(a.pos.length % 9, 0);
  assert.ok(a.pos.length > 0);
  assert.deepEqual([...a.pos], [...b.pos]);
});

test('degenerate profile reports short-profile, not an empty build', () => {
  const r = buildVolumePositions({ ...hollowBox, profileCurve: 1, profileBegin: 0.5, profileEnd: 0.5 }, 'high');
  assert.equal(r.error, 'short-profile');
});

test('soup normals are unit and the sphere contains the finished sweep', () => {
  const built = buildVolumePositions(hollowBox, 'high');
  assert.ok(!built.error);
  const done = finishVolumePositions(built.pos, [2, 3, 4]);
  assert.equal(done.norm.length, done.pos.length);
  for (let i = 0; i < done.norm.length; i += 3) {
    const len = Math.hypot(done.norm[i], done.norm[i + 1], done.norm[i + 2]);
    assert.ok(Math.abs(len - 1) < 1e-6 || len === 0, `normal ${i / 3}`);
  }
  const [cx, cy, cz] = done.sphere.center;
  for (let i = 0; i < done.pos.length; i += 3) {
    const d = Math.hypot(done.pos[i] - cx, done.pos[i + 1] - cy, done.pos[i + 2] - cz);
    assert.ok(d <= done.sphere.radius + 1e-4, `contained ${i / 3}`);
  }
});

test('soup normals match the face winding (outward box face)', () => {
  // One CCW triangle in the XY plane viewed from +Z.
  const norm = computeSoupNormals(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0]));
  assert.ok(Math.abs(norm[2] - 1) < 1e-6, JSON.stringify([...norm]));
  assert.ok(Math.abs(norm[5] - 1) < 1e-6);
  assert.ok(Math.abs(norm[8] - 1) < 1e-6);
});

test('bounding sphere centers a symmetric grid with the right radius', () => {
  const s = boundingSphereOfPositions(new Float32Array([-1, 0, 0, 1, 0, 0, 0, 2, 0]));
  assert.ok(Math.abs(s.center[0]) < 1e-12);
  assert.ok(Math.abs(s.center[1] - 1) < 1e-12);
  assert.ok(Math.abs(s.radius - Math.SQRT2) < 1e-6);
});
