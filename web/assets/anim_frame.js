// Full similarity-transform (C * M * C^-1) conversion of an SL-frame affine
// matrix into three's frame, preserving BOTH rotation and translation.
//
// ONE caller: the rest-pose half of buildAnimRig. Nothing that feeds
// THREE.Skeleton or three's skinning should use it -- see below.
//
// app.js's slInverseBindToThree/slBindShapeToThree are deliberately
// asymmetric (C*M and M*C^-1, not the full conjugation), and that is not a
// bug to fix: they are two halves of one conjugation. Skinning evaluates
//
//     boneWorld * boneInverse * bindShape * v
//              =  ... * (C*M_inv) * (M_bind*C^-1) * v
//
// so the leading C comes from boneInverse, the trailing C^-1 from the
// geometry bake, and the frames cancel in the middle. Split that way the
// composite is a proper conjugation while each half stays in the frame its
// own consumer wants. Verified against 52 real joints of a worn attachment.
//
// buildAnimRig's REST POSE is the one thing on that path with no partner to
// cancel against: it reads each joint's world transform straight off the
// inverse bind matrix, with no live avatar skeleton to borrow a position
// from, and hands it to a THREE.Bone whose axes are three's. A one-sided
// rotation multiply cannot move a translation vector (C carries no
// translation, and the missing trailing C^-1 is exactly the term that
// relabels the translation's axes), so the asymmetric form leaves every
// joint's rest position with its "up" component on three's Z instead of Y --
// not a rotation bug, a rigid full-skeleton 90-degree tip.
//
// v2.0.12 diagnosed that correctly and then over-applied the cure to
// buildAnimRig's boneInverse as well. That put a spare C^-1 between the
// joint and the bind shape, which cancelled the rest-pose fix exactly: the
// rig kept drawing its bind pose in SL's frame and every animesh stayed on
// its side. The pairing is the invariant, and tests/anim_frame.test.mjs
// pins it against the real app.js converters: at rest the rig must reproduce
// riggedBindBake, the bake the static (un-rigged) fallback already draws
// upright.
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
