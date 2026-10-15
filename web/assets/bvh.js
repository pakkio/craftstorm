// Bounding Volume Hierarchy for heavy-mesh raycasts (collision + picking).
//
// Why this exists: the previous broadphase stopped at a bounding-sphere gate,
// so standing on/next to one 50k-triangle sculpt still paid a brute-force
// triangle loop on every wall/floor/ceiling probe and every pick. three.js
// r160's Mesh.raycast is O(triangles) per mesh with no acceleration option,
// and three-mesh-bvh is not vendored here. This module is a small
// dependency-free BVH over a geometry's triangles (median split on the longest
// centroid axis, flat arrays, iterative traversal, Moller-Trumbore, both faces
// hit to match the DoubleSide materials this viewer uses everywhere).
//
// Coordinate frames: the BVH is built once in geometry-LOCAL space and cached
// per geometry object (WeakMap, so LOD swaps/disposes drop their tree
// automatically). Each query transforms the world ray into local space with
// the mesh's inverse matrixWorld, traverses, then converts hits back to world
// and re-checks raycaster.near/far exactly -- so non-uniform scale costs a
// slightly wider local search but never a wrong accept/reject.
//
// Returned hits intentionally mirror three.js intersection shape
// ({object, point, distance, face:{normal}}) with face.normal in LOCAL space,
// so existing code (worldNormal() etc.) works unchanged.

import * as THREE from '../vendor/three.module.js';

export const BVH_MAX_LEAF_TRIS = 8;
export const BVH_MAX_DEPTH = 32;
// Meshes at or below this go through three.js untouched; only heavy meshes
// pay BVH build/traversal. Mirrors the previous sphere-gate threshold.
export const BVH_MIN_TRIS = 5000;
// Safety valve: never build over absurd geometry (corrupt asset); fall back
// to brute force and let the existing per-frame budgets absorb it.
export const BVH_MAX_TRIS = 300000;

export const stats = { builds: 0, queries: 0, triTests: 0, aabbTests: 0 };
export function resetStats() {
  stats.builds = 0; stats.queries = 0; stats.triTests = 0; stats.aabbTests = 0;
}

// ---------------------------------------------------------------------------
// Pure core (no THREE dependency below this line except the wrapper).
// ---------------------------------------------------------------------------

function positionsOf(geometry) {
  const attr = geometry && geometry.attributes && geometry.attributes.position;
  if (!attr || !attr.array) return null;
  return attr.array;
}

export function triCountOfGeometry(geometry) {
  const pos = positionsOf(geometry);
  if (!pos) return 0;
  if (geometry.index && geometry.index.array) return Math.floor(geometry.index.array.length / 3);
  if (Array.isArray(geometry.index)) return Math.floor(geometry.index.length / 3);
  return Math.floor(pos.length / 9);
}

function indexAt(geometry, i, vertCount) {
  const idx = geometry.index;
  if (idx && idx.array) return idx.array[i];
  if (Array.isArray(idx)) return idx[i];
  return i;
}

