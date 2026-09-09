// Full similarity-transform (C * M * C^-1) conversion of an SL-frame affine
// matrix into three's frame, preserving BOTH rotation and translation.
//
// app.js's slInverseBindToThree/slBindShapeToThree are deliberately
// asymmetric (C*M and M*C^-1, not the full conjugation) -- correct for the
// worn-attachment skinning path, where bone.matrixWorld comes from the live
// avatar skeleton (already three-frame, built independently of these
// matrices from skeleton.json) and only the ROTATION half of boneInverse
// needs to line up with it. See the comment above slBindShapeToThree in
// app.js: that asymmetric form is deliberate and was verified there against
// 52 real joints of a worn attachment -- do not "fix" it to match this file.
//
// buildAnimRig has no such live skeleton to borrow a position from: it
// derives the ENTIRE rest pose -- position and rotation both -- from these
// same asset matrices via restFromBind. The asymmetric conversion leaves
// translation in SL's axis labeling, because a one-sided rotation multiply
// cannot move a translation vector (C itself carries no translation, and
// the missing trailing C^-1 is exactly the term that was supposed to
// relabel the translation's axes). So every joint's rest position lands
// with its "up" component on three's Z instead of Y -- not a rotation bug,
// a full-body 90-degree tip. Confirmed against a real animesh asset: a cow
// bind pose whose raw joint data is a normal upright quadruped (feet low,
// spine/head high along SL Z), which the asymmetric conversion mislabels
// onto three's Z and renders lying on its side.
//
// Takes THREE as a parameter (like restFromBind) so this stays testable
// without a DOM, against the real three.js build.
export function slAffineToThree(THREE, arr16) {
  // Pure axis permutation, SL Z-up -> three Y-up: (x, y, z) -> (x, z, -y).
  // Its own inverse is its transpose (mirrors app.js's SL_TO_THREE_M /
  // THREE_TO_SL_M).
  const c = new THREE.Matrix4().set(
    1, 0, 0, 0,
    0, 0, 1, 0,
    0, -1, 0, 0,
    0, 0, 0, 1);
  const cInv = c.clone().transpose();
  const m = new THREE.Matrix4().fromArray(arr16);
  return new THREE.Matrix4().multiplyMatrices(c, m).multiply(cInv);
}
