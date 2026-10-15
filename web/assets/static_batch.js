// Static batching: one draw per (material, 64m cell) instead of one per face.
//
// A weak-GPU perf probe on a 4k-object parcel spent ~12ms of CPU per frame
// just submitting ~800 draws, while 397 static draws used only 141 distinct
// materials. InstancedMesh (see "Instanced prims" in app.js) already folds
// identical unit-shaped prims; this folds everything else that holds still:
// mesh assets, sculpts, cut/hollow prims and multi-face objects, whose
// geometries all differ. Each face group becomes a compact sub-geometry in a
// THREE.BatchedMesh shared by every static face with the same material in
// the same cell, drawn with one multi-draw call (WEBGL_multi_draw; three.js
// falls back to a loop of draws where the extension is missing).
//
// The source mesh is never touched beyond its layer: like an instanced
// proxy it is parked on the proxy layer, so picking, collision, LOD swaps,
// texture pokes and every other code path keep working on it unchanged,
// while the batch draws its pixels. Its children stay on their own layers,
// so linkset children that are not batched still render.
//
// Reconciliation is by polling, from the regular cull pass: sync() compares
// the mesh's geometry, materials (and their transparent/visible flags),
// world matrix and effective visibility against what was batched and fixes
// whatever differs. That covers every path that swaps a geometry (LOD,
// sculpt/mesh arrival, eviction) or a material (texture entry updates)
// without hooks in each of them; things that move every frame are simply
// not eligible (the caller decides) and are released at once on a move.
//
// Transparent materials are left alone: blended faces must be sorted
// against every other blended surface, and a batch spanning a 64m cell
// sorts as one object.

// A region-sized cell. BatchedMesh frustum-culls every instance on its own
// (perObjectFrustumCulled), so unlike InstancedMesh a batch need not be
// spatially tight to cull well; small cells only split materials into many
// near-empty batches (64m gave 408 batches for 711 faces on a 2k-object
// parcel, ~1.7 faces per draw). The cell only stops one batch from spanning
// a whole varregion.
export const BATCH_CELL_SIZE = 256;
// Big meshes are few draws and costly to copy; batching is for the swarm of
// small ones. Also bounds the time one add can take inside a cull slice.
export const BATCH_MAX_TRIS = 8000;
const KEPT_ATTRIBUTES = ['position', 'normal', 'uv'];

