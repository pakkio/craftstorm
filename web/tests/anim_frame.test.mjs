import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as THREE from '../vendor/three.module.js';
import { slAffineToThree } from '../assets/anim_frame.js';
import { restFromBind } from '../assets/anim_rest.js';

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

test('identity rotation: translation moves from SL Z to three Y', () => {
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
  // A 3-joint chain (pelvis -> spine -> head) stacked purely along SL Z
  // (up), no rotation: a simplified upright spine, the shape a real animesh
  // bind pose has when read raw. After slAffineToThree + restFromBind every
  // joint's world Y must increase up the chain and X/Z must stay ~0.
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

// buildAnimRig's boneInverse and buildMeshAssetGeometry's bind-shape bake
// are two halves of one frame conversion, so a test that builds its own
// versions of them proves nothing about the pair app.js actually ships --
// which is exactly how v2.0.12 shipped a rig that still lay on its side
// while a self-consistent test went green. So run the REAL buildAnimRig
// (the same vm-extraction trick as app_internals.test.mjs) and read the
// boneInverses back off the THREE.Skeleton it builds.
const appSource = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
function appFn(name) {
  const start = appSource.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js function ${name} found`);
  let depth = 0;
  for (let i = appSource.indexOf('{', start); i < appSource.length; i++) {
    if (appSource[i] === '{') depth++;
    if (appSource[i] === '}' && --depth === 0) return appSource.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
const app = (() => {
  const from = appSource.indexOf('const SL_TO_THREE_M');
  const to = appSource.indexOf('function riggedBindBake');
  assert.ok(from >= 0 && to > from, 'app.js frame converters found');
  const ctx = vm.createContext({
    THREE, slAffineToThree, restFromBind,
    slEulerToQuat: () => [0, 0, 0, 1], // fallback branch only; unused here
  });
  vm.runInContext(appSource.slice(from, to) + '\n' + appFn('buildAnimRig'), ctx);
  return vm.runInContext(
    '({ buildAnimRig, slBindShapeToThree, SL_TO_THREE_M })', ctx);
})();

// A synthetic asset shaped like a real one: a bind_shape_matrix that
// un-normalises the unit-cube geometry into SL bind space (the tavern cat's
// is 0.51 x 0.12 x 0.44), and joints stacked up SL's Z, i.e. upright.
function syntheticAsset() {
  const toLL = (m) => m.toArray(); // three's column-major array read as LL row-major is M^T
  const bindShapeMatrix = toLL(new THREE.Matrix4().compose(
    new THREE.Vector3(0, 0, 0.5), new THREE.Quaternion(), new THREE.Vector3(1.4, 0.5, 1.2)));
  const jointWorlds = [
    new THREE.Matrix4().makeTranslation(0, 0, 0.3),
    new THREE.Matrix4().makeTranslation(0, 0, 0.9),
  ];
  return {
    meshData: {
      skin: {
        jointNames: ['mPelvis', 'mTorso'],
        inverseBindMatrix: jointWorlds.map((w) => toLL(new THREE.Matrix4().copy(w).invert())),
        bindShapeMatrix,
      },
    },
    skelData: { joints: { mPelvis: { parent: null }, mTorso: { parent: 'mPelvis' } } },
  };
}

// Where three actually draws a vertex rigidly bound to joint `i` at rest:
// bone.matrixWorld * boneInverse * (geometry, bind shape already baked in),
// all three taken from the code under test.
function skinnedAtRest(asset, rig, i, v) {
  const names = asset.meshData.skin.jointNames;
  rig.root.updateMatrixWorld(true);
  return v.clone()
    .applyMatrix4(app.slBindShapeToThree(asset.meshData.skin.bindShapeMatrix))
    .applyMatrix4(rig.skeleton.boneInverses[i])
    .applyMatrix4(rig.byName.get(names[i]).matrixWorld);
}

test('at rest the real rig reproduces the static bind-pose bake (upright)', () => {
  // riggedBindBake -- what app.js draws for the un-rigged fallback of the
  // same asset, and what renders standing up correctly today. A rig at rest
  // has to agree with it: same asset, same bind pose, same picture.
  const asset = syntheticAsset();
  const rig = app.buildAnimRig(asset.meshData, asset.skelData);
  const staticBake = new THREE.Matrix4().multiplyMatrices(
    app.SL_TO_THREE_M, app.slBindShapeToThree(asset.meshData.skin.bindShapeMatrix));
  for (const v of [new THREE.Vector3(0, 1, 0), new THREE.Vector3(0.3, 0.2, -0.4)]) {
    const want = v.clone().applyMatrix4(staticBake);
    for (let i = 0; i < asset.meshData.skin.jointNames.length; i++) {
      const got = skinnedAtRest(asset, rig, i, v);
      assert.ok(got.distanceTo(want) < 1e-6,
        `joint ${i}: rig rest ${got.toArray()} should match the static bake ${want.toArray()}`);
    }
  }
});

test('conjugating boneInverse too tips the rig on its side (the v2.0.12 regression)', () => {
  // The pairing is the invariant: boneInverse must stay asymmetric (C*M)
  // because its partner, the baked geometry, is the other half (M*C^-1).
  // Swap in the full conjugation for both -- v2.0.12 -- and the spare C^-1
  // leaves the rig drawing its bind pose in SL's frame: height stranded on
  // three's Z instead of Y, a rigid 90-degree tip.
  const asset = syntheticAsset();
  const rig = app.buildAnimRig(asset.meshData, asset.skelData);
  const up = new THREE.Vector3(0, 1, 0);
  const right = skinnedAtRest(asset, rig, 0, up);
  assert.ok(Math.abs(right.y) > 1 && Math.abs(right.z) < 1e-6,
    `shipped pairing should put height on Y, got ${right.toArray()}`);

  rig.skeleton.boneInverses = asset.meshData.skin.inverseBindMatrix.map(
    (a) => slAffineToThree(THREE, a));
  const wrong = skinnedAtRest(asset, rig, 0, up);
  assert.ok(Math.abs(wrong.z) > 1 && Math.abs(wrong.y) < 1e-6,
    `expected the v2.0.12 pairing to strand height on Z, got ${wrong.toArray()}`);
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
