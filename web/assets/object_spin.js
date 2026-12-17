// llTargetOmega spin integration (parent/world frame, like the C++ viewer).
//
// The sim sends angular velocity (rad/s) in ObjectUpdateCompressed (Omega,
// flags&0x80) and full ObjectUpdate records; the bridge forwards it as
// msg.omega. The C++ viewer (LLViewerObject::applyAngularVelocity) integrates
// it every frame as: dQ = quat(|w|*dt about ŵ), setRotation(getRotation()*dQ).
// Because LLQuaternion::operator*(a, b) in llquaternion.cpp uses row-vector
// convention (Hamilton product b * a), getRotation() * dQ applies dQ AFTER the
// object's existing rotation — i.e. in parent/world frame, which in Three.js's
// column-vector Hamilton convention is quaternion.premultiply(dQ). An
// exactly-zero omega resets the accumulated spin. This module owns that math
// so Node tests can verify it by file import without booting the scene.

import * as THREE from '../vendor/three.module.js';

const _delta = new THREE.Quaternion();
const _axis = new THREE.Vector3();

// Squared-magnitude cutoff mirroring the viewer's MAG_CUTOFF check
// (omega > 0.00001 on magVecSquared): slower than this is visually static.
export const OMEGA_MIN_MAG_SQ = 0.00001;

export function isSpinning(omega) {
  if (!Array.isArray(omega) || omega.length < 3) return false;
  const x = +omega[0], y = +omega[1], z = +omega[2];
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  return x * x + y * y + z * z > OMEGA_MIN_MAG_SQ;
}

// Advance `quaternion` by omega (rad/s, parent/world frame in Three.js Y-up)
// over dt seconds. Pre-multiplies (dQ * quaternion), matching C++
// LLViewerObject::applyAngularVelocity's getRotation() * dQ under
// LLQuaternion's reversed multiplication order. Returns the applied angle,
// or 0 when below the spin cutoff (quaternion untouched).
export function spinStep(quaternion, omega, dt) {
  if (!(dt > 0) || !isSpinning(omega)) return 0;
  const x = +omega[0], y = +omega[1], z = +omega[2];
  const mag = Math.sqrt(x * x + y * y + z * z);
  const angle = mag * dt;
  if (!(angle > 0)) return 0;
  _axis.set(x / mag, y / mag, z / mag);
  _delta.setFromAxisAngle(_axis, angle);
  quaternion.premultiply(_delta);
  // Unit quaternions stay unit up to float error; renormalize defensively so
  // a days-long spin cannot drift into a skew.
  quaternion.normalize();
  return angle;
}
