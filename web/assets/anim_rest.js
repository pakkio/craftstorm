// Rest pose for an animesh rig, derived from the asset's own inverse bind
// matrices.
//
// three.js skins with  bone.matrixWorld * boneInverse * v, and the animesh
// path hands THREE.Skeleton the asset's inverse bind matrices verbatim as
// boneInverse. So the rest pose is correct exactly when
//
//     bone.matrixWorld == inverse(boneInverse)                       (*)
//
// for every joint. Building each bone's local transform as
// inverse(parentBindWorld) * bindWorld telescopes up the chain to give (*),
// but ONLY if the bone carries all three components of that local transform.
// The inverse bind matrices of real rigs routinely carry per-joint scale --
// 16 of the 26 joints on the bird rigs in this region, and 8 of 50 on the
// larger critters -- so a bone given position and rotation alone leaves
// bone.matrixWorld * boneInverse scaled rather than identity, and the mesh
// renders distorted at rest and through every animation.
//
// Split out of buildAnimRig so the invariant is testable without a DOM.

// Per-joint local rest transform. `bindWorld` maps joint index -> THREE
// .Matrix4 (the inverted inverse-bind, in three's frame) or null; `parentOf`
// maps joint index -> parent joint index, or -1 for a rig-root child.
// Returns [{ position, quaternion, scale }] with nulls preserved.
export function restFromBind(THREE, bindWorld, parentOf) {
  const pm = new THREE.Matrix4(), lm = new THREE.Matrix4();
  return bindWorld.map((bw, i) => {
    if (!bw) return null;
    const p = parentOf[i];
    if (p >= 0 && bindWorld[p]) pm.copy(bindWorld[p]).invert();
    else pm.identity();
    lm.multiplyMatrices(pm, bw);
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    lm.decompose(position, quaternion, scale);
    return { position, quaternion, scale };
  });
}

// Largest absolute deviation from identity across `m`'s 16 elements. Used by
// tests (and worth reaching for when a rig renders wrong) to assert the
// bone.matrixWorld * boneInverse == identity invariant above.
export function identityError(m) {
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  let worst = 0;
  for (let i = 0; i < 16; i++) worst = Math.max(worst, Math.abs(m.elements[i] - I[i]));
  return worst;
}
