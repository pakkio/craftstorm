// Pure prim-volume (hollow/cut/taper/twist) sweep math.
//
// Moved verbatim out of app.js so the main thread (sync fallback + thin wrap)
// and geo_worker.js (off-thread sweeps) share one implementation. No THREE,
// no DOM: positions/normals/spheres are typed arrays and plain objects, so
// worker results transfer zero-copy.
//
// The sweep itself follows LLProfile::genNGon (indra/llmath/llvolume.cpp) and
// LLPath::generate / LLPath::genNGon, as documented at each step below.
import { boundingSphereOfPositions } from './sculpt_build.js';

export const NGON_RADIUS = [1, 1, 1, 0.5, 0.707107, 0.53, 0.525, 0.5];

export function ngonProfile(sides, offset, angScale, begin, end) {
  const total = Math.round(sides / angScale);
  const r = total < 8 ? NGON_RADIUS[total] : 0.5;
  const at = (t) => {
    const a = 2 * Math.PI * (t * angScale + offset);
    return [Math.cos(a) * r, Math.sin(a) * r];
  };
  const step = 1 / sides;
  const pts = [];
  const tFirst = Math.floor(begin * sides) / sides;
  const frac = (begin - tFirst) * sides;
  if (frac < 0.9999) {
    const a = at(tFirst), b = at(tFirst + step);
    pts.push([a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac]);
  }
  let t = tFirst + step;
  while (t < end - 1e-6) { pts.push(at(t)); t += step; }
  const tLast = t - step;
  const lastFrac = (end - tLast) * sides;
  if (lastFrac > 1e-4) {
    const a = at(tLast), b = at(tLast + step);
    pts.push([a[0] + (b[0] - a[0]) * lastFrac, a[1] + (b[1] - a[1]) * lastFrac]);
  }
  return pts;
}

export function profileFor(profileCurve, begin, end, segs) {
  switch (profileCurve & 0x0F) {
    case 1: return ngonProfile(4, -0.375, 1, begin, end);        // square
    case 2: case 3: return ngonProfile(3, 0, 1, begin, end);     // triangle
    case 4: return ngonProfile(3, 0, 1, begin, end);             // right triangle
    case 5: return ngonProfile(segs, 0, 0.5, begin, end);        // half circle
    default: return ngonProfile(segs, 0, 1, begin, end);         // circle
  }
}

// Hollow hole shape: the profile's high nibble selects a non-conforming hole
// (a square hole punched through a cylinder, say) instead of a scaled copy of
// the outer profile.
export function hollowProfileFor(profileCurve, hollow, segs, begin, end) {
  switch (profileCurve & 0xF0) {
    case 0x10: return ngonProfile(segs, 0, 1, begin, end).map(p => [p[0] * hollow, p[1] * hollow]);
    case 0x20: return ngonProfile(4, -0.375, 1, begin, end).map(p => [p[0] * hollow, p[1] * hollow]);
    case 0x30: return ngonProfile(3, 0, 1, begin, end).map(p => [p[0] * hollow, p[1] * hollow]);
    default: return profileFor(profileCurve, begin, end, segs).map(p => [p[0] * hollow, p[1] * hollow]);
  }
}