export function buildBVH(geometry, { maxLeafTris = BVH_MAX_LEAF_TRIS, maxDepth = BVH_MAX_DEPTH } = {}) {
  const positions = positionsOf(geometry);
  if (!positions) return null;
  const vertCount = Math.floor(positions.length / 3);
  let triCount = triCountOfGeometry(geometry);
  if (triCount <= 0 || triCount > BVH_MAX_TRIS) return null;

  const triMin = new Float32Array(triCount * 3);
  const triMax = new Float32Array(triCount * 3);
  const centroid = new Float32Array(triCount * 3);
  const order = new Uint32Array(triCount);
  let valid = 0;
  for (let t = 0; t < triCount; t++) {
    const a = indexAt(geometry, t * 3, vertCount);
    const b = indexAt(geometry, t * 3 + 1, vertCount);
    const c = indexAt(geometry, t * 3 + 2, vertCount);
    if (a < 0 || b < 0 || c < 0 || a >= vertCount || b >= vertCount || c >= vertCount) continue;
    // Skip degenerate triangles (zero area): Moller-Trumbore would miss them
    // anyway, and they poison node bounds with NaN-free but useless volume.
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    if (nx * nx + ny * ny + nz * nz < 1e-24) continue;
    const o = valid * 3;
    triMin[o] = Math.min(ax, bx, cx); triMin[o + 1] = Math.min(ay, by, cy); triMin[o + 2] = Math.min(az, bz, cz);
    triMax[o] = Math.max(ax, bx, cx); triMax[o + 1] = Math.max(ay, by, cy); triMax[o + 2] = Math.max(az, bz, cz);
    centroid[o] = (ax + bx + cx) / 3; centroid[o + 1] = (ay + by + cy) / 3; centroid[o + 2] = (az + bz + cz) / 3;
    order[valid] = t;
    valid++;
  }
  if (valid === 0) return null;

  // Flat node pools; node 0 is the root. Internal node: left/right >= 0.
  // Leaf: left === -1, start/count index into order[].
  const nMin = [], nMax = [], nLeft = [], nRight = [], nStart = [], nCount = [];
  function allocNode() {
    nMin.push(0, 0, 0); nMax.push(0, 0, 0);
    nLeft.push(-2); nRight.push(-2); nStart.push(0); nCount.push(0);
    return nLeft.length - 1;
  }
  const scratch = [];
  const pMin = new Float32Array(valid * 3);
  const pMax = new Float32Array(valid * 3);
  const pCen = new Float32Array(valid * 3);
  const origTri = new Uint32Array(valid);
  for (let i = 0; i < valid; i++) {
    const t = order[i];
    // triMin/triMax/centroid were written at packed position i already in
    // insertion order, so position i IS triangle order[i]. Copy straight.
    pMin[i * 3] = triMin[i * 3]; pMin[i * 3 + 1] = triMin[i * 3 + 1]; pMin[i * 3 + 2] = triMin[i * 3 + 2];
    pMax[i * 3] = triMax[i * 3]; pMax[i * 3 + 1] = triMax[i * 3 + 1]; pMax[i * 3 + 2] = triMax[i * 3 + 2];
    pCen[i * 3] = centroid[i * 3]; pCen[i * 3 + 1] = centroid[i * 3 + 1]; pCen[i * 3 + 2] = centroid[i * 3 + 2];
    origTri[i] = t;
    order[i] = i; // from here on, order[] holds PACKED ids 0..valid-1
  }

  function nodeBounds(start, count) {
    let mnx = Infinity, mny = Infinity, mnz = Infinity;
    let mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    for (let i = 0; i < count; i++) {
      const o = order[start + i] * 3;
      if (pMin[o] < mnx) mnx = pMin[o];
      if (pMin[o + 1] < mny) mny = pMin[o + 1];
      if (pMin[o + 2] < mnz) mnz = pMin[o + 2];
      if (pMax[o] > mxx) mxx = pMax[o];
      if (pMax[o + 1] > mxy) mxy = pMax[o + 1];
      if (pMax[o + 2] > mxz) mxz = pMax[o + 2];
    }
    return [mnx, mny, mnz, mxx, mxy, mxz];
  }

  function subdivide(node, start, count, depth) {
    const [mnx, mny, mnz, mxx, mxy, mxz] = nodeBounds(start, count);
    nMin[node * 3] = mnx; nMin[node * 3 + 1] = mny; nMin[node * 3 + 2] = mnz;
    nMax[node * 3] = mxx; nMax[node * 3 + 1] = mxy; nMax[node * 3 + 2] = mxz;
    if (count <= maxLeafTris || depth >= maxDepth) {
      nLeft[node] = -1; nRight[node] = -1; nStart[node] = start; nCount[node] = count;
      return;
    }
    // Longest centroid axis; fall through to the next axis when degenerate.
    let cmnx = Infinity, cmny = Infinity, cmnz = Infinity;
    let cmxx = -Infinity, cmxy = -Infinity, cmxz = -Infinity;
    for (let i = 0; i < count; i++) {
      const o = order[start + i] * 3;
      if (pCen[o] < cmnx) cmnx = pCen[o];
      if (pCen[o + 1] < cmny) cmny = pCen[o + 1];
      if (pCen[o + 2] < cmnz) cmnz = pCen[o + 2];
      if (pCen[o] > cmxx) cmxx = pCen[o];
      if (pCen[o + 1] > cmxy) cmxy = pCen[o + 1];
      if (pCen[o + 2] > cmxz) cmxz = pCen[o + 2];
    }
    const span = [cmxx - cmnx, cmxy - cmny, cmxz - cmnz];
    let axis = span[0] >= span[1] ? (span[0] >= span[2] ? 0 : 2) : (span[1] >= span[2] ? 1 : 2);
    if (span[axis] < 1e-12) {
      axis = (axis + 1) % 3;
      if (span[axis] < 1e-12) {
        axis = (axis + 1) % 3;
        if (span[axis] < 1e-12) {
          nLeft[node] = -1; nRight[node] = -1; nStart[node] = start; nCount[node] = count;
          return;
        }
      }
    }
    scratch.length = 0;
    for (let i = 0; i < count; i++) scratch.push(order[start + i]);
    scratch.sort((p, q) => pCen[p * 3 + axis] - pCen[q * 3 + axis]);
    for (let i = 0; i < count; i++) order[start + i] = scratch[i];
    const mid = Math.floor(count / 2);
    const left = allocNode(), right = allocNode();
    nLeft[node] = left; nRight[node] = right;
    subdivide(left, start, mid, depth + 1);
    subdivide(right, start + mid, count - mid, depth + 1);
  }

  const root = allocNode();
  subdivide(root, 0, valid, 0);
  stats.builds++;
  return {
    min: new Float32Array(nMin), max: new Float32Array(nMax),
    left: new Int32Array(nLeft), right: new Int32Array(nRight),
    start: new Int32Array(nStart), count: new Int32Array(nCount),
    order: order.slice(0, valid), origTri: origTri.slice(0, valid),
    positions, geometry, triCount: valid,
  };
}

