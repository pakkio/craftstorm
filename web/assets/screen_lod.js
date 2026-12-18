// Screen-size LOD: projected-diameter estimator.
//
// Distance culling alone (DRAW_DISTANCE=512m) keeps tiny distant prims in the
// draw list: three.js still pays matrix updates, bounding-sphere tests and a
// draw call for a 2px speck. Normal viewers weight by screen contribution.
// This pure helper estimates a world's-sphere projected diameter in pixels so
// the cull pass can hide sub-pixel contributors (collision is unaffected).
//
// px = radius * viewportHeight / (dist * tan(fov/2))

export function estimateScreenPx(radiusWorld, distWorld, viewportHeightPx, fovDeg) {
  if (!(radiusWorld > 0) || !(distWorld > 0) || !(viewportHeightPx > 0) || !(fovDeg > 0)) return 0;
  const half = ((fovDeg * Math.PI) / 180) / 2;
  const tan = Math.tan(half);
  if (!(tan > 0)) return 0;
  return (radiusWorld * viewportHeightPx) / (distWorld * tan);
}

// Hysteresis thresholds (diameters in px): hide below HIDE, re-show above
// SHOW. A single threshold flaps when the camera sits exactly on it.
export const TINY_HIDE_PX = 2;
export const TINY_SHOW_PX = 4;

// `scale` raises both thresholds together: the triangle budget in app.js
// grows it while the scene is over budget, so the smallest on-screen objects
// go first and the big, near ones stay.
export function tinyVisibility(prevVisible, px, scale = 1) {
  if (px < TINY_HIDE_PX * scale) return false;
  if (px > TINY_SHOW_PX * scale) return true;
  return prevVisible;
}

// Firestorm / LL viewer mesh LOD (LLVOVolume::calcLOD + computeLODDetail):
// near the camera the distance is ramped down (closer than 2 x LOD factor
// metres counts as nearer still), corrected for the field of view, then the
// angle tan = lodFactor * radius / distance picks the level against
// LLVolumeLODGroup::BASE_THRESHOLDS {0.03, 0.06, 0.24}.
// Levels: 0 lowest, 1 low, 2 medium, 3 high. `cur` adds 10% hysteresis so an
// object on a boundary does not flip back and forth.
export const MESH_LOD_NAMES = ['lowest', 'low', 'medium', 'high'];
const LOD_THRESHOLDS = [0.03, 0.06, 0.24];
export function meshLodLevel(radius, dist, lodFactor = 2, fovDeg = 60, cur = null) {
  if (!(radius > 0)) return 3;
  let d = Math.max(0, dist);
  const ramp = lodFactor * 2;
  if (d < ramp) d = (d / ramp) * (d / ramp) * ramp;
  d *= 60 / Math.max(1, fovDeg);
  if (d <= 0) return 3;
  const tan = lodFactor * radius / d;
  let level = 3;
  for (let i = 0; i < LOD_THRESHOLDS.length; i++) {
    if (tan <= LOD_THRESHOLDS[i]) { level = i; break; }
  }
  if (cur != null && level !== cur) {
    // Only move when clearly past the boundary between cur and level.
    const edge = LOD_THRESHOLDS[Math.min(level, cur)];
    if (Math.abs(tan - edge) < edge * 0.1) return cur;
  }
  return level;
}
