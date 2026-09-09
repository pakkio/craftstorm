// Root rotation of a free-standing animesh rig.
//
// The native viewer builds an animated object as a "control avatar" whose
// root joint follows the linkset root prim -- but not with the prim's
// rotation alone. LLControlAvatar::matchVolumeTransform (MAINT-8671, Beq
// Janus) composes the ROOT part's bind_shape_matrix rotation in front of it:
//
//     bind_rot = getUnscaledQuaternion(root skin_info->mBindShapeMatrix)
//     mRoot->setWorldRotation(bind_rot * obj_rot)
//
// where getUnscaledQuaternion normalises each row of the 3x3 (LLMatrix4 is
// row-vector, rows are the basis images, so this strips scale), INVERTS the
// result and takes its quaternion. Without that extra rotation an animesh
// whose mesh was exported with a rotated bind pose renders lying on its side
// even though the same asset is upright in the native viewer. An asset
// exported in SL's own frame has an identity bind rotation and never
// notices; one exported Y-up carries a quarter turn and does. (Earlier
// revisions of this comment named a specific in-world cow as the Y-up case.
// That attribution is wrong -- that cow is not an animesh at all -- so the
// asset that actually motivated this is unrecorded; the indra citation
// above, not the anecdote, is what this code rests on.)
// Attachments do not get bind_rot (indra uses obj_rot * joint_rot).
//
// Pure math, no three.js: returns the quaternion as [x, y, z, w] in THREE's
// frame (SL Z-up -> three Y-up is (x, y, z) -> (x, z, -y), which for a
// proper rotation's vector part is the same swap). null when the matrix is
// unusable, so callers fall back to identity.

function invert3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  return [
    A * inv, -(b * i - c * h) * inv, (b * f - c * e) * inv,
    B * inv, (a * i - c * g) * inv, -(a * f - c * d) * inv,
    C * inv, -(a * h - b * g) * inv, (a * e - b * d) * inv,
  ];
}

// Column-vector rotation matrix (row-major 3x3) -> quaternion [x, y, z, w].
function quatFromColumnMatrix(m) {
  const m00 = m[0], m01 = m[1], m02 = m[2];
  const m10 = m[3], m11 = m[4], m12 = m[5];
  const m20 = m[6], m21 = m[7], m22 = m[8];
  const trace = m00 + m11 + m22;
  let x, y, z, w;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s; x = (m21 - m12) * s; y = (m02 - m20) * s; z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s;
  }
  const n = Math.hypot(x, y, z, w) || 1;
  return [x / n, y / n, z / n, w / n];
}

// arr16: bind_shape_matrix exactly as the asset stores it (LLMatrix4
// row-major, [i*4+j] = mMatrix[i][j], SL frame).
export function bindShapeRootQuaternion(arr16) {
  if (!Array.isArray(arr16) || arr16.length !== 16 || !arr16.every(Number.isFinite)) return null;
  // Rows of the LL 3x3, each normalised (LLSkinningUtil::getUnscaledQuaternion).
  const rows = [];
  for (let i = 0; i < 3; i++) {
    const r = [arr16[i * 4], arr16[i * 4 + 1], arr16[i * 4 + 2]];
    const len = Math.hypot(r[0], r[1], r[2]);
    if (len > 0) { r[0] /= len; r[1] /= len; r[2] /= len; }
    rows.push(...r);
  }
  const inv = invert3(rows);
  if (!inv) return null;
  // LL's row-vector matrix read as a column-vector one is its transpose.
  const col = [inv[0], inv[3], inv[6], inv[1], inv[4], inv[7], inv[2], inv[5], inv[8]];
  const q = quatFromColumnMatrix(col);
  if (!q.every(Number.isFinite)) return null;
  // SL frame -> three frame for the vector part.
  return [q[0], q[2], -q[1], q[3]];
}

// Is this quaternion within `epsDeg` of identity? Used to skip the (rare)
// per-frame re-sync when nothing would change.
export function quatIsIdentity(q, epsDeg = 0.05) {
  if (!q) return true;
  const w = Math.min(1, Math.abs(q[3]));
  return 2 * Math.acos(w) * 180 / Math.PI < epsDeg;
}
