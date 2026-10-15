// Bounding Volume Hierarchy for heavy-mesh raycasts (collision + picking).
//
// Why this exists: the previous broadphase stopped at a bounding-sphere gate,
// so standing on/next to one 50k-triangle sculpt still paid a brute-force
// triangle loop on every wall/floor/ceiling probe and every pick. three.js
// Mesh.raycast is O(triangles) per mesh with no acceleration option.
//
// Since web v2.2.0 the tree itself is three-mesh-bvh's MeshBVH (three r186,
// vendored in ../vendor/three-mesh-bvh.module.js) instead of the former
// hand-rolled flat-array BVH: same exported API, same queue/cancel/fallback
// contract, but SAH construction, correct small/non-uniform-scale handling
// (old item #12 is now the library's own transform path) and a maintained
// codebase. DoubleSide-only gating is kept on purpose: single-sided meshes
// stay on three.js so face culling stays exactly as authored.
//
// Coordinate frames: the BVH is built once in geometry-LOCAL space and cached
// per geometry object (WeakMap, so LOD swaps/disposes drop their tree
// automatically) plus geometry.boundsTree (so acceleratedRaycast works).
// Queries either go through acceleratedRaycast (world space, handles scale)
// or -- for the raw raycastBVH helper -- through bvh.raycast in local space.
//
// Returned hits intentionally mirror three.js intersection shape
// ({object, point, distance, face:{normal}}), so existing code
// (worldNormal() etc.) works unchanged.

import * as THREE from '../vendor/three.module.js';
import { MeshBVH, acceleratedRaycast } from '../vendor/three-mesh-bvh.module.js';

export const BVH_MAX_LEAF_TRIS = 8; // compat: MeshBVH sizes its own leaves
export const BVH_MAX_DEPTH = 32; // compat: forwarded where the library accepts it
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
// Pure helpers (no THREE dependency).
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

function indexArrayOf(geometry) {
  const idx = geometry && geometry.index;
  if (!idx) return null;
  if (idx.array) return idx.array;
  if (Array.isArray(idx)) return idx;
  return null;
}

// MeshBVH needs a real BufferGeometry. Callers always pass one, but the
// unit tests (and the old worker soup path) may hand over a plain
// { attributes: { position: { array } }, index } struct: adapt it into a
// throwaway BufferGeometry instead of rejecting it.
function toBufferGeometry(geometry) {
  if (!geometry) return null;
  if (geometry.isBufferGeometry) return geometry;
  const pos = positionsOf(geometry);
  if (!pos) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos.slice(), 3));
  const idx = indexArrayOf(geometry);
  if (idx) geo.setIndex(new THREE.BufferAttribute(Uint32Array.from(idx), 1));
  return geo;
}

export function buildBVH(geometry, opts = {}) {
  const triCount = triCountOfGeometry(geometry);
  if (triCount <= 0 || triCount > BVH_MAX_TRIS) return null;
  try {
    const geo = toBufferGeometry(geometry);
    if (!geo) return null;
    const bvh = new MeshBVH(geo);
    bvh.triCount = triCount;
    stats.builds++;
    return bvh;
  } catch {
    return null;
  }
}

// Traverse; pushes {t, tri} (tri = faceIndex) for hits within far.
const _bvhRay = new THREE.Ray();
export function raycastBVH(bvh, ox, oy, oz, dx, dy, dz, far, out) {
  out = out || [];
  if (!bvh || !(bvh instanceof MeshBVH) || far <= 0) return out;
  stats.queries++;
  try {
    _bvhRay.origin.set(ox, oy, oz);
    _bvhRay.direction.set(dx, dy, dz);
    const hits = bvh.raycast(_bvhRay, THREE.DoubleSide, 0, far);
    for (const h of hits) out.push({ t: h.distance, tri: h.faceIndex });
  } catch {}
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
    if (bvh && geometry.isBufferGeometry) {
      try { geometry.boundsTree = bvh; } catch {}
    }
    bvhCache.set(geometry, bvh); // may be null (degenerate/too big): don't retry
  }
  return bvh;
}

// Async build queue: first query must not pay a synchronous build inside the
// render/collision path. Heavy geometry is queued at attach time and built in
// assets/bvh_worker.js (MeshBVH + serialize); queries use normal three.js
// raycasts until the worker result arrives and is deserialized here. Shared
// immutable geometry shares its entry via the WeakMap, so one build serves
// every user.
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
    if (data.serialized) {
      try {
        const bvh = MeshBVH.deserialize(data.serialized, geo, { setIndex: false });
        if (data.serialized.index && !geo.index) {
          geo.setIndex(new THREE.BufferAttribute(data.serialized.index, 1));
        }
        bvh.triCount = triCountOfGeometry(geo);
        try { geo.boundsTree = bvh; } catch {}
        bvhCache.set(geo, bvh);
        stats.builds++;
      } catch {
        bvhCache.set(geo, null);
      }
    } else {
      bvhCache.set(geo, null);
    }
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
  // In-flight worker jobs cannot be aborted mid-build, but their result is
  // dropped on arrival (see the bvhBuildQueued guard in onmessage).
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
    // One build per idle slice: a 65k-tri build is costly, so never drain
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
  // Only meshes whose material(s) are all DoubleSide take this path; anything
  // else (e.g. FrontSide terrain -- which never reaches these call sites
  // anyway) stays on three.js so its face culling stays exactly as authored.
  if (!mesh || !mesh.isMesh || !mesh.geometry) return false;
  const mat = mesh.material;
  if (Array.isArray(mat)) {
    for (const m of mat) if (m && m.side !== undefined && m.side !== THREE.DoubleSide) return false;
  } else if (mat && mat.side !== undefined && mat.side !== THREE.DoubleSide) {
    return false;
  }
  return true;
}

// Raycast one mesh via its BVH; pushes three-shaped hits into `hits`.
// Returns true when the BVH was used, false when the caller should fall back
// to three.js (not built yet, unsuitable geometry, bad transform). The async
// queue (queueGeometryBVH) builds heavy geometry at attach/idle time so the
// first query never pays a synchronous build on the render path.
export function raycastMeshBVH(mesh, raycaster, hits) {
  const bvh = peekGeometryBVH(mesh.geometry);
  if (!bvh) {
    // Not built yet (or known-unsuitable): count the fallback and let the
    // caller use the regular three.js raycast until the queued build lands.
    try { bvhBuildStats.fallback++; } catch {}
    if (mesh.geometry) {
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
  try {
    const before = hits.length;
    acceleratedRaycast.call(mesh, raycaster, hits);
    stats.queries++;
    return true;
  } catch {
    return false;
  }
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
    // over cap) and for not-yet-built: both fall back to three for exactly
    // that mesh until the queued build arrives.
    const cached = peekGeometryBVH(m.geometry);
    if (!cached) {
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
