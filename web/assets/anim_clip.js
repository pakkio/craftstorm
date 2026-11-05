// Skeletal animation sampling: .anim clips (decoded bridge-side) retargeted
// onto bone trees.
//
// A clip holds per-joint rotation (absolute local quats, SL frame) and
// position tracks. sampleClip evaluates every joint at time t (seconds):
// bracketing keys are slerped/lerped exactly like the viewer's nlerp curves,
// time wraps into [loopIn, loopOut] for looping clips and holds the last key
// otherwise. Output quats/positions are converted to three's frame with the
// same (x, z, -y) map every other SL transform in this viewer goes through --
// a proper rotation conjugation, so mapped keys compose exactly like the
// originals (verified against the worn-mesh bind-pose identity check).

import * as THREE from '../vendor/three.module.js';

// SL -> three for quats and positions (matches simToThree + the quaternion
// mapping used for object rotations).
export function slQuatToThree(q, out) {
  out = out || new THREE.Quaternion();
  out.set(q[0], q[2], -q[1], q[3]);
  return out.normalize();
}

export function slPosToThree(p, out) {
  out = out || new THREE.Vector3();
  out.set(p[0], p[2], -p[1]);
  return out;
}

export function clipTime(clip, t) {
  const duration = Math.max(+clip.duration || 0, 1e-6);
  if (t < 0) t = 0;
  if (clip.loop && +clip.loopOut > +clip.loopIn) {
    const lo = +clip.loopIn, span = +clip.loopOut - lo;
    if (t >= lo) return lo + ((t - lo) % span);
    return t;
  }
  return Math.min(t, duration);
}

const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();

// Exported .anim files have no key at t=0 (the stock walk starts at 0.067 s), so a
// looping clip had a gap: the pose jumped from the last key to the first at the wrap,
// up to 17 degrees at the ankle in one frame, then held still until the first key's
// time. That is a visible twitch every loop. Cross the gap by interpolating last ->
// first. Returns the fraction across the gap, or -1 when t is not in one.
export function loopSeamU(clip, keys, t) {
  if (!clip || !clip.loop || keys.length < 2) return -1;
  const lo = +clip.loopIn || 0, hi = +clip.loopOut || +clip.duration || 0;
  const first = keys[0][0], last = keys[keys.length - 1][0];
  if (!(hi > lo) || first < lo || last > hi) return -1;
  const gap = (hi - last) + (first - lo);
  if (gap <= 1e-6) return -1;
  if (t >= lo && t < first) return ((hi - last) + (t - lo)) / gap;
  if (t > last && t <= hi) return (t - last) / gap;
  return -1;
}

function sampleRotTrack(keys, t, out, clip) {
  // keys: [[time, x, y, z, w], ...] sorted ascending.
  if (!keys.length) return null;
  const seam = loopSeamU(clip, keys, t);
  if (seam >= 0) {
    slQuatToThree(keys[keys.length - 1].slice(1), _qa);
    slQuatToThree(keys[0].slice(1), _qb);
    out = out || new THREE.Quaternion();
    out.copy(_qa).slerp(_qb, seam);
    return out.normalize();
  }
  if (t <= keys[0][0] || keys.length === 1) {
    return slQuatToThree(keys[0].slice(1), out);
  }
  const last = keys[keys.length - 1];
  if (t >= last[0]) return slQuatToThree(last.slice(1), out);
  let lo = 0, hi = keys.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid][0] <= t) lo = mid;
    else hi = mid;
  }
  const a = keys[lo], b = keys[hi];
  const span = b[0] - a[0];
  const u = span > 0 ? (t - a[0]) / span : 0;
  slQuatToThree(a.slice(1), _qa);
  slQuatToThree(b.slice(1), _qb);
  out = out || new THREE.Quaternion();
  out.copy(_qa).slerp(_qb, u);
  return out.normalize();
}