// Slab test, robust for zero direction components (no NaN accept).
function rayHitsBox(ox, oy, oz, dx, dy, dz, mnx, mny, mnz, mxx, mxy, mxz, far) {
  let tmin = 0, tmax = far;
  // X
  if (dx > -1e-12 && dx < 1e-12) {
    if (ox < mnx || ox > mxx) return false;
  } else {
    let t1 = (mnx - ox) / dx, t2 = (mxx - ox) / dx;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  if (dy > -1e-12 && dy < 1e-12) {
    if (oy < mny || oy > mxy) return false;
  } else {
    let t1 = (mny - oy) / dy, t2 = (mxy - oy) / dy;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  if (dz > -1e-12 && dz < 1e-12) {
    if (oz < mnz || oz > mxz) return false;
  } else {
    let t1 = (mnz - oz) / dz, t2 = (mxz - oz) / dz;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  return true;
}

// Moller-Trumbore, double-sided. Returns t or -1.
function rayHitsTri(ox, oy, oz, dx, dy, dz, ax, ay, az, bx, by, bz, cx, cy, cz, far) {
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (det > -1e-12 && det < 1e-12) return -1;
  const inv = 1 / det;
  const tx = ox - ax, ty = oy - ay, tz = oz - az;
  const u = (tx * px + ty * py + tz * pz) * inv;
  if (u < 0 || u > 1) return -1;
  const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * inv;
  if (v < 0 || u + v > 1) return -1;
  const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
  if (t < 0 || t > far) return -1;
  return t;
}

// Traverse; pushes {t, tri} (tri = ORIGINAL triangle id) for hits within far.
export function raycastBVH(bvh, ox, oy, oz, dx, dy, dz, far, out) {
  out = out || [];
  if (!bvh || far <= 0) return out;
  stats.queries++;
  const { min, max, left, right, start, count, order, origTri, positions, geometry } = bvh;
  const stack = [0];
  while (stack.length) {
    const node = stack.pop();
    stats.aabbTests++;
    if (!rayHitsBox(ox, oy, oz, dx, dy, dz,
        min[node * 3], min[node * 3 + 1], min[node * 3 + 2],
        max[node * 3], max[node * 3 + 1], max[node * 3 + 2], far)) continue;
    if (left[node] === -1) {
      for (let i = 0; i < count[node]; i++) {
        const packed = order[start[node] + i];
        const t = origTri[packed];
        const ia = t * 3;
        // Resolve original vertex indices (indexed or identity).
        let a, b, c;
        const idx = geometry.index;
        if (idx && idx.array) { a = idx.array[ia]; b = idx.array[ia + 1]; c = idx.array[ia + 2]; }
        else if (Array.isArray(idx)) { a = idx[ia]; b = idx[ia + 1]; c = idx[ia + 2]; }
        else { a = ia; b = ia + 1; c = ia + 2; }
        stats.triTests++;
        const tt = rayHitsTri(ox, oy, oz, dx, dy, dz,
          positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2],
          positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2],
          positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2], far);
        if (tt >= 0) out.push({ t: tt, tri: t });
      }
    } else {
      stack.push(left[node], right[node]);
    }
  }
  return out;
}

