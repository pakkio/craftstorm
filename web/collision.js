// Player-vs-prim collision. Loaded as a module by app.js: the object maps and
// THREE itself live in app.js's module scope, so nothing here can reach them
// as globals -- they arrive through createCollisionSystem() instead.
import * as THREE from './vendor/three.module.js';
import { SpatialHash } from './spatial_hash.js';
import { intersectObjectsAccelerated, stats as bvhStats } from './assets/bvh.js';

const PLAYER_RADIUS = 0.3;
const PLAYER_HEIGHT = 1.8;
// Anything a step or less above our feet is walked over, not bumped into.
const STEP_UP = 0.5;
// Only prims within this radius can be hit in one frame's worth of movement.
const QUERY_RADIUS = 5.0;
const CELL_SIZE = 16;

export function createCollisionSystem({ objectMeshes, objectState, isAvatarId = null }) {
  // The wearer's own avatar has no objectState entry (app.js handles self updates
  // separately), so "is this id an avatar" must come from app.js, which knows
  // selfLocalId. The fallback only recognises other avatars.
  const avatarId = isAvatarId || ((id) => !!objectState.get(id)?.isAvatar);
  const spatialHash = new SpatialHash(CELL_SIZE);
  // Reused across frames so the per-frame query allocates nothing.
  const candidates = new Set();
  const _box = new THREE.Box3();
  const noCollide = window.location.search.includes('nocollide');

  // Cache the world-space AABB on the object's own state entry: checkCollision
  // runs every frame over every nearby prim and must not re-walk their
  // geometry, while an upsert (which is where a prim's bounds can actually
  // change) is comparatively rare.
  //
  // This runs on *every* object update, so it has to stay O(1). It used to call
  // Box3.setFromObject(), which walks the whole subtree and every vertex in it
  // -- fine for one prim, ruinous when touching a teleporter dumps a region's
  // worth of rigged mesh into the scene at once and froze the tab. Instead the
  // geometry's own local bounding box is computed once, cached by three.js on
  // the geometry, and only its eight corners are transformed per update.
  // True when the prim is worn: it, or any ancestor in its linkset, hangs off an
  // avatar. Only checking the direct parent missed every child prim of a worn
  // multi-prim attachment (their parent is the attachment root, not the avatar),
  // so the avatar's own skirt, greaves and tunic stayed solid to its floor ray:
  // it stood on its own clothing, lifted itself, and the ray then found a higher
  // part -- visible as 0.2-1.3 m height jumps while walking.
  function isWorn(st) {
    let id = st.parentId;
    for (let depth = 0; id && depth < 8; depth++) {
      if (avatarId(id)) return true;
      const p = objectState.get(id);
      if (!p) return false;
      id = p.parentId;
    }
    return false;
  }

  function updateSpatialHash(lid) {
    const mesh = objectMeshes.get(lid);
    const st = objectState.get(lid);
    // Avatars move under their own code; a phantom prim is marked walk-through
    // by the sim; and an attachment is worn, so it is part of an avatar rather
    // than part of the world.
    if (!mesh || !st || !mesh.geometry || st.isAvatar || st.isPhantom || isWorn(st)) {
      spatialHash.remove(lid);
      return;
    }
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    // Animesh mounts empty the render geometry (the skinned child draws): the
    // rest-pose bounds cached at mount time stand in for collision instead.
    // The spin loop refreshes the AABB every frame, so animated motion stays
    // solid; the rest bounds only cover newly mounted rigs between updates.
    const srcBox = mesh.userData._animBounds || mesh.geometry.boundingBox;
    // Triangle count classifies heavy meshes once per update (not per frame):
    // a 50k-triangle sculpt costs ~25x a prim in every raycast it touches.
    // Indexed geometries (BoxGeometry etc.) share vertices, so the index --
    // not the position count -- is the triangle truth.
    try {
      const g = mesh.geometry;
      const idx = g.index;
      const idxCount = idx && typeof idx.count === 'number' ? idx.count
        : Array.isArray(idx) ? idx.length : 0;
      if (idxCount > 0) st.triCount = Math.floor(idxCount / 3);
      else {
        const pos = g.attributes && g.attributes.position;
        st.triCount = (pos && typeof pos.count === 'number') ? Math.floor(pos.count / 3) : 0;
      }
    } catch {
      st.triCount = 0;
    }
    // Parents only -- updateMatrixWorld(true) would force the whole subtree.
    mesh.updateWorldMatrix(true, false);
    _box.copy(srcBox).applyMatrix4(mesh.matrixWorld);
    st.minX = _box.min.x; st.maxX = _box.max.x;
    st.minY = _box.min.y; st.maxY = _box.max.y;
    st.minZ = _box.min.z; st.maxZ = _box.max.z;
    // World-sphere center for the heavy-mesh 3D gate below.
    _box.getCenter(_origin);
    st.sphereX = _origin.x; st.sphereY = _origin.y; st.sphereZ = _origin.z;
    st.sphereR = _box.getSize(_dir).length() / 2;
    spatialHash.insert(lid, _box.min.x, _box.min.z, _box.max.x, _box.max.z);
    cachedFloorY = null;
  }

  function removeFromSpatialHash(lid) {
    spatialHash.remove(lid);
    cachedFloorY = null;
  }

  // Movement resolution works against real triangles, not the world-axis
  // bounding boxes this file used to test. Those boxes cannot describe a
  // rotated prim (their AABB is far larger than the prim) and cannot describe a
  // slope at all: a ramp's box spans its whole rise, so every path built as a
  // tilted prim read as a wall and refused to be walked up. Rays hit the actual
  // surface, so a ramp is a ramp and a rotated wall is where it looks.

  // A surface this close to horizontal is ground to stand on -- floor, ramp,
  // step -- rather than something to be stopped by.
  const WALKABLE_NORMAL_Y = 0.6;
  // Waist height: high enough to clear a kerb the step-up rule absorbs, low
  // enough to still catch railings.
  const WALL_PROBE_HEIGHT = 0.9;
  // How far below the feet to look for ground before deciding we are airborne.
  const FLOOR_PROBE = 3.0;

  const DOWN = new THREE.Vector3(0, -1, 0);
  const UP = new THREE.Vector3(0, 1, 0);
  const _ray = new THREE.Raycaster();
  // Instanced prims are represented by collision/picking proxies on layer 1.
  _ray.layers.enable(1);
  const _origin = new THREE.Vector3();
  const _dir = new THREE.Vector3();
  const _normal = new THREE.Vector3();
  const _moveOut = new THREE.Vector3();
  const _meshes = [];
  // Mesh -> owning localId for this frame's candidates, so a blocking hit can
  // be traced back to the object that stopped us.
  const _meshLid = new Map();
  // Objects the sim has shown to be walk-through (we were stopped by them
  // locally while the sim carried us past): their render triangles are not
  // their physics shape -- foliage, alpha-cut leaves, a convex-hull-less
  // mesh -- so they stop blocking movement for the rest of the session.
  const nonSolid = new Set();
  let lastBlockerLid = null;
  // A player standing on a static floor does not need two triangle raycasts on
  // every display refresh. Refresh this contact only when movement, gravity,
  // or a short watchdog interval asks for it.
  let cachedFloorY = null;
  // localId of the prim that supplied cachedFloorY (diagnostics: ?recordheights).
  let cachedFloorLid = null;

  // Broad phase. The hash narrows by XZ; the cached vertical extent then drops
  // anything above our head or below the floor probe, because raycasting is
  // O(triangles) per mesh and the region has plenty of heavy ones.
  //
  // Heavy meshes (>HEAVY_TRIANGLES) get an extra 3D sphere gate: the XZ hash
  // plus Y slab still admits tall/large meshes whose actual surface is metres
  // away in 3D. The sphere test is a few flops versus thousands of triangle
  // intersections, and it can never wrongly exclude (sphere contains the mesh).
  //
  // The list is flattened to Mesh descendants only, and every raycast below
  // runs non-recursive. Prim meshes carry non-physical children -- llSetText
  // floating-text Sprites, particle Points -- and three.js Sprite.raycast
  // throws without raycaster.camera (which is never set here), killing the
  // frame's collision; a text billboard must never block movement anyway.
  const HEAVY_TRIANGLES = 5000;
  function collectCandidates(playerPos) {
    spatialHash.query(playerPos.x, playerPos.z, QUERY_RADIUS, candidates);
    _meshes.length = 0;
    _meshLid.clear();
    for (const lid of candidates) {
      if (nonSolid.has(lid)) continue;
      const st = objectState.get(lid);
      const mesh = objectMeshes.get(lid);
      // Render culling must not make offscreen walls or floors non-solid.
      if (!st || !mesh || st.minY === undefined) continue;
      // Attachment state can arrive after the prim was hashed (child before
      // parent, or the avatar's own object after its attachments): re-check.
      if (isWorn(st)) continue;
      if (st.maxY < playerPos.y - FLOOR_PROBE) continue;
      if (st.minY > playerPos.y + PLAYER_HEIGHT) continue;
      if ((st.triCount || 0) > HEAVY_TRIANGLES && st.sphereR !== undefined) {
        const dx = st.sphereX - playerPos.x;
        const dy = st.sphereY - playerPos.y;
        const dz = st.sphereZ - playerPos.z;
        const reach = QUERY_RADIUS + st.sphereR;
        if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
      }
      if (mesh.isMesh) {
        _meshes.push(mesh);
        _meshLid.set(mesh, lid);
      } else {
        mesh.traverse((o) => { if (o.isMesh) { _meshes.push(o); _meshLid.set(o, lid); } });
      }
    }
    return _meshes;
  }

  function worldNormal(hit) {
    if (!hit.face) return null;
    return _normal.copy(hit.face.normal).transformDirection(hit.object.matrixWorld);
  }

  // Horizontal movement, sliding along whatever it runs into.
  function slideMove(playerPos, move, meshes) {
    const out = _moveOut.copy(move);
    // Two passes: sliding off one wall can head straight into another, and a
    // corner needs both before it stops us.
    for (let pass = 0; pass < 2; pass++) {
      const len = Math.hypot(out.x, out.z);
      if (len < 1e-6) break;
      _dir.set(out.x, 0, out.z).divideScalar(len);
      _origin.set(playerPos.x, playerPos.y + WALL_PROBE_HEIGHT, playerPos.z);
      _ray.set(_origin, _dir);
      _ray.far = len + PLAYER_RADIUS;
      // Heavy meshes traverse their BVH; light ones use three.js directly.
      const hits = intersectObjectsAccelerated(_ray, meshes, false);
      let blocked = null;
      for (const h of hits) {
        const n = worldNormal(h);
        // Walkable ground is not a wall -- this is what lets a sloped path be
        // climbed instead of blocking like a fence.
        if (!n || Math.abs(n.y) > WALKABLE_NORMAL_Y) continue;
        blocked = h;
        break;
      }
      if (!blocked) break;
      lastBlockerLid = _meshLid.get(blocked.object) ?? null;
      const n = worldNormal(blocked);
      n.y = 0;
      if (n.lengthSq() < 1e-8) { out.set(0, 0, 0); break; }
      n.normalize();
      // Drop only the component heading into the surface; the rest slides.
      const into = out.dot(n);
      if (into < 0) out.addScaledVector(n, -into);
      else break;
    }
    return out;
  }

  // Height of the ground under where this move lands us, or null if airborne.
  function probeFloor(playerPos, move, meshes) {
    _origin.set(playerPos.x + move.x, playerPos.y + STEP_UP, playerPos.z + move.z);
    _ray.set(_origin, DOWN);
    _ray.far = STEP_UP + FLOOR_PROBE;
    const hits = intersectObjectsAccelerated(_ray, meshes, false);
    for (const h of hits) {
      const n = worldNormal(h);
      if (!n || n.y <= 0) continue;  // an underside is not a floor
      cachedFloorLid = _meshLid.get(h.object) ?? null;
      return h.point.y;
    }
    cachedFloorLid = null;
    return null;
  }

  function probeCeiling(playerPos, meshes) {
    _origin.set(playerPos.x, playerPos.y + PLAYER_HEIGHT * 0.5, playerPos.z);
    _ray.set(_origin, UP);
    _ray.far = PLAYER_HEIGHT * 0.5 + 0.1;
    return intersectObjectsAccelerated(_ray, meshes, false).length > 0;
  }

  function checkCollision(playerPos, move, { probeFloor: wantsFloor = true, checkCeiling = true } = {}) {
    if (noCollide) return { move, floorY: null, hitCeiling: false };
    const hasHorizontalMove = Math.hypot(move.x, move.z) > 1e-6;
    // The common grounded-idle path avoids spatial lookup, subtree traversal,
    // and raycasts while retaining the last verified floor contact.
    if (!hasHorizontalMove && !wantsFloor && !checkCeiling) {
      return { move, floorY: cachedFloorY, floorLid: cachedFloorLid, hitCeiling: false };
    }
    lastBlockerLid = null;
    const meshes = collectCandidates(playerPos);
    if (!meshes.length) {
      if (wantsFloor) { cachedFloorY = null; cachedFloorLid = null; }
      return { move, floorY: cachedFloorY, floorLid: cachedFloorLid, hitCeiling: false };
    }
    const allowed = hasHorizontalMove ? slideMove(playerPos, move, meshes) : move;
    if (wantsFloor) cachedFloorY = probeFloor(playerPos, allowed, meshes);
    return {
      move: allowed,
      floorY: cachedFloorY,
      floorLid: cachedFloorLid,
      hitCeiling: checkCeiling && probeCeiling(playerPos, meshes),
      blockerLid: lastBlockerLid,
    };
  }

  function markNonSolid(lid) { if (lid != null) nonSolid.add(lid); }

  return { updateSpatialHash, removeFromSpatialHash, checkCollision, markNonSolid, bvhStats };
}