// Path points, ported from LLPath::generate / LLPath::genNGon.
// Each entry carries the frame the profile is swept through: a position, a
// rotation, and a per-point scale (which is how taper is expressed).
export function buildPath(vp, steps) {
  const begin = vp.pathBegin || 0;
  const end = vp.pathEnd ?? 1;
  const twistBegin = vp.pathTwistBegin || 0;
  const twist = vp.pathTwist || 0;
  const shearX = vp.shearX || 0, shearY = vp.shearY || 0;
  const lerp = (a, b, t) => a + (b - a) * t;
  const pts = [];

  if ((vp.pathCurve & 0xF0) === 0x20 || (vp.pathCurve & 0xF0) === 0x30) {
    // Circular path: revolutions, skew and radius offset only exist here.
    const revolutions = vp.revolutions || 1;
    const skew = vp.skew || 0;
    const skewMag = Math.abs(skew);
    const holeX = (vp.pathScaleX ?? 1) * (1 - skewMag);
    const holeY = vp.pathScaleY ?? 1;
    let txB = 1, txE = 1 - (vp.taperX || 0);
    let tyB = 1, tyE = 1 - (vp.taperY || 0);
    if (txE > 1) { txB = 2 - txE; txE = 1; }
    if (tyE > 1) { tyB = 2 - tyE; tyE = 1; }
    let radiusStart = steps < 8 ? NGON_RADIUS[steps] : 0.5;
    radiusStart *= 1 - holeY;
    let radiusEnd = radiusStart;
    const ro = vp.radiusOffset || 0;
    if (ro < 0) radiusStart *= 1 + ro; else radiusEnd *= 1 - ro;

    for (let i = 0; i <= steps; i++) {
      const t = begin + (end - begin) * (i / steps);
      const ang = 2 * Math.PI * revolutions * t;
      const r = lerp(radiusStart, radiusEnd, t);
      const sn = Math.sin(ang) * r, cs = Math.cos(ang) * r;
      pts.push({
        pos: [lerp(0, shearX, sn) + lerp(-skew, skew, t) * 0.5,
              cs + lerp(0, shearY, sn),
              sn],
        scale: [holeX * lerp(txB, txE, t), holeY * lerp(tyB, tyE, t)],
        twist: lerp(twistBegin, twist, t) * 2 * Math.PI - Math.PI,
        bend: ang,   // rotation about the path axis (X)
      });
    }
    return pts;
  }

  // Straight path. Taper is a begin/end pair rather than a single factor:
  // a scale above 1 tapers the *bottom* instead of the top.
  const sx = vp.pathScaleX ?? 1, sy = vp.pathScaleY ?? 1;
  const beginScale = [sx > 1 ? 2 - sx : 1, sy > 1 ? 2 - sy : 1];
  const endScale = [sx < 1 ? sx : 1, sy < 1 ? sy : 1];
  for (let i = 0; i <= steps; i++) {
    const t = begin + (end - begin) * (i / steps);
    pts.push({
      pos: [lerp(0, shearX, t), lerp(0, shearY, t), t - 0.5],
      scale: [lerp(beginScale[0], endScale[0], t), lerp(beginScale[1], endScale[1], t)],
      // LLPath uses pi, not two pi, for the straight-path twist.
      twist: lerp(Math.PI * twistBegin, Math.PI * twist, t),
      bend: 0,
    });
  }
  return pts;
}

// Segment/step resolution, extracted from the old buildVolumeGeometry head so
// cost estimation and the build itself can never disagree.
export function volumeResolution(vp, detail) {
  const lod = detail === 'low';
  const segs = lod ? 12 : 24;
  const circular = (vp.pathCurve & 0xF0) === 0x20 || (vp.pathCurve & 0xF0) === 0x30;
  const twisted = Math.abs(vp.pathTwist || 0) > 0.01 || Math.abs(vp.pathTwistBegin || 0) > 0.01;
  const steps = circular
    ? Math.max(6, Math.round((lod ? 12 : 24) * (vp.revolutions || 1)))
    : (twisted ? (lod ? 8 : 16) : 1);
  return { segs, steps, circular };
}

// Cheap triangle upper bound for worker routing: over-estimates freely, it
// only decides sync (small, sub-ms) vs worker (large).
export function estimateVolumeTris(vp, detail) {
  const { segs, steps } = volumeResolution(vp, detail);
  const n = segs + 2;
  const walls = (steps + 1) * n * 2 * 2; // bands x quads x tris x inner+outer
  return walls + n * 4;                  // caps and open-profile walls
}