export function flatNormal(positions, geometry, tri, out) {
  let a, b, c;
  const ia = tri * 3;
  const idx = geometry.index;
  if (idx && idx.array) { a = idx.array[ia]; b = idx.array[ia + 1]; c = idx.array[ia + 2]; }
  else if (Array.isArray(idx)) { a = idx[ia]; b = idx[ia + 1]; c = idx[ia + 2]; }
  else { a = ia; b = ia + 1; c = ia + 2; }
  const e1x = positions[b * 3] - positions[a * 3];
  const e1y = positions[b * 3 + 1] - positions[a * 3 + 1];
  const e1z = positions[b * 3 + 2] - positions[a * 3 + 2];
  const e2x = positions[c * 3] - positions[a * 3];
  const e2y = positions[c * 3 + 1] - positions[a * 3 + 1];
  const e2z = positions[c * 3 + 2] - positions[a * 3 + 2];
  let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  out = out || [0, 0, 0];
  out[0] = nx / len; out[1] = ny / len; out[2] = nz / len;
  return out;
}

// ---------------------------------------------------------------------------
// THREE wrapper.
// ---------------------------------------------------------------------------

const bvhCache = new WeakMap();

export function getGeometryBVH(geometry, opts) {
  if (!geometry) return null;
  let bvh = bvhCache.get(geometry);
  if (bvh === undefined) {
    if (triCountOfGeometry(geometry) < BVH_MIN_TRIS) {
      bvhCache.set(geometry, null);
      return null;
    }
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    bvh = buildBVH(geometry, opts);
    try {
      const dt = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : 0) - t0;
      bvhBuildStats.buildMs += dt;
    } catch {}
    bvhCache.set(geometry, bvh); // may be null (degenerate/too big): don't retry
  }
  return bvh;
}

// Async build queue: first query must not pay a 200ms+ synchronous build
// inside the render/collision path. Heavy geometry is queued at attach time
// and built before (or between) frames; queries use normal three.js raycasts
// until the worker/idle result arrives. Shared immutable geometry shares its
// entry via the WeakMap, so one build serves every user.
const bvhBuildQueue = [];
const bvhBuildQueued = new Set();
export const bvhBuildStats = { buildMs: 0, workerMs: 0, queued: 0, fallback: 0 };

