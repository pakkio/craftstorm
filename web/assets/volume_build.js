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
    // Half circle: LLProfile::generate calls genNGon(params, n, 0.5f, 0.f,
    // 0.5f) -- offset 0.5, i.e. the arc starts at angle pi. Offset 0 built
    // the opposite half, mirroring every sphere-based prim (a cut dome came
    // out as a bowl).
    case 5: return ngonProfile(segs, 0.5, 0.5, begin, end);      // half circle
    default: return ngonProfile(segs, 0, 1, begin, end);         // circle
  }
}

// --- Mixed outer/hole shapes (square profile with a round hole, round with a
// square hole...). The two rings must have the same point count to be
// stitched, but a square has 4 corners and a circle dozens; the old code gave
// up ('ring-mismatch') and the prim fell back to a SOLID box -- an arcade's
// arch openings came out as a wall. LL matches the rings by splitting sides;
// here both outlines are resampled along the same set of rays from the centre:
// every point of either outline (so square corners survive) in profile order.
function rayHitPolygon(pts, closed, ang) {
  const dx = Math.cos(ang), dy = Math.sin(ang);
  let best = null, bestT = Infinity, bestEdge = -1;
  const edges = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < edges; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = (a[0] * ey - a[1] * ex) / den;      // distance along the ray
    const u = (a[0] * dy - a[1] * dx) / den;      // position along the edge
    if (t > 1e-9 && u >= -1e-6 && u <= 1 + 1e-6 && t < bestT) {
      bestT = t; best = [dx * t, dy * t]; bestEdge = i;
    }
  }
  return best ? { pt: best, edge: bestEdge } : null;
}

export function matchRings(outer, inner, closed) {
  const strip = (pts) => {
    if (closed && pts.length > 2 && Math.abs(pts[0][0] - pts[pts.length - 1][0]) < 1e-6
        && Math.abs(pts[0][1] - pts[pts.length - 1][1]) < 1e-6) return pts.slice(0, -1);
    return pts;
  };
  const o = strip(outer), h = strip(inner);
  const a0 = Math.atan2(o[0][1], o[0][0]);
  const TAU = Math.PI * 2;
  const rel = (p) => { const a = Math.atan2(p[1], p[0]) - a0; return ((a % TAU) + TAU) % TAU; };
  let span = TAU;
  if (!closed) {
    span = rel(o[o.length - 1]);
    if (span < 1e-6) span = TAU;
  }
  const angs = [];
  for (const p of o) angs.push(rel(p));
  for (const p of h) angs.push(rel(p));
  if (!closed) angs.push(span);
  angs.sort((x, y) => x - y);
  const uniq = [];
  for (const a of angs) {
    if (a > span + 1e-6) continue;
    if (closed && a >= TAU - 1e-6) continue;
    if (!uniq.length || a - uniq[uniq.length - 1] > 1e-5) uniq.push(a);
  }
  const outerR = [], innerR = [], edgeOf = [];
  for (const a of uniq) {
    const ang = a + a0;
    const ho = rayHitPolygon(o, closed, ang);
    const hi = rayHitPolygon(h, closed, ang);
    if (!ho || !hi) continue;
    outerR.push(ho.pt); innerR.push(hi.pt); edgeOf.push(ho.edge);
  }
  // Side of each outer segment j (points j..j+1): the original outer edge its
  // midpoint lies on. Used to keep one LL face per square/triangle side.
  const segs = closed ? outerR.length : outerR.length - 1;
  const sideOf = [];
  for (let j = 0; j < segs; j++) {
    const p = outerR[j], q = outerR[(j + 1) % outerR.length];
    const hm = rayHitPolygon(o, closed, Math.atan2((p[1] + q[1]) / 2, (p[0] + q[0]) / 2));
    sideOf.push(hm ? hm.edge : edgeOf[j]);
  }
  return { outer: outerR, inner: innerR, sideOf };
}

