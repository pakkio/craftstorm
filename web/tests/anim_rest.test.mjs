import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { restFromBind, identityError } from '../assets/anim_rest.js';

// Build a bone hierarchy exactly the way buildAnimRig does, then check the
// invariant three.js skinning depends on: bone.matrixWorld * boneInverse == I
// at rest, for every joint.
function buildAndCheck(bindWorld, parentOf, { withScale }) {
  const rest = restFromBind(THREE, bindWorld, parentOf);
  const bones = bindWorld.map(() => new THREE.Bone());
  const root = new THREE.Bone();
  bones.forEach((b, i) => {
    const p = parentOf[i];
    (p >= 0 ? bones[p] : root).add(b);
    b.position.copy(rest[i].position);
    b.quaternion.copy(rest[i].quaternion);
    if (withScale) b.scale.copy(rest[i].scale);
  });
  root.updateMatrixWorld(true);
  let worst = 0;
  bones.forEach((b, i) => {
    const m = new THREE.Matrix4().multiplyMatrices(
      b.matrixWorld, new THREE.Matrix4().copy(bindWorld[i]).invert());
    worst = Math.max(worst, identityError(m));
  });
  return worst;
}

// A three-joint chain whose bind matrices carry rotation, translation and a
// per-joint scale -- the shape real rigged assets ship.
function scaledChain() {
  const mk = (t, axis, ang, s) => new THREE.Matrix4().compose(
    new THREE.Vector3(...t),
    new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...axis).normalize(), ang),
    new THREE.Vector3(...s));
  const a = mk([0, 1.1, 0], [0, 0, 1], 0.3, [0.9, 0.9, 0.9]);
  const b = new THREE.Matrix4().multiplyMatrices(a, mk([0.2, 0.4, 0], [1, 0, 0], -0.6, [1.25, 1.25, 1.25]));
  const c = new THREE.Matrix4().multiplyMatrices(b, mk([0, 0.35, 0.1], [0, 1, 0], 0.9, [0.7, 1.4, 0.55]));
  return { bindWorld: [a, b, c], parentOf: [-1, 0, 1] };
}

test('rest pose cancels the bone inverses when the bind scale is kept', () => {
  const { bindWorld, parentOf } = scaledChain();
  const err = buildAndCheck(bindWorld, parentOf, { withScale: true });
  assert.ok(err < 1e-6, `expected identity at rest, worst element error ${err}`);
});

test('dropping the bind scale breaks that identity (the bug this guards)', () => {
  const { bindWorld, parentOf } = scaledChain();
  const err = buildAndCheck(bindWorld, parentOf, { withScale: false });
  assert.ok(err > 0.05, `expected a visible rest-pose error without scale, got ${err}`);
});

test('unscaled rigs are unaffected either way', () => {
  const mk = (t, ang) => new THREE.Matrix4().compose(
    new THREE.Vector3(...t),
    new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), ang),
    new THREE.Vector3(1, 1, 1));
  const a = mk([0, 1.0, 0], 0.2);
  const b = new THREE.Matrix4().multiplyMatrices(a, mk([0, 0.5, 0], -0.4));
  const set = { bindWorld: [a, b], parentOf: [-1, 0] };
  assert.ok(buildAndCheck(set.bindWorld, set.parentOf, { withScale: true }) < 1e-6);
  assert.ok(buildAndCheck(set.bindWorld, set.parentOf, { withScale: false }) < 1e-6);
});

test('a joint with no bind matrix is passed through as null', () => {
  const { bindWorld, parentOf } = scaledChain();
  const rest = restFromBind(THREE, [bindWorld[0], null, bindWorld[2]], parentOf);
  assert.equal(rest[1], null);
  assert.ok(rest[0] && rest[2]);
});

test('a root-parented joint takes its bind world as its local transform', () => {
  const { bindWorld } = scaledChain();
  const rest = restFromBind(THREE, [bindWorld[0]], [-1]);
  const back = new THREE.Matrix4().compose(rest[0].position, rest[0].quaternion, rest[0].scale);
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(back.elements[i] - bindWorld[0].elements[i]) < 1e-6);
  }
});