// Worker path: builds run in assets/bvh_worker.js so the UI thread never pays
// them. Falls back to the idle-callback path below when workers are missing
// (tests, old browsers) or the worker dies.
let bvhWorker = null;
let bvhWorkerOk = typeof Worker !== 'undefined';
let bvhWorkerSeq = 0;
const bvhWorkerPending = new Map(); // id -> geometry
function getBvhWorker() {
  if (!bvhWorkerOk) return null;
  if (bvhWorker) return bvhWorker;
  try {
    bvhWorker = new Worker(new URL('./bvh_worker.js', import.meta.url), { type: 'module' });
  } catch {
    bvhWorkerOk = false;
    return null;
  }
  bvhWorker.onmessage = ({ data }) => {
    const geo = bvhWorkerPending.get(data.id);
    bvhWorkerPending.delete(data.id);
    if (!geo || !bvhBuildQueued.has(geo)) return;   // cancelled / disposed meanwhile
    bvhBuildQueued.delete(geo);
    bvhBuildStats.workerMs += data.ms || 0;
    const b = data.bvh;
    if (b) {
      b.positions = positionsOf(geo);
      b.geometry = geo;
      stats.builds++;
    }
    bvhCache.set(geo, b || null);
  };
  bvhWorker.onerror = () => {
    // Dead worker: hand everything still waiting to the idle path.
    bvhWorkerOk = false;
    try { bvhWorker.terminate(); } catch {}
    bvhWorker = null;
    const geos = [...bvhWorkerPending.values()];
    bvhWorkerPending.clear();
    for (const g of geos) { bvhBuildQueued.delete(g); queueGeometryBVH(g); }
  };
  return bvhWorker;
}
function postToBvhWorker(geometry) {
  const w = getBvhWorker();
  if (!w) return false;
  const pos = positionsOf(geometry);
  if (!pos) return false;
  const idx = geometry.index;
  let index = null;
  if (idx && idx.array) index = idx.array.slice();
  else if (Array.isArray(idx)) index = Uint32Array.from(idx);
  const positions = pos.slice();
  const id = ++bvhWorkerSeq;
  bvhWorkerPending.set(id, geometry);
  try {
    w.postMessage({ id, positions, index }, index ? [positions.buffer, index.buffer] : [positions.buffer]);
  } catch {
    bvhWorkerPending.delete(id);
    return false;
  }
  return true;
}
let bvhBuildScheduled = false;

export function peekGeometryBVH(geometry) {
  if (!geometry) return null;
  const bvh = bvhCache.get(geometry);
  return bvh === undefined ? null : bvh;
}

export function cancelGeometryBVH(geometry) {
  if (!geometry || !bvhBuildQueued.has(geometry)) return;
  bvhBuildQueued.delete(geometry);
  const at = bvhBuildQueue.indexOf(geometry);
  if (at >= 0) bvhBuildQueue.splice(at, 1);
}

export function queueGeometryBVH(geometry) {
  if (!geometry || bvhCache.has(geometry) || bvhBuildQueued.has(geometry)) return;
  if (triCountOfGeometry(geometry) < BVH_MIN_TRIS) {
    bvhCache.set(geometry, null);
    return;
  }
  if (triCountOfGeometry(geometry) > BVH_MAX_TRIS) {
    bvhCache.set(geometry, null);
    return;
  }
  if (postToBvhWorker(geometry)) {
    bvhBuildQueued.add(geometry);
    return;
  }
  bvhBuildQueue.push(geometry);
  bvhBuildQueued.add(geometry);
  bvhBuildStats.queued = bvhBuildQueue.length;
  if (bvhBuildScheduled) return;
  bvhBuildScheduled = true;
  const flush = () => {
    bvhBuildScheduled = false;
    // One build per idle slice: a 65k-tri build is ~250ms, so never drain
    // the whole queue in one task.
    const geo = bvhBuildQueue.shift();
    if (geo) {
      bvhBuildQueued.delete(geo);
      bvhBuildStats.queued = bvhBuildQueue.length;
      try {
        if (!bvhCache.has(geo)) getGeometryBVH(geo);
      } catch {}
    }
    if (bvhBuildQueue.length) {
      bvhBuildScheduled = true;
      try {
        if (typeof requestIdleCallback !== 'undefined') requestIdleCallback(flush, { timeout: 500 });
        else setTimeout(flush, 0);
      } catch { setTimeout(flush, 0); }
    }
  };
  try {
    if (typeof requestIdleCallback !== 'undefined') requestIdleCallback(flush, { timeout: 500 });
    else setTimeout(flush, 0);
  } catch { setTimeout(flush, 0); }
}