// Hollow hole shape: the profile's high nibble selects a non-conforming hole
// (a square hole punched through a cylinder, say) instead of a scaled copy of
// the outer profile.
export function hollowProfileFor(profileCurve, hollow, segs, begin, end) {
  // A half-circle profile's round hole is the same half arc (addHole with
  // offset 0.5, ang_scale 0.5), not a full circle.
  if ((profileCurve & 0x0F) === 5 && ((profileCurve & 0xF0) === 0x10 || (profileCurve & 0xF0) === 0)) {
    return profileFor(profileCurve, begin, end, segs).map(p => [p[0] * hollow, p[1] * hollow]);
  }
  switch (profileCurve & 0xF0) {
    // Round hole: LLProfile::generate passes the OUTER profile's offset
    // (-0.375 for a square, 0 otherwise) so the hole lines up with the cut.
    case 0x10: return ngonProfile(segs, (profileCurve & 0x0F) === 1 ? -0.375 : 0, 1, begin, end).map(p => [p[0] * hollow, p[1] * hollow]);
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
  let outerP = outer, innerP = inner, sideOf = null;
  if (inner && inner.length !== outer.length) {
    const m = matchRings(outer, inner, !profileOpen);
    if (m.outer.length < 2 || m.outer.length !== m.inner.length) return { error: 'ring-mismatch' };
    outerP = m.outer; innerP = m.inner; sideOf = m.sideOf;
  }
  const n = outerP.length;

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
    out: outerP.map(([x, y]) => place(pt, x, y)),
    in: innerP ? innerP.map(([x, y]) => place(pt, x, y)) : null,
    // The profile's own origin on this ring. LL adds it to an open solid
    // profile (a pie slice reaches the centre), so caps fan from here and the
    // cut walls run to it -- not to the centroid of the arc's points, which
    // for a half disc sits well above the cut edge and left a triangle open.
    center: place(pt, 0, 0),
  }));

  // Faces are emitted per LL face, in LLProfile::generate's order, so the
  // TextureEntry face index lines up: [path-begin cap], outer side(s) (one per
  // ngon side for square/triangle profiles, one for circles), [hollow inside],
  // [path-end cap], [profile-begin wall, profile-end wall]. Each face carries
  // LLVolumeFace-style UVs: sides u = profile s, v = path t; caps planar.
  const faces = [];
  const newFace = () => { const f = { pos: [], uv: [] }; faces.push(f); return f; };
  const quadF = (f, a, b, c, d, ua, ub, uc, ud) => {
    f.pos.push(...a, ...b, ...c, ...a, ...c, ...d);
    f.uv.push(...ua, ...ub, ...uc, ...ua, ...uc, ...ud);
  };
  const triF = (f, a, b, c, ua, ub, uc) => { f.pos.push(...a, ...b, ...c); f.uv.push(...ua, ...ub, ...uc); };
  const closedProfile = !profileOpen;
  // A full-revolution circular path with no skew/taper/radius change closes on
  // itself, so it needs no end caps and one extra connecting segment.
  const pathClosed = circular && (vp.pathEnd ?? 1) - (vp.pathBegin || 0) > 0.999
    && Math.abs(vp.skew || 0) < 0.001 && Math.abs(vp.radiusOffset || 0) < 0.001;
  // A closed ngon profile repeats its first point at the end (ngonProfile
  // lands exactly on t=1); wrapping past it would add a zero-width side and
  // shift every later face index by one.
  const dupClose = closedProfile && n > 2
    && Math.abs(outerP[0][0] - outerP[n - 1][0]) < 1e-6 && Math.abs(outerP[0][1] - outerP[n - 1][1]) < 1e-6;
  const last = closedProfile && !dupClose ? n : n - 1;
  const nr = rings.length;
  const tAt = (i) => (nr > 1 ? i / (nr - 1) : 0);
  const sAt = (j) => j / last;   // profile parameter across a single-face side
  // LLVolumeFace::createCap: the top cap maps u = x+0.5, v = y+0.5 from the
  // raw profile; the underside is mirrored, v = 0.5-y.
  let capMirror = false;
  const capUV = (p2) => [p2[0] + 0.5, capMirror ? 0.5 - p2[1] : p2[1] + 0.5];
  const prof = vp.profileCurve & 0x0F;
  const sidedProfile = prof >= 1 && prof <= 4;   // square / triangles: one face per side

  const emitCap = (ring, flip, ring2d, mirror) => {
    capMirror = mirror;
    const f = newFace();
    if (inner) {
      for (let j = 0; j < last; j++) {
        const k = (j + 1) % n;
        const uo = capUV(ring2d.out[j]), uok = capUV(ring2d.out[k]);
        const ui = capUV(ring2d.in[j]), uik = capUV(ring2d.in[k]);
        if (flip) quadF(f, ring.out[k], ring.in[k], ring.in[j], ring.out[j], uok, uik, ui, uo);
        else quadF(f, ring.out[j], ring.in[j], ring.in[k], ring.out[k], uo, ui, uik, uok);
      }
    } else {
      const c = ring.center;
      const uc = capUV([0, 0]);
      for (let j = 0; j < last; j++) {
        const k = (j + 1) % n;
        const uo = capUV(ring2d.out[j]), uok = capUV(ring2d.out[k]);
        if (flip) triF(f, c, ring.out[k], ring.out[j], uc, uok, uo);
        else triF(f, c, ring.out[j], ring.out[k], uc, uo, uok);
      }
    }
  };
  const prof2d = { out: outerP, in: innerP };

  // LL_FACE_PATH_BEGIN gets TOP_MASK and createCap builds it from the LAST
  // path row (offset (max_t-1)*max_s): face 0 is the top of the prim, even
  // though the path itself starts at the bottom.
  if (!pathClosed) emitCap(rings[rings.length - 1], false, prof2d, false); // PATH_BEGIN (top)

  // Outer side(s).
  if (sidedProfile && sideOf) {
    // Resampled rings: several segments per original side. One face per side
    // (in side order), u running 0..1 across the whole side.
    const bySide = new Map();
    for (let j = 0; j < last; j++) {
      const sd = sideOf[j] ?? 0;
      if (!bySide.has(sd)) bySide.set(sd, []);
      bySide.get(sd).push(j);
    }
    for (const sd of [...bySide.keys()].sort((x, y) => x - y)) {
      const js = bySide.get(sd);
      const f = newFace();
      const pa = outerP[js[0]], pb = outerP[(js[js.length - 1] + 1) % n];
      const len = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) || 1;
      const uOf = (idx) => Math.hypot(outerP[idx][0] - pa[0], outerP[idx][1] - pa[1]) / len;
      for (const j of js) {
        const k = (j + 1) % n;
        const uj = uOf(j), uk = uOf(k);
        for (let i = 0; i < nr - 1; i++) {
          const A = rings[i], B = rings[i + 1];
          quadF(f, A.out[j], B.out[j], B.out[k], A.out[k],
                [uj, tAt(i)], [uj, tAt(i + 1)], [uk, tAt(i + 1)], [uk, tAt(i)]);
        }
      }
    }
  } else if (sidedProfile) {
    for (let j = 0; j < last; j++) {
      const f = newFace();
      const k = (j + 1) % n;
      for (let i = 0; i < nr - 1; i++) {
        const A = rings[i], B = rings[i + 1];
        quadF(f, A.out[j], B.out[j], B.out[k], A.out[k],
              [0, tAt(i)], [0, tAt(i + 1)], [1, tAt(i + 1)], [1, tAt(i)]);
      }
    }
  } else {
    const f = newFace();
    for (let i = 0; i < nr - 1; i++) {
      const A = rings[i], B = rings[i + 1];
      for (let j = 0; j < last; j++) {
        const k = (j + 1) % n;
        quadF(f, A.out[j], B.out[j], B.out[k], A.out[k],
              [sAt(j), tAt(i)], [sAt(j), tAt(i + 1)], [sAt(j + 1), tAt(i + 1)], [sAt(j + 1), tAt(i)]);
      }
    }
  }

  if (inner) {                                                       // INNER_SIDE
    const f = newFace();
    for (let i = 0; i < nr - 1; i++) {
      const A = rings[i], B = rings[i + 1];
      for (let j = 0; j < last; j++) {
        const k = (j + 1) % n;
        quadF(f, A.in[k], B.in[k], B.in[j], A.in[j],
              [1 - sAt(j + 1), tAt(i)], [1 - sAt(j + 1), tAt(i + 1)], [1 - sAt(j), tAt(i + 1)], [1 - sAt(j), tAt(i)]);
      }
    }
  }

  if (!pathClosed) emitCap(rings[0], true, prof2d, true);            // PATH_END (bottom)

  if (profileOpen) {                                                 // PROFILE_BEGIN / _END
    const fb = newFace();
    const fe = newFace();
    for (let i = 0; i < nr - 1; i++) {
      const A = rings[i], B = rings[i + 1];
      const cA = inner ? A.in[0] : A.center;
      const cB = inner ? B.in[0] : B.center;
      quadF(fb, A.out[0], cA, cB, B.out[0], [0, tAt(i)], [1, tAt(i)], [1, tAt(i + 1)], [0, tAt(i + 1)]);
      const eA = inner ? A.in[n - 1] : cA;
      const eB = inner ? B.in[n - 1] : cB;
      quadF(fe, B.out[n - 1], eB, eA, A.out[n - 1], [0, tAt(i + 1)], [1, tAt(i + 1)], [1, tAt(i)], [0, tAt(i)]);
    }
  }

  let total = 0;
  for (const f of faces) total += f.pos.length;
  if (!total) return { error: 'no-tris' };
  const pos = new Float32Array(total);
  const uv = new Float32Array((total / 3) * 2);
  const groups = [];
  let off = 0, uoff = 0;
  faces.forEach((f, faceIdx) => {
    pos.set(f.pos, off);
    uv.set(f.uv, uoff);
    if (f.pos.length) groups.push([off / 3, f.pos.length / 3, faceIdx]);
    off += f.pos.length;
    uoff += f.uv.length;
  });
  return { pos, uv, groups };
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