function samplePosTrack(keys, t, out, clip) {
  if (!keys.length) return null;
  const seam = loopSeamU(clip, keys, t);
  if (seam >= 0) {
    const a = keys[keys.length - 1], b = keys[0];
    out = (out && out.isVector3) ? out : new THREE.Vector3();
    out.set(
      a[1] + (b[1] - a[1]) * seam,
      a[3] + (b[3] - a[3]) * seam,
      -(a[2] + (b[2] - a[2]) * seam)
    );
    return out;
  }
  if (t <= keys[0][0] || keys.length === 1) {
    return slPosToThree(keys[0].slice(1), out);
  }
  const last = keys[keys.length - 1];
  if (t >= last[0]) return slPosToThree(last.slice(1), out);
  let lo = 0, hi = keys.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid][0] <= t) lo = mid;
    else hi = mid;
  }
  const a = keys[lo], b = keys[hi];
  const span = b[0] - a[0];
  const u = span > 0 ? (t - a[0]) / span : 0;
  // SL (x, y, z) -> three (x, z, -y), lerped component-wise.
  out = (out && out.isVector3) ? out : new THREE.Vector3();
  out.set(
    a[1] + (b[1] - a[1]) * u,
    a[3] + (b[3] - a[3]) * u,
    -(a[2] + (b[2] - a[2]) * u)
  );
  return out;
}

// Evaluate one joint at t seconds. out ({ q, p } temps) is reused across frames.
export function sampleJoint(clip, joint, t, out) {
  out = out || {};
  const track = clip.joints && clip.joints[joint];
  if (!track) return out;
  const tc = clipTime(clip, t);
  out.q = (track.r && track.r.length)
    ? sampleRotTrack(track.r, tc, out.q && out.q.isQuaternion ? out.q : undefined, clip)
    : null;
  out.p = (track.p && track.p.length)
    ? samplePosTrack(track.p, tc, out.p && out.p.isVector3 ? out.p : undefined, clip)
    : null;
  return out;
}

// Priority-takeover blend of rotation samples, mirroring
// LLJointStateBlender::blendJointStates (normal-blend path): contributors run
// highest-priority-first; the first sets the value, each later one pulls
// toward itself by oldSum/newSum (std::lerp argument order), so once weights
// saturate the highest-priority contributor wins outright and lower ones only
// show through during weight transitions -- that crossfade IS the ease-in/out
// mechanism. Seeded with the CURRENT transform at weight (1 - maxW): at full
// weights this is exactly the viewer's math; while fading (or with a lone
// contributor and no overlapping base motion, where the viewer would snap) it
// blends smoothly out of the live pose instead.
// rots: [{q, w}] priority-ordered. Returns null when nothing contributed.
const _bq = new THREE.Quaternion();
const _bacc = new THREE.Quaternion();

export function blendRotations(rots, current, out) {
  let maxW = 0;
  for (const s of rots) if (s.w > maxW) maxW = s.w;
  out = (out && out.isQuaternion) ? out : new THREE.Quaternion();
  out.copy(current);
  let accW = 1 - maxW;
  for (const s of rots) {
    if (s.w <= 0 || !s.q) continue;
    if (accW <= 0) {
      out.copy(s.q);
      accW = s.w;
    } else {
      const ns = Math.min(1, accW + s.w);
      // slerpQuaternions copies qa first, so the accumulator needs its own
      // temp -- passing `out` as both target and source would alias.
      _bq.copy(s.q);
      _bacc.copy(out);
      out.slerpQuaternions(_bq, _bacc, accW / ns);
      accW = ns;
    }
  }
  return maxW > 0 ? out.normalize() : null;
}

const _bv = new THREE.Vector3();

// Same chain for positions (plain lerp).
export function blendPositions(poss, current, out) {
  let maxW = 0;
  for (const s of poss) if (s.w > maxW) maxW = s.w;
  out = (out && out.isVector3) ? out : new THREE.Vector3();
  out.copy(current);
  let accW = 1 - maxW;
  for (const s of poss) {
    if (s.w <= 0 || !s.p) continue;
    if (accW <= 0) {
      out.copy(s.p);
      accW = s.w;
    } else {
      const ns = Math.min(1, accW + s.w);
      _bv.copy(s.p);
      out.lerpVectors(_bv, out, accW / ns);
      accW = ns;
    }
  }
  return maxW > 0 ? out : null;
}

// Evaluate the whole clip at t seconds. Returns { name: { q: Quaternion,
// p: Vector3|null } } reusing caller-provided temps where given.
export function sampleClip(clip, t, out) {
  out = out || {};
  const joints = clip.joints || {};
  for (const name of Object.keys(joints)) {
    out[name] = sampleJoint(clip, name, t, out[name]);
  }
  return out;
}