export function bvhEligible(mesh) {
  // BVH is double-sided by construction. Only meshes whose material(s) are
  // all DoubleSide take this path; anything else (e.g. FrontSide terrain --
  // which never reaches these call sites anyway) stays on three.js so its
  // face culling stays exactly as authored.
  if (!mesh || !mesh.isMesh || !mesh.geometry) return false;
  const mat = mesh.material;
  if (Array.isArray(mat)) {
    for (const m of mat) if (m && m.side !== undefined && m.side !== THREE.DoubleSide) return false;
  } else if (mat && mat.side !== undefined && mat.side !== THREE.DoubleSide) {
    return false;
  }
  return true;
}

const _inv = new THREE.Matrix4();
const _lo = new THREE.Vector3();
const _ld = new THREE.Vector3();
const _lp = new THREE.Vector3();
const _wp = new THREE.Vector3();
const _n = new THREE.Vector3();

function worldScaleBounds(matrixWorld) {
  // Column lengths = axis scales. minScale drives the local-far superset.
  const e = matrixWorld.elements;
  const sx = Math.sqrt(e[0] * e[0] + e[1] * e[1] + e[2] * e[2]);
  const sy = Math.sqrt(e[4] * e[4] + e[5] * e[5] + e[6] * e[6]);
  const sz = Math.sqrt(e[8] * e[8] + e[9] * e[9] + e[10] * e[10]);
  return [sx || 1, sy || 1, sz || 1];
}