export function createStaticBatcher({ THREE, scene, cellSize = BATCH_CELL_SIZE, proxyLayer = 1,
                                      maxTris = BATCH_MAX_TRIS, now = () => performance.now() }) {
  const batches = new Map();   // key -> { key, mesh, material, members }
  const entries = new Map();   // id -> entry
  const dirty = new Set();     // batches whose bounds need recomputing
  // mesh -> the layer mask it had before being parked on the proxy layer.
  // Outlives the entry when someone else holds the mask at release time (a
  // perf tool hiding objects on layer 31): it is put back on a later sync.
  const parked = new WeakMap();
  const stats = { adds: 0, rebuilds: 0, releases: 0, skippedBudget: 0, failed: 0 };
  let deadline = Infinity;
  const proxyMask = 1 << proxyLayer;

  // ---- geometry extraction ------------------------------------------------

  function attributeSignature(geometry, material) {
    const names = KEPT_ATTRIBUTES.filter((n) => geometry.getAttribute(n));
    if (material.vertexColors && geometry.getAttribute('color')) names.push('color');
    return names.map((n) => `${n}${geometry.getAttribute(n).itemSize}`).join(',');
  }

  // Ranges of the index (or of the vertex list, when non-indexed) that a
  // material draws, honouring groups and drawRange the way three.js does.
  function rangesFor(geometry, material, materialIndex, isArray) {
    const total = geometry.index ? geometry.index.count : geometry.getAttribute('position').count;
    const drStart = Math.max(0, geometry.drawRange.start || 0);
    const drEnd = Math.min(total, drStart + (Number.isFinite(geometry.drawRange.count) ? geometry.drawRange.count : total));
    const out = [];
    const clip = (s, c) => {
      const a = Math.max(s, drStart), b = Math.min(s + c, drEnd);
      if (b > a) out.push([a, b - a]);
    };
    if (isArray) {
      for (const g of geometry.groups) if (g.materialIndex === materialIndex) clip(g.start, g.count);
    } else if (geometry.groups.length) {
      for (const g of geometry.groups) clip(g.start, g.count);
    } else {
      clip(0, total);
    }
    return out;
  }

  // Compact, always-indexed, Float32 copy of just the triangles in `ranges`.
  function extract(geometry, ranges, names) {
    const index = geometry.index;
    const remap = new Map();
    const order = [];
    const tris = [];
    for (const [start, count] of ranges) {
      const end = start + count - (count % 3);
      for (let i = start; i < end; i++) {
        const v = index ? index.getX(i) : i;
        let n = remap.get(v);
        if (n === undefined) { n = order.length; remap.set(v, n); order.push(v); }
        tris.push(n);
      }
    }
    if (!tris.length) return null;
    const out = new THREE.BufferGeometry();
    for (const name of names) {
      const src = geometry.getAttribute(name);
      const size = src.itemSize;
      const arr = new Float32Array(order.length * size);
      for (let i = 0; i < order.length; i++) {
        const v = order[i];
        arr[i * size] = src.getX(v);
        if (size > 1) arr[i * size + 1] = src.getY(v);
        if (size > 2) arr[i * size + 2] = src.getZ(v);
        if (size > 3) arr[i * size + 3] = src.getW(v);
      }
      out.setAttribute(name, new THREE.BufferAttribute(arr, size));
    }
    out.setIndex(order.length > 65535 ? tris : new THREE.BufferAttribute(new Uint16Array(tris), 1));
    return out;
  }

  function triCount(geometry) {
    const pos = geometry && geometry.getAttribute && geometry.getAttribute('position');
    if (!pos) return 0;
    return Math.floor((geometry.index ? geometry.index.count : pos.count) / 3);
  }

  function batchableMaterial(m) {
    return !!m && m.visible !== false && !m.transparent
      && m.onBeforeCompile === THREE.Material.prototype.onBeforeCompile;
  }

  // ---- batches ---------------------------------------------------------

  function getBatch(key, material, vertices, indices) {
    let b = batches.get(key);
    if (b) return b;
    // Sized to the first part plus headroom, then doubled on demand
    // (addToBatch): a fixed floor per batch reserved millions of vertices
    // for batches that ended up holding a single small face.
    const mesh = new THREE.BatchedMesh(16, Math.max(512, Math.ceil(vertices * 1.5)), Math.max(1536, Math.ceil(indices * 1.5)), material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.sortObjects = false;   // opaque only (see header)
    mesh.raycast = () => {};    // picking/collision go through the source meshes
    mesh.name = 'staticBatch';
    mesh.userData._staticBatch = true;
    b = { key, mesh, material, members: 0 };
    batches.set(key, b);
    scene.add(mesh);
    return b;
  }

  function addToBatch(b, geometry) {
    const bm = b.mesh;
    const nv = geometry.getAttribute('position').count;
    const ni = geometry.index.count;
    let geometryId;
    try {
      geometryId = bm.addGeometry(geometry);
    } catch {
      // Out of room: reclaim deleted ranges first, then grow.
      try { bm.optimize(); } catch {}
      if (bm.unusedVertexCount < nv || bm.unusedIndexCount < ni) {
        const v = bm._maxVertexCount || 0, i = bm._maxIndexCount || 0;
        bm.setGeometrySize(Math.max(v * 2, v + nv * 2), Math.max(i * 2, i + ni * 2));
      }
      geometryId = bm.addGeometry(geometry);
    }
    let instanceId;
    try {
      instanceId = bm.addInstance(geometryId);
    } catch {
      bm.setInstanceCount(Math.max(64, bm.maxInstanceCount * 2));
      instanceId = bm.addInstance(geometryId);
    }
    b.members++;
    dirty.add(b);
    return { batch: b, geometryId, instanceId, vertices: nv, indices: ni };
  }

  function removePart(part) {
    const b = part.batch;
    try { b.mesh.deleteGeometry(part.geometryId); } catch {}
    b.members--;
    if (b.members <= 0) {
      scene.remove(b.mesh);
      try { b.mesh.dispose(); } catch {}
      batches.delete(b.key);
      dirty.delete(b);
    } else {
      dirty.add(b);
    }
  }

  // ---- entries ---------------------------------------------------------

  function effectiveVisible(mesh) {
    for (let o = mesh; o; o = o.parent) if (!o.visible) return false;
    return true;
  }

  function materialsOf(mesh) {
    return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  }

  // What the batch was built from; any difference means rebuild.
  function signatureMatches(entry, mesh) {
    if (entry.mesh !== mesh || entry.geometry !== mesh.geometry) return false;
    const mats = materialsOf(mesh);
    if (mats.length !== entry.materials.length) return false;
    for (let i = 0; i < mats.length; i++) {
      const m = mats[i];
      if (m !== entry.materials[i]) return false;
      if (!!(m && m.transparent) !== entry.transparent[i] || !!(m && m.visible !== false) !== entry.visible[i]) return false;
    }
    return true;
  }

  function build(mesh) {
    const geometry = mesh.geometry;
    const isArray = Array.isArray(mesh.material);
    const mats = materialsOf(mesh);
    mesh.updateWorldMatrix(true, false);
    const e = mesh.matrixWorld.elements;
    const cell = `${Math.floor(e[12] / cellSize)},${Math.floor(e[14] / cellSize)}`;
    const parts = [];
    const seen = new Set();
    for (let mi = 0; mi < mats.length; mi++) {
      const m = mats[mi];
      if (!batchableMaterial(m)) continue;
      // Several faces with the same material: one part, not one per face.
      if (seen.has(m)) continue;
      seen.add(m);
      const ranges = [];
      for (let j = mi; j < mats.length; j++) {
        if (mats[j] === m) ranges.push(...rangesFor(geometry, m, j, isArray));
      }
      const names = KEPT_ATTRIBUTES.filter((n) => geometry.getAttribute(n));
      if (m.vertexColors && geometry.getAttribute('color')) names.push('color');
      const sub = extract(geometry, ranges, names);
      if (!sub) continue;
      const key = `${cell}|${m.uuid}|${attributeSignature(geometry, m)}`;
      const b = getBatch(key, m, sub.getAttribute('position').count, sub.index.count);
      parts.push(addToBatch(b, sub));
      sub.dispose();
    }
    return parts;
  }

  function hasUnbatchedFace(mesh) {
    // Every face must be in a batch before the source can stop drawing:
    // a transparent or invisible-material face left on the source would
    // otherwise vanish with it (invisible ones draw nothing anyway).
    for (const m of materialsOf(mesh)) if (m && m.visible !== false && !batchableMaterial(m)) return true;
    return false;
  }

  // Layer ownership. An eligible object is never meant to sit on the proxy
  // layer by itself, so a mask already equal to it is not a "saved" state.
  function park(mesh) {
    if (!parked.has(mesh)) parked.set(mesh, mesh.layers.mask === proxyMask ? 1 : mesh.layers.mask);
    mesh.layers.mask = proxyMask;
  }
  function unpark(mesh) {
    if (!parked.has(mesh) || mesh.layers.mask !== proxyMask) return;   // not ours (yet)
    mesh.layers.mask = parked.get(mesh);
    parked.delete(mesh);
  }

  function release(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    for (const p of entry.parts) removePart(p);
    unpark(entry.mesh);
    entries.delete(id);
    stats.releases++;
    return true;
  }

  // Bring one object in line with the batches. eligible=false releases it.
  // Returns true when the object is drawn by a batch after the call.
  function sync(id, mesh, eligible) {
    let entry = entries.get(id);
    const can = eligible && mesh && mesh.isMesh && !mesh.isSkinnedMesh && !mesh.isInstancedMesh
      && !mesh.isBatchedMesh && mesh.geometry && mesh.material
      && triCount(mesh.geometry) > 0 && triCount(mesh.geometry) <= maxTris
      && !hasUnbatchedFace(mesh);
    if (!can) {
      if (entry) release(id);
      else if (mesh) unpark(mesh);
      return false;
    }
    if (entry && !signatureMatches(entry, mesh)) { release(id); entry = null; stats.rebuilds++; }
    if (!entry) {
      // Someone else has it on another layer right now: leave it alone.
      if (mesh.layers.mask !== proxyMask && !(mesh.layers.mask & 1)) { unpark(mesh); return false; }
      if (now() > deadline) { stats.skippedBudget++; unpark(mesh); return false; }
      let parts;
      try {
        parts = build(mesh);
      } catch {
        stats.failed++;
        return false;
      }
      if (!parts.length) return false;
      const mats = materialsOf(mesh);
      entry = {
        mesh, geometry: mesh.geometry, parts,
        materials: mats.slice(),
        transparent: mats.map((m) => !!(m && m.transparent)),
        visible: mats.map((m) => !!(m && m.visible !== false)),
        matrix: new Float32Array(16).fill(NaN),
        shown: null,
      };
      entries.set(id, entry);
      stats.adds++;
      park(mesh);
    }
    mesh.updateWorldMatrix(true, false);
    const me = mesh.matrixWorld.elements;
    let moved = false;
    for (let i = 0; i < 16; i++) if (entry.matrix[i] !== me[i]) { moved = true; break; }
    if (moved) {
      entry.matrix.set(me);
      for (const p of entry.parts) { p.batch.mesh.setMatrixAt(p.instanceId, mesh.matrixWorld); dirty.add(p.batch); }
    }
    // A mask other than ours means another owner moved it (perf tools hide
    // objects on layer 31 and restore the mask they saved): draw nothing
    // until it comes back, and never adopt that mask as our saved one.
    const shown = mesh.layers.mask === proxyMask && effectiveVisible(mesh);
    if (shown !== entry.shown) {
      entry.shown = shown;
      for (const p of entry.parts) { p.batch.mesh.setVisibleAt(p.instanceId, shown); dirty.add(p.batch); }
    }
    return true;
  }

  // Release an object and everything linked under it (a move or a spin of
  // the root carries the children with it).
  function releaseTree(mesh, idOf) {
    if (!mesh) return;
    mesh.traverse((o) => {
      const id = idOf(o);
      if (id != null) release(id);
    });
  }

  // Limit how long sync() may spend building new batch parts until the
  // given time; existing entries are always kept in sync.
  function setDeadline(t) { deadline = t; }

  function flush() {
    for (const b of dirty) {
      b.mesh.boundingSphere = null;   // recomputed lazily by the frustum test
      b.mesh.boundingBox = null;
    }
    dirty.clear();
  }

  function info() {
    let reservedVertices = 0, reservedIndices = 0, usedVertices = 0, parts = 0, bytes = 0;
    for (const b of batches.values()) {
      const g = b.mesh.geometry;
      reservedVertices += b.mesh._maxVertexCount || 0;
      reservedIndices += b.mesh._maxIndexCount || 0;
      for (const name in g.attributes) bytes += g.attributes[name].array.byteLength;
      if (g.index) bytes += g.index.array.byteLength;
    }
    for (const e of entries.values()) {
      parts += e.parts.length;
      for (const p of e.parts) usedVertices += p.vertices;
    }
    return { batches: batches.size, objects: entries.size, parts, usedVertices, reservedVertices,
             reservedIndices, mb: +(bytes / 1048576).toFixed(1), ...stats };
  }

  function has(id) { return entries.has(id); }

  return { sync, release, releaseTree, setDeadline, flush, info, has, batches };
}
