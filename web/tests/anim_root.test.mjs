import assert from 'node:assert/strict';
import test from 'node:test';
import { bindShapeRootQuaternion, quatIsIdentity } from '../assets/anim_root.js';

// --- helpers (column-vector convention unless stated) -----------------------
const deg = (d) => d * Math.PI / 180;
function rotX(a) { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, -s, 0, s, c]; }
function rotY(a) { const c = Math.cos(a), s = Math.sin(a); return [c, 0, s, 0, 1, 0, -s, 0, c]; }
function rotZ(a) { const c = Math.cos(a), s = Math.sin(a); return [c, -s, 0, s, c, 0, 0, 0, 1]; }
function mul3(a, b) {
  const o = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) o[i * 3 + j] += a[i * 3 + k] * b[k * 3 + j];
  return o;
}
function apply3(m, v) {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
}
const transpose3 = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
// LLMatrix4 as the asset stores it: row-vector convention (p' = p * M), so
// the 3x3 is the transpose of the column-vector rotation, rows scaled by
// the per-axis scale, translation in row 3.
function llBindShape(Rc, scale = [1, 1, 1], t = [0, 0, 0]) {
  const Rt = transpose3(Rc);
  const out = new Array(16).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) out[i * 4 + j] = Rt[i * 3 + j] * scale[i];
  out[12] = t[0]; out[13] = t[1]; out[14] = t[2]; out[15] = 1;
  return out;
}
function rotateByQuat(q, v) {
  const [x, y, z, w] = q;
  const ix = w * v[0] + y * v[2] - z * v[1];
  const iy = w * v[1] + z * v[0] - x * v[2];
  const iz = w * v[2] + x * v[1] - y * v[0];
  const iw = -x * v[0] - y * v[1] - z * v[2];
  return [ix * w + iw * -x + iy * -z - iz * -y,
          iy * w + iw * -y + iz * -x - ix * -z,
          iz * w + iw * -z + ix * -y - iy * -x];
}
const slToThree = (v) => [v[0], v[2], -v[1]];
function assertVecClose(a, b, eps = 1e-6, msg = '') {
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(a[i] - b[i]) < eps, `${msg} [${a}] vs [${b}]`);
}

// --- tests ------------------------------------------------------------------
test('identity bind shape gives identity root rotation', () => {
  const q = bindShapeRootQuaternion(llBindShape(rotZ(0)));
  assert.ok(quatIsIdentity(q));
});

test('scale-only bind shape (tavern cat proportions) gives identity', () => {
  // A rigged asset's bind_shape_matrix carries the un-normalisation scale;
  // indra strips it (row normalisation) before taking the rotation.
  const q = bindShapeRootQuaternion(llBindShape(rotZ(0), [0.51, 0.12, 0.44], [0, 0, 0.3]));
  assert.ok(quatIsIdentity(q));
});

test('rotated bind shape yields the INVERSE rotation, in three frame', () => {
  // indra: bind_rot = quaternion(inverse(unscaled bind 3x3)); the rig root
  // must then rotate any SL-frame vector by R^-1, seen through the Z-up ->
  // Y-up swap. Check the property on several rotations and probe vectors.
  const cases = [
    ['+90 about SL Z', rotZ(deg(90))],
    ['-90 about SL X (Y-up export)', rotX(deg(-90))],
    ['+90 about SL X', rotX(deg(90))],
    ['compound', mul3(rotZ(deg(37)), mul3(rotY(deg(-20)), rotX(deg(90))))],
  ];
  const probes = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.3, -0.7, 0.2]];
  for (const [name, Rc] of cases) {
    const q = bindShapeRootQuaternion(llBindShape(Rc, [0.5, 1.7, 0.9], [1, 2, 3]));
    assert.ok(q && !quatIsIdentity(q), `${name}: expected a non-identity quaternion`);
    const Rinv = transpose3(Rc);
    for (const v of probes) {
      const expected = slToThree(apply3(Rinv, v));
      const actual = rotateByQuat(q, slToThree(v));
      assertVecClose(actual, expected, 1e-6, name);
    }
  }
});

test('the root rotation undoes the bind shape rotation (asset stands up)', () => {
  // An asset exported Y-up: its bind_shape_matrix rotates the model a quarter
  // turn about SL X. Composing the returned root rotation with that bind
  // rotation must be identity -- that is what makes indra render it upright.
  const Rc = rotX(deg(90));
  const q = bindShapeRootQuaternion(llBindShape(Rc, [1.2, 0.6, 1.1]));
  for (const v of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    const rotated = slToThree(apply3(Rc, v));           // bind shape applied
    const back = rotateByQuat(q, rotated);               // root rotation applied
    assertVecClose(back, slToThree(v), 1e-6, 'undo');
  }
});

test('garbage input falls back to null', () => {
  assert.equal(bindShapeRootQuaternion(null), null);
  assert.equal(bindShapeRootQuaternion([1, 2, 3]), null);
  assert.equal(bindShapeRootQuaternion(new Array(16).fill(0)), null);
  const nan = llBindShape(rotZ(0)); nan[5] = NaN;
  assert.equal(bindShapeRootQuaternion(nan), null);
});