// The sweep itself: profile rings placed along the path, stitched into a
// non-indexed triangle soup in prim space (profile in XY, swept along Z).
// Returns {pos} or {error} with the same null reasons the old inline code
// reported ('short-profile' | 'ring-mismatch' | 'no-tris').
export function buildVolumePositions(vp, detail) {
  const { segs, steps, circular } = volumeResolution(vp, detail);
  const pBegin = vp.profileBegin || 0;
  const pEnd = vp.profileEnd ?? 1;
  const outer = profileFor(vp.profileCurve, pBegin, pEnd, segs);
  if (outer.length < 2) return { error: 'short-profile' };
  const hollow = Math.min(Math.max(vp.profileHollow || 0, 0), 0.95);
  const inner = hollow > 0.01 ? hollowProfileFor(vp.profileCurve, hollow, segs, pBegin, pEnd) : null;
  const profileOpen = pBegin > 0.001 || pEnd < 0.999;

  const path = buildPath(vp, steps);
  const n = outer.length;
  if (inner && inner.length !== n) return { error: 'ring-mismatch' };

  // Place a profile point into world space: scale, twist about Z, bend about
  // the path axis, then translate onto the path.
  const place = (pt, x, y) => {
    const sx = x * pt.scale[0], sy = y * pt.scale[1];
    const ct = Math.cos(pt.twist), st = Math.sin(pt.twist);
    let px = sx * ct - sy * st, py = sx * st + sy * ct, pz = 0;
    if (pt.bend) {
      const cb = Math.cos(pt.bend), sb = Math.sin(pt.bend);
      const ny = py * cb - pz * sb, nz = py * sb + pz * cb;
      py = ny; pz = nz;
    }
    return [px + pt.pos[0], py + pt.pos[1], pz + pt.pos[2]];
  };

  const rings = path.map(pt => ({
    out: outer.map(([x, y]) => place(pt, x, y)),
    in: inner ? inner.map(([x, y]) => place(pt, x, y)) : null,
  }));

  const pos = [];
  const quad = (a, b, c, d) => { pos.push(...a, ...b, ...c, ...a, ...c, ...d); };
  const closedProfile = !profileOpen;
  // A full-revolution circular path with no skew/taper/radius change closes on
  // itself, so it needs no end caps and one extra connecting segment.
  const pathClosed = circular && (vp.pathEnd ?? 1) - (vp.pathBegin || 0) > 0.999
    && Math.abs(vp.skew || 0) < 0.001 && Math.abs(vp.radiusOffset || 0) < 0.001;

  for (let i = 0; i < rings.length - 1; i++) {
    const A = rings[i], B = rings[i + 1];
    const last = closedProfile ? n : n - 1;
    for (let j = 0; j < last; j++) {
      const k = (j + 1) % n;
      quad(A.out[j], B.out[j], B.out[k], A.out[k]);
      if (inner) quad(A.in[k], B.in[k], B.in[j], A.in[j]);
    }
  }

  if (!pathClosed) {
    for (const [ring, flip] of [[rings[0], true], [rings[rings.length - 1], false]]) {
      const last = closedProfile ? n : n - 1;
      if (inner) {
        for (let j = 0; j < last; j++) {
          const k = (j + 1) % n;
          if (flip) quad(ring.out[k], ring.in[k], ring.in[j], ring.out[j]);
          else quad(ring.out[j], ring.in[j], ring.in[k], ring.out[k]);
        }
      } else {
        const c = ring.out.reduce((acc, p) => [acc[0] + p[0] / n, acc[1] + p[1] / n, acc[2] + p[2] / n], [0, 0, 0]);
        for (let j = 0; j < last; j++) {
          const k = (j + 1) % n;
          if (flip) pos.push(...c, ...ring.out[k], ...ring.out[j]);
          else pos.push(...c, ...ring.out[j], ...ring.out[k]);
        }
      }
    }
  }

  if (profileOpen) {
    for (let i = 0; i < rings.length - 1; i++) {
      const A = rings[i], B = rings[i + 1];
      const cA = inner ? A.in[0] : A.out.reduce((a, p) => [a[0] + p[0] / n, a[1] + p[1] / n, a[2] + p[2] / n], [0, 0, 0]);
      const cB = inner ? B.in[0] : B.out.reduce((a, p) => [a[0] + p[0] / n, a[1] + p[1] / n, a[2] + p[2] / n], [0, 0, 0]);
      quad(A.out[0], cA, cB, B.out[0]);
      const eA = inner ? A.in[n - 1] : cA;
      const eB = inner ? B.in[n - 1] : cB;
      quad(B.out[n - 1], eB, eA, A.out[n - 1]);
    }
  }

  if (!pos.length) return { error: 'no-tris' };
  return { pos: new Float32Array(pos) };
}

// THREE.BufferGeometry.computeVertexNormals equivalent for non-indexed soup:
// each triangle's three verts share its face normal. Matches three's operand
// order ((C-B) x (A-B)) and zero-guard, verified against vendor/three.module.js.
export function computeSoupNormals(pos) {
  const norm = new Float32Array(pos.length);
  for (let i = 0; i < pos.length; i += 9) {
    const ax = pos[i], ay = pos[i + 1], az = pos[i + 2];
    const bx = pos[i + 3], by = pos[i + 4], bz = pos[i + 5];
    const cx = pos[i + 6], cy = pos[i + 7], cz = pos[i + 8];
    const cbx = cx - bx, cby = cy - by, cbz = cz - bz;
    const abx = ax - bx, aby = ay - by, abz = az - bz;
    let nx = cby * abz - cbz * aby;
    let ny = cbz * abx - cbx * abz;
    let nz = cbx * aby - cby * abx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= len; ny /= len; nz /= len;
    for (let k = 0; k < 3; k++) {
      norm[i + k * 3] = nx; norm[i + k * 3 + 1] = ny; norm[i + k * 3 + 2] = nz;
    }
  }
  return norm;
}

// Prim space (profile in XY, swept along Z) into the viewer's frame, exactly
// matching the old tail (geo.rotateX(-PI/2) then axis scale), plus normals and
// a containment sphere. Computing normals AFTER the transforms is
// mathematically identical to three's pipeline (rigid rotation commutes;
// axis scale goes through the inverse-transpose, which for a face normal of
// the already-transformed triangle is the same vector up to normalization).
export function finishVolumePositions(pos, scale) {
  const sx = Math.max(scale[0], 0.01), sy = Math.max(scale[2], 0.01), sz = Math.max(scale[1], 0.01);
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    pos[i] = x * sx;
    pos[i + 1] = z * sy;
    pos[i + 2] = -y * sz;
  }
  const norm = computeSoupNormals(pos);
  const sphere = boundingSphereOfPositions(pos);
  return { pos, norm, sphere };
}