// Raycast one mesh via its BVH; pushes three-shaped hits into `hits`.
// Returns true when the BVH was used, false when the caller should fall back
// to three.js (not built yet, unsuitable geometry, bad transform). The async
// queue (queueGeometryBVH) builds heavy geometry at attach/idle time so the
// first query never pays a 200ms+ synchronous build on the render path.
export function raycastMeshBVH(mesh, raycaster, hits) {
  const bvh = peekGeometryBVH(mesh.geometry);
  if (bvh === undefined || bvh === null) {
    // Not built yet (or known-unsuitable): count the fallback and let the
    // caller use the regular three.js raycast until the queued build lands.
    try { bvhBuildStats.fallback++; } catch {}
    if (bvh === undefined && mesh.geometry) {
      try { queueGeometryBVH(mesh.geometry); } catch {}
    }
    return false;
  }
  // Reject singular/nonfinite transforms explicitly: fall back to three.js.
  try {
    const me = mesh.matrixWorld && mesh.matrixWorld.elements;
    if (!me) return false;
    for (let i = 0; i < 16; i++) if (!Number.isFinite(me[i])) return false;
  } catch { return false; }
  _inv.copy(mesh.matrixWorld).invert();
  try {
    const ie = _inv.elements;
    for (let i = 0; i < 16; i++) if (!Number.isFinite(ie[i])) return false;
    const det = _inv.determinant();
    if (!Number.isFinite(det) || Math.abs(det) < 1e-24) return false;
  } catch { return false; }
  _lo.copy(raycaster.ray.origin).applyMatrix4(_inv);
  // Transform the direction with the inverse linear part WITHOUT normalizing
  // (transformDirection would normalize and lose the scale). Keep k = |ld|,
  // traverse with the normalized direction and scale the far plane: localFar
  // = worldFar * k. Exact for uniform scale, conservative otherwise; world
  // distance is re-checked exactly below.
  {
    const dx = raycaster.ray.direction.x, dy = raycaster.ray.direction.y, dz = raycaster.ray.direction.z;
    const e = _inv.elements;
    _ld.set(
      e[0] * dx + e[4] * dy + e[8] * dz,
      e[1] * dx + e[5] * dy + e[9] * dz,
      e[2] * dx + e[6] * dy + e[10] * dz);
  }
  const k = _ld.length();
  if (!Number.isFinite(k) || k <= 1e-12 || k >= 1e12) return false;
  _ld.divideScalar(k);
  const localFar = raycaster.far * k;
  const found = raycastBVH(bvh, _lo.x, _lo.y, _lo.z, _ld.x, _ld.y, _ld.z, localFar, []);
  if (!found.length) return true; // BVH used, no hit
  found.sort((p, q) => p.t - q.t);
  const near = raycaster.near || 0, far = raycaster.far;
  for (const f of found) {
    _lp.copy(_ld).multiplyScalar(f.t).add(_lo).applyMatrix4(mesh.matrixWorld);
    const dist = _wp.copy(_lp).distanceTo(raycaster.ray.origin);
    if (dist < near - 1e-6 || dist > far + 1e-6) continue;
    const n = flatNormal(bvh.positions, mesh.geometry, f.tri, null);
    hits.push({
      object: mesh,
      point: _lp.clone(),
      distance: dist,
      face: { normal: new THREE.Vector3(n[0], n[1], n[2]), a: 0, b: 0, c: 0 },
    });
    // Cap materialized hits: callers only ever inspect the first few
    // (nearest blocker / first walkable floor). Keeps pathological
    // inside-the-mesh rays from allocating hundreds of hit objects.
    if (hits.length >= 32) break;
  }
  return true;
}

// Drop-in replacement for raycaster.intersectObjects(objects, recursive)
// with identical result shape. Heavy DoubleSide meshes go through the BVH;
// everything else (light meshes, sprites, points, single-sided) uses three.
export function intersectObjectsAccelerated(raycaster, objects, recursive, opts = {}) {
  const minTris = opts.minTris !== undefined ? opts.minTris : BVH_MIN_TRIS;
  const meshes = [];
  const others = [];
  const visit = (node) => {
    if (!node) return;
    if (raycaster.layers.test(node.layers)) {
      if (node.isMesh) meshes.push(node);
      else others.push(node);
    }
    if (recursive && node.children) {
      // Match Raycaster recursion even when a parent itself is a mesh: a
      // skinned/render child can be nested beneath a proxy mesh.
      for (const child of node.children) visit(child);
    }
  };
  for (const o of objects) visit(o);

  const light = [];
  const heavy = [];
  for (const m of meshes) {
    if (bvhEligible(m) && triCountOfGeometry(m.geometry) >= minTris) heavy.push(m);
    else light.push(m);
  }
  const hits = raycaster.intersectObjects(light.concat(others), false);
  for (const m of heavy) {
    // peekGeometryBVH returns null for unsuitable geometry (no position,
    // over cap) and undefined-turned-null for not-yet-built: both fall back
    // to three for exactly that mesh until the queued build arrives.
    const cached = peekGeometryBVH(m.geometry);
    if (!cached) {
      if (cached === null && m.geometry && !bvhCache.has(m.geometry)) {
        // null without a cache entry means peek saw absence; queue a build.
      }
      if (m.geometry && triCountOfGeometry(m.geometry) >= minTris) {
        try { queueGeometryBVH(m.geometry); } catch {}
        try { bvhBuildStats.fallback++; } catch {}
      }
      const extra = raycaster.intersectObject(m, false);
      for (const h of extra) hits.push(h);
      continue;
    }
    raycastMeshBVH(m, raycaster, hits);
  }
  hits.sort((a, b) => a.distance - b.distance);
  return hits;
}
