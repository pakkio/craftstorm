// Cheap broadphase helpers for picking and collision.
//
// A full three-mesh-bvh dependency would be ideal for 50k-triangle meshes but
// is not vendored here; three.js already does a per-mesh bounding-sphere test
// inside Mesh.raycast, so the dominant waste is *which* meshes we hand to the
// raycaster at all (thousands of roots for picking, whole linksets for
// collision). These pure helpers implement that outer gate: triangle-count
// classification plus distance / sphere pre-filters. All allocation-free at
// call time except the returned index list when filtering is actually needed.

export const HEAVY_TRI_THRESHOLD = 5000;
// Upper bound on heavy meshes kept per collision query. The wall/floor probes
// only reach ~0.5m / ~3.5m, so beyond the closest heavies nothing can be hit;
// the sphere gate below already drops anything out of range, this is just a
// backstop against a pathological cluster.
export const MAX_HEAVY_PER_QUERY = 8;

export function triCountOf(geometry) {
  if (!geometry) return 0;
  // Indexed geometries share vertices: the index is the triangle truth.
  if (Array.isArray(geometry.index)) return Math.floor(geometry.index.length / 3);
  if (geometry.index && typeof geometry.index.count === 'number') {
    return Math.floor(geometry.index.count / 3);
  }
  if (geometry.index && Array.isArray(geometry.index.array)) {
    return Math.floor(geometry.index.array.length / 3);
  }
  const pos = geometry.attributes && geometry.attributes.position;
  if (pos && typeof pos.count === 'number') return Math.floor(pos.count / 3);
  return 0;
}

export function isHeavyGeometry(geometry, threshold = HEAVY_TRI_THRESHOLD) {
  return triCountOf(geometry) > threshold;
}

//Squared distance from point to sphere center minus radius, floored at 0.
//Lets callers rank candidates without a sqrt per mesh.
export function distSqToSphere(px, py, pz, cx, cy, cz, radius) {
  const dx = px - cx, dy = py - cy, dz = pz - cz;
  const d2 = dx * dx + dy * dy + dz * dz;
  const r2 = radius * radius;
  return d2 <= r2 ? 0 : d2 - r2;
}

// Picking pre-filter: keep roots within reach (touch range + own radius).
// Returns null when nothing needed filtering (caller can use the original
// array), otherwise a filtered array of {mesh, radius} entries' meshes.
export function filterPickRoots(entries, camPos, maxDist) {
  let filtered = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const dx = e.x - camPos.x, dy = e.y - camPos.y, dz = e.z - camPos.z;
    const reach = maxDist + e.radius;
    const keep = dx * dx + dy * dy + dz * dz <= reach * reach;
    if (!keep && filtered === null) filtered = entries.slice(0, i).map((x) => x.mesh);
    else if (!keep) { /* dropped */ }
    else if (filtered !== null) filtered.push(e.mesh);
  }
  return filtered;
}
