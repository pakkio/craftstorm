import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { slAffineToThree } from '../assets/anim_frame.js';
import { restFromBind, identityError } from '../assets/anim_rest.js';

// LLMatrix4 as an asset stores it: row-major, [i*4+j] = mMatrix[i][j],
// row-vector convention (v' = v * M), translation in row 3.
function llMatrix(Rrows /* [r0,r1,r2] each length 3, row-vector 3x3 */, t) {
  const out = new Array(16).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) out[i * 4 + j] = Rrows[i][j];
  out[12] = t[0]; out[13] = t[1]; out[14] = t[2]; out[15] = 1;
  return out;
}
const IDENTITY_ROWS = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
// An asset's skin.inverseBindMatrix maps WORLD bind space -> joint LOCAL
// space (local = world * invBind). For an identity-rotation joint sitting
// at SL world position w, invBind's translation row is -w (so that
// w * invBind = 0): this is skin.inverseBindMatrix's own convention, not
// slAffineToThree's -- get it backwards here and a test silently checks the
// wrong sign instead of catching a real bug.
function invBindForIdentityRotationAt(worldSL) {
  return llMatrix(IDENTITY_ROWS, [-worldSL[0], -worldSL[1], -worldSL[2]]);
}

test('identity rotation: translation moves from SL Z to three Y (the cow bug)', () => {
  // A joint sitting 1m "up" in SL (Z) with no rotation -- the simplest
  // possible upright bind pose. slAffineToThree must place it 1m up in
  // three's frame too, i.e. on Y, not left on Z.
  const arr = llMatrix(IDENTITY_ROWS, [0, 0, 1]);
  const m = slAffineToThree(THREE, arr);
  const t = new THREE.Vector3().setFromMatrixPosition(m);
  assert.ok(Math.abs(t.x) < 1e-9, `x should be 0, got ${t.x}`);
  assert.ok(Math.abs(t.y - 1) < 1e-9, `expected height on three Y, got y=${t.y} z=${t.z}`);
  assert.ok(Math.abs(t.z) < 1e-9, `z should be 0 (this is the bug: height stuck on Z), got ${t.z}`);
});

test('a full SL-frame upright bind chain rebuilds as an upright three-frame rest pose', () => {
  // Mirrors the real cow data this fix was built against: a 3-joint chain
  // (pelvis -> spine -> head) stacked purely along SL Z (up), no rotation,
  // like a simplified vertical spine. After slAffineToThree + restFromBind,
  // every joint's world Y must increase up the chain and X/Z must stay ~0 --
  // exactly what a real animesh's bind pose looks like when read raw (see
  // the investigation notes in assets/anim_frame.js).
  const raw = [
    invBindForIdentityRotationAt([0, 0, 0]),      // pelvis: SL origin
    invBindForIdentityRotationAt([0, 0, 0.8]),    // spine: 0.8m up in SL
    invBindForIdentityRotationAt([0, 0, 1.5]),    // head: 1.5m up in SL
  ];
  const parentOf = [-1, 0, 1];
  const bindWorld = raw.map((a) => new THREE.Matrix4().copy(slAffineToThree(THREE, a)).invert());
  const rest = restFromBind(THREE, bindWorld, parentOf);

  const bones = bindWorld.map(() => new THREE.Bone());
  const root = new THREE.Bone();
  bones.forEach((b, i) => {
    (parentOf[i] >= 0 ? bones[parentOf[i]] : root).add(b);
    b.position.copy(rest[i].position);
    b.quaternion.copy(rest[i].quaternion);
    b.scale.copy(rest[i].scale);
  });
  root.updateMatrixWorld(true);

  const worldY = bones.map((b) => new THREE.Vector3().setFromMatrixPosition(b.matrixWorld).y);
  assert.ok(worldY[0] < worldY[1] - 0.5, `spine should sit well above pelvis on Y, got ${worldY}`);
  assert.ok(worldY[1] < worldY[2] - 0.5, `head should sit well above spine on Y, got ${worldY}`);
  bones.forEach((b, i) => {
    const p = new THREE.Vector3().setFromMatrixPosition(b.matrixWorld);
    assert.ok(Math.abs(p.x) < 1e-9, `joint ${i}: x should stay 0, got ${p.x}`);
    assert.ok(Math.abs(p.z) < 1e-9, `joint ${i}: z should stay 0 (bug would put height here), got ${p.z}`);
  });
});

test('skinning invariant still holds: bone.matrixWorld * boneInverse == I at rest', () => {
  // The full conjugation changes WHERE the rest pose lands, but threeBind
  // and the boneInverse fed to THREE.Skeleton both come from the same
  // slAffineToThree conversion in buildAnimRig, so the algebra that makes
  // this identity hold (see anim_rest.test.mjs) is untouched.
  const raw = [
    llMatrix(IDENTITY_ROWS, [0.1, -0.05, 1.0]),
    llMatrix([[1, 0, 0], [0, 0.9659258, -0.258819], [0, 0.258819, 0.9659258]], [0.05, 0.02, 0.6]),
  ];
  const parentOf = [-1, 0];
  const bindWorld = raw.map((a) => new THREE.Matrix4().copy(slAffineToThree(THREE, a)).invert());
  const boneInverse = raw.map((a) => slAffineToThree(THREE, a));
  const rest = restFromBind(THREE, bindWorld, parentOf);

  const bones = bindWorld.map(() => new THREE.Bone());
  const root = new THREE.Bone();
  bones.forEach((b, i) => {
    (parentOf[i] >= 0 ? bones[parentOf[i]] : root).add(b);
    b.position.copy(rest[i].position);
    b.quaternion.copy(rest[i].quaternion);
    b.scale.copy(rest[i].scale);
  });
  root.updateMatrixWorld(true);

  bones.forEach((b, i) => {
    const m = new THREE.Matrix4().multiplyMatrices(b.matrixWorld, boneInverse[i]);
    assert.ok(identityError(m) < 1e-6, `joint ${i}: expected identity at rest, worst element error ${identityError(m)}`);
  });
});

test('rotation still behaves like a proper similarity transform (right angles preserved)', () => {
  // A +90deg SL-Z rotation (yaw) should come out as a +90deg three-Y
  // rotation -- sanity check that the added C^-1 term didn't corrupt the
  // rotation half that slInverseBindToThree already got right for its own
  // use case.
  const c = Math.cos(Math.PI / 2), s = Math.sin(Math.PI / 2);
  const rows = [[c, -s, 0], [s, c, 0], [0, 0, 1]]; // SL Z-axis rotation, row-vector 3x3
  const arr = llMatrix(rows, [0, 0, 0]);
  const m = slAffineToThree(THREE, arr);
  const q = new THREE.Quaternion().setFromRotationMatrix(m);
  const axis = new THREE.Vector3(), angle = 2 * Math.acos(Math.min(1, Math.abs(q.w)));
  q.normalize();
  new THREE.Euler().setFromQuaternion(q); // no-op, just exercise decomposition without throwing
  assert.ok(Math.abs(angle - Math.PI / 2) < 1e-6, `expected a 90deg rotation, got ${angle * 180 / Math.PI}deg`);
  axis.set(q.x, q.y, q.z).normalize();
  assert.ok(Math.abs(Math.abs(axis.y) - 1) < 1e-6, `SL Z rotation should become a three Y-axis rotation, got axis ${[axis.x, axis.y, axis.z]}`);
});
