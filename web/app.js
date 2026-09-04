import * as THREE from './vendor/three.module.js';

// Bump this string on every real edit -- lets us confirm from the console
// whether a loaded page is actually running the latest app.js or a stale
// cached/in-memory copy from before a fix.
// One place, so the console banner and the diagnostic sent to the bridge can
// never disagree about which build is running (they did: the diag string was
// left at v99.9 for several releases, which makes a stale-cache check useless).
const APP_BUILD = 'v100.4 (2026-09-04 23:30) - fitted mesh: collision volumes + bind frames';
// Decoded-mesh format version. The bridge serves /mesh/<id> with a one-day
// max-age, so the browser holds its own copy of every decoded asset and will
// happily keep serving one from before the decoder learned to read skin
// weights -- a reload does not help, and the symptom is a rigged outfit that
// silently stays static and prim-sized. Putting the version in the URL makes
// a decoder change a different cache key, so the browser refetches exactly
// when the format has actually moved. Bump this together with
// MESH_CACHE_VERSION in bridge.py.
const MESH_FORMAT = 'v3';
console.log(`[craftstorm] app.js build: ${APP_BUILD}`);
// Stamp the on-screen badge and the login-form line from the same constant,
// so what the page claims to be running is what is actually running.
for (const [id, prefix] of [['version-badge', ''], ['login-build', 'Build: ']]) {
  const el = document.getElementById(id);
  if (el) el.textContent = prefix + APP_BUILD;
}
window.addEventListener('error', (e) => {
  console.error('[craftstorm] uncaught error:', e.message, e.error && e.error.stack);
});

function simToThree(p) { return new THREE.Vector3(p[0], p[2], -p[1]); }
function threeToSim(v) { return [v.x, -v.z, v.y]; }

// --------------------------------------------------------------------
// Scene setup — closer to viewer renderer
// --------------------------------------------------------------------
const wrap = document.getElementById('canvas-wrap');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87b9e8);
// lighter fog so distant city/islands stay visible
scene.fog = new THREE.FogExp2(0x9fc7e8, 0.0012);

const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 2500);
camera.position.set(0, 20, 0);

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
wrap.appendChild(renderer.domElement);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Lights — hemisphere + sun with shadows
scene.add(new THREE.HemisphereLight(0xdfefff, 0x4a5a3a, 0.9));
const sun = new THREE.DirectionalLight(0xfff8e8, 1.4);
sun.position.set(120, 180, 80);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.near = 0.5;
sun.shadow.camera.far = 600;
sun.shadow.camera.left = -300;
sun.shadow.camera.right = 300;
sun.shadow.camera.top = 300;
sun.shadow.camera.bottom = -300;
sun.shadow.bias = -0.0005;
scene.add(sun);
scene.add(new THREE.AmbientLight(0xffffff, 0.35));

// Ground / water — flat placeholder but with better materials
function makeGroundTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#5a8d4a';
  ctx.fillRect(0, 0, 512, 512);
  // add noise + detail
  for (let i = 0; i < 8000; i++) {
    const x = Math.random() * 512, y = Math.random() * 512;
    const v = Math.random() > 0.5 ? '#4f7f43' : '#6a9d5a';
    ctx.fillStyle = v;
    ctx.fillRect(x, y, 1.5, 1.5);
  }
  ctx.strokeStyle = 'rgba(0,0,0,0.08)';
  for (let i = 0; i < 512; i += 32) {
    ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, 512); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i); ctx.lineTo(512, i); ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(250, 250);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(512, 512),
  new THREE.MeshStandardMaterial({ map: makeGroundTexture(), roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide })
);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

const water = new THREE.Mesh(
  new THREE.PlaneGeometry(6000, 6000),
  // depthWrite:false keeps this large, roughly-terrain-height plane from
  // occluding things behind it, but the depth *test* still runs -- wherever
  // undulating real terrain crosses this flat sea-level plane, the two
  // surfaces are momentarily coplanar and the GPU flickers pixel-by-pixel
  // between them (classic z-fighting, seen as transparent/opaque stripes
  // along the shoreline). polygonOffset biases water's tested depth just
  // far enough that ties resolve to the terrain every time, killing the
  // flicker with no visible shoreline change.
  new THREE.MeshStandardMaterial({
    color: 0x2a7bb3, transparent: true, depthWrite: false, opacity: 0.78,
    roughness: 0.22, metalness: 0.08, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 4,
  })
);
water.rotation.x = -Math.PI / 2;
scene.add(water);

// add distant sky dome rim to make sea horizon visible
const skyRim = new THREE.Mesh(new THREE.CylinderGeometry(3000, 3000, 400, 32, 1, true),
  new THREE.MeshBasicMaterial({ color: 0x87b9e8, side: THREE.DoubleSide, transparent: true, opacity: 0.35 }));
skyRim.position.y = -50; scene.add(skyRim);

let worldFloorY = 18; // fallback terrain guess, used only until real terrain patches arrive
let waterHeight = 18; // sea level — comes from the region handshake, independent of terrain
let haveRealWaterHeight = false;
let minTerrainHeight = null; // lowest height seen across all loaded real patches
function repositionGroundWater() {
  water.position.y = waterHeight;
  // Before any real terrain arrives, `ground` acts as the visible flat
  // placeholder island. Once real patches start streaming in it stays in
  // the scene (see applyTerrainPatch) but drops below the lowest real
  // terrain seen so far, so loaded patches always render in front of it --
  // it only becomes visible again through a genuine gap where a patch
  // hasn't streamed in yet, giving a plausible ground plane instead of a
  // hole showing bare sky/water.
  ground.position.y = minTerrainHeight === null ? worldFloorY + 0.8 : minTerrainHeight - 2;
  skyRim.position.y = waterHeight - 60;
}
repositionGroundWater();

// --------------------------------------------------------------------
// Real terrain — decoded from LayerData patches forwarded by the bridge
// (see bridge.py's DCT patch decoder). Each patch covers a size×size
// meter square of the region; patches stream in over time, each building
// its own small mesh so terrain of any region size renders progressively
// without needing to know the full region extent up front. The flat
// placeholder `ground` is never removed -- it drops below the real terrain
// once any arrives (see repositionGroundWater) and stays as a fallback
// floor for any patch that hasn't streamed in yet, instead of leaving a
// hole showing bare sky/water there.
// --------------------------------------------------------------------
let terrainPatchSize = 16;
const terrainPatches = new Map();   // "pi,pj" -> {pi,pj,size,heights}
const terrainMeshes = new Map();    // "pi,pj" -> THREE.Mesh
const terrainGroup = new THREE.Group();
scene.add(terrainGroup);
// FrontSide, not DoubleSide: at only 1 height sample/meter, real multi-
// meter grade changes between adjacent samples put some triangles' actual
// screen-space winding on the far side of 90 degrees from the camera at
// certain viewing angles (mostly near ridgelines) -- normal, correct
// backface behavior for a low-poly curved surface, not a bug, and no
// normal-attribute fix changes it (backface culling is decided by
// triangle winding, not by whatever's in the "normal" buffer -- confirmed
// by testing forced-uniform normals against this exact pattern with no
// effect; see buildTerrainPatchGeometry's normal-computation comment).
// The only real choice is which failure mode to accept: DoubleSide
// renders those triangles anyway, but three.js flips the *effective*
// fragment normal for back-facing triangles, and under this scene's
// HemisphereLight that flip swaps in the dark ground-color term, reading
// as bold dark seams along ridgelines; FrontSide just culls them,
// producing thin gaps that show whatever's behind (usually sky, or the
// flat placeholder ground) instead. A/B tested both directly -- the thin
// FrontSide gaps are markedly less objectionable than DoubleSide's dark
// creases, so that's the tradeoff taken here.
const terrainMaterial = new THREE.MeshStandardMaterial({ map: makeGroundTexture(), roughness: 0.95, metalness: 0.0, side: THREE.FrontSide });
// buildTerrainPatchGeometry's uv attribute already encodes world-scale
// tiling directly (see TILE_WORLD_SIZE there), so the texture's own
// repeat -- meant for the flat placeholder ground's simple 0..1 plane UV
// -- would double-apply here and must be reset to identity.
terrainMaterial.map.repeat.set(1, 1);

function getGridHeight(gx, gy, fallbackPatch) {
  const pi = Math.floor(gx / terrainPatchSize);
  const pj = Math.floor(gy / terrainPatchSize);
  const patch = terrainPatches.get(`${pi},${pj}`);
  if (patch) {
    const ix = Math.max(0, Math.min(patch.size - 1, gx - pi * terrainPatchSize));
    const iy = Math.max(0, Math.min(patch.size - 1, gy - pj * terrainPatchSize));
    return patch.heights[iy * patch.size + ix];
  }
  if (fallbackPatch) {
    const fpi = fallbackPatch.pi, fpj = fallbackPatch.pj;
    const localX = Math.max(0, Math.min(fallbackPatch.size - 1, gx - fpi * terrainPatchSize));
    const localY = Math.max(0, Math.min(fallbackPatch.size - 1, gy - fpj * terrainPatchSize));
    return fallbackPatch.heights[localY * fallbackPatch.size + localX];
  }
  return worldFloorY;
}

function buildTerrainPatchGeometry(pi, pj, size, heights) {
  // Second Life / OpenSim terrain patches provide `size × size` samples (typically 16×16,
  // 1m sample spacing covering local grid offsets 0..15m). A patch's full extent is
  // `size` meters wide (0..16m), which requires `(size + 1) × (size + 1)` vertices (17×17)
  // so that the East and North boundaries at offset `size` (16m) share the exact sample
  // heights of adjacent patches.
  const verts = size + 1;
  const thisPatch = { pi, pj, size, heights };
  const positions = new Float32Array(verts * verts * 3);
  const uvs = new Float32Array(verts * verts * 2);
  const norms = new Float32Array(verts * verts * 3);

  // TILE_WORLD_SIZE matches the flat placeholder ground's density
  // (512-unit plane, repeat=250 -> ~2.05m per tile)
  const TILE_WORLD_SIZE = 512 / 250;

  for (let iy = 0; iy < verts; iy++) {
    for (let ix = 0; ix < verts; ix++) {
      const gx = pi * size + ix;
      const gy = pj * size + iy;
      const simX = gx;
      const simY = gy;
      const h = getGridHeight(gx, gy, thisPatch);
      const n = iy * verts + ix;

      positions[n * 3 + 0] = simX;
      positions[n * 3 + 1] = h;
      positions[n * 3 + 2] = -simY;

      uvs[n * 2 + 0] = simX / TILE_WORLD_SIZE;
      uvs[n * 2 + 1] = simY / TILE_WORLD_SIZE;

      // Analytic central difference gradient from continuous heightfield samples.
      // In Three.js world coordinates (Y up, +Z is decreasing simY):
      const hL = getGridHeight(gx - 1, gy, thisPatch);
      const hR = getGridHeight(gx + 1, gy, thisPatch);
      const hD = getGridHeight(gx, gy - 1, thisPatch); // decreasing simY -> +Z world
      const hU = getGridHeight(gx, gy + 1, thisPatch); // increasing simY -> -Z world
      const dhdx = (hR - hL) * 0.5;
      const dhdz = (hD - hU) * 0.5;
      const len = Math.hypot(dhdx, 1, dhdz) || 1;

      norms[n * 3 + 0] = -dhdx / len;
      norms[n * 3 + 1] = 1.0 / len;
      norms[n * 3 + 2] = -dhdz / len;
    }
  }

  const indices = [];
  for (let iy = 0; iy < size; iy++) {
    for (let ix = 0; ix < size; ix++) {
      const a = iy * verts + ix;
      const b = iy * verts + ix + 1;
      const c = (iy + 1) * verts + ix;
      const d = (iy + 1) * verts + ix + 1;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setAttribute('normal', new THREE.BufferAttribute(norms, 3));
  geo.setIndex(indices);
  return geo;
}

function updatePatchMeshGeometry(pi, pj) {
  const key = `${pi},${pj}`;
  const patch = terrainPatches.get(key);
  const mesh = terrainMeshes.get(key);
  if (!patch || !mesh) return;
  const newGeo = buildTerrainPatchGeometry(patch.pi, patch.pj, patch.size, patch.heights);
  newGeo.userData.size = patch.size;
  mesh.geometry.dispose();
  mesh.geometry = newGeo;
}

function applyTerrainPatch(msg) {
  const key = `${msg.pi},${msg.pj}`;
  terrainPatchSize = msg.size;
  terrainPatches.set(key, { pi: msg.pi, pj: msg.pj, size: msg.size, heights: msg.heights });

  const patchMinY = Math.min(...msg.heights);
  minTerrainHeight = minTerrainHeight === null ? patchMinY : Math.min(minTerrainHeight, patchMinY);
  repositionGroundWater();

  let mesh = terrainMeshes.get(key);
  const geo = buildTerrainPatchGeometry(msg.pi, msg.pj, msg.size, msg.heights);
  geo.userData.size = msg.size;
  if (mesh) {
    mesh.geometry.dispose();
    mesh.geometry = geo;
  } else {
    mesh = new THREE.Mesh(geo, terrainMaterial);
    mesh.receiveShadow = true;
    terrainMeshes.set(key, mesh);
    terrainGroup.add(mesh);
  }

  // When a new patch arrives, refresh its adjacent neighbors (which previously
  // may have extrapolated heights along their shared boundaries).
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      updatePatchMeshGeometry(msg.pi + dx, msg.pj + dy);
    }
  }
}

// simX/simY are region-local sim coordinates (see simToThree). Bilinear interpolation
// across the continuous heightfield grid with fallback to worldFloorY.
function terrainHeightAt(simX, simY) {
  if (terrainPatches.size === 0) return worldFloorY;
  const gx0 = Math.floor(simX);
  const gy0 = Math.floor(simY);
  const tx = simX - gx0;
  const ty = simY - gy0;
  const h00 = getGridHeight(gx0, gy0, null);
  const h10 = getGridHeight(gx0 + 1, gy0, null);
  const h01 = getGridHeight(gx0, gy0 + 1, null);
  const h11 = getGridHeight(gx0 + 1, gy0 + 1, null);
  const h0 = h00 + (h10 - h00) * tx;
  const h1 = h01 + (h11 - h01) * tx;
  return h0 + (h1 - h0) * ty;
}


const playerPos = new THREE.Vector3(0, 20, 0);

// --------------------------------------------------------------------
// Texture handling — per-face + baked avatars
// --------------------------------------------------------------------
const textureCache = new Map(); // textureId -> THREE.Texture (may still be loading)

// bridge.py answers /texture/<id> with 503 whenever the GetTexture CAPS
// negotiation (which races the AvatarAppearance/ObjectUpdate messages that
// trigger these fetches) hasn't finished yet -- a "not ready", not a real
// failure (see bridge.py's own "no CAPS yet -> 503" comment). THREE.TextureLoader
// has no retry, so that transient 503 used to permanently wedge the texture
// (and, since materials had already been given the broken/imageless texture
// as their .map, every load failure showed as a solid black mesh -- an
// unset map falls back to the material's base color instead). This loader
// retries with backoff and only hands the texture to a consumer once an
// image has actually decoded.
// Priority: 0 = self avatar, 1 = other avatars, 2+ = objects (by distance,
// see textureDistancePriority). Login drops ~100 ObjectUpdates in one burst,
// each firing its own texture request -- with no ordering, avatars (and
// anything nearby) queued behind a wall of far-away prim textures and could
// stay visibly untextured/naked for many seconds. Only MAX_CONCURRENT
// requests are ever in flight; everything else waits in a priority queue
// so avatar bakes and close-up prims always win the race.
const MAX_CONCURRENT_TEXTURE_FETCHES = 6;
let activeTextureFetches = 0;
const textureFetchQueue = []; // {textureId, tex, attempt, priority}
// O(1) lookup for the priority-bump path below, instead of scanning the
// whole queue to find the entry for a texture that's already waiting.
const textureQueueIndex = new Map(); // tex -> queue entry

function textureDistancePriority(pos) {
  const dist = pos ? pos.distanceTo(playerPos) : Infinity;
  return 2 + Math.min(8, Math.floor(dist / 15));
}

function loadTexture(textureId, onReady, priority = 9) {
  if (!textureId || textureId === '00000000-0000-0000-0000-000000000000') return null;
  let tex = textureCache.get(textureId);
  if (!tex) {
    tex = new THREE.Texture();
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    // The image is an ImageBitmap, and WebGL ignores UNPACK_FLIP_Y for those
    // (three.js documents it: Texture.flipY has no effect on ImageBitmap).
    // Leaving the default `true` here meant the row order was decided by the
    // browser, and Chrome uploads the bitmap top-down -- so v=0 sampled the
    // *top* of the picture, while every UV set in this file (SL's own box
    // faces, mesh-asset UVs copied straight off the wire) has v=0 at the
    // bottom, as OpenGL and SL both do. Every textured prim face came out
    // upside down. The flip is done once at bitmap creation instead (see
    // fetchTextureImage), which every browser honours the same way.
    tex.flipY = false;
    tex.userData = { ready: false, waiters: [], priority };
    textureCache.set(textureId, tex);
    enqueueTextureFetch(textureId, tex, 0, priority);
  } else if (!tex.userData.ready && priority < tex.userData.priority) {
    tex.userData.priority = priority;
    // Just relabel the entry -- no resort here. Six requests run at a time,
    // so most pushes land while every slot is already busy, and a queue of
    // hundreds/thousands (the norm right after widening draw distance)
    // used to get a full O(m log m) sort on *every single* push and every
    // single priority bump, i.e. O(m^2 log m) for a burst of m -- long
    // enough to hang the tab, and squarely in the way of mouse/keyboard
    // input and chat. Ordering only actually matters at the moment a slot
    // frees up and pumpTextureFetchQueue is about to pick the next item, so
    // that's the only place this sorts now.
    const queued = textureQueueIndex.get(tex);
    if (queued) queued.priority = priority;
  }
  if (onReady) {
    if (tex.userData.ready) onReady(tex);
    else tex.userData.waiters.push(onReady);
  }
  return tex;
}

function enqueueTextureFetch(textureId, tex, attempt, priority) {
  const entry = { textureId, tex, attempt, priority };
  textureFetchQueue.push(entry);
  textureQueueIndex.set(tex, entry);
  pumpTextureFetchQueue();
}

function pumpTextureFetchQueue() {
  while (activeTextureFetches < MAX_CONCURRENT_TEXTURE_FETCHES && textureFetchQueue.length) {
    // Sorted lazily, right before a slot actually consumes an entry -- see
    // the note in loadTexture above for why this moved out of push/bump.
    textureFetchQueue.sort((a, b) => a.priority - b.priority);
    const item = textureFetchQueue.shift();
    textureQueueIndex.delete(item.tex);
    activeTextureFetches++;
    fetchTextureImage(item.textureId, item.tex, item.attempt);
  }
}

// The bridge encodes a texture as JPEG when its alpha channel is unused and
// PNG when it is not, so Content-Type answers "does this need blending?" -- a
// question the pixels alone cannot answer once decoded. Everything used to be
// marked transparent, which costs early-z rejection and forces a back-to-front
// sort of every textured prim each frame.
function markTextureOpacity(tex, contentType) {
  tex.userData.opaque = !!contentType && contentType.indexOf('png') === -1;
}

function fetchTextureImage(textureId, tex, attempt = 0) {
  fetch(`/texture/${textureId}`).then((resp) => {
    if (!resp.ok) throw new Error(String(resp.status));
    markTextureOpacity(tex, resp.headers.get('content-type'));
    return resp.blob();
  }).then((blob) => createImageBitmap(blob, { imageOrientation: 'flipY' })).then((bitmap) => {
    // 'flipY' hands WebGL the rows bottom-up, so texcoord v=0 is the bottom
    // of the picture -- the convention the geometry assumes (see loadTexture).
    activeTextureFetches--;
    tex.image = bitmap;
    tex.needsUpdate = true;
    tex.userData.ready = true;
    for (const cb of tex.userData.waiters) cb(tex);
    tex.userData.waiters.length = 0;
    pumpTextureFetchQueue();
  }).catch(() => {
    // Unchanged retry policy: the bridge answers 503 until the GetTexture CAP
    // is negotiated, so early requests are expected to fail and be retried.
    activeTextureFetches--;
    if (attempt < 10) {
      const delay = Math.min(500 * 1.6 ** attempt, 8000);
      setTimeout(() => enqueueTextureFetch(textureId, tex, attempt + 1, tex.userData.priority), delay);
    }
    pumpTextureFetchQueue();
  });
}

// --------------------------------------------------------------------
// Skin detail texture — subtle procedural blotches + pore noise so
// skin reads as organic rather than flat-shaded plastic. Generated
// once and shared (tiled) across every avatar's skin materials.
// --------------------------------------------------------------------
let _skinDetailTex = null, _skinRoughTex = null;
function getSkinDetailTextures() {
  if (_skinDetailTex) return { map: _skinDetailTex, roughnessMap: _skinRoughTex };
  const size = 256;

  const c = document.createElement('canvas'); c.width = c.height = size;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 900; i++) {
    const x = Math.random() * size, y = Math.random() * size;
    const r = 1 + Math.random() * 2.5;
    ctx.fillStyle = `rgba(200,190,185,${0.04 + Math.random() * 0.07})`;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  const img = ctx.getImageData(0, 0, size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (Math.random() - 0.5) * 12;
    img.data[i] = Math.min(255, Math.max(0, img.data[i] + n));
    img.data[i + 1] = Math.min(255, Math.max(0, img.data[i + 1] + n));
    img.data[i + 2] = Math.min(255, Math.max(0, img.data[i + 2] + n));
  }
  ctx.putImageData(img, 0, 0);
  const map = new THREE.CanvasTexture(c);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3, 3);
  map.colorSpace = THREE.SRGBColorSpace;

  const c2 = document.createElement('canvas'); c2.width = c2.height = size;
  const ctx2 = c2.getContext('2d');
  ctx2.fillStyle = '#999999'; ctx2.fillRect(0, 0, size, size);
  for (let i = 0; i < 500; i++) {
    const x = Math.random() * size, y = Math.random() * size;
    const r = 3 + Math.random() * 10;
    const v = 130 + Math.random() * 90;
    ctx2.fillStyle = `rgba(${v},${v},${v},0.12)`;
    ctx2.beginPath(); ctx2.arc(x, y, r, 0, Math.PI * 2); ctx2.fill();
  }
  const rough = new THREE.CanvasTexture(c2);
  rough.wrapS = rough.wrapT = THREE.RepeatWrapping;
  rough.repeat.set(3, 3);

  _skinDetailTex = map; _skinRoughTex = rough;
  return { map, roughnessMap: rough };
}

// --------------------------------------------------------------------
// Avatar — the REAL official SL/OpenSim body meshes, extracted offline
// from character/avatar_{head,upper_body,lower_body}.llm (see
// tools note below) so baked skin/clothing textures from the server
// land on the exact UVs they were composited for, instead of a
// procedural approximation. Geometry is fetched once and shared across
// every avatar instance (see loadAvatarPartGeometry); only materials
// (skin tint / baked texture) are per-instance.
//
// Mesh vertex coordinates from the .llm files are already in absolute
// avatar bind-pose space (verified: the head mesh's own bounding box is
// centered right at the skeleton's mHead joint height), so the three
// parts just slot together with no extra per-part offset needed.
// Axis convention matches simToThree: sim Z-up (x,y,z) -> three (x,z,-y).
// --------------------------------------------------------------------
// A *rejected* promise must never stay in these caches. They were memoising
// the promise itself, so one transient failure -- the bridge restarting
// mid-fetch, a dropped connection -- was remembered forever: every avatar
// built afterwards, including the player's own, silently got no body at all
// and rendered as nothing but its attachments (a stray hair floating where a
// person should be). On failure the entry is dropped so the next avatar
// retries instead of inheriting the corpse of the first one's bad luck.
// A hung fetch is worse than a failed one: it never rejects, so nothing
// retries and every avatar in the session waits on it forever (observed live
// -- ready:false with no error recorded, for minutes). Everything the avatar
// body needs is a static local file, so anything past a few seconds is a lost
// request, not a slow one.
const AVATAR_FETCH_TIMEOUT_MS = 8000;
function fetchAvatarJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), AVATAR_FETCH_TIMEOUT_MS);
  return fetch(url, { signal: ctl.signal })
    .then((r) => {
      if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
      return r.json();
    })
    .finally(() => clearTimeout(timer));
}

const avatarPartCache = new Map(); // 'head'|'upper_body'|'lower_body' -> Promise<THREE.BufferGeometry>
function loadAvatarPartGeometry(part) {
  let p = avatarPartCache.get(part);
  if (p) return p;
  p = fetchAvatarJson(`/avatar_data/${part}.json`)
    .then((data) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(data.position), 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(data.normal), 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(data.uv), 2));
      geo.setIndex(data.index);
      // Real per-vertex skin data extracted from the .llm files (see
      // scripts/content_tools/extract_avatar_web.py) -- a genuine 2-bone
      // blend skin, same as the C++ viewer itself uses, not an approximation.
      if (data.skinIndex && data.skinWeight) {
        geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(data.skinIndex, 4));
        geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(data.skinWeight, 4));
        geo.userData.jointNames = data.jointNames;
      }
      geo.userData.shared = true; // dispose-guards below must never free this
      return geo;
    })
    .catch((err) => {
      avatarPartCache.delete(part);
      throw err;
    });
  avatarPartCache.set(part, p);
  return p;
}

// Avatar skeleton (from avatar_skeleton.xml -- see extract_avatar_web.py):
// { order: [jointName...] (parents before children), joints: { name: {parent, pos} } }.
// Fetched once and shared; each avatar instance builds its own THREE.Bone
// tree from it (poses are per-instance, geometry/skeleton topology isn't).
let skeletonDataPromise = null;
function loadSkeletonData() {
  if (!skeletonDataPromise) {
    skeletonDataPromise = fetchAvatarJson('/avatar_data/skeleton.json')
      .catch((err) => { skeletonDataPromise = null; throw err; });   // never memoise a failure
  }
  return skeletonDataPromise;
}

// skeleton.json carries two kinds of joint. The <bone> tree is rotation-free
// at rest and needs only a position (the extractor asserts that). The 26
// collision volumes -- PELVIS, CHEST, L_UPPER_ARM, LEFT_PEC and the rest --
// additionally carry their own rest rotation and per-volume scale, and both
// matter: they are the joints "fitted mesh" rigs to, so a garment that
// follows the wearer's shape hangs almost entirely off them. Positions in
// the file are already in three's frame; rotation and scale are still in
// SL's, and are converted here the same way every other SL transform in this
// file is.
function buildBoneHierarchy(skeletonData) {
  const byName = new Map();
  for (const name of skeletonData.order) {
    const bone = new THREE.Bone();
    bone.name = name;
    const j = skeletonData.joints[name];
    const [x, y, z] = j.pos;
    bone.position.set(x, y, z);
    if (j.rotDeg) {
      const q = slEulerToQuat(j.rotDeg[0], j.rotDeg[1], j.rotDeg[2]);
      bone.quaternion.set(q[0], q[2], -q[1], q[3]);
    }
    // Scale swaps axes with the frame but never changes sign: it is a size,
    // not a direction.
    if (j.scale) bone.scale.set(j.scale[0], j.scale[2], j.scale[1]);
    byName.set(name, bone);
  }
  let root = null;
  for (const name of skeletonData.order) {
    const parent = skeletonData.joints[name].parent;
    if (parent) byName.get(parent).add(byName.get(name));
    else root = byName.get(name);
  }
  root.updateMatrixWorld(true);
  return { root, byName };
}

// --------------------------------------------------------------------
// Attachment points -- an "attachment" (a rigid prim/mesh worn on the body,
// as opposed to the baked clothing textures bakeAvatarTextureCanvas paints
// on) is not just a linkset child of the avatar. SL positions it relative to
// a *named point* on the skeleton -- Chest, Right Hand, Spine, ... -- each
// with its own fixed offset and rotation from that joint, and the object's
// own reported position/rotation is relative to that point, not to the
// avatar's root. Without this table, every attachment was childed straight
// onto the avatar's root Group and its small joint-relative offset was
// applied as if it were root-relative instead -- landing wherever the root
// happens to be (often nowhere near the body part it was meant for) rather
// than on the avatar, which is what "attachments floating at the wrong spot
// / still sitting on the box that rezzed them" actually was.
//
// id -> {joint, pos: [x,y,z] meters in SL's frame, rotDeg: [roll,pitch,yaw]
// degrees}, transcribed from every <attachment_point> in
// indra/newview/character/avatar_lad.xml -- the same table every standard
// SL viewer uses. IDs 31-38 (Center/Top/Bottom/Left/Right) are HUD points
// parented to the wearer's own screen, not the skeleton; they have no
// meaning on anyone but the local camera, so they're left out on purpose --
// callers fall back to the plain avatar-root parenting for those.
const ATTACHMENT_POINTS = {
  1:  { joint: 'mChest',          pos: [ 0.15,  0,      -0.1  ], rotDeg: [0,  90, 90] },
  2:  { joint: 'mHead',           pos: [ 0,     0,       0.15 ], rotDeg: [0,   0, 90] },
  3:  { joint: 'mCollarLeft',     pos: [ 0,     0,       0.08 ], rotDeg: [0,   0,  0] },
  4:  { joint: 'mCollarRight',    pos: [ 0,     0,       0.08 ], rotDeg: [0,   0,  0] },
  5:  { joint: 'mWristLeft',      pos: [ 0,     0.08,   -0.02 ], rotDeg: [0,   0,  0] },
  6:  { joint: 'mWristRight',     pos: [ 0,    -0.08,   -0.02 ], rotDeg: [0,   0,  0] },
  7:  { joint: 'mFootLeft',       pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  8:  { joint: 'mFootRight',      pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  9:  { joint: 'mChest',          pos: [-0.15,  0,      -0.1  ], rotDeg: [0, -90, 90] },
  10: { joint: 'mPelvis',         pos: [ 0,     0,      -0.15 ], rotDeg: [0,   0,  0] },
  11: { joint: 'mHead',           pos: [ 0.12,  0,       0.001], rotDeg: [0,   0,  0] },
  12: { joint: 'mHead',           pos: [ 0.12,  0,      -0.04 ], rotDeg: [0,   0,  0] },
  13: { joint: 'mHead',           pos: [ 0.015, 0.08,    0.017], rotDeg: [0,   0,  0] },
  14: { joint: 'mHead',           pos: [ 0.015,-0.08,    0.017], rotDeg: [0,   0,  0] },
  15: { joint: 'mEyeLeft',        pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  16: { joint: 'mEyeRight',       pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  17: { joint: 'mHead',           pos: [ 0.1,   0,       0.05 ], rotDeg: [0,   0,  0] },
  18: { joint: 'mShoulderRight',  pos: [ 0.01, -0.13,    0.01 ], rotDeg: [0,   0,  0] },
  19: { joint: 'mElbowRight',     pos: [ 0,    -0.12,    0    ], rotDeg: [0,   0,  0] },
  20: { joint: 'mShoulderLeft',   pos: [ 0.01,  0.15,   -0.01 ], rotDeg: [0,   0,  0] },
  21: { joint: 'mElbowLeft',      pos: [ 0,     0.113,   0    ], rotDeg: [0,   0,  0] },
  22: { joint: 'mHipRight',       pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  23: { joint: 'mHipRight',       pos: [-0.017, 0.041,  -0.310], rotDeg: [0,   0,  0] },
  24: { joint: 'mKneeRight',      pos: [-0.044,-0.007,  -0.262], rotDeg: [0,   0,  0] },
  25: { joint: 'mHipLeft',        pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  26: { joint: 'mHipLeft',        pos: [-0.019,-0.034,  -0.310], rotDeg: [0,   0,  0] },
  27: { joint: 'mKneeLeft',       pos: [-0.044,-0.007,  -0.261], rotDeg: [0,   0,  0] },
  28: { joint: 'mPelvis',         pos: [ 0.092, 0.0,     0.088], rotDeg: [0,   0,  0] },
  29: { joint: 'mTorso',          pos: [ 0.104, 0.082,   0.247], rotDeg: [0,   0,  0] },
  30: { joint: 'mTorso',          pos: [ 0.104,-0.082,   0.247], rotDeg: [0,   0,  0] },
  39: { joint: 'mNeck',           pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  40: { joint: 'mRoot',           pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  41: { joint: 'mHandRing1Left',  pos: [-0.006, 0.019,  -0.002], rotDeg: [0,   0,  0] },
  42: { joint: 'mHandRing1Right', pos: [-0.006,-0.019,  -0.002], rotDeg: [0,   0,  0] },
  43: { joint: 'mTail1',          pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  44: { joint: 'mTail6',          pos: [-0.025, 0,       0    ], rotDeg: [0,   0,  0] },
  45: { joint: 'mWing4Left',      pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  46: { joint: 'mWing4Right',     pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  47: { joint: 'mFaceJaw',        pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  48: { joint: 'mFaceEar1Left',   pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  49: { joint: 'mFaceEar1Right',  pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  50: { joint: 'mFaceEyeAltLeft', pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  51: { joint: 'mFaceEyeAltRight',pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  52: { joint: 'mFaceTongueTip',  pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  53: { joint: 'mGroin',          pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  54: { joint: 'mHindLimb4Left',  pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  55: { joint: 'mHindLimb4Right', pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
};

// Reproduces LLQuaternion::setQuat(roll, pitch, yaw) (indra/llmath/llquaternion.cpp)
// exactly, rather than trusting THREE.Euler's own axis-order semantics to line
// up with SL's -- this is the composition avatar_lad.xml's rotation="r p y"
// attributes are defined against. Returns [x, y, z, w] in SL's own frame;
// callers still owe it the usual SL->three swap (y and z trade places, y
// negates) that every other rotation/position in this file goes through.
function slEulerToQuat(rollDeg, pitchDeg, yawDeg) {
  const roll = rollDeg * Math.PI / 180 * 0.5, pitch = pitchDeg * Math.PI / 180 * 0.5, yaw = yawDeg * Math.PI / 180 * 0.5;
  const sx = Math.sin(roll), cx = Math.cos(roll);
  const sy = Math.sin(pitch), cy = Math.cos(pitch);
  const sz = Math.sin(yaw), cz = Math.cos(yaw);
  return [
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz + sx * sy * cz,
    cx * cy * cz - sx * sy * sz,
  ]; // [x, y, z, w]
}

// One pivot Object3D per (avatar, attachment point) -- the standard viewer's
// LLViewerJointAttachment: a fixed offset hanging off the named joint, which
// the actual worn object(s) then sit under at *their own* reported local
// offset. Shared so two things worn on the same point don't each bake a
// separate copy of the point's own transform.
const attachPivots = new Map(); // "avatarLocalId:attachPointId" -> THREE.Object3D
function getAttachPivot(avatarLocalId, avatarMesh, attachPoint) {
  const key = `${avatarLocalId}:${attachPoint}`;
  const existing = attachPivots.get(key);
  if (existing) return existing;
  const info = ATTACHMENT_POINTS[attachPoint];
  const bone = info && avatarMesh.userData.bones && avatarMesh.userData.bones.get(info.joint);
  if (!bone) return null;   // unknown point (HUD, unmapped) or bones not built yet
  const pivot = new THREE.Object3D();
  pivot.position.copy(simToThree(info.pos));
  const q = slEulerToQuat(info.rotDeg[0], info.rotDeg[1], info.rotDeg[2]);
  pivot.quaternion.set(q[0], q[2], -q[1], q[3]);
  bone.add(pivot);
  attachPivots.set(key, pivot);
  return pivot;
}

// Called once an avatar's real skinned body (and so its bones) finishes
// building. Any attachment that arrived earlier -- the common case, since
// the body is fetched async while attachments can land in the very same
// burst -- was parked directly on the avatar's root as a stopgap; this moves
// each one onto its proper joint pivot now that one exists. The object's own
// local position/rotation don't change: they were always meant to be
// relative to the attachment point, not the root, so only the container
// was ever wrong.
function rehomeAttachments(avatarLocalId, avatarMesh) {
  for (const [lid, st] of objectState) {
    if (st.isAvatar || st.parentId !== avatarLocalId) continue;
    const child = objectMeshes.get(lid);
    if (child) attachToAvatar(lid, child, avatarLocalId, avatarMesh, st.attachPoint);
  }
  // Rigged meshes (outfits, mesh bodies, hair) can only be skinned once the
  // bones exist, so anything worn on this avatar -- including child prims of
  // a worn linkset, whose parent is the attachment's root prim rather than
  // the avatar itself -- was built as a static prim so far. Upgrade them.
  for (const [lid, st] of objectState) {
    if (st.isAvatar) continue;
    const m = objectMeshes.get(lid);
    if (m && m.userData._meshId && riggedHostFor(lid) === avatarMesh) refreshRiggedMesh(m);
  }
}

// HUD attachments (avatar_lad.xml points 31-38: Center 2, Top Right, ...,
// Bottom Left) are drawn on the wearer's own screen, never on the body. A
// sim normally withholds other people's HUDs, but anything that does arrive
// -- an NPC's, or the player's own once its attachments resolve -- must not
// be rendered as a prim glued to the avatar: that is exactly the "giant
// panel stuck to the NPC" look.
const HUD_ATTACH_MIN = 31, HUD_ATTACH_MAX = 38;
// Points that sit on the head: once real hair/hat/mask geometry is worn
// there, the stand-in hair blob makeAvatarMesh puts on mSkull only pokes
// through it.
const HEAD_JOINTS = new Set(['mHead', 'mSkull']);

// The player's own avatar never gets an objectMeshes entry (upsertObject
// bails out early for isSelf), yet its attachments still arrive with
// parentId set to that avatar's localId -- so they used to sit at their raw
// joint offset next to the region origin. Both lookups below make the self
// avatar answer as a parent like any other.
function isAvatarLocalId(id) {
  if (!id) return false;
  if (selfLocalId && id === selfLocalId) return true;
  return !!objectState.get(id)?.isAvatar;
}
function avatarMeshForLocalId(id) {
  if (!id) return null;
  if (selfLocalId && id === selfLocalId) return selfAvatarMesh;
  return objectMeshes.get(id) || null;
}

// Parent a worn object onto its avatar: the joint pivot for a known point
// when the bones exist, the avatar root otherwise (rehomeAttachments fixes
// that up later). Returns the container actually used.
function attachToAvatar(childId, childMesh, avatarLocalId, avatarMesh, attachPoint) {
  const pivot = attachPoint ? getAttachPivot(avatarLocalId, avatarMesh, attachPoint) : null;
  const target = pivot || avatarMesh;
  if (childMesh.parent !== target) target.add(childMesh);
  const info = ATTACHMENT_POINTS[attachPoint];
  if (info && HEAD_JOINTS.has(info.joint) && avatarMesh.userData.hairMesh) avatarMesh.userData.hairMesh.visible = false;
  childMesh.userData._hud = attachPoint >= HUD_ATTACH_MIN && attachPoint <= HUD_ATTACH_MAX;
  if (childMesh.userData._hud) childMesh.visible = false;
  return target;
}

// The avatar a rigged mesh should be skinned to, or null when it isn't worn
// (rezzed in-world a rigged mesh renders as a plain static mesh, exactly as
// in SL) or the wearer's bones aren't built yet. Walks up the linkset: a
// child prim of a worn linkset is parented to the attachment's root prim,
// which in turn is parented to the avatar.
function riggedHostFor(localId) {
  let id = localId;
  for (let depth = 0; depth < 8; depth++) {
    const st = objectState.get(id);
    const parentId = st ? st.parentId : 0;
    if (!parentId) return null;
    if (isAvatarLocalId(parentId)) {
      const av = avatarMeshForLocalId(parentId);
      return av && av.userData.ready && av.userData.bones ? av : null;
    }
    id = parentId;
  }
  return null;
}

// Client-Side Avatar Texture Baker: bakes high quality clothing + skin onto HTML5 canvas
function bakeAvatarTextureCanvas(type, sex = 'U') {
  sex = (sex || 'U').toUpperCase();
  if (!['M', 'F', 'U'].includes(sex)) sex = 'U';
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');

  if (type === 'head') {
    // 1. Base skin
    ctx.fillStyle = '#ebc3af';
    ctx.fillRect(0, 0, 512, 512);

    // 2. Scalp / Hairline top & sides
    ctx.fillStyle = sex === 'F' ? '#5a3a1a' : (sex === 'M' ? '#3a2a1a' : '#4a3520');
    ctx.fillRect(0, 0, 512, 95);
    ctx.fillRect(0, 0, 75, 512);
    ctx.fillRect(437, 0, 75, 512);

    // 3. Face features (subtle shading, nose, lips, eyebrows, blush)
    // Cheeks / Blush
    ctx.fillStyle = 'rgba(235, 150, 140, 0.25)';
    ctx.beginPath(); ctx.arc(195, 260, 35, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(317, 260, 35, 0, Math.PI * 2); ctx.fill();

    // Eye sockets
    ctx.fillStyle = 'rgba(195, 150, 130, 0.35)';
    ctx.beginPath(); ctx.ellipse(220, 185, 20, 12, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(292, 185, 20, 12, 0, 0, Math.PI * 2); ctx.fill();

    // Eyebrows
    ctx.strokeStyle = '#422818';
    ctx.lineWidth = sex === 'F' ? 3 : 5;
    ctx.beginPath(); ctx.arc(220, 180, 24, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();
    ctx.beginPath(); ctx.arc(292, 180, 24, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();

    // Nose bridge & tip
    ctx.fillStyle = 'rgba(185, 140, 120, 0.4)';
    ctx.fillRect(253, 195, 6, 65);
    ctx.beginPath(); ctx.arc(256, 265, 8, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#8c5248';
    ctx.beginPath(); ctx.arc(247, 267, 2.5, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(265, 267, 2.5, 0, Math.PI * 2); ctx.fill();

    // Lips
    ctx.fillStyle = sex === 'F' ? '#c46268' : '#b87570';
    ctx.beginPath();
    ctx.moveTo(234, 305);
    ctx.quadraticCurveTo(256, 296, 278, 305);
    ctx.quadraticCurveTo(256, 318, 234, 305);
    ctx.fill();
    ctx.strokeStyle = '#8a4040';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(234, 305); ctx.lineTo(278, 305); ctx.stroke();

    // Neck shadow at bottom
    ctx.fillStyle = 'rgba(180, 135, 115, 0.35)';
    ctx.fillRect(100, 420, 312, 92);
  } else if (type === 'upper') {
    // Colors per sex
    const shirtColor = sex === 'M' ? '#23385d' : (sex === 'F' ? '#1d635c' : '#314454');
    const shirtDark = sex === 'M' ? '#16243d' : (sex === 'F' ? '#12413c' : '#202c37');
    const skinTone = '#ebc3af';
    const skinShadow = '#d2a38e';

    // 1. Fill base shirt
    ctx.fillStyle = shirtColor;
    ctx.fillRect(0, 0, 512, 512);

    // 2. Add subtle fabric weave texture
    ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
    for (let y = 0; y < 512; y += 4) ctx.fillRect(0, y, 512, 1);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.04)';
    for (let x = 0; x < 512; x += 4) ctx.fillRect(x, 0, 1, 512);

    // 3. Neck / Collar skin opening (top center)
    const neckDepth = sex === 'F' ? 105 : 75;
    ctx.fillStyle = skinTone;
    ctx.beginPath();
    ctx.moveTo(180, 0);
    ctx.lineTo(332, 0);
    ctx.quadraticCurveTo(256, neckDepth * 1.3, 180, 0);
    ctx.fill();

    // Neck shadow
    ctx.fillStyle = skinShadow;
    ctx.beginPath();
    ctx.moveTo(210, 0);
    ctx.lineTo(302, 0);
    ctx.quadraticCurveTo(256, 40, 210, 0);
    ctx.fill();

    // Collar trim
    ctx.strokeStyle = shirtDark;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(180, 0);
    ctx.quadraticCurveTo(256, neckDepth * 1.3, 332, 0);
    ctx.stroke();

    // 4. Style lines / seams
    if (sex === 'M') {
      // Placket & buttons
      ctx.strokeStyle = shirtDark;
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(256, 85); ctx.lineTo(256, 175); ctx.stroke();
      ctx.fillStyle = '#dddddd';
      for (const by of [105, 135, 165]) {
        ctx.beginPath(); ctx.arc(256, by, 3.5, 0, Math.PI * 2); ctx.fill();
      }
    } else if (sex === 'F') {
      // Princess seams / contour lines
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.18)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(175, 160, 70, Math.PI * 1.7, Math.PI * 0.4); ctx.stroke();
      ctx.beginPath(); ctx.arc(337, 160, 70, Math.PI * 0.6, Math.PI * 1.3); ctx.stroke();
    } else {
      // Sporty side seam accents
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.2)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(200, 75); ctx.lineTo(200, 480); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(312, 75); ctx.lineTo(312, 480); ctx.stroke();
    }

    // 5. Sleeve cuffs (arms: x: 100..412, y: 340..360)
    ctx.fillStyle = shirtDark;
    ctx.fillRect(100, 345, 140, 6);
    ctx.fillRect(272, 345, 140, 6);

    // 6. Hands area (x: 340..512, y: 310..512) - pure skin
    ctx.fillStyle = skinTone;
    ctx.fillRect(340, 310, 172, 202);
    // Wrist cuff border
    ctx.fillStyle = shirtDark;
    ctx.fillRect(340, 310, 172, 8);
    // Palm / finger creases
    ctx.strokeStyle = skinShadow;
    ctx.lineWidth = 2;
    for (let fy = 360; fy <= 480; fy += 25) {
      ctx.beginPath(); ctx.moveTo(360, fy); ctx.lineTo(490, fy); ctx.stroke();
    }
  } else if (type === 'lower') {
    // Jeans / Pants Colors
    const denimBase = sex === 'M' ? '#20375a' : (sex === 'F' ? '#1a273b' : '#27384c');
    const denimDark = sex === 'M' ? '#14233a' : (sex === 'F' ? '#101824' : '#182432');
    const stitchColor = '#c89a4e';

    // 1. Base Pants
    ctx.fillStyle = denimBase;
    ctx.fillRect(0, 0, 512, 512);

    // 2. Denim texture lines
    ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
    for (let y = 0; y < 512; y += 3) ctx.fillRect(0, y, 390, 1);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.04)';
    for (let x = 0; x < 390; x += 3) ctx.fillRect(x, 0, 1, 512);

    // 3. Leather Belt at Waistband (y: 0..28, x: 0..390)
    ctx.fillStyle = '#241912';
    ctx.fillRect(0, 0, 390, 28);
    ctx.fillStyle = '#0f0a07';
    ctx.fillRect(0, 26, 390, 3);
    // Belt loops
    ctx.fillStyle = '#3a271c';
    for (const lx of [40, 110, 180, 250, 320]) {
      ctx.fillRect(lx, 0, 8, 28);
      ctx.fillStyle = stitchColor;
      ctx.fillRect(lx, 0, 1, 28);
      ctx.fillRect(lx + 7, 0, 1, 28);
      ctx.fillStyle = '#3a271c';
    }
    // Belt Buckle at center
    ctx.fillStyle = '#d4af37';
    ctx.fillRect(180, 4, 30, 20);
    ctx.fillStyle = '#241912';
    ctx.fillRect(185, 8, 20, 12);
    ctx.fillStyle = '#b89025';
    ctx.fillRect(194, 4, 2, 20);

    // 4. Pockets & Seams
    ctx.strokeStyle = stitchColor;
    ctx.lineWidth = 2;
    // Front curve pockets
    ctx.beginPath(); ctx.arc(30, 28, 65, 0, Math.PI * 0.5); ctx.stroke();
    ctx.beginPath(); ctx.arc(360, 28, 65, Math.PI * 0.5, Math.PI); ctx.stroke();
    // Fly seam
    ctx.beginPath(); ctx.moveTo(195, 28); ctx.lineTo(195, 120); ctx.stroke();
    // Inseams & Outseams
    ctx.strokeStyle = denimDark;
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(195, 120); ctx.lineTo(195, 512); ctx.stroke();
    ctx.strokeStyle = stitchColor;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(10, 30); ctx.lineTo(10, 512); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(380, 30); ctx.lineTo(380, 512); ctx.stroke();

    // 5. Knee fade highlights (y: 220..280)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.beginPath(); ctx.ellipse(100, 250, 38, 28, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(290, 250, 38, 28, 0, 0, Math.PI * 2); ctx.fill();

    // 6. Shoes / Boots area (x: 390..512, y: 0..385)
    ctx.fillStyle = '#181818';
    ctx.fillRect(390, 0, 122, 385);
    // Rubber sole border
    ctx.fillStyle = '#e2e2e8';
    ctx.fillRect(390, 365, 122, 20);
    ctx.fillRect(498, 0, 14, 385);
    // Shoe laces
    ctx.strokeStyle = '#c0c0c8';
    ctx.lineWidth = 2.5;
    for (let sy = 45; sy <= 320; sy += 35) {
      ctx.beginPath(); ctx.moveTo(420, sy); ctx.lineTo(480, sy + 15); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(480, sy); ctx.lineTo(420, sy + 15); ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  tex.userData = { shared: true, isBaked: true };
  return tex;
}

// Shared cache for baked clothing and appearance textures so the avatar
// is immediately and decently clothed on frame 0 (before login / CAPS bakes arrive).
const defaultAvatarTextures = new Map();
function getDefaultAvatarTexture(type, sex = 'U') {
  sex = (sex || 'U').toUpperCase();
  if (!['M', 'F', 'U'].includes(sex)) sex = 'U';
  const key = `${type}_${sex}`;
  if (defaultAvatarTextures.has(key)) return defaultAvatarTextures.get(key);

  const tex = bakeAvatarTextureCanvas(type, sex);
  defaultAvatarTextures.set(key, tex);
  return tex;
}

function makeAvatarMesh(skinColor, sex = 'U', onBodyReady) {
  const group = new THREE.Group();
  sex = (sex || 'U').toUpperCase();
  if (!['M','F','U'].includes(sex)) sex = 'U';

  const headTex = getDefaultAvatarTexture('head', sex);
  const upperTex = getDefaultAvatarTexture('upper', sex);
  const lowerTex = getDefaultAvatarTexture('lower', sex);

  // alphaTest: a server bake carries the wearer's alpha layers -- the parts
  // of the system body hidden under a mesh body or mesh clothing are baked
  // fully transparent. Ignoring that alpha drew the system skin straight
  // through the outfit, so a mesh-body avatar showed a bare classic body
  // overlapping its real one.
  const headMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: headTex,
    roughness: 0.6,
    metalness: 0.0,
    side: THREE.DoubleSide,
    alphaTest: 0.5,
  });
  const upperMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: upperTex,
    roughness: 0.65,
    metalness: 0.0,
    side: THREE.DoubleSide,
    alphaTest: 0.5,
  });
  const lowerMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: lowerTex,
    roughness: 0.75,
    metalness: 0.0,
    side: THREE.DoubleSide,
    alphaTest: 0.5,
  });
  const hairMat = new THREE.MeshStandardMaterial({ color: sex==='F' ? 0x5a3a1a : sex==='M' ? 0x3a2a1a : 0x4a3520, roughness: 0.8 });
  const eyeWhiteMat = new THREE.MeshStandardMaterial({ color: 0xfafafa, roughness: 0.3 });
  const irisMat = new THREE.MeshStandardMaterial({ color: 0x4a7a96, roughness: 0.3 });
  const pupilMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.2 });

  // The real mesh's "forward" (face direction) lands on the remapped local
  // +X axis (confirmed from avatar_skeleton.xml: the nose/face sit at
  // increasing sim-X), but this app's movement/camera code treats -Z as
  // forward at yaw=0. Rotate the body 90 deg here, once, so the avatar
  // faces the same way the camera/movement direction does.
  const bodyGroup = new THREE.Group();
  bodyGroup.rotation.y = Math.PI / 2;
  group.add(bodyGroup);

  const ud = { isRealAvatar: true, headMat, upperMat, lowerMat, hairMat, sex, bones: null, ready: false };
  group.userData = ud;

  function buildAvatarBody() {
  return Promise.all([
    loadSkeletonData(),
    loadAvatarPartGeometry('head'),
    loadAvatarPartGeometry('upper_body'),
    loadAvatarPartGeometry('lower_body'),
  ]).then(([skelData, headGeo, upperGeo, lowerGeo]) => {
    if (ud.ready) return;   // a retry raced the original; only build once
    const { root, byName } = buildBoneHierarchy(skelData);
    bodyGroup.add(root);

    function makeSkinned(geo, mat) {
      const bones = geo.userData.jointNames.map((n) => byName.get(n));
      const mesh = new THREE.SkinnedMesh(geo, mat);
      mesh.castShadow = true; mesh.receiveShadow = true;
      mesh.bind(new THREE.Skeleton(bones));
      return mesh;
    }
    bodyGroup.add(makeSkinned(headGeo, headMat));
    bodyGroup.add(makeSkinned(upperGeo, upperMat));
    bodyGroup.add(makeSkinned(lowerGeo, lowerMat));

    // Sex-specific bone scaling for silhouette distinction
    if (sex === 'F') {
      if (byName.get('mShoulderLeft')) byName.get('mShoulderLeft').scale.set(0.92, 0.95, 0.92);
      if (byName.get('mShoulderRight')) byName.get('mShoulderRight').scale.set(0.92, 0.95, 0.92);
      if (byName.get('mChest')) byName.get('mChest').scale.set(1.04, 0.96, 1.0);
      if (byName.get('mPelvis')) byName.get('mPelvis').scale.set(1.05, 1.0, 1.05);
    } else if (sex === 'M') {
      if (byName.get('mShoulderLeft')) byName.get('mShoulderLeft').scale.set(1.08, 1.02, 1.08);
      if (byName.get('mShoulderRight')) byName.get('mShoulderRight').scale.set(1.08, 1.02, 1.08);
      if (byName.get('mChest')) byName.get('mChest').scale.set(1.06, 1.02, 1.02);
      if (byName.get('mPelvis')) byName.get('mPelvis').scale.set(0.96, 1.0, 0.96);
    }

    // Hair/eyes hang off the real mSkull/mEyeLeft/mEyeRight joints
    const hairRadius = sex === 'F' ? 0.114 : (sex === 'M' ? 0.103 : 0.106);
    const hairPhi = sex === 'F' ? Math.PI * 0.68 : (sex === 'M' ? Math.PI * 0.56 : Math.PI * 0.60);
    const hairGeo = new THREE.SphereGeometry(hairRadius, 20, 14, 0, Math.PI * 2, 0, hairPhi);
    const hair = new THREE.Mesh(hairGeo, hairMat);
    hair.position.set(0.005, sex === 'F' ? 0.024 : 0.028, 0);
    hair.castShadow = true;
    byName.get('mSkull').add(hair);
    ud.hairMesh = hair;

    const eyeWhiteGeo = new THREE.SphereGeometry(0.014, 10, 8);
    const irisGeo = new THREE.SphereGeometry(0.007, 8, 6);
    const pupilGeo = new THREE.SphereGeometry(0.0035, 6, 4);
    function makeEye(jointName) {
      const bone = byName.get(jointName);
      const white = new THREE.Mesh(eyeWhiteGeo, eyeWhiteMat); white.castShadow = true; bone.add(white);
      const iris = new THREE.Mesh(irisGeo, irisMat); iris.position.x = 0.010; bone.add(iris);
      const pupil = new THREE.Mesh(pupilGeo, pupilMat); pupil.position.x = 0.013; bone.add(pupil);
    }
    makeEye('mEyeLeft');
    makeEye('mEyeRight');

    ud.bones = byName;
    ud.rootBone = root;
    ud.bodyError = null;
    ud.ready = true;
    // Bones didn't exist until this line, so anything this avatar wears that
    // arrived before now (very likely -- see rehomeAttachments) is still
    // sitting on the plain root fallback. Move it onto its real joint pivot.
    if (onBodyReady) onBodyReady();
  }).catch((err) => {
    // Retry a couple of times before giving up: the assets are static and
    // local, so a failure here is a blip, not a verdict, and an avatar that
    // gives up on the first one stays bodiless for the whole session.
    ud.bodyError = String(err && err.message || err);
    console.error('[avatar] failed to load real skinned body mesh', err);
    const attempt = (ud.bodyAttempts = (ud.bodyAttempts || 0) + 1);
    setTimeout(buildAvatarBody, Math.min(400 * attempt, 5000));
  });
  }
  buildAvatarBody();

  return group;
}

// --------------------------------------------------------------------
// Procedural pose -- real bone rotations now that the mesh is genuinely
// skinned (see makeAvatarMesh), not the old rigid torso-bob illusion.
// Bind pose is the SL T-pose. Per skeleton.json (avatar_skeleton.xml),
// the shoulder->elbow local offset is (0,0,-0.248) on the left but
// (0,0,+0.248) on the right -- the rig is built mirror-image, not with
// identical local axes on both sides -- so the local-X rotation that
// swings the arm from "out to the side" down to "hanging down" has to be
// -90 degrees on the left and +90 on the right; using the same sign on
// both (an early version of this code did) sent one arm down and flung
// the other one straight up. The relative L/R phase offsets added on top
// for the walk swing don't need mirroring themselves -- verified visually
// (see conversation) that a positive delta on both sides already moves
// them in opposite real-world directions, which is what a natural
// opposite-arm swing needs. Hip/knee (leg) offsets are NOT mirrored this
// way (both legs hang along local -Y), so they need no such correction.
// --------------------------------------------------------------------
const SHOULDER_DOWN_L = -Math.PI / 2;
const SHOULDER_DOWN_R = Math.PI / 2;

function poseAvatar(bones, phase, mode) {
  const shoulderL = bones.get('mShoulderLeft'), shoulderR = bones.get('mShoulderRight');
  const elbowL = bones.get('mElbowLeft'), elbowR = bones.get('mElbowRight');
  const hipL = bones.get('mHipLeft'), hipR = bones.get('mHipRight');
  const kneeL = bones.get('mKneeLeft'), kneeR = bones.get('mKneeRight');
  const chest = bones.get('mChest');
  if (!shoulderL || !shoulderR) return;

  if (mode === 'walk') {
    const swing = Math.sin(phase);
    // Swinging a limb fore/aft has to happen on local Z, not local X: the
    // bodyGroup's 90-degree yaw correction (see makeAvatarMesh) means local
    // X now lines up with world Z (forward/back for a yaw=0 avatar) only
    // after that correction, but a raw hip/knee/elbow bone still has its
    // OWN local X/Z from the unrotated skeleton data, and rotating those
    // about local X moves the limb in the world X/Y (lateral/vertical)
    // plane -- sideways, not forward -- while local Z moves it in world
    // Y/Z (vertical/fore-aft), which is the walk swing we actually want.
    // Verified by measuring world-space bone displacement per axis rather
    // than guessing from the geometry (see conversation). The shoulder's
    // base "hang down" offset is a separate, one-time transition from the
    // T-pose's sideways-extended arm and genuinely does belong on local X
    // (confirmed the same way); once hanging, the fore/aft swing on top of
    // it has to go on local Y instead, by the same axis-remapping logic.
    hipL.rotation.z = -swing * 0.55;
    hipR.rotation.z = swing * 0.55;
    kneeL.rotation.z = Math.max(0, swing) * 0.8;
    kneeR.rotation.z = Math.max(0, -swing) * 0.8;
    // arms swing opposite the same-side leg, elbows bend a bit on the
    // forward swing so the arc doesn't look like a stiff pendulum
    shoulderL.rotation.x = SHOULDER_DOWN_L;
    shoulderR.rotation.x = SHOULDER_DOWN_R;
    shoulderL.rotation.y = -swing * 0.5;
    shoulderR.rotation.y = swing * 0.5;
    elbowL.rotation.y = 0.15 + Math.max(0, -swing) * 0.35;
    elbowR.rotation.y = -(0.15 + Math.max(0, swing) * 0.35);
    if (chest) chest.rotation.x = Math.abs(swing) * 0.04;
  } else if (mode === 'fly') {
    shoulderL.rotation.x = SHOULDER_DOWN_L * 0.35;
    shoulderR.rotation.x = SHOULDER_DOWN_R * 0.35;
    elbowL.rotation.x = 0.3;
    elbowR.rotation.x = -0.3;
    hipL.rotation.x = hipR.rotation.x = -0.2;
    kneeL.rotation.x = kneeR.rotation.x = 0.15;
    if (chest) chest.rotation.x = 0.35;
  } else {
    // idle: relaxed hang, gentle breathing sway
    const breathe = Math.sin(phase * 0.35) * 0.01;
    shoulderL.rotation.x = SHOULDER_DOWN_L + breathe;
    shoulderR.rotation.x = SHOULDER_DOWN_R + breathe;
    elbowL.rotation.x = 0.1;
    elbowR.rotation.x = -0.1;
    hipL.rotation.x = hipR.rotation.x = 0;
    kneeL.rotation.x = kneeR.rotation.x = 0;
    if (chest) chest.rotation.x = breathe * 0.5;
  }
}

function applyBakedTextures(mesh, tex) {
  if (!mesh.userData.isRealAvatar) return;
  const { headMat, upperMat, lowerMat } = mesh.userData;
  const priority = mesh === selfAvatarMesh ? 0 : 1;
  const isValid = (id) => id && id !== '00000000-0000-0000-0000-000000000000';
  if (isValid(tex.head)) loadTexture(tex.head, (t) => { headMat.map = t; headMat.color.set(0xffffff); headMat.needsUpdate = true; }, priority);
  if (isValid(tex.upper)) loadTexture(tex.upper, (t) => { upperMat.map = t; upperMat.color.set(0xffffff); upperMat.needsUpdate = true; }, priority);
  if (isValid(tex.lower)) loadTexture(tex.lower, (t) => { lowerMat.map = t; lowerMat.color.set(0xffffff); lowerMat.needsUpdate = true; }, priority);
}

const avatarMeshByFullId = new Map();
const avatarNameSprites = new Map(); // localId -> { sprite, name }
// agent uuid -> display name, resolved by the bridge through the
// GetDisplayNames capability (LLUDP only ever carries the legacy name).
const displayNames = new Map();
const avatarTexByFullId = new Map();
// A linkset's child prims report a position relative to their root, and the
// sim doesn't guarantee the root prim's own update arrives first -- when a
// child's parent hasn't rezzed yet we park it here (still visible, sitting
// at its raw offset near scene origin) and re-parent it for real once the
// root mesh actually gets created. Without this a linkset whose child
// happens to arrive first (e.g. a door frame before the door itself) stays
// misplaced at the wrong spot forever, since nothing else ever revisits it.
const pendingChildren = new Map(); // parentLocalId -> Set(childLocalId)
// An instanced prim is only a proxy: its geometry is the shared unit box and
// its real size lives in mesh.scale. Three.js multiplies a child's transform
// by its parent's, so anything parented to that proxy -- a linkset child, an
// attachment, an avatar seated on it -- inherits the prim's size on top of its
// own and comes out giant (a seated NPC on a wide platform rendered as a
// building-sized body wrapped around the prim). Handing the parent its own
// baked-to-scale geometry back puts its scale at 1, which is what every
// child's own transform already assumes.
function prepareParentForChildren(parentLocalId, parentMesh) {
  if (parentMesh && parentMesh.userData._instanceKey) unInstance(parentLocalId, parentMesh);
}

function reconcileChildren(parentLocalId) {
  const kids = pendingChildren.get(parentLocalId);
  if (!kids) return;
  const parentMesh = avatarMeshForLocalId(parentLocalId);
  if (!parentMesh) return;
  prepareParentForChildren(parentLocalId, parentMesh);
  const parentIsAvatar = isAvatarLocalId(parentLocalId);
  for (const childId of kids) {
    const childMesh = objectMeshes.get(childId);
    if (!childMesh) continue;
    if (parentIsAvatar) attachToAvatar(childId, childMesh, parentLocalId, parentMesh, objectState.get(childId)?.attachPoint || 0);
    else if (childMesh.parent !== parentMesh) parentMesh.add(childMesh);
  }
  pendingChildren.delete(parentLocalId);
}

// sex selection persisted — chooser in login form
function getSelectedSex() {
  const el = document.getElementById('sex');
  const v = el ? el.value : localStorage.getItem('craftstorm_sex');
  return (v && ['M','F','U'].includes(v)) ? v : 'U';
}
let selectedSex = localStorage.getItem('craftstorm_sex') || 'U';
const sexEl = document.getElementById('sex');
// The sim's localId for the player's own avatar, learned from its first
// ObjectUpdate (see upsertObject); 0 until then. Attachments name their
// wearer by this id.
let selfLocalId = 0;
function onSelfBodyReady() { if (selfLocalId) rehomeAttachments(selfLocalId, selfAvatarMesh); }
let selfAvatarMesh = makeAvatarMesh(0x4a90d9, selectedSex, onSelfBodyReady);
scene.add(selfAvatarMesh);
window.selfAvatarMesh = selfAvatarMesh; // expose for console
window.scene = scene;
window.camera = camera;

// Swaps selfAvatarMesh for a freshly-built one of the given sex, preserving
// position/rotation, any already-received baked textures, and the current
// cosmetic hat (see cycleCosmeticLook below). Shared by the login-form sex
// dropdown and the touch-a-box cosmetic cycle so both paths stay consistent.
function rebuildSelfAvatar(sex, preserveServerBake = false) {
  const pos = selfAvatarMesh.position.clone();
  const rot = selfAvatarMesh.rotation.clone();
  // Worn objects live inside the old mesh tree; lift them out before the
  // disposal sweep below frees their geometry, and forget the old bones'
  // pivots so they get rebuilt on the new skeleton.
  const worn = [];
  if (selfLocalId) {
    for (const [lid, st] of objectState) {
      if (st.isAvatar || st.parentId !== selfLocalId) continue;
      const m = objectMeshes.get(lid);
      if (m) { worn.push([lid, m, st.attachPoint || 0]); scene.add(m); }
    }
    for (const key of attachPivots.keys()) if (key.startsWith(`${selfLocalId}:`)) attachPivots.delete(key);
  }
  scene.remove(selfAvatarMesh);
  // body-part geometries are shared across all avatar instances (see
  // loadAvatarPartGeometry) -- only dispose per-instance geometry/materials
  selfAvatarMesh.traverse(n => {
    if (n.geometry && !n.geometry.userData.shared) n.geometry.dispose();
    if (n.material) {
      disposePrimMaterial(n.material);
    }
  });
  selfAvatarMesh = makeAvatarMesh(0x4a90d9, sex, onSelfBodyReady);
  selfAvatarMesh.position.copy(pos);
  selfAvatarMesh.rotation.y = rot.y;
  scene.add(selfAvatarMesh);
  window.selfAvatarMesh = selfAvatarMesh;
  for (const [lid, m, ap] of worn) {
    attachToAvatar(lid, m, selfLocalId, selfAvatarMesh, ap);
    refreshRiggedMesh(m);   // its skeleton pointed at the bones just thrown away
  }
  // re-apply baked textures if we had them (self avatar) ONLY if explicitly requested
  if (preserveServerBake) {
    const cached = avatarTexByFullId.get('self');
    if (cached) applyBakedTextures(selfAvatarMesh, cached);
  }
  applySelfHat();
  updateHudStats();
}

if (sexEl) {
  sexEl.value = selectedSex;
  sexEl.addEventListener('change', () => {
    selectedSex = sexEl.value;
    localStorage.setItem('craftstorm_sex', selectedSex);
    rebuildSelfAvatar(selectedSex, false);
  });
}

// --------------------------------------------------------------------
// Cosmetic-only "changing room" flow: touching any non-avatar prim cycles
// your own look (sex, floating name tag, a worn accessory). Purely local --
// nothing here is sent to the sim, so other viewers never see it.
// --------------------------------------------------------------------
function makeNameSprite(text) {
  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.font = 'bold 26px system-ui, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(0, 16, 256, 32);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(text, 128, 32);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  sprite.userData.text = text;
  sprite.scale.set(1.4, 0.35, 1);
  sprite.renderOrder = 999;
  return sprite;
}
// The grid hands pooled guests an auto-generated identity ("Guest User7",
// display name "Guest User") and reports is_display_name_default = false for
// it, so the flag cannot be trusted -- match the name instead. Showing that
// number over your own head reads like it means something; the rename hint is
// more useful, and is the only thing that makes the N key discoverable.
const GUEST_NAME_RE = /^guest\s*user\s*\d*$/i;
const RENAME_HINT = 'N per rinomina';

function isDefaultGuestName(name) {
  return !name || GUEST_NAME_RE.test(name.trim());
}

function selfTagLabel(name) {
  return isDefaultGuestName(name) ? RENAME_HINT : name;
}

let selfNameSprite = makeNameSprite(RENAME_HINT);
scene.add(selfNameSprite);
function setSelfName(name) {
  scene.remove(selfNameSprite);
  selfNameSprite.material.map.dispose();
  selfNameSprite.material.dispose();
  selfNameSprite = makeNameSprite(selfTagLabel(name));
  scene.add(selfNameSprite);
}

let selfHat = null, selfHatColor = null;
function applySelfHat() {
  if (selfHat) {
    selfAvatarMesh.remove(selfHat);
    selfHat.geometry.dispose(); selfHat.material.dispose();
    selfHat = null;
  }
  if (selfHatColor == null) return;
  selfHat = new THREE.Mesh(
    new THREE.ConeGeometry(0.12, 0.22, 12),
    new THREE.MeshStandardMaterial({ color: selfHatColor, roughness: 0.5, metalness: 0.15 })
  );
  selfHat.position.set(0, 1.78, 0); // approx head-top, avatar-local space
  selfHat.castShadow = true;
  selfAvatarMesh.add(selfHat);
}

const COSMETIC_LOOKS = [
  { sex: 'U', name: 'Guest User', hatColor: null },
  { sex: 'M', name: 'Max Power', hatColor: 0xd94a4a },
  { sex: 'F', name: 'Fiona Frost', hatColor: 0x4ad98f },
  { sex: 'U', name: 'Robo Unit', hatColor: 0xd9c94a },
];
let cosmeticIndex = 0;
function cycleCosmeticLook() {
  cosmeticIndex = (cosmeticIndex + 1) % COSMETIC_LOOKS.length;
  const look = COSMETIC_LOOKS[cosmeticIndex];
  selectedSex = look.sex;
  localStorage.setItem('craftstorm_sex', selectedSex);
  if (sexEl) sexEl.value = selectedSex;
  selfHatColor = look.hatColor;
  rebuildSelfAvatar(selectedSex);
  setSelfName(look.name);
  addChatLine('System', `You are now ${look.name}.`);
}

// Confirm popup shown after touching a non-avatar prim, since we have no real
// way to know whether it actually contains a skin/shape/clothes (this bridge
// doesn't implement inventory) -- ask instead of guessing or always-wearing.
// Centralizes every touch trigger (T/E, double-click, right-click, Touch
// button, mouse-pick) so every input path sends the same thing. Touching a
// prim used to also raise a "touch or wear?" popup on the guess that it might
// hold a skin/shape/clothes; it interrupted every single touch to ask, so the
// cosmetic cycle now lives only on its own key (X).
function touchObject(localId) {
  if (localId == null) return;
  send({ type: 'touch', localId });
  reportTouchedObject(localId);
}

// Temporary companion to sendSceneDiag: touching a prim also reports what the
// browser thinks that prim *is*. "The poster is rotated 180 degrees" can mean
// a box face's UVs, a mesh asset's own UVs, or a TextureEntry rotation the
// bridge never parses -- and those have nothing in common to fix. This says
// which one is on screen.
function reportTouchedObject(localId) {
  const st = objectState.get(localId);
  const m = objectMeshes.get(localId);
  if (!st && !m) return;
  send({ type: 'diag', text: JSON.stringify({ touched: localId,
    name: st?.name || null, shape: st?.shape || null, pcode: st?.pcode,
    sculptId: st?.sculptId || null, sculptType: st?.sculptType ?? null,
    isMeshAsset: m ? !!m.userData._isMeshAsset : null,
    instanced: m ? !!m.userData._instanceKey : null,
    volume: m ? !!m.userData._volume : null,
    geo: m && m.geometry ? m.geometry.type : null,
    scale: st?.scale || m?.userData?._scale || null,
    faces: (st?.textureIds || []).filter(Boolean).length,
    textureIds: (st?.textureIds || []).slice(0, 8),
    texXforms: (st?.faceTexTransforms || []).slice(0, 8),
  }) });
}

// Real, everybody-sees display name change via the sim's SetDisplayName
// capability (see bridge.py Session.set_display_name) -- unlike the sex/hat
// cosmetic cycle above, this is not local-only. Falls back to a chat message
// (via display_name_result) if the grid doesn't offer the capability.
const namePromptEl = document.getElementById('name-prompt');
const namePromptInput = document.getElementById('name-prompt-input');
const namePromptCancelBtn = document.getElementById('name-prompt-cancel');
const namePromptConfirmBtn = document.getElementById('name-prompt-confirm');
function hideNamePrompt() {
  namePromptEl.style.display = 'none';
}
function showNamePrompt() {
  if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
  namePromptEl.style.display = 'block';
  namePromptInput.value = '';
  namePromptInput.focus();
}
function submitNamePrompt() {
  const name = namePromptInput.value.trim();
  hideNamePrompt();
  if (name) send({ type: 'set_display_name', name });
}
namePromptCancelBtn.addEventListener('click', hideNamePrompt);
namePromptConfirmBtn.addEventListener('click', submitNamePrompt);
namePromptInput.addEventListener('keydown', (e) => {
  if (e.code === 'Enter') submitNamePrompt();
  else if (e.code === 'Escape') hideNamePrompt();
  e.stopPropagation(); // don't let Enter/Escape also reach the game's own keydown handler
});

const SEX_ORDER = ['U', 'M', 'F'];
const SEX_LABEL = { U: 'Androgynous', M: 'Male', F: 'Female' };
function cycleSex() {
  selectedSex = SEX_ORDER[(SEX_ORDER.indexOf(selectedSex) + 1) % SEX_ORDER.length];
  localStorage.setItem('craftstorm_sex', selectedSex);
  if (sexEl) sexEl.value = selectedSex;
  rebuildSelfAvatar(selectedSex, false);
  updateHudStats();
  addChatLine('System', `Appearance: ${SEX_LABEL[selectedSex]}.`);
}

// --------------------------------------------------------------------
// Object / prim rendering — box/sphere/cylinder + per-face textures + particles
// --------------------------------------------------------------------
const objectMeshes = new Map(); // localId -> THREE.Object3D
const objectState = new Map();  // localId -> {fullId, pcode, isAvatar, textureId, textureIds, particle, shape}
const particleSystems = new Map(); // localId -> ParticleSystem
const pendingTextures = new Map();
window.objectMeshes = objectMeshes; window.objectState = objectState; window.particleSystems = particleSystems;

let currentRegionName = 'Nexus';
let _objCount = 0, _avatarCount = 0;
// Called from several hot per-message paths (an object arriving, a texture
// finishing) as well as one-off UI actions. During a burst of hundreds of
// object updates -- exactly what widening draw distance triggers -- that
// meant hundreds of synchronous innerHTML rewrites in the same stretch of
// script that's already busy building meshes, all before the browser gets a
// chance to paint or handle mouse/keyboard/chat input. Coalesce any number
// of calls within a frame into the one DOM write that frame actually needs.
let _hudUpdateScheduled = false;
function updateHudStats() {
  if (_hudUpdateScheduled) return;
  _hudUpdateScheduled = true;
  requestAnimationFrame(() => {
    _hudUpdateScheduled = false;
    const el = document.getElementById('hud-stats');
    if (!el) return;
    const simX = playerPos.x.toFixed(1);
    const simY = (-playerPos.z).toFixed(1);
    const simZ = playerPos.y.toFixed(1);
    const pendingMeshes = pendingMeshFetches.size + pendingSculptFetches.size;
    const fetching = pendingMeshes > 0 ? ` &nbsp;|&nbsp; <b>Downloading:</b> ${pendingMeshes}` : '';
    el.innerHTML = `<b>Region:</b> <span style="color:#7fe0a8;">${currentRegionName}</span> &nbsp;|&nbsp; <b>Pos:</b> <span style="color:#ffd166;">${simX}, ${simY}, ${simZ}</span> &nbsp;|&nbsp; <b>Objs:</b> ${_objCount}${fetching} &nbsp;|&nbsp; <b>Avatars:</b> ${_avatarCount} &nbsp;|&nbsp; <b>Particles:</b> ${particleSystems.size} &nbsp;|&nbsp; <b>Sex:</b> ${selectedSex}`;
  });
}

function mergeBufferGeometries(geometries) {
  let vertexCount = 0;
  let indexCount = 0;
  for (const g of geometries) {
    vertexCount += g.attributes.position.count;
    if (g.index) indexCount += g.index.count;
    else indexCount += g.attributes.position.count;
  }
  const posArr = new Float32Array(vertexCount * 3);
  const normArr = new Float32Array(vertexCount * 3);
  const uvArr = new Float32Array(vertexCount * 2);
  const indexArr = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);

  let vOffset = 0;
  let iOffset = 0;
  for (const g of geometries) {
    const p = g.attributes.position.array;
    const n = g.attributes.normal ? g.attributes.normal.array : null;
    const u = g.attributes.uv ? g.attributes.uv.array : null;
    const count = g.attributes.position.count;

    posArr.set(p, vOffset * 3);
    if (n) normArr.set(n, vOffset * 3);
    if (u) uvArr.set(u, vOffset * 2);

    if (g.index) {
      const idx = g.index.array;
      for (let j = 0; j < idx.length; j++) {
        indexArr[iOffset + j] = idx[j] + vOffset;
      }
      iOffset += idx.length;
    } else {
      for (let j = 0; j < count; j++) {
        indexArr[iOffset + j] = j + vOffset;
      }
      iOffset += count;
    }
    vOffset += count;
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  merged.setIndex(new THREE.BufferAttribute(indexArr, 1));
  return merged;
}

function makeTreeGeometry(sx, sy, sz, lod) {
  const segs = lod ? 6 : 10;
  const trunkH = sy * 0.45;
  const trunkR = Math.max(0.12 * Math.min(sx, sz), 0.08);
  const trunkGeo = new THREE.CylinderGeometry(trunkR * 0.75, trunkR * 1.1, trunkH, segs);
  trunkGeo.translate(0, -sy * 0.5 + trunkH * 0.5, 0);

  const c1H = sy * 0.45;
  const c1R = Math.max(0.65 * Math.max(sx, sz), 0.35);
  const c1Geo = new THREE.ConeGeometry(c1R, c1H, segs);
  c1Geo.translate(0, -sy * 0.5 + sy * 0.45, 0);

  const c2H = sy * 0.4;
  const c2R = Math.max(0.52 * Math.max(sx, sz), 0.28);
  const c2Geo = new THREE.ConeGeometry(c2R, c2H, segs);
  c2Geo.translate(0, -sy * 0.5 + sy * 0.65, 0);

  const c3H = sy * 0.35;
  const c3R = Math.max(0.38 * Math.max(sx, sz), 0.2);
  const c3Geo = new THREE.ConeGeometry(c3R, c3H, segs);
  c3Geo.translate(0, -sy * 0.5 + sy * 0.82, 0);

  const geos = [trunkGeo, c1Geo, c2Geo, c3Geo];
  const merged = mergeBufferGeometries(geos);
  geos.forEach(g => g.dispose());
  return merged;
}

function makeGrassGeometry(sx, sy, sz) {
  const g1 = new THREE.PlaneGeometry(sx, sy);
  const g2 = new THREE.PlaneGeometry(sx, sy);
  g2.rotateY(Math.PI / 2);
  const g3 = new THREE.PlaneGeometry(sx, sy);
  g3.rotateY(Math.PI / 4);
  const geos = [g1, g2, g3];
  const merged = mergeBufferGeometries(geos);
  geos.forEach(g => g.dispose());
  return merged;
}

function makeRockGeometry(sx, sy, sz, lod) {
  const geo = new THREE.DodecahedronGeometry(0.5, lod ? 0 : 1);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const noise = 1.0 + Math.sin(x * 6.0 + y * 4.0) * 0.14 + Math.cos(z * 5.0) * 0.09;
    pos.setXYZ(i, x * noise, y * noise, z * noise);
  }
  geo.computeVertexNormals();
  geo.scale(sx, sy, sz);
  return geo;
}

// --------------------------------------------------------------------
// Sculpted prim geometry generator (Second Life / OpenSim RGB mesh maps)
// --------------------------------------------------------------------
const sculptGeoCache = new Map();
const pendingSculptFetches = new Map();

function buildSculptGeometry(imgData, width, height, sculptType, sculptFlags, scale, lod) {
  const sizeS = lod ? 16 : 32;
  const sizeT = lod ? 16 : 32;
  const sculptStitching = (sculptType || 1) & 0x07;
  const sculptInvert = !!(sculptFlags & 0x80);
  const sculptMirror = !!(sculptFlags & 0x40);
  const reverseHorizontal = sculptInvert ? !sculptMirror : sculptMirror;

  const vertexCount = (sizeS + 1) * (sizeT + 1);
  const posArr = new Float32Array(vertexCount * 3);
  const uvArr = new Float32Array(vertexCount * 2);
  const indexCount = sizeS * sizeT * 6;
  const indexArr = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);

  let vIdx = 0;
  for (let s = 0; s <= sizeS; s++) {
    for (let t = 0; t <= sizeT; t++) {
      let revT = t;
      if (reverseHorizontal) revT = sizeT - t;

      let x = Math.floor((revT / sizeT) * (width - 1));
      let y = Math.floor((s / sizeS) * (height - 1));

      if (s === 0 && sculptStitching === 1) x = Math.floor(width / 2);
      if (s === sizeS) {
        if (sculptStitching === 2) y = 0;
        else if (sculptStitching === 1) x = Math.floor(width / 2);
        else y = height - 1;
      }
      if (t === sizeT) {
        if (sculptStitching === 1 || sculptStitching === 2 || sculptStitching === 4) x = 0;
        else x = width - 1;
      }

      const pIdx = (y * width + x) * 4;
      const r = imgData[pIdx] || 0;
      const g = imgData[pIdx + 1] || 0;
      const b = imgData[pIdx + 2] || 0;

      let vx = (r / 255.0 - 0.5) * scale[0];
      let vy = (b / 255.0 - 0.5) * scale[2];
      let vz = -(g / 255.0 - 0.5) * scale[1];

      if (sculptMirror) vx = -vx;

      posArr[vIdx * 3] = vx;
      posArr[vIdx * 3 + 1] = vy;
      posArr[vIdx * 3 + 2] = vz;

      uvArr[vIdx * 2] = t / sizeT;
      uvArr[vIdx * 2 + 1] = s / sizeS;
      vIdx++;
    }
  }

  let iIdx = 0;
  for (let s = 0; s < sizeS; s++) {
    for (let t = 0; t < sizeT; t++) {
      const a = s * (sizeT + 1) + t;
      const b = a + 1;
      const c = (s + 1) * (sizeT + 1) + t;
      const d = c + 1;

      indexArr[iIdx++] = a;
      indexArr[iIdx++] = c;
      indexArr[iIdx++] = b;

      indexArr[iIdx++] = b;
      indexArr[iIdx++] = c;
      indexArr[iIdx++] = d;
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  geom.setIndex(new THREE.BufferAttribute(indexArr, 1));
  geom.computeVertexNormals();
  return geom;
}

// --------------------------------------------------------------------
// Persistent geometry cache (IndexedDB).
//
// Sculpt geometry is built in the browser by walking every pixel of the
// sculpt map, so it is the one expensive step the bridge's disk caches cannot
// remove -- they persist the *texture*, but each reload still re-runs the
// displacement. sculptGeoCache is per-page, so a refresh rebuilt all 274
// sculpts from scratch. Vertex buffers are typed arrays and therefore
// structured-cloneable, so they can go straight into IndexedDB.
//
// Eviction matches the bridge: 7 days since last *use*, with the stamp
// refreshed on every hit, so geometry you keep looking at never ages out.
// --------------------------------------------------------------------
const GEO_DB_NAME = 'craftstorm-geo';
const GEO_STORE = 'sculpts';
const GEO_VERSION = 1;          // bump when buildSculptGeometry's output changes
const GEO_MAX_AGE_MS = 7 * 86400 * 1000;
let geoDbPromise = null;

function geoDb() {
  if (geoDbPromise) return geoDbPromise;
  geoDbPromise = new Promise((resolve) => {
    let req;
    try { req = indexedDB.open(GEO_DB_NAME, 1); } catch { return resolve(null); }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(GEO_STORE)) db.createObjectStore(GEO_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    // Private-browsing and disabled-storage modes both reject here; the cache
    // is an optimisation, so degrade to rebuilding rather than failing.
    req.onerror = () => resolve(null);
  });
  return geoDbPromise;
}

async function geoDbGet(key) {
  const db = await geoDb();
  if (!db) return null;
  return new Promise((resolve) => {
    let req;
    try { req = db.transaction(GEO_STORE, 'readonly').objectStore(GEO_STORE).get(key); }
    catch { return resolve(null); }
    req.onsuccess = () => {
      const rec = req.result;
      if (!rec || rec.v !== GEO_VERSION) return resolve(null);
      resolve(rec);
    };
    req.onerror = () => resolve(null);
  });
}

function geoDbPut(key, rec) {
  geoDb().then((db) => {
    if (!db) return;
    try { db.transaction(GEO_STORE, 'readwrite').objectStore(GEO_STORE).put(rec, key); }
    catch { /* quota or storage disabled -- rebuilding still works */ }
  });
}

async function geoDbSweep() {
  const db = await geoDb();
  if (!db) return;
  const cutoff = Date.now() - GEO_MAX_AGE_MS;
  try {
    const store = db.transaction(GEO_STORE, 'readwrite').objectStore(GEO_STORE);
    const req = store.openCursor();
    let removed = 0;
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) {
        if (removed) console.log(`[craftstorm] geo cache: evicted ${removed} entries unused for 7 days`);
        return;
      }
      const rec = cur.value;
      if (!rec || rec.v !== GEO_VERSION || !rec.used || rec.used < cutoff) { cur.delete(); removed++; }
      cur.continue();
    };
  } catch { /* nothing to sweep */ }
}

function geometryToRecord(geo) {
  const a = geo.attributes;
  return {
    v: GEO_VERSION,
    used: Date.now(),
    pos: a.position ? a.position.array : null,
    norm: a.normal ? a.normal.array : null,
    uv: a.uv ? a.uv.array : null,
    idx: geo.index ? geo.index.array : null,
  };
}

function recordToGeometry(rec) {
  if (!rec || !rec.pos) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(rec.pos, 3));
  if (rec.norm) geo.setAttribute('normal', new THREE.BufferAttribute(rec.norm, 3));
  if (rec.uv) geo.setAttribute('uv', new THREE.BufferAttribute(rec.uv, 2));
  if (rec.idx) geo.setIndex(new THREE.BufferAttribute(rec.idx, 1));
  if (!rec.norm) geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

geoDbSweep();

function applySculptToMesh(mesh, sculptId, sculptType, sculptFlags, scale, lod = false) {
  if (!sculptId || sculptId === '00000000-0000-0000-0000-000000000000') return;
  const detailKey = lod ? 'low' : 'high';
  const cacheKey = `${sculptId}:${sculptType}:${sculptFlags}:${scale[0].toFixed(2)},${scale[1].toFixed(2)},${scale[2].toFixed(2)}:${detailKey}`;
  if (sculptGeoCache.has(cacheKey)) {
    const cached = sculptGeoCache.get(cacheKey);
    disposeGeometry(mesh.geometry);
    mesh.geometry = cached.clone();
    return;
  }

  // Try the persistent cache before paying for the sculpt-map walk again.
  // A miss falls through to the original image path on the next tick.
  geoDbGet(cacheKey).then((rec) => {
    if (sculptGeoCache.has(cacheKey)) return;   // built while we were waiting
    const geo = recordToGeometry(rec);
    if (geo) {
      sculptGeoCache.set(cacheKey, geo.clone());
      geoDbPut(cacheKey, { ...rec, used: Date.now() });  // refresh last-use stamp
      if (mesh.parent) {
        disposeGeometry(mesh.geometry);
        mesh.geometry = geo;
      }
      return;
    }
    startSculptBuild(mesh, sculptId, sculptType, sculptFlags, scale);
  });
}

function startSculptBuild(mesh, sculptId, sculptType, sculptFlags, scale) {
  if (!pendingSculptFetches.has(sculptId)) {
    pendingSculptFetches.set(sculptId, new Set());
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width || 64;
      canvas.height = img.height || 64;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const waiting = pendingSculptFetches.get(sculptId) || [];
      pendingSculptFetches.delete(sculptId); updateHudStats();

      for (const targetMesh of waiting) {
        if (!targetMesh || !targetMesh.parent) continue;
        const targetScale = targetMesh.userData._scale || scale;
        const targetLod = targetMesh.userData._detail === 'low';
        const geo = buildSculptGeometry(imgData, canvas.width, canvas.height, sculptType, sculptFlags, targetScale, targetLod);
        const k = `${sculptId}:${sculptType}:${sculptFlags}:${targetScale[0].toFixed(2)},${targetScale[1].toFixed(2)},${targetScale[2].toFixed(2)}:${targetLod ? 'low' : 'high'}`;
        sculptGeoCache.set(k, geo.clone());
        geoDbPut(k, geometryToRecord(geo));  // survives the next reload
        disposeGeometry(targetMesh.geometry);
        targetMesh.geometry = geo;
      }
    };
    img.src = `/texture/${sculptId}`;
  }
  pendingSculptFetches.get(sculptId).add(mesh); updateHudStats();
}

// --------------------------------------------------------------------
// Second Life / OpenSim 3D Mesh asset loader & geometry builder
// --------------------------------------------------------------------
const meshAssetCache = new Map();
const pendingMeshFetches = new Map();

// SL is Z-up, three.js Y-up: simToThree's (x, y, z) -> (x, z, -y) as a
// matrix, so an affine transform expressed in SL's frame can be carried over
// as C * M * C^-1 (C is a pure axis permutation, so its inverse is its
// transpose).
const SL_TO_THREE_M = new THREE.Matrix4().set(
  1, 0, 0, 0,
  0, 0, 1, 0,
  0, -1, 0, 0,
  0, 0, 0, 1);
const THREE_TO_SL_M = SL_TO_THREE_M.clone().transpose();
// LLMatrix4 serialises row-major, [i*4+j] = mMatrix[i][j], with the
// translation in row 3 (elements 12..14) -- the row-vector convention
// (v' = v * M). Read column-major that same layout is exactly the
// column-vector matrix three.js wants (M^T, translation in column 3), so a
// plain fromArray is the whole conversion between matrix conventions. Only
// the axis frame is left, and where that conversion belongs differs between
// the asset's two matrices, because they meet our skeleton at different
// points:
//
//   bind shape  maps the asset's own model space into SL bind space, and
//               its input is the decoder's already-swapped vertices, so the
//               swap is undone on the way in.
//   inverse bind maps SL bind space into a JOINT's local space, and its
//               output feeds a THREE.Bone whose local axes are three's, not
//               SL's (buildBoneHierarchy gives every bone an identity
//               rotation), so the swap is applied on the way out.
//
// Conjugating both -- the obvious-looking C*M*C^-1 for each -- composes to
// the same total transform, which is why a self-consistent synthetic test
// cannot tell the two apart. Against a real worn asset it is not the same:
// it leaves every joint rotated by exactly the frame swap at rest, and the
// garment lands on the avatar turned a quarter turn. Verified by measuring
// bone.matrixWorld * inverseBind against identity across all 52 joints of a
// real fitted-mesh attachment.
function slBindShapeToThree(arr16) {
  return new THREE.Matrix4().multiplyMatrices(
    new THREE.Matrix4().fromArray(arr16), THREE_TO_SL_M);
}
function slInverseBindToThree(arr16) {
  return new THREE.Matrix4().multiplyMatrices(
    SL_TO_THREE_M, new THREE.Matrix4().fromArray(arr16));
}

// `rigged`: build the geometry for skinning rather than as a static prim.
// A mesh asset stores its vertices normalised into a unit cube; for a static
// mesh the prim's scale sizes it back up (the uploader set that scale to the
// model's real extents). A rigged one is different: the skin block's
// bind_shape_matrix already carries the un-normalisation and maps the unit
// cube straight into the skeleton's bind space in metres, and the prim's
// scale, position and rotation are never applied at all
// (LLDrawPoolAvatar::renderRigged / LLSkinningUtil). Applying the prim scale
// on top -- what happened when every mesh was treated as static -- is what
// blew worn mesh up to the wrong size and dropped it at the attachment
// offset instead of around the body.
function buildMeshAssetGeometry(meshData, scale, rigged = false) {
  const sx = !rigged && scale ? Math.max(scale[0], 0.001) : 1;
  const sy = !rigged && scale ? Math.max(scale[2], 0.001) : 1;
  const sz = !rigged && scale ? Math.max(scale[1], 0.001) : 1;

  let totalVerts = 0;
  let totalIndices = 0;
  for (const f of meshData.faces) {
    totalVerts += Math.floor((f.positions?.length || 0) / 3);
    totalIndices += (f.indices?.length || 0);
  }

  const posArr = new Float32Array(totalVerts * 3);
  const normArr = new Float32Array(totalVerts * 3);
  const uvArr = new Float32Array(totalVerts * 2);
  const indexArr = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);
  const skinIdxArr = rigged ? new Uint16Array(totalVerts * 4) : null;
  const skinWArr = rigged ? new Float32Array(totalVerts * 4) : null;

  let vOffset = 0;
  let iOffset = 0;
  const geo = new THREE.BufferGeometry();
  let hasNormals = false;

  for (let faceIdx = 0; faceIdx < meshData.faces.length; faceIdx++) {
    const f = meshData.faces[faceIdx];
    const vertCount = Math.floor((f.positions?.length || 0) / 3);
    const indexCount = f.indices?.length || 0;

    for (let i = 0; i < vertCount; i++) {
      posArr[(vOffset + i) * 3 + 0] = f.positions[i * 3 + 0] * sx;
      posArr[(vOffset + i) * 3 + 1] = f.positions[i * 3 + 1] * sy;
      posArr[(vOffset + i) * 3 + 2] = f.positions[i * 3 + 2] * sz;

      if (f.normals && f.normals.length >= (i + 1) * 3) {
        normArr[(vOffset + i) * 3 + 0] = f.normals[i * 3 + 0];
        normArr[(vOffset + i) * 3 + 1] = f.normals[i * 3 + 1];
        normArr[(vOffset + i) * 3 + 2] = f.normals[i * 3 + 2];
        hasNormals = true;
      }
      if (f.uvs && f.uvs.length >= (i + 1) * 2) {
        uvArr[(vOffset + i) * 2 + 0] = f.uvs[i * 2 + 0];
        uvArr[(vOffset + i) * 2 + 1] = f.uvs[i * 2 + 1];
      }
      if (rigged) {
        const o = (vOffset + i) * 4;
        if (f.skinIndex && f.skinWeight && f.skinIndex.length >= (i + 1) * 4) {
          for (let k = 0; k < 4; k++) {
            skinIdxArr[o + k] = f.skinIndex[i * 4 + k];
            skinWArr[o + k] = f.skinWeight[i * 4 + k];
          }
        } else {
          // A face without weights in an otherwise rigged asset: pin it to
          // joint 0 rather than leaving zero weights, which would collapse
          // the vertex to the origin.
          skinIdxArr[o] = 0; skinWArr[o] = 1;
        }
      }
    }

    for (let j = 0; j < indexCount; j++) {
      indexArr[iOffset + j] = f.indices[j] + vOffset;
    }

    geo.addGroup(iOffset, indexCount, faceIdx);
    vOffset += vertCount;
    iOffset += indexCount;
  }

  geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  if (hasNormals) {
    geo.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
  } else {
    geo.computeVertexNormals();
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  geo.setIndex(new THREE.BufferAttribute(indexArr, 1));
  if (rigged) {
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIdxArr, 4));
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWArr, 4));
    // Bake bind_shape_matrix in once; positions and normals both.
    geo.applyMatrix4(slBindShapeToThree(meshData.skin.bindShapeMatrix));
    geo.userData.rigged = true;
  }
  return geo;
}

// A rigged mesh worn by `avatarMesh`: skinned to that avatar's live bones.
// three.js's skinning is bone.matrixWorld * boneInverse * bindMatrix * v, so
// with the bind-shape transform already baked into the geometry, bindMatrix
// = identity and boneInverse = the asset's inverse_bind_matrix per joint,
// the result is SL's own formula. The default 'attached' bind mode cancels
// the SkinnedMesh's own world transform out again, so it can hang under the
// placeholder prim (wherever the attachment offset puts that) and still land
// exactly on the skeleton. A joint the asset names that this skeleton lacks
// falls back to the root with an identity inverse: the vertex then stays at
// its bind-pose spot relative to the avatar, which is the least-wrong
// answer available.
function buildRiggedSkinnedMesh(geo, mats, meshData, avatarMesh) {
  const bones = avatarMesh.userData.bones;
  const rootBone = avatarMesh.userData.rootBone;
  const skin = meshData.skin;
  const boneList = [], inverses = [];
  skin.jointNames.forEach((name, i) => {
    const b = bones.get(name);
    if (b) { boneList.push(b); inverses.push(slInverseBindToThree(skin.inverseBindMatrix[i])); }
    else { boneList.push(rootBone); inverses.push(new THREE.Matrix4()); }
  });
  const sm = new THREE.SkinnedMesh(geo, mats);
  sm.bind(new THREE.Skeleton(boneList, inverses), new THREE.Matrix4());
  sm.frustumCulled = false;   // its bounds live wherever the bones are, not at the placeholder
  sm.castShadow = true;
  sm.receiveShadow = true;
  // THREE.SkinnedMesh computes a bounding sphere from the *current* pose and
  // then caches it forever, so on a walking avatar it goes stale within a
  // frame and the raycaster starts rejecting the mesh before it ever runs
  // the exact per-triangle test -- worn mesh would stop being clickable as
  // soon as its wearer moved. Both bind mode and the placeholder prim's
  // transform are rigid here (no scaling anywhere on the path), so local
  // distances are true metres: a sphere at the placeholder's origin wide
  // enough to hold any avatar-sized rig is always conservative. Missing it
  // costs nothing -- Mesh's own triangle test is bone-aware (getVertexPosition
  // applies the skin), so accuracy comes from there, not from this.
  sm.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 6);
  sm.boundingBox = null;
  return sm;
}

// Zero-vertex stand-in for the object mesh itself while a skinned child does
// the drawing: keeps every code path that reads mesh.geometry happy and
// draws (and raycasts) nothing.
function emptyGeometry() {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
  return g;
}

function applyMeshDataToMesh(targetMesh, meshData, scale, textureIds, priority) {
  const host = meshData.skin ? riggedHostFor(targetMesh.userData._localId) : null;
  const mats = meshData.faces.map((f, faceIdx) => {
    const tid = textureIds[faceIdx] || textureIds[0];
    return makePrimMaterial(tid, null, priority, 'mesh');
  });
  const old = targetMesh.userData._riggedMesh;
  if (old) {
    targetMesh.remove(old);
    disposeGeometry(old.geometry);
    if (old.skeleton) old.skeleton.dispose();
    targetMesh.userData._riggedMesh = null;
  }
  disposeGeometry(targetMesh.geometry);
  disposePrimMaterial(targetMesh.material);
  if (host) {
    const sm = buildRiggedSkinnedMesh(buildMeshAssetGeometry(meshData, scale, true), mats, meshData, host);
    targetMesh.geometry = emptyGeometry();
    // Same material objects on both, so a later per-face texture update on
    // the object reaches the skinned body too.
    targetMesh.material = mats;
    targetMesh.add(sm);
    targetMesh.userData._riggedMesh = sm;
  } else {
    targetMesh.geometry = buildMeshAssetGeometry(meshData, scale, false);
    targetMesh.material = mats.length === 1 ? mats[0] : mats;
  }
  targetMesh.userData._riggedHost = host;
  targetMesh.userData._isMeshAsset = true;
}

// Re-skin (or un-skin) a mesh object when what it is attached to changes:
// its wearer's bones just finished building, it arrived before its wearer
// did, the wearer was rebuilt, or it was detached. No-op unless the answer
// to "which skeleton should drive this" actually changed.
function refreshRiggedMesh(mesh) {
  const meshId = mesh.userData._meshId;
  if (!meshId) return;
  const data = meshAssetCache.get(meshId);
  if (!data || !data.skin) return;
  const host = riggedHostFor(mesh.userData._localId);
  if ((host || null) === (mesh.userData._riggedHost || null)) return;
  applyMeshDataToMesh(mesh, data, mesh.userData._scale || [1, 1, 1],
                      mesh.userData._textureIds || [], textureDistancePriority(mesh.position));
}

function applyMeshAssetToMesh(mesh, meshId, scale, textureIds = []) {
  if (!meshId || meshId === '00000000-0000-0000-0000-000000000000') return;
  const priority = textureDistancePriority(mesh.position);

  if (meshAssetCache.has(meshId)) {
    applyMeshDataToMesh(mesh, meshAssetCache.get(meshId), scale, textureIds, priority);
    return;
  }

  if (!pendingMeshFetches.has(meshId)) {
    pendingMeshFetches.set(meshId, new Set());
    fetch(`/mesh/${meshId}?fmt=${MESH_FORMAT}`)
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then(meshData => {
        meshAssetCache.set(meshId, meshData);
        const waiting = pendingMeshFetches.get(meshId) || [];
        pendingMeshFetches.delete(meshId); updateHudStats();
        for (const targetMesh of waiting) {
          if (!targetMesh) continue;
          // Killed while the fetch was in flight: nothing to dress any more.
          if (objectMeshes.get(targetMesh.userData._localId) !== targetMesh) continue;
          applyMeshDataToMesh(targetMesh, meshData,
                              targetMesh.userData._scale || scale,
                              targetMesh.userData._textureIds || textureIds, priority);
        }
      })
      .catch(err => {
        pendingMeshFetches.delete(meshId); updateHudStats();
      });
  }
  pendingMeshFetches.get(meshId).add(mesh); updateHudStats();
}

function applyLightToMesh(mesh, lightData) {
  if (!lightData) {
    if (mesh.userData._pointLight) {
      mesh.remove(mesh.userData._pointLight);
      mesh.userData._pointLight.dispose();
      mesh.userData._pointLight = null;
    }
    return;
  }
  let pl = mesh.userData._pointLight;
  const col = new THREE.Color(lightData.color[0], lightData.color[1], lightData.color[2]);
  const rad = Math.max(lightData.radius || 8, 1);
  const intensity = Math.min(Math.max((lightData.falloff || 1) * 2.2, 0.6), 6.0);
  if (!pl) {
    pl = new THREE.PointLight(col, intensity, rad, 2);
    pl.castShadow = false;
    mesh.add(pl);
    mesh.userData._pointLight = pl;
  } else {
    pl.color.copy(col);
    pl.distance = rad;
    pl.intensity = intensity;
  }
}

function makeTextSprite(text) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'rgba(10, 15, 20, 0.75)';
  ctx.roundRect(8, 8, 496, 112, 16);
  ctx.fill();
  ctx.strokeStyle = 'rgba(127, 224, 168, 0.5)';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.font = 'bold 34px sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 256, 64);
  const tex = new THREE.CanvasTexture(canvas);
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.4, 0.6, 1);
  return sprite;
}

function applyTextToMesh(mesh, text, scale) {
  if (!text) {
    if (mesh.userData._textSprite) {
      mesh.remove(mesh.userData._textSprite);
      mesh.userData._textSprite.material.dispose();
      mesh.userData._textSprite = null;
    }
    return;
  }
  let sprite = mesh.userData._textSprite;
  if (!sprite || mesh.userData._lastText !== text) {
    if (sprite) {
      mesh.remove(sprite);
      sprite.material.dispose();
    }
    sprite = makeTextSprite(text);
    const sy = scale ? scale[2] || 1 : 1;
    sprite.position.set(0, sy * 0.5 + 0.45, 0);
    mesh.add(sprite);
    mesh.userData._textSprite = sprite;
    mesh.userData._lastText = text;
  }
}

function isTreeObject(st) {
  if (!st) return false;
  if (st.shape === 'tree') return true;
  if (st.pcode === 0xFF || st.pcode === 0x6F || st.pcode === 255 || st.pcode === 111) return true;
  const str = `${st.name || ''} ${st.title || ''} ${st.text || ''}`.toLowerCase();
  if (/\b(tree|pine|oak|palm|birch|alder|spruce|cypress|willow|cedar|fir|foliage|animesh)\b/.test(str)) {
    return true;
  }
  return false;
}

function resolveObjectShape(st) {
  if (isTreeObject(st)) return 'tree';
  if (st?.pcode === 0x5F || st?.pcode === 95 || st?.shape === 'grass') return 'grass';
  if (st?.pcode === 0x9F || st?.pcode === 159 || st?.shape === 'rock') return 'rock';
  return st?.shape || 'box';
}

// Materials were allocated fresh per object *and* per box face -- ~2000 distinct
// MeshStandardMaterials for ~1350 prims, each its own shader binding and state
// change, even when several hundred of them resolved to the identical texture.
// Textures were already shared via textureCache; this shares the material that
// wraps them. It is also what makes instancing possible at all: InstancedMesh
// requires every instance to use one material.
//
// Sharing is only safe because nothing mutates a prim material per object --
// there is no hover/select tint. The two things that do vary (the untextured
// tree/grass/rock colours, and a texture arriving later) are both folded into
// the cache key, so a change swaps the material rather than mutating a shared one.
const primMaterialCache = new Map();

// Mirrors the existing geometry.userData.shared convention: a cached material
// outlives any single prim, so killing one object must not dispose it out from
// under the hundreds still drawing with it.
function disposePrimMaterial(m) {
  if (!m) return;
  if (Array.isArray(m)) { m.forEach(disposePrimMaterial); return; }
  if (m.userData && m.userData.shared) return;
  m.dispose();
}

function untexturedPrimColor(shape) {
  if (shape === 'tree' || shape === 'grass') return 0x3e7a44;
  if (shape === 'rock') return 0x7e7873;
  return 0xcccccc;
}

// SL gives every face its own texture repeat, offset and rotation. Three.js
// keeps that transform on the Texture, not the material, and this viewer
// shares one Texture per asset id across the whole scene -- so a face with a
// non-identity transform gets its own clone (cheap: same image, its own
// sampler state) rather than rotating the shared copy under everyone else.
const TEX_XFORM_IDENTITY = [1, 1, 0, 0, 0];
function texXformKey(xf) {
  if (!xf || xf.length !== 5) return '';
  if (xf.every((v, i) => v === TEX_XFORM_IDENTITY[i])) return '';
  return `|x${xf.map(v => v.toFixed(4)).join(',')}`;
}
function cloneWithTexXform(sharedTex, xf) {
  const t = sharedTex.clone();
  t.needsUpdate = true;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  // Rotation and repeat are about the face's middle in SL, not its corner.
  t.center.set(0.5, 0.5);
  t.repeat.set(xf[0], xf[1]);
  t.offset.set(xf[2], xf[3]);
  // Negated: SL states how the *image* is turned, three.js turns the UVs,
  // which moves the image the other way.
  t.rotation = -xf[4];
  t.userData = sharedTex.userData;   // opacity/readiness flags stay shared
  return t;
}

function makePrimMaterial(faceTextureId, defaultTextureId, priority, shape, faceColor, texXform) {
  const tid = faceTextureId || defaultTextureId;
  // A prim's own RGBA from the TextureEntry. Alpha here is where object-level
  // transparency lives -- a veil is usually an opaque texture on a face whose
  // colour alpha is below 1 -- and the tint multiplies the texture. It has to
  // be part of the cache key: two prims sharing a texture but not a colour
  // must not share a material.
  const col = faceColor && faceColor.length === 4 ? faceColor : null;
  const colKey = col ? `|${col.map(v => v.toFixed(3)).join(',')}` : '';
  const xf = (texXform && texXform.length === 5 && texXformKey(texXform)) ? texXform : null;
  const key = (tid ? `t:${tid}` : `c:${untexturedPrimColor(shape).toString(16)}`)
              + colKey + texXformKey(texXform);
  const cached = primMaterialCache.get(key);
  if (cached) {
    // Re-assert priority so a shared material still gets its texture bumped up
    // the fetch queue when a closer object asks for it.
    if (tid) loadTexture(tid, null, priority);
    return cached;
  }
  const alpha = col ? col[3] : 1;
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0.02, side: THREE.DoubleSide });
  if (tid) {
    // Blending is decided when the texture resolves: an opaque one stays
    // transparent:false so it keeps early-z and skips the per-frame sort.
    // The callback settles the final map, because a transformed face needs the
    // image in hand before it can be cloned. The assignment below only fills
    // in the still-blank shared texture while the fetch is in flight -- and
    // must not clobber a clone the callback already installed synchronously
    // for an asset that was cached and ready.
    const t = loadTexture(tid, (ready) => {
      const texNeedsBlend = !ready.userData.opaque;
      mat.transparent = texNeedsBlend || alpha < 1;
      mat.alphaTest = texNeedsBlend ? 0.05 : 0;
      mat.map = xf ? cloneWithTexXform(ready, xf) : ready;
      mat.needsUpdate = true;
    }, priority);
    if (t && !mat.map) { mat.map = t; mat.needsUpdate = true; }
  } else {
    mat.color.set(untexturedPrimColor(shape));
  }
  if (col) {
    mat.color.setRGB(col[0], col[1], col[2]);   // tint multiplies the map
  }
  if (alpha < 1) {
    mat.opacity = alpha;
    mat.transparent = true;
    mat.depthWrite = false;   // translucent surfaces must not occlude each other
  }
  mat.userData.shared = true;  // dispose-guards must never free this
  primMaterialCache.set(key, mat);
  return mat;
}

// --------------------------------------------------------------------
// Instanced prims
//
// Measured on Nexus at 256m: 1354 visible objects collapse to 270 distinct
// (shape, texture) pairs, so ~80% of draw calls are redundant. InstancedMesh
// needs every instance to share one geometry and one material -- the material
// cache above gives the second half, and unit geometry plus a per-instance
// matrix gives the first, which is exact for every shape makePrimGeometry
// builds at unit size and then geo.scale()s. torus/ring/tube derive their
// radius from min(sx,sz) so they are not a separable scale, and
// tree/grass/rock/mesh use bespoke generators -- all excluded.
//
// Each instanced prim keeps a lightweight proxy Mesh in objectMeshes so every
// existing code path (linkset parenting, terse-update movement, raycast
// picking, kill) keeps working untouched; the proxy carries the *shared* unit
// geometry and is sized by its own .scale, so it costs no extra geometry.
// The proxy is parked on PROXY_LAYER instead of visible=false: the renderer's
// projectObject returns early on an invisible object and would take its
// children -- non-instanced mesh/sculpt child prims -- down with it, whereas a
// layer miss skips only the proxy itself and still recurses into children.
// --------------------------------------------------------------------
const PROXY_LAYER = 1;
const INSTANCEABLE_SHAPES = new Set([
  'box', 'cylinder', 'sphere', 'sphere_hemi', 'cone', 'cone_hemi',
  'cylinder_hemi', 'prism', 'pyramid', 'tetrahedron',
]);
const unitGeometryCache = new Map();
const instanceGroups = new Map();   // key -> group
const instanceOf = new Map();       // localId -> { group, index }
const _proxyMaterial = new THREE.MeshBasicMaterial({ visible: false });

function unitPrimGeometry(shape) {
  let geo = unitGeometryCache.get(shape);
  if (geo) return geo;
  // Same primitives makePrimGeometry uses, left at unit size.
  const segs = 16, rings = 12;
  switch (shape) {
    case 'cylinder': geo = new THREE.CylinderGeometry(0.5, 0.5, 1, segs); break;
    case 'sphere': geo = new THREE.SphereGeometry(0.5, segs, rings); break;
    case 'sphere_hemi': geo = new THREE.SphereGeometry(0.5, segs, rings, 0, Math.PI * 2, 0, Math.PI / 2); break;
    case 'prism': geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 3); break;
    case 'pyramid': geo = new THREE.CylinderGeometry(0, 0.7071, 1, 4); break;
    case 'tetrahedron': geo = new THREE.CylinderGeometry(0, 0.577, 1, 3); break;
    case 'cone': geo = new THREE.ConeGeometry(0.5, 1, segs); break;
    case 'cone_hemi': geo = new THREE.ConeGeometry(0.5, 1, segs, 1, false, 0, Math.PI); break;
    case 'cylinder_hemi': geo = new THREE.CylinderGeometry(0.5, 0.5, 1, segs, 1, false, 0, Math.PI); break;
    default: geo = makeSLBoxGeometry(1, 1, 1); break;
  }
  geo.userData.shared = true;  // dispose-guards must never free this
  unitGeometryCache.set(shape, geo);
  return geo;
}

// Escape hatch: load with ?noinstancing to fall back to one mesh per prim.
const INSTANCING_ENABLED = !/[?&]noinstancing\b/.test(location.search);

function instanceKeyFor(msg, shape, material) {
  if (!INSTANCING_ENABLED) return null;
  if (hasVolumeFeatures(msg.volumeParams, shape)) return null;   // own swept geometry
  if (!INSTANCEABLE_SHAPES.has(shape)) return null;
  if (msg.sculptId || msg.isMesh) return null;            // own geometry, loaded async
  if (msg.light || msg.text || msg.flexible || msg.particle) return null;
  if (Array.isArray(material)) return null;               // per-face textures
  return `${shape}|${material.uuid}`;
}

function growInstanceGroup(group, needed) {
  let cap = group.capacity || 0;
  while (cap < needed) cap = cap ? cap * 2 : 64;
  if (cap === group.capacity) return;
  const next = new THREE.InstancedMesh(group.geometry, group.material, cap);
  next.castShadow = true;
  next.receiveShadow = true;
  next.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  next.count = cap;
  if (group.mesh) {
    next.instanceMatrix.array.set(group.mesh.instanceMatrix.array);
    scene.remove(group.mesh);
    group.mesh.dispose();
  }
  // Slots past the live set must not draw; a zero matrix collapses them.
  for (let i = group.used || 0; i < cap; i++) next.setMatrixAt(i, _zeroMatrix);
  next.instanceMatrix.needsUpdate = true;
  group.mesh = next;
  group.capacity = cap;
  scene.add(next);
}

const _zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

function assignInstance(localId, key, shape, material) {
  const existing = instanceOf.get(localId);
  if (existing && existing.group.key === key) return existing;
  if (existing) releaseInstance(localId);
  let group = instanceGroups.get(key);
  if (!group) {
    group = { key, geometry: unitPrimGeometry(shape), material, mesh: null,
              capacity: 0, used: 0, free: [], idByIndex: [] };
    instanceGroups.set(key, group);
  }
  const index = group.free.length ? group.free.pop() : group.used++;
  growInstanceGroup(group, group.used);
  group.idByIndex[index] = localId;
  const rec = { group, index };
  instanceOf.set(localId, rec);
  return rec;
}

// Shared unit geometry is handed to every proxy in a group, so the asset paths
// must not free it the way they free a prim's own geometry.
function disposeGeometry(geo) {
  if (geo && !(geo.userData && geo.userData.shared)) geo.dispose();
}

// An object that turns out to own its geometry -- a sculpt or a mesh asset --
// cannot stay instanced. Assets arrive in a later update than the prim itself,
// so a tail or any sculpted attachment is first created as a plain shape and
// only then learns it is a sculpt; without this it kept being drawn as the
// group's unit box while its (invisible) proxy quietly held the real geometry.
function unInstance(localId, mesh) {
  if (!mesh.userData._instanceKey) return;
  releaseInstance(localId);
  delete mesh.userData._instanceKey;
  mesh.layers.set(0);                       // back on the camera's layer
  if (mesh.userData._realMaterial) mesh.material = mesh.userData._realMaterial;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  // Two things have to be undone, and both were visible.
  //
  // The proxy carried the group's *unit box* and was sized by mesh.scale,
  // while every non-instanced prim bakes its scale into the geometry and keeps
  // scale at 1. Leaving the proxy's scale would apply it twice as soon as the
  // asset's real geometry arrived.
  //
  // And leaving the unit box means an asset that has not downloaded yet -- or
  // never does -- shows as a cuboid, where the shape's own placeholder (a
  // sphere for a sculpt) is what it used to be and what it should stay.
  const shape = mesh.userData._shape || 'box';
  const scale = mesh.userData._scale || [1, 1, 1];
  mesh.scale.set(1, 1, 1);
  disposeGeometry(mesh.geometry);
  mesh.geometry = makePrimGeometry(shape, scale, mesh.userData._detail || 'high');
}

function releaseInstance(localId) {
  const rec = instanceOf.get(localId);
  if (!rec) return;
  rec.group.mesh?.setMatrixAt(rec.index, _zeroMatrix);
  if (rec.group.mesh) rec.group.mesh.instanceMatrix.needsUpdate = true;
  rec.group.idByIndex[rec.index] = undefined;
  rec.group.free.push(rec.index);
  instanceOf.delete(localId);
}

// The proxy's world matrix is the single source of truth, so linkset parenting
// and terse-update movement need no special handling here.
function syncInstanceMatrices() {
  const touched = new Set();
  for (const [localId, rec] of instanceOf) {
    const proxy = objectMeshes.get(localId);
    if (!proxy || !rec.group.mesh) continue;
    proxy.updateWorldMatrix(true, false);
    rec.group.mesh.setMatrixAt(rec.index, proxy.matrixWorld);
    touched.add(rec.group);
  }
  for (const g of touched) {
    g.mesh.instanceMatrix.needsUpdate = true;
    g.mesh.computeBoundingSphere();
  }
}

// Profiling hook: lets a headless run report how much of the scene actually
// instanced, instead of inferring it from draw-call totals.
const volStats = { calls: 0, ok: 0, nullShortProfile: 0, nullRingMismatch: 0, nullNoTris: 0 };
window.__craftstorm = { instanceOf, instanceGroups, objectMeshes, objectState,
                        primMaterialCache, INSTANCEABLE_SHAPES,
                        displayNames, isDefaultGuestName, selfTagLabel, volStats,
                        hasVolumeFeatures, buildVolumeGeometry,
                        get selfTagText() { return selfNameSprite?.userData?.text; } };

// --------------------------------------------------------------------
// Prim volumes: hollow, profile cut, path cut, taper and twist.
//
// A prim is a 2D profile swept along a path, and until now only the profile's
// *type* was honoured -- everything else was drawn as a solid block, which is
// why prim-built houses (hollow walls, cut arches, tapered roofs) came out
// wrong. Measured on this region: 608 hollow, 515 profile-cut, 486 tapered.
//
// The profile follows LLProfile::genNGon (indra/llmath/llvolume.cpp): points
// sit at angle 2*pi*(t*ang_scale + offset) on a circle whose radius comes from
// a small lookup for low side counts -- 0.707107 for a square, which is what
// turns four points into a unit box rather than an inscribed diamond.
// --------------------------------------------------------------------
const NGON_RADIUS = [1, 1, 1, 0.5, 0.707107, 0.53, 0.525, 0.5];

function ngonProfile(sides, offset, angScale, begin, end) {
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

function profileFor(profileCurve, begin, end, segs) {
  switch (profileCurve & 0x0F) {
    case 1: return ngonProfile(4, -0.375, 1, begin, end);        // square
    case 2: case 3: return ngonProfile(3, 0, 1, begin, end);     // triangle
    case 4: return ngonProfile(3, 0, 1, begin, end);             // right triangle
    case 5: return ngonProfile(segs, 0, 0.5, begin, end);        // half circle
    default: return ngonProfile(segs, 0, 1, begin, end);         // circle
  }
}

// True when the prim actually differs from the plain solid shape; only then is
// the slower generic sweep worth building instead of a stock THREE primitive.
// Escape hatch: ?novolume falls back to the stock primitives.
const VOLUMES_ENABLED = !/[?&]novolume\b/.test(location.search);

// Cheap identity for the parameters the geometry actually depends on.
function volumeSignature(vp) {
  if (!vp) return '-';
  return [vp.pathCurve, vp.profileCurve, vp.profileBegin, vp.profileEnd, vp.profileHollow,
          vp.pathBegin, vp.pathEnd, vp.pathScaleX, vp.pathScaleY, vp.pathTwist,
          vp.pathTwistBegin, vp.shearX, vp.shearY, vp.taperX, vp.taperY,
          vp.radiusOffset, vp.skew, vp.revolutions].join(',');
}

function hasVolumeFeatures(vp, shape) {
  if (shape === 'mesh' || shape === 'sculpt') return false;
  if (!VOLUMES_ENABLED || !vp) return false;
  // A circular path always goes through the sweep: a torus, tube, ring or
  // sphere is defined by revolutions, radius offset and skew, none of which a
  // stock TorusGeometry can express.
  const curve = vp.pathCurve & 0xF0;
  if (curve === 0x20 || curve === 0x30) return true;
  return (vp.profileHollow || 0) > 0.01
      || (vp.profileBegin || 0) > 0.001 || (vp.profileEnd ?? 1) < 0.999
      || (vp.pathBegin || 0) > 0.001 || (vp.pathEnd ?? 1) < 0.999
      || Math.abs(vp.pathTwist || 0) > 0.01 || Math.abs(vp.pathTwistBegin || 0) > 0.01
      || Math.abs((vp.pathScaleX ?? 1) - 1) > 0.02
      || Math.abs((vp.pathScaleY ?? 1) - 1) > 0.02
      || Math.abs(vp.shearX || 0) > 0.01 || Math.abs(vp.shearY || 0) > 0.01
      || Math.abs(vp.taperX || 0) > 0.01 || Math.abs(vp.taperY || 0) > 0.01
      || Math.abs(vp.radiusOffset || 0) > 0.01 || Math.abs(vp.skew || 0) > 0.01
      || Math.abs((vp.revolutions ?? 1) - 1) > 0.01;
}

// Hollow hole shape: the profile's high nibble selects a non-conforming hole
// (a square hole punched through a cylinder, say) instead of a scaled copy of
// the outer profile.
function hollowProfileFor(profileCurve, hollow, segs, begin, end) {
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
function buildPath(vp, steps) {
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

function buildVolumeGeometry(vp, scale, detail) {
  volStats.calls++;
  const lod = detail === 'low';
  const segs = lod ? 12 : 24;
  const circular = (vp.pathCurve & 0xF0) === 0x20 || (vp.pathCurve & 0xF0) === 0x30;
  const twisted = Math.abs(vp.pathTwist || 0) > 0.01 || Math.abs(vp.pathTwistBegin || 0) > 0.01;
  const steps = circular
    ? Math.max(6, Math.round((lod ? 12 : 24) * (vp.revolutions || 1)))
    : (twisted ? (lod ? 8 : 16) : 1);

  const pBegin = vp.profileBegin || 0;
  const pEnd = vp.profileEnd ?? 1;
  const outer = profileFor(vp.profileCurve, pBegin, pEnd, segs);
  if (outer.length < 2) { volStats.nullShortProfile++; return null; }
  const hollow = Math.min(Math.max(vp.profileHollow || 0, 0), 0.95);
  const inner = hollow > 0.01 ? hollowProfileFor(vp.profileCurve, hollow, segs, pBegin, pEnd) : null;
  const profileOpen = pBegin > 0.001 || pEnd < 0.999;

  const path = buildPath(vp, steps);
  const n = outer.length;
  if (inner && inner.length !== n) { volStats.nullRingMismatch++; return null; }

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

  if (!pos.length) { volStats.nullNoTris++; return null; }
  volStats.ok++;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  // Built in prim space (profile in XY, swept along Z); the rest of the viewer
  // works in sim (x, y, z) -> three (x, z, -y), same as makePrimGeometry.
  geo.rotateX(-Math.PI / 2);
  geo.scale(Math.max(scale[0], 0.01), Math.max(scale[2], 0.01), Math.max(scale[1], 0.01));
  geo.computeBoundingSphere();
  return geo;
}

function makePrimGeometry(shape, scale, detail = 'high') {
  const sx = Math.max(scale[0], 0.05), sy = Math.max(scale[2], 0.05), sz = Math.max(scale[1], 0.05);
  const lod = detail === 'low';
  const segs = lod ? 8 : 16;
  const rings = lod ? 6 : 12;
  switch (shape) {
    case 'tree': {
      return makeTreeGeometry(sx, sy, sz, lod);
    }
    case 'grass': {
      return makeGrassGeometry(sx, sy, sz);
    }
    case 'rock': {
      return makeRockGeometry(sx, sy, sz, lod);
    }
    case 'torus': {
      const r = Math.max(0.35 * Math.min(sx, sz), 0.1);
      const tube = Math.max(0.12 * Math.min(sx, sz), 0.03);
      const geo = new THREE.TorusGeometry(r, tube, rings, segs);
      geo.scale(sx / (2 * r), sy, sz / (2 * r));
      return geo;
    }
    case 'tube': {
      const r = Math.max(0.35 * Math.min(sx, sz), 0.1);
      const tube = Math.max(0.12 * Math.min(sx, sz), 0.03);
      const geo = new THREE.TorusGeometry(r, tube, 4, segs);
      geo.scale(sx / (2 * r), sy, sz / (2 * r));
      return geo;
    }
    case 'ring': {
      const r = Math.max(0.35 * Math.min(sx, sz), 0.1);
      const tube = Math.max(0.12 * Math.min(sx, sz), 0.03);
      const geo = new THREE.TorusGeometry(r, tube, 3, segs);
      geo.scale(sx / (2 * r), sy, sz / (2 * r));
      return geo;
    }
    case 'cylinder': {
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, segs);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'sphere': {
      const geo = new THREE.SphereGeometry(0.5, segs, rings);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'prism': {
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 3);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'pyramid': {
      const geo = new THREE.CylinderGeometry(0, 0.7071, 1, 4);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'tetrahedron': {
      const geo = new THREE.CylinderGeometry(0, 0.577, 1, 3);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'cone': {
      const geo = new THREE.ConeGeometry(0.5, 1, segs);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'sphere_hemi': {
      const geo = new THREE.SphereGeometry(0.5, segs, rings, 0, Math.PI * 2, 0, Math.PI / 2);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'cylinder_hemi': {
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, segs, 1, false, 0, Math.PI);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'cone_hemi': {
      const geo = new THREE.ConeGeometry(0.5, 1, segs, 1, false, 0, Math.PI);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'mesh': {
      if (sy > 1.8 * Math.max(sx, sz)) {
        const geo = new THREE.CylinderGeometry(0.4, 0.5, 1, segs);
        geo.scale(sx, sy, sz);
        return geo;
      }
      return makeSLBoxGeometry(sx, sy, sz);
    }
    case 'sculpt': {
      const geo = new THREE.SphereGeometry(0.5, segs, rings);
      geo.scale(sx, sy, sz);
      return geo;
    }
    default: {
      return makeSLBoxGeometry(sx, sy, sz);
    }
  }
}

function upsertObject(msg) {
  if (msg.isSelf) {
    if (!flying) {
      worldFloorY = simToThree(msg.pos).y - 0.8;
      repositionGroundWater();
    }
    if (selfLocalId !== msg.localId) {
      selfLocalId = msg.localId;
      // Attachments can land before the avatar they belong to; they were
      // parked in pendingChildren under this id.
      reconcileChildren(selfLocalId);
      rehomeAttachments(selfLocalId, selfAvatarMesh);
    }
    return;
  }
  const isAvatar = msg.pcode === 47 || !!msg.isAvatar;
  let mesh = objectMeshes.get(msg.localId);
  if (!mesh) {
    if (isAvatar) {
      mesh = makeAvatarMesh(0xe0a878, 'U', () => rehomeAttachments(msg.localId, mesh));
      avatarMeshByFullId.set(msg.fullId, mesh);
      const cachedTex = avatarTexByFullId.get(msg.fullId);
      if (cachedTex) applyBakedTextures(mesh, cachedTex);
    } else {
      const shape = resolveObjectShape(msg);
      const scale = msg.scale || [1,1,1];
      const texIds = msg.textureIds && msg.textureIds.length ? msg.textureIds : (msg.textureId ? [msg.textureId] : []);
      const priority = textureDistancePriority(simToThree(msg.pos));
      let materials;
      // A box only needs the six-material array when its faces genuinely
      // differ. The sim sends a full per-face TextureEntry even when every
      // face carries the same id, and branching on length alone gave all 282
      // boxes here six materials -- which disqualified every one of them from
      // instancing for no reason.
      const faceColors = msg.faceColors || [];
      const faceXf = msg.faceTexTransforms || [];
      const distinctTex = new Set(texIds.filter(Boolean));
      // Faces can also differ by colour alone -- same texture, one face made
      // translucent -- so that splits a box into per-face materials too.
      const distinctCol = new Set(faceColors.filter(Boolean).map(c => c.join(',')));
      if (shape === 'box' && (distinctTex.size > 1 || distinctCol.size > 1)) {
        materials = [0, 1, 2, 3, 4, 5].map(i =>
          makePrimMaterial(texIds[i] || texIds[0] || msg.textureId, null, priority, shape,
                           faceColors[i] || faceColors[0], faceXf[i] || faceXf[0]));
      } else {
        materials = makePrimMaterial(texIds[0] || msg.textureId, null, priority, shape,
                                     faceColors[0], faceXf[0]);
      }
      const volGeo = hasVolumeFeatures(msg.volumeParams, shape)
        ? buildVolumeGeometry(msg.volumeParams, scale, 'high') : null;
      const instKey = volGeo ? null : instanceKeyFor(msg, shape, materials);
      if (instKey) {
        // Proxy: shared unit geometry sized by .scale, so it still raycasts as
        // the real shape but adds no geometry and no draw call of its own.
        mesh = new THREE.Mesh(unitPrimGeometry(shape), _proxyMaterial);
        mesh.scale.set(Math.max(scale[0], 0.05), Math.max(scale[2], 0.05), Math.max(scale[1], 0.05));
        mesh.layers.set(PROXY_LAYER);
        mesh.userData._instanceKey = instKey;
        mesh.userData._realMaterial = materials;
        assignInstance(msg.localId, instKey, shape, materials);
      } else {
        mesh = new THREE.Mesh(volGeo || makePrimGeometry(shape, scale), materials);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        if (volGeo) mesh.userData._volume = true;
      }
      mesh.userData._shape = shape;
      mesh.userData._scale = scale;
      mesh.userData._localId = msg.localId;
      mesh.userData._detail = 'high';
      mesh.userData._scaleKey = `${shape}:${scale[0].toFixed(3)},${scale[1].toFixed(3)},${scale[2].toFixed(3)}:high`;
    }
    objectMeshes.set(msg.localId, mesh);
    reconcileChildren(msg.localId);
  } else if (!isAvatar && msg.scale) {
    const shape = resolveObjectShape(msg);
    const detail = mesh.userData._detail || 'high';
    const prevScale = mesh.userData._scaleKey;
    // The volume signature belongs in the rebuild key: a prim is often created
    // from an update that carries no shape parameters, and the hollow/cut/taper
    // data arrives afterwards. Keying on scale alone meant that second message
    // never rebuilt the geometry, so most featured prims stayed plain blocks.
    const vsig = volumeSignature(msg.volumeParams);
    const newKey = `${shape}:${msg.scale[0].toFixed(3)},${msg.scale[1].toFixed(3)},${msg.scale[2].toFixed(3)}:${detail}:${vsig}`;
    mesh.userData._shape = shape;
    mesh.userData._scale = msg.scale;
    if (mesh.userData._instanceKey && hasVolumeFeatures(msg.volumeParams, shape)) {
      // It has just been revealed to need its own swept geometry.
      unInstance(msg.localId, mesh);
      const g = buildVolumeGeometry(msg.volumeParams, msg.scale, detail);
      if (g) { disposeGeometry(mesh.geometry); mesh.geometry = g; mesh.userData._volume = true; }
      mesh.userData._scaleKey = newKey;
    } else if (mesh.userData._instanceKey) {
      // Instanced: geometry is the shared unit mesh, so resizing is just the
      // proxy's own scale -- syncInstanceMatrices carries it to the instance.
      mesh.scale.set(Math.max(msg.scale[0], 0.05), Math.max(msg.scale[2], 0.05), Math.max(msg.scale[1], 0.05));
      mesh.userData._scaleKey = newKey;
    } else if (prevScale !== newKey) {
      if (mesh.userData._isMeshAsset && mesh.userData._meshId) {
        applyMeshAssetToMesh(mesh, mesh.userData._meshId, msg.scale, mesh.userData._textureIds);
      } else if (!mesh.userData._isMeshAsset) {
        const rebuilt = hasVolumeFeatures(msg.volumeParams, shape)
          ? buildVolumeGeometry(msg.volumeParams, msg.scale, detail) : null;
        const geom = rebuilt || makePrimGeometry(shape, msg.scale, detail);
        mesh.userData._volume = !!rebuilt;
        disposeGeometry(mesh.geometry);
        mesh.geometry = geom;
        if (!mesh.material.map && (shape === 'tree' || shape === 'grass')) {
          if (!Array.isArray(mesh.material)) mesh.material.color.set(0x3e7a44);
        } else if (!mesh.material.map && shape === 'rock') {
          if (!Array.isArray(mesh.material)) mesh.material.color.set(0x7e7873);
        }
      }
      mesh.userData._scaleKey = newKey;
    }
    if (msg.textureIds || msg.textureId) {
      const texIds = msg.textureIds && msg.textureIds.length ? msg.textureIds : (msg.textureId ? [msg.textureId] : []);
      const priority = textureDistancePriority(mesh.position);
      if (mesh.userData._instanceKey) {
        // Materials are shared and immutable now, so a texture change means
        // moving to the group that already owns that material.
        const mat = makePrimMaterial(texIds[0] || msg.textureId, null, priority, shape,
                                     (msg.faceColors || [])[0], (msg.faceTexTransforms || [])[0]);
        const nextKey = instanceKeyFor(msg, shape, mat);
        if (nextKey && nextKey !== mesh.userData._instanceKey) {
          assignInstance(msg.localId, nextKey, shape, mat);
          mesh.userData._instanceKey = nextKey;
        }
      } else if (Array.isArray(mesh.material)) {
        mesh.material.forEach((m, i) => {
          const tid = texIds[i] || texIds[0];
          if (tid) {
            const t = loadTexture(tid, null, priority);
            if (t) { m.map = t; m.needsUpdate = true; m.transparent = !t.userData.opaque; }
          }
        });
      } else if (texIds[0]) {
        const t = loadTexture(texIds[0], null, priority);
        if (t) { mesh.material.map = t; mesh.material.transparent = !t.userData.opaque; mesh.material.needsUpdate = true; }
      }
    }
  }

  // 3D Mesh asset handling (sculptType == 5, GLTF == 6, or shape == 'mesh' with valid asset UUID)
  if (!isAvatar && msg.sculptId && (msg.sculptType === 5 || msg.sculptType === 6 || msg.shape === 'mesh' || msg.isMesh)) {
    unInstance(msg.localId, mesh);
    mesh.userData._volume = false;   // the asset owns the geometry from here
    mesh.userData._meshId = msg.sculptId;
    mesh.userData._textureIds = msg.textureIds || (msg.textureId ? [msg.textureId] : []);
    applyMeshAssetToMesh(mesh, msg.sculptId, msg.scale || [1,1,1], mesh.userData._textureIds);
  }

  // Sculpted mesh handling (procedural RGB displacement)
  if (!isAvatar && msg.sculptId && msg.sculptType && msg.sculptType !== 5 && msg.sculptType !== 6) {
    unInstance(msg.localId, mesh);
    mesh.userData._volume = false;   // the sculpt owns the geometry from here
    mesh.userData._sculptId = msg.sculptId;
    mesh.userData._sculptType = msg.sculptType;
    mesh.userData._sculptFlags = msg.sculptFlags || 0;
    applySculptToMesh(mesh, msg.sculptId, msg.sculptType, msg.sculptFlags || 0, msg.scale || [1,1,1]);
  }

  // Lights & Flexibles
  if (!isAvatar) {
    if (msg.light) applyLightToMesh(mesh, msg.light);
    if (msg.flexible) mesh.userData._flexible = msg.flexible;
    if (msg.text) applyTextToMesh(mesh, msg.text, msg.scale);
  }

  // Parenting for linked sets / seated avatars / attachments
  const parentMeshNow = msg.parentId ? avatarMeshForLocalId(msg.parentId) : null;
  if (parentMeshNow) prepareParentForChildren(msg.parentId, parentMeshNow);
  // A worn object's parent is technically the avatar, but SL positions it
  // relative to a named attachment point on the skeleton (Chest, Right
  // Hand, ...), not the avatar's root -- see the ATTACHMENT_POINTS table.
  // Route it through that point's pivot instead of straight onto the root
  // whenever one is resolvable; getAttachPivot returns null (falling back
  // to the plain root, same as any other linked child) for an unmapped
  // point or when the avatar's bones haven't finished building yet, in
  // which case rehomeAttachments moves it once they do.
  if (parentMeshNow && !isAvatar && isAvatarLocalId(msg.parentId)) {
    attachToAvatar(msg.localId, mesh, msg.parentId, parentMeshNow, msg.attachPoint || 0);
  } else {
    const desiredParent = parentMeshNow || scene;
    if (mesh.parent !== desiredParent) desiredParent.add(mesh);
  }
  if (msg.parentId && !parentMeshNow) {
    if (!pendingChildren.has(msg.parentId)) pendingChildren.set(msg.parentId, new Set());
    pendingChildren.get(msg.parentId).add(msg.localId);
  }

  const pos = simToThree(msg.pos);
  if (isAvatar) {
    pos.y -= 0.8;
  }
  mesh.position.copy(pos);
  if (msg.rot) {
    mesh.quaternion.set(msg.rot[0], msg.rot[2], -msg.rot[1], msg.rot[3]);
  }

  // Particles attachment
  if (!isAvatar && msg.particle) {
    ensureParticleSystem(msg.localId, mesh, msg.particle);
  } else if (particleSystems.has(msg.localId) && !msg.particle) {
    // keep existing system briefly
  }

  // Floating name tag
  if (isAvatar && (msg.firstName || msg.lastName || displayNames.has(msg.fullId))) {
    // Prefer the display name: the legacy first/last pair is all LLUDP carries,
    // so without this the N key could set a name nobody ever saw.
    const legacy = `${msg.firstName || ''} ${msg.lastName || ''}`.trim();
    const name = displayNames.get(msg.fullId) || legacy;
    const existing = avatarNameSprites.get(msg.localId);
    if (!existing || existing.name !== name) {
      if (existing) { scene.remove(existing.sprite); existing.sprite.material.map.dispose(); existing.sprite.material.dispose(); }
      const sprite = makeNameSprite(name);
      scene.add(sprite);
      avatarNameSprites.set(msg.localId, { sprite, name });
    }
  }

  const prev = objectState.get(msg.localId);
  const cachedProp = msg.fullId ? objectPropertiesCache.get(msg.fullId) : null;
  const name = msg.name || prev?.name || cachedProp?.name || null;
  const desc = msg.desc || prev?.desc || cachedProp?.desc || null;
  const text = msg.text || prev?.text || null;
  const title = msg.title || prev?.title || null;
  const firstName = msg.firstName || prev?.firstName || null;
  const lastName = msg.lastName || prev?.lastName || null;
  objectState.set(msg.localId, {
    fullId: msg.fullId,
    pcode: msg.pcode,
    isAvatar,
    isSelf: msg.isSelf,
    // Both needed by rehomeAttachments to find, after the fact, everything
    // parented to a given avatar that's waiting on its joint pivot.
    parentId: msg.parentId || 0,
    attachPoint: typeof msg.attachPoint === 'number' ? msg.attachPoint : (prev?.attachPoint || 0),
    clickAction: msg.clickAction !== undefined ? msg.clickAction : (prev?.clickAction || 0),
    name,
    desc,
    text,
    title,
    firstName,
    lastName,
    textureId: msg.textureId,
    textureIds: msg.textureIds,
    faceTexTransforms: msg.faceTexTransforms || prev?.faceTexTransforms,
    shape: msg.shape,
    particle: msg.particle,
    sculptId: msg.sculptId,
    sculptType: msg.sculptType,
    sculptFlags: msg.sculptFlags,
    light: msg.light,
    flexible: msg.flexible
  });
  // A prim's category never changes across its own updates (pcode is fixed
  // for a given localId), so the running counts only need touching on the
  // very first sighting of an id, not recomputed from the whole map on every
  // single update. Rebuilding both counts by spreading+filtering the entire
  // objectState map here made each incoming "object" message O(n) in the
  // total object count -- fine at a small draw distance, but widening it
  // streams in every prim across the whole region, turning a burst of n
  // messages into O(n^2) work and hanging the tab for the whole burst.
  if (!prev) { if (isAvatar) _avatarCount++; else _objCount++; }
  // Parenting is known only now (objectState just got this update), and the
  // asset may already be cached: decide whether it should be skinned.
  if (!isAvatar && mesh.userData._meshId) refreshRiggedMesh(mesh);
  updateHudStats();
  // debug first object
  if (objectState.size <= 3) console.log('[obj] upsert', msg.localId, msg);
}

function applyAvatarTextures(msg) {
  avatarTexByFullId.set(msg.avatarId, msg);
  // rebuildSelfAvatar looks the cache up under the literal key 'self' (it has
  // no other way to know its own agent UUID client-side), so mirror it there too.
  if (msg.isSelf) avatarTexByFullId.set('self', msg);
  const mesh = msg.isSelf ? selfAvatarMesh : avatarMeshByFullId.get(msg.avatarId);
  if (!mesh) return;
  // A pooled guest has no outfit on the grid, so its server bake is bare skin.
  // Applying it replaced the clothing this client bakes locally, which is why
  // guests showed up half-undressed. Someone with a real outfit still gets
  // their own bake -- this only skips the default-guest case.
  if (isDefaultGuestAvatar(msg)) {
    console.log('[craftstorm] skipping bare-skin guest bake, keeping local clothing');
    return;
  }
  applyBakedTextures(mesh, msg);
}

// Uses the same rule as the name tag: an identity still on the pooled guest
// name has not chosen an appearance either.
function isDefaultGuestAvatar(msg) {
  if (msg.isSelf) return isDefaultGuestName(displayNames.get(msg.avatarId) || selfChatName);
  const known = displayNames.get(msg.avatarId);
  if (known) return isDefaultGuestName(known);
  for (const st of objectState.values()) {
    if (st.isAvatar && st.fullId === msg.avatarId) {
      return isDefaultGuestName(`${st.firstName || ''} ${st.lastName || ''}`.trim());
    }
  }
  return false;
}

function killObject(localId) {
  releaseInstance(localId);
  const mesh = objectMeshes.get(localId);
  if (mesh) {
    if (mesh.parent) mesh.parent.remove(mesh);
    // avatar body-part geometries are shared across instances -- never free them here
    mesh.traverse((n) => {
      if (n.geometry && !n.geometry.userData.shared) n.geometry.dispose();
      if (n.material) disposePrimMaterial(n.material);
      if (n.isSkinnedMesh && n.skeleton) n.skeleton.dispose();
    });
    objectMeshes.delete(localId);
  }
  const st = objectState.get(localId);
  if (st?.fullId) avatarMeshByFullId.delete(st.fullId);
  // The pivots themselves already left the scene with the rest of this
  // avatar's mesh tree (removed above); this just stops attachPivots from
  // holding onto them forever.
  if (st?.isAvatar) {
    for (const key of attachPivots.keys()) if (key.startsWith(`${localId}:`)) attachPivots.delete(key);
  }
  const ns = avatarNameSprites.get(localId);
  if (ns) { scene.remove(ns.sprite); ns.sprite.material.map.dispose(); ns.sprite.material.dispose(); avatarNameSprites.delete(localId); }
  objectState.delete(localId);
  pendingChildren.delete(localId);
  for (const kids of pendingChildren.values()) kids.delete(localId);
  const ps = particleSystems.get(localId);
  if (ps) { scene.remove(ps.points); particleSystems.delete(localId); }
  // Mirrors the incremental counting in upsertObject -- see the comment
  // there. `st` (read above, before the delete two lines up) is this
  // object's own last-known category.
  if (st) { if (st.isAvatar) _avatarCount--; else _objCount--; }
  updateHudStats();
}

// --------------------------------------------------------------------
// Particles — Points based, driven by decoded PSBlock
// --------------------------------------------------------------------
class SimpleParticles {
  constructor(parent, params) {
    this.parent = parent;
    this.params = params || {};
    this.textureId = params.textureId;
    const count = Math.min(params.maxParticles || 32, 120);
    this.count = count;
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(count * 3);
    const vel = new Float32Array(count * 3);
    const age = new Float32Array(count);
    const size = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      pos[i*3]=0; pos[i*3+1]=0; pos[i*3+2]=0;
      vel[i*3] = (Math.random()-0.5)* (params.burstSpeedMax || 1.5);
      vel[i*3+1] = Math.random()* (params.burstSpeedMax || 1.5) + 0.5;
      vel[i*3+2] = (Math.random()-0.5)* (params.burstSpeedMax || 1.5);
      age[i] = Math.random()* (params.maxAge || 2);
      size[i] = (params.startScale && params.startScale[0]) || 0.12;
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('size', new THREE.BufferAttribute(size, 1));
    this.geo = geo;
    this.vel = vel;
    this.age = age;
    this.pos = pos;
    const tex = params.textureId ? loadTexture(params.textureId) : null;
    const mat = new THREE.PointsMaterial({
      size: 0.25,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      map: tex || null,
      vertexColors: false,
      sizeAttenuation: true,
    });
    if (tex) mat.needsUpdate = true;
    // color via material color; animate via opacity
    const sc = params.startColor || [1,1,1];
    mat.color.setRGB(sc[0], sc[1], sc[2]);
    this.mat = mat;
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.time = 0;
    parent.add(this.points);
    this.accel = params.accel || [0,0,0.15];
    this.burstRate = params.burstRate || 0.06;
    this._accum = 0;
  }
  update(dt) {
    this.time += dt;
    this._accum += dt;
    const pos = this.pos, vel = this.vel, age = this.age;
    const accel = this.accel;
    const maxAge = this.params.maxAge || 2.5;
    for (let i=0;i<this.count;i++) {
      age[i] += dt;
      if (age[i] > maxAge) {
        age[i]=0;
        pos[i*3]= (Math.random()-0.5)*(this.params.burstRadius||0.25);
        pos[i*3+1]= (Math.random()-0.5)*0.2;
        pos[i*3+2]= (Math.random()-0.5)*(this.params.burstRadius||0.25);
        vel[i*3] = (Math.random()-0.5)*(this.params.burstSpeedMax||1.2);
        vel[i*3+1] = Math.random()*(this.params.burstSpeedMax||1.2)+0.2;
        vel[i*3+2] = (Math.random()-0.5)*(this.params.burstSpeedMax||1.2);
      } else {
        vel[i*3+1] += accel[1]*dt*0.5;
        vel[i*3] += (Math.random()-0.5)*0.02;
        pos[i*3] += vel[i*3]*dt;
        pos[i*3+1] += vel[i*3+1]*dt;
        pos[i*3+2] += vel[i*3+2]*dt;
        vel[i*3]   += accel[0]*dt;
        vel[i*3+2] += accel[2]*dt;
      }
    }
    this.geo.attributes.position.needsUpdate = true;
    // fade with age
    const t = (Math.sin(this.time*2)+1)/2;
    this.mat.opacity = 0.55 + t*0.25;
  }
}

function ensureParticleSystem(localId, parentMesh, params) {
  let ps = particleSystems.get(localId);
  if (ps) {
    // update params if changed
    return ps;
  }
  // params from bridge: already decoded to friendly JSON
  const p = {
    textureId: params.textureId || params.partImageId,
    maxAge: params.maxAge || params.partMaxAge || 2,
    burstRate: params.burstRate || 0.07,
    burstSpeedMax: params.burstSpeedMax || 1.4,
    burstRadius: params.burstRadius || 0.2,
    startScale: params.startScale || [0.15,0.15],
    accel: params.accel || [0, 0.35, 0],
    startColor: params.startColor || [1,0.6,0.2],
  };
  ps = new SimpleParticles(parentMesh, p);
  particleSystems.set(localId, ps);
  return ps;
}

// legacy: if bridge sends generic particle flag without details, make a simple fountain
function ensureGenericParticles(localId, parentMesh) {
  if (particleSystems.has(localId)) return;
  particleSystems.set(localId, new SimpleParticles(parentMesh, { maxAge: 2, burstSpeedMax: 1.5, startScale:[0.2,0.2], startColor:[0.9,0.7,0.3]}));
}

// --------------------------------------------------------------------
// WebSocket bridge connection
// --------------------------------------------------------------------
let ws = null;
let loggedIn = false;

function connectBridge() {
  return new Promise((resolve, reject) => {
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = location.host || 'localhost:8088';
    const url = `${scheme}//${host}/`;
    console.log('[craftstorm] connecting to bridge at', url);
    ws = new WebSocket(url);
    ws.onopen = () => {
      console.log('[craftstorm] websocket connected');
      resolve();
    };
    ws.onerror = (e) => {
      console.error('[craftstorm] websocket error', e);
      reject(e);
    };
    ws.onmessage = (ev) => handleBridgeMessage(JSON.parse(ev.data));
    ws.onclose = (ev) => {
      console.log('[craftstorm] websocket closed', ev.code, ev.reason);
      loggedIn = false;
    };
  });
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

let customStartPos = null;

function handleBridgeMessage(msg) {
  switch (msg.type) {
    case 'login_ok':
      loggedIn = true;
      onLoggedIn(msg);
      break;
    case 'error':
      setLoginStatus(msg.message || 'login failed');
      break;
    case 'display_name_result':
      addChatLine('System', msg.ok ? 'Display name changed -- everyone should see it.' : `Display name not changed: ${msg.message || 'unknown error'}`);
      break;
    case 'self_pos': {
      const p = simToThree(msg.pos);
      if (customStartPos) {
        playerPos.copy(customStartPos);
        customStartPos = null;
      } else {
        playerPos.copy(p);
      }
      if (!haveRealWaterHeight) {
        // before the region handshake arrives, use the agent's own terrain
        // height as a rough guess for the flat placeholder ground
        worldFloorY = p.y - 0.8 - 2;
        repositionGroundWater();
      }
      break;
    }
    case 'region':
      waterHeight = msg.waterHeight;
      worldFloorY = msg.waterHeight;
      haveRealWaterHeight = true;
      if (msg.simName) currentRegionName = msg.simName;
      repositionGroundWater();
      updateHudStats();
      addChatLine('System', `Region "${msg.simName}", water height ${msg.waterHeight.toFixed(1)}m.`);
      break;
    case 'object':
      // console.log once per 20 objects to avoid spam
      if (objectState.size < 5 || objectState.size % 20 === 0) console.log('[bridge object]', msg);
      upsertObject(msg);
      break;
    case 'avatar_tex':
      console.log('[bridge avatar_tex]', msg);
      applyAvatarTextures(msg);
      break;
    case 'display_name': {
      if (!msg.avatarId) break;
      const label = (msg.displayName || msg.legacyName || '').trim();
      if (!label) break;
      displayNames.set(msg.avatarId, label);
      if (msg.isSelf) { setSelfName(label); break; }
      // The tag is usually already up with the legacy name by the time the
      // capability answers, so rebuild it in place.
      for (const [lid, st] of objectState) {
        if (!st.isAvatar || st.fullId !== msg.avatarId) continue;
        const existing = avatarNameSprites.get(lid);
        if (existing && existing.name === label) continue;
        if (existing) { scene.remove(existing.sprite); existing.sprite.material.map.dispose(); existing.sprite.material.dispose(); }
        const sprite = makeNameSprite(label);
        scene.add(sprite);
        avatarNameSprites.set(lid, { sprite, name: label });
      }
      break;
    }
    case 'kill':
      console.log('[bridge kill]', msg);
      killObject(msg.localId);
      break;
    case 'terrain_patch':
      applyTerrainPatch(msg);
      break;
    case 'object_properties': {
      const { fullId, name, desc, touchName, sitName } = msg;
      if (fullId) {
        objectPropertiesCache.set(fullId, { name, desc, touchName, sitName });
        for (const [lid, st] of objectState.entries()) {
          if (st.fullId === fullId) {
            if (name) st.name = name;
            if (desc) st.desc = desc;
            if (touchName) st.touchName = touchName;
            if (sitName) st.sitName = sitName;

            const newShape = resolveObjectShape(st);
            const m = objectMeshes.get(lid);
            if (m && !st.isAvatar && m.userData._shape !== newShape) {
              m.userData._shape = newShape;
              const scale = m.userData._scale || [1, 1, 1];
              const detail = m.userData._detail || 'high';
              const newKey = `${newShape}:${scale[0].toFixed(3)},${scale[1].toFixed(3)},${scale[2].toFixed(3)}:${detail}`;
              m.userData._scaleKey = newKey;
              m.geometry.dispose();
              m.geometry = makePrimGeometry(newShape, scale, detail);
              if (!Array.isArray(m.material) && !m.material.map && (newShape === 'tree' || newShape === 'grass')) {
                m.material.color.set(0x3e7a44);
              }
            }

            if (selectedLocalId === lid) {
              updateTargetHint(st, lastPointingDist);
            }
          }
        }
      }
      break;
    }
    case 'chat': {
      const dName = (msg.sourceId && displayNames.get(msg.sourceId)) || msg.from;
      addChatLine(dName, msg.message);
      // Fallback: check if either dName or msg.from matches selfChatName
      if (dName !== selfChatName && msg.from !== selfChatName) speakLine(dName, msg.message);
      break;
    }
  }
}

// --------------------------------------------------------------------
// Login form
// --------------------------------------------------------------------
const loginDiv = document.getElementById('login');
const loginForm = document.getElementById('login-form');
const loginStatus = document.getElementById('login-status');
const startTypeSelect = document.getElementById('start-type');
const startCoordsRow = document.getElementById('start-coords-row');
if (startTypeSelect && startCoordsRow) {
  startTypeSelect.addEventListener('change', () => {
    startCoordsRow.style.display = startTypeSelect.value === 'custom' ? 'flex' : 'none';
  });
}

function setLoginStatus(msg) {
  if (loginStatus) loginStatus.textContent = msg;
}

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (ws) {
    try { ws.close(); } catch { /* already closed */ }
    ws = null;
  }
  setLoginStatus('Connecting to bridge...');
  try {
    await connectBridge();
  } catch (err) {
    setLoginStatus('Could not reach the bridge at ' + location.host + '. Is bridge.py running?');
    return;
  }
  setLoginStatus('Logging in...');

  const region = document.getElementById('region-name')?.value.trim() || 'Nexus';
  currentRegionName = region;
  const startType = startTypeSelect ? startTypeSelect.value : 'custom';
  const startX = parseFloat(document.getElementById('start-x')?.value) || 128;
  const startY = parseFloat(document.getElementById('start-y')?.value) || 128;
  const startZ = parseFloat(document.getElementById('start-z')?.value) || 25;

  if (startType === 'custom') {
    customStartPos = new THREE.Vector3(startX, startZ, -startY);
    playerPos.copy(customStartPos);
  } else {
    customStartPos = null;
  }
  updateHudStats();

  send({
    type: 'login',
    loginUri: document.getElementById('login-uri').value.trim(),
    first: document.getElementById('first').value.trim(),
    last: document.getElementById('last').value.trim(),
    passwd: document.getElementById('passwd').value,
    region,
    startType,
    startX,
    startY,
    startZ,
  });
  // The bridge gates which objects it streams by distance, so tell it what the
  // slider is set to before the region starts arriving.
  sendDrawDistance();
});

// Draw distance: the bridge holds back anything further than this and releases
// what is left nearest-first, so this is a live streaming budget rather than a
// render-side fog setting. Dragging it down also kills objects already sent.
const drawDistanceInput = document.getElementById('draw-distance');
const drawDistanceValue = document.getElementById('draw-distance-value');

function sendDrawDistance() {
  const meters = Number(drawDistanceInput.value);
  drawDistanceValue.textContent = `${meters}m`;
  send({ type: 'set_draw_distance', meters });
}

drawDistanceInput.addEventListener('input', () => {
  drawDistanceValue.textContent = `${drawDistanceInput.value}m`;
});
// Only push on release: every change restreams the scene, and firing that on
// each pixel of drag would queue hundreds of full rebuilds.
drawDistanceInput.addEventListener('change', sendDrawDistance);

// Prefill (and, if enough is present, auto-submit) the login form from URL
// query params, e.g.:
//   ?first=Guest&last=User&pass=guest&grid=http%3A%2F%2Fedu3d.it%3A9000%2F
//   &region=Nexus&x=128&y=128&z=25
// so a bookmark/link can drop straight into a specific grid+region+spot
// instead of retyping the form every time. Accepts `grid` or `uri` for the
// login URI, `start=last`/`start=home` as an alternative to x/y/z, `sex`,
// and `auto=0` to only prefill without submitting.
// NOTE: a password in the URL lands in browser history -- fine for a shared
// guest-style login, not for anything you actually care about keeping secret.
(function applyLoginParamsFromURL() {
  const p = new URLSearchParams(location.search);
  const setVal = (id, key) => {
    const v = p.get(key);
    if (v == null) return;
    const el = document.getElementById(id);
    if (el) el.value = v;
  };
  setVal('login-uri', 'grid');
  setVal('login-uri', 'uri'); // alias; if both given, this one wins
  setVal('first', 'first');
  setVal('last', 'last');
  setVal('passwd', 'pass');
  setVal('region-name', 'region');
  setVal('sex', 'sex');
  if (p.has('x') || p.has('y') || p.has('z')) {
    setVal('start-x', 'x');
    setVal('start-y', 'y');
    setVal('start-z', 'z');
    if (startTypeSelect) { startTypeSelect.value = 'custom'; startTypeSelect.dispatchEvent(new Event('change')); }
  } else if (p.has('start') && startTypeSelect) {
    startTypeSelect.value = p.get('start');
    startTypeSelect.dispatchEvent(new Event('change'));
  }
  const hasEnough = p.has('region') || (p.has('first') && p.has('last'));
  if (hasEnough && p.get('auto') !== '0') {
    loginForm.requestSubmit();
  }
})();

function onLoggedIn(msg) {
  setLoginStatus('');
  loginDiv.style.display = 'none';
  document.getElementById('hud').style.display = 'block';
  document.getElementById('chatlog').style.display = 'block';
  document.getElementById('chatbar').style.display = 'flex';
  document.getElementById('toolbar').style.display = 'flex';
  document.getElementById('campad').style.display = 'flex';
  document.getElementById('crosshair').style.display = 'none';
  selectedSex = getSelectedSex();
  rebuildSelfAvatar(selectedSex, false);
  selfChatName = `${msg.firstName || ''} ${msg.lastName || ''}`.trim();
  addChatLine('System', `Logged in as ${msg.firstName} ${msg.lastName}. Click the 3D view to look around. Double-click or T to touch, G to sit.`);
  if (!window._diagTimer) window._diagTimer = setInterval(sendSceneDiag, 3000);
}

// --------------------------------------------------------------------
// Chat UI
// --------------------------------------------------------------------
const chatlog = document.getElementById('chatlog');
const chatInput = document.getElementById('chat-input');

function addChatLine(from, text) {
  const div = document.createElement('div');
  const nameSpan = document.createElement('span');
  nameSpan.className = 'name';
  nameSpan.textContent = from + ': ';
  div.appendChild(nameSpan);
  div.appendChild(document.createTextNode(text));
  chatlog.appendChild(div);
  chatlog.scrollTop = chatlog.scrollHeight;
}

// --------------------------------------------------------------------
// Browser speech (unrelated to OpenSim's FreeSwitch/Vivox voice).
//
// Two different APIs with two different constraints:
//   speechSynthesis  -- reading chat aloud. Works on plain HTTP.
//   SpeechRecognition -- dictation. Chrome requires a *secure context*, so it
//                        is unavailable over http://<ip>:8088 and the button
//                        says why rather than failing silently on click.
// Both are pinned to Italian: the grid's content and its NPCs speak it, and
// left to the browser default an Italian line gets read with English phonetics.
// --------------------------------------------------------------------
const SPEECH_LANG = 'it-IT';
let selfChatName = '';   // set at login; own lines are not read aloud
const dictateBtn = document.getElementById('dictate-btn');
const speakBtn = document.getElementById('speak-btn');
let readChatAloud = false;
let italianVoice = null;

function pickItalianVoice() {
  const voices = window.speechSynthesis ? speechSynthesis.getVoices() : [];
  italianVoice = voices.find(v => v.lang && v.lang.toLowerCase().startsWith('it')) || null;
}
if (window.speechSynthesis) {
  pickItalianVoice();
  // The list is populated asynchronously and is empty on first call in Chrome.
  speechSynthesis.addEventListener('voiceschanged', pickItalianVoice);
}

function speakLine(from, text) {
  if (!readChatAloud || !window.speechSynthesis || !text) return;
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = SPEECH_LANG;
  if (italianVoice) utter.voice = italianVoice;
  utter.rate = 1.0;
  speechSynthesis.speak(utter);   // the API queues, so lines do not overlap
}

if (speakBtn) {
  speakBtn.addEventListener('click', () => {
    if (!window.speechSynthesis) {
      addChatLine('System', 'Questo browser non supporta la sintesi vocale.');
      return;
    }
    readChatAloud = !readChatAloud;
    speakBtn.textContent = `🔊 Leggi: ${readChatAloud ? 'on' : 'off'}`;
    if (!readChatAloud) speechSynthesis.cancel();
  });
}

const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let listening = false;
let dictationBase = '';   // text already in the box when dictation started

if (dictateBtn) {
  if (!SpeechRec) {
    dictateBtn.disabled = true;
    dictateBtn.title = 'Questo browser non supporta il riconoscimento vocale';
  } else if (!window.isSecureContext) {
    // Chrome refuses microphone access outside a secure context, and the
    // failure is otherwise silent -- the recogniser just never fires.
    dictateBtn.disabled = true;
    dictateBtn.title = 'Il microfono richiede HTTPS (o localhost): apri il viewer su una origine sicura';
    dictateBtn.textContent = '🎤 Detta (serve HTTPS)';
  } else {
    dictateBtn.addEventListener('click', () => {
      if (listening) { recognition.stop(); return; }
      if (!recognition) {
        recognition = new SpeechRec();
        recognition.lang = SPEECH_LANG;
        recognition.interimResults = true;
        recognition.continuous = false;
        recognition.onresult = (ev) => {
          let text = '';
          for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript;
          // Append to whatever is already typed rather than replacing it, so
          // dictation can extend a half-written line; the base is captured when
          // recognition starts because interim results fire repeatedly.
          const spoken = text.trim();
          chatInput.value = dictationBase && spoken
            ? `${dictationBase} ${spoken}`
            : (spoken || dictationBase);
        };
        recognition.onend = () => {
          listening = false;
          dictateBtn.textContent = '🎤 Detta';
          if (chatInput.value.trim()) chatInput.focus();
        };
        recognition.onerror = (ev) => {
          listening = false;
          dictateBtn.textContent = '🎤 Detta';
          addChatLine('System', `Dettatura non riuscita: ${ev.error}`);
        };
      }
      listening = true;
      dictationBase = chatInput.value.trim();
      dictateBtn.textContent = '🎤 Ascolto...';
      recognition.start();
    });
  }
}

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && chatInput.value.trim()) {
    const text = chatInput.value.trim();
    if (text.startsWith('/tp ') || text.startsWith('/goto ')) {
      const parts = text.split(/\s+/).slice(1).map(Number);
      if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        const targetSimX = parts[0];
        const targetSimY = parts[1];
        const targetSimZ = parts.length >= 3 && !isNaN(parts[2]) ? parts[2] : (terrainHeightAt(targetSimX, targetSimY) + 1.5);
        playerPos.set(targetSimX, targetSimZ, -targetSimY);
        addChatLine('system', `Teleported to (${targetSimX.toFixed(1)}, ${targetSimY.toFixed(1)}, ${targetSimZ.toFixed(1)})`);
        chatInput.value = '';
        chatInput.blur();
        return;
      }
    }
    send({ type: 'chat', message: text, channel: 0 });
    chatInput.value = '';
    chatInput.blur();
  }
});

// --------------------------------------------------------------------
// Mouse look (pointer lock) + WASD/arrows + touch/sit
// --------------------------------------------------------------------
const CTRL_AT_POS = 0x1, CTRL_AT_NEG = 0x2;
const CTRL_UP_POS = 0x10, CTRL_UP_NEG = 0x20;
// indra/llcommon/indra_constants.h AGENT_CONTROL_FAST_AT/FLY -- FAST_AT is a
// modifier bit sent alongside AT_POS/AT_NEG (not a separate fast-backward flag).
const CTRL_FAST_AT = 0x400, CTRL_FLY = 0x2000;
const TURN_RATE = 2.2;

const keyState = { w: false, a: false, s: false, d: false, space: false, shift: false, pgdn: false };
// Held mouse buttons drive movement while pointer-locked, SL-style: left
// alone walks forward, right alone walks backward, and (matching SL's own
// convention) both held together always means forward, overriding the lone
// right-button backward.
const mouseState = { left: false, right: false };
let flying = false;
let yawEuler = 0, pitchEuler = 0;

// On-screen camera pad. Mouse-look requires pointer lock, which is awkward on a
// trackpad and unavailable on touch, so these drive yaw/pitch directly. The
// held direction is applied per frame in the main loop rather than per click,
// so panning is smooth and frame-rate independent.
const camPad = { yaw: 0, pitch: 0 };
const CAM_PAD_RATE = 1.6;   // radians per second

function bindCamButton(id, axis, dir) {
  const el = document.getElementById(id);
  if (!el) return;
  const start = (e) => { e.preventDefault(); camPad[axis] = dir; };
  const stop = () => { camPad[axis] = 0; };
  el.addEventListener('pointerdown', start);
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointerleave', stop);
  el.addEventListener('pointercancel', stop);
}
bindCamButton('cam-left', 'yaw', 1);
bindCamButton('cam-right', 'yaw', -1);
bindCamButton('cam-up', 'pitch', 1);
bindCamButton('cam-down', 'pitch', -1);
document.getElementById('cam-center')?.addEventListener('click', () => { pitchEuler = 0; });
let jumpRequested = false;
let verticalVel = 0;
let cameraMode = 'rear'; // 'rear' (default over-the-shoulder) | 'front' (selfie view)

function setFlying(on) {
  if (on === flying) return;
  flying = on;
  addChatLine('System', flying ? 'Flying on.' : 'Flying off.');
}

renderer.domElement.addEventListener('click', () => {
  if (document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
});
// double-click to touch pointed object without needing T
renderer.domElement.addEventListener('dblclick', (e) => {
  if (selectedLocalId != null) {
    touchObject(selectedLocalId);
    e.preventDefault();
  }
});
// While playing (pointer locked) the right mouse button drives backward
// walk instead of touching, so suppress both the touch-on-right-click and
// the browser's own context menu; the un-locked inspection flow (mouse-pick
// before clicking into the view) still uses right-click to touch.
renderer.domElement.addEventListener('contextmenu', (e) => {
  if (document.pointerLockElement === renderer.domElement) {
    e.preventDefault();
    return;
  }
  if (selectedLocalId != null && loggedIn) {
    touchObject(selectedLocalId);
    e.preventDefault();
  }
});
let mouseDragStartRot = null;
renderer.domElement.addEventListener('mousedown', (e) => {
  if (e.button === 0) { mouseState.left = true; e.preventDefault(); }
  else if (e.button === 2) { mouseState.right = true; e.preventDefault(); }
  mouseDragStartRot = { yaw: yawEuler, pitch: pitchEuler };
  if (loggedIn) renderer.domElement.requestPointerLock();
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 0) mouseState.left = false;
  else if (e.button === 2) mouseState.right = false;

  const rotDist = mouseDragStartRot ? Math.abs(yawEuler - mouseDragStartRot.yaw) + Math.abs(pitchEuler - mouseDragStartRot.pitch) : 100;
  if (rotDist < 0.02 && e.target === renderer.domElement && selectedLocalId != null && loggedIn) {
    raycaster.setFromCamera(mouseUV, camera);
    raycaster.far = TOUCH_RANGE;
    const hits = raycaster.intersectObjects([...objectMeshes.values()], true);
    if (hits.length && hits[0].distance < TOUCH_RANGE) {
      touchObject(selectedLocalId);
    }
  }
  mouseDragStartRot = null;

  if (!mouseState.left && !mouseState.right && document.pointerLockElement === renderer.domElement) {
    document.exitPointerLock();
  }
});

document.addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== renderer.domElement && !mouseState.left && !mouseState.right) return;
  yawEuler -= e.movementX * 0.0025;
  pitchEuler -= e.movementY * 0.0025;
  pitchEuler = Math.max(-1.4, Math.min(1.4, pitchEuler));
});

// True whenever focus is on any editable field -- login form inputs, chat,
// the name prompt, region/position boxes, the sex/start-type dropdowns, etc.
// A hardcoded chatInput/namePromptInput-only check here used to let game
// shortcuts (W/A/S/D/Space and others call e.preventDefault()) swallow those
// keystrokes while typing in, say, the login form's First/Last name fields.
function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

window.addEventListener('keydown', (e) => {
  if (isTypingTarget(document.activeElement)) {
    if (e.code === 'Escape') {
      document.activeElement.blur();
      e.preventDefault();
    }
    return;
  }
  const k = (e.key || '').toLowerCase();
  if (e.code === 'KeyX' || k === 'x') {
    cycleSex();
    e.preventDefault();
    return;
  }
  switch (e.code) {
    case 'Enter': chatInput.focus(); e.preventDefault(); break;
    case 'KeyW': case 'ArrowUp': keyState.w = true; e.preventDefault(); break;
    case 'KeyS': case 'ArrowDown': keyState.s = true; e.preventDefault(); break;
    case 'KeyA': case 'ArrowLeft': keyState.a = true; e.preventDefault(); break;
    case 'KeyD': case 'ArrowRight': keyState.d = true; e.preventDefault(); break;
    case 'Space': keyState.space = true; if (!flying) jumpRequested = true; e.preventDefault(); break;
    case 'PageUp': case 'Numpad9': keyState.space = true; if (!flying) setFlying(true); e.preventDefault(); break;
    case 'ShiftLeft': case 'ShiftRight': keyState.shift = true; e.preventDefault(); break;
    case 'PageDown': case 'Numpad3': keyState.pgdn = true; e.preventDefault(); break;
    case 'KeyF': setFlying(!flying); break;
    case 'KeyN': showNamePrompt(); e.preventDefault(); break;
    case 'KeyT': if (selectedLocalId != null) touchObject(selectedLocalId); break;
    case 'KeyG': if (selectedFullId) send({ type: 'sit', fullId: selectedFullId }); break;
    case 'KeyE': if (selectedLocalId != null) touchObject(selectedLocalId); break;
    case 'Escape': send({ type: 'stand' }); document.exitPointerLock(); break;
    case 'Home': case 'Numpad7': cameraMode = 'front'; break;
    case 'End': case 'Numpad1': cameraMode = 'rear'; break;
  }
});
window.addEventListener('keyup', (e) => {
  switch (e.code) {
    case 'KeyW': case 'ArrowUp': keyState.w = false; break;
    case 'KeyS': case 'ArrowDown': keyState.s = false; break;
    case 'KeyA': case 'ArrowLeft': keyState.a = false; break;
    case 'KeyD': case 'ArrowRight': keyState.d = false; break;
    case 'Space': case 'PageUp': case 'Numpad9': keyState.space = false; break;
    case 'ShiftLeft': case 'ShiftRight': keyState.shift = false; break;
    case 'PageDown': case 'Numpad3': keyState.pgdn = false; break;
  }
});
window.addEventListener('blur', () => {
  keyState.w = keyState.a = keyState.s = keyState.d = false;
  keyState.space = keyState.shift = keyState.pgdn = false;
  mouseState.left = mouseState.right = false;
});
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement !== renderer.domElement) mouseState.left = mouseState.right = false;
});
document.getElementById('stand-btn').addEventListener('click', () => send({ type: 'stand' }));
// toolbar touch/sit buttons (added dynamically if not exist)
let touchBtn = document.getElementById('touch-btn');
if (!touchBtn) {
  touchBtn = document.createElement('button');
  touchBtn.id = 'touch-btn';
  touchBtn.className = 'tbtn';
  touchBtn.textContent = 'Touch';
  touchBtn.addEventListener('click', () => { if (selectedLocalId!=null) touchObject(selectedLocalId); });
  document.getElementById('toolbar').prepend(touchBtn);
}
let sitBtn = document.getElementById('sit-btn');
if (!sitBtn) {
  sitBtn = document.createElement('button');
  sitBtn.id = 'sit-btn';
  sitBtn.className = 'tbtn';
  sitBtn.textContent = 'Sit';
  sitBtn.addEventListener('click', () => { if (selectedFullId) send({ type:'sit', fullId:selectedFullId}); });
  document.getElementById('toolbar').prepend(sitBtn);
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const requestedObjectProperties = new Set();
const objectPropertiesCache = new Map();
let lastPointingDist = 0;
let lastMouseClientX = window.innerWidth / 2;
let lastMouseClientY = window.innerHeight / 2;

function getObjectName(st) {
  if (!st) return 'Object';
  if (st.isAvatar) {
    if (st.isSelf) return 'You';
    const fullName = `${st.firstName || ''} ${st.lastName || ''}`.trim();
    return fullName || 'Avatar';
  }
  if (st.name && st.name !== 'Primitive' && st.name !== 'Object') return st.name;
  if (st.title) return st.title;
  if (st.text) return st.text;
  if (st.name) return st.name;
  if (st.shape) return `${st.shape.charAt(0).toUpperCase() + st.shape.slice(1)}`;
  return 'Object';
}

function updateTargetHint(st, dist) {
  const objName = getObjectName(st);
  const distStr = typeof dist === 'number' ? dist.toFixed(1) : dist;
  const isAv = st?.isAvatar;
  let actionText = '';
  if (isAv) {
    actionText = 'Avatar';
  } else {
    const actions = [];
    if (st.clickAction === 1) actions.push(`Click to ${st.sitName || 'Sit'}`);
    else if (st.clickAction === 2) actions.push(`Click to Buy`);
    else if (st.clickAction === 3) actions.push(`Click to Pay`);
    else if (st.clickAction === 4) actions.push(`Click to Open`);
    else if (st.touchName) actions.push(`Click to ${st.touchName}`);
    actions.push('G to sit');
    actionText = actions.join(' · ');
  }
  targetHint.innerHTML = `<span class="obj-name">${escapeHtml(objName)}</span> <span class="obj-dist">${distStr}m</span><div class="obj-actions">${actionText}</div>`;
}

// object picking for touch/sit — center of screen + optional mouse position when not locked
const raycaster = new THREE.Raycaster();
let selectedLocalId = null, selectedFullId = null;
const TOUCH_RANGE = 40;
const targetHint = document.getElementById('target-hint');
// The hint used to stay up for as long as the object stayed under the cursor,
// which reads as stuck. Show it, then forget it after a couple of seconds --
// looking at something else re-arms it.
const TARGET_HINT_MS = 2000;
let targetHintTimer = 0;
let targetHintFor = null;

function showTargetHint() {
  targetHint.style.display = 'block';
  if (targetHintFor === selectedLocalId && targetHintTimer) return;  // already counting
  targetHintFor = selectedLocalId;
  clearTimeout(targetHintTimer);
  targetHintTimer = setTimeout(() => {
    targetHint.style.display = 'none';
    targetHintTimer = 0;
  }, TARGET_HINT_MS);
}

function hideTargetHint() {
  clearTimeout(targetHintTimer);
  targetHintTimer = 0;
  targetHintFor = null;
  targetHint.style.display = 'none';
}
const crosshairEl = document.getElementById('crosshair');
let mouseUV = new THREE.Vector2(0,0);
renderer.domElement.addEventListener('mousemove', (e) => {
  lastMouseClientX = e.clientX;
  lastMouseClientY = e.clientY;
  if (document.pointerLockElement !== renderer.domElement) {
    const rect = renderer.domElement.getBoundingClientRect();
    mouseUV.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    mouseUV.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }
});

function pickObject() {
  raycaster.setFromCamera(mouseUV, camera);
  raycaster.layers.enable(PROXY_LAYER);  // instanced prims pick via their proxy
  raycaster.far = TOUCH_RANGE;
  const entries = [...objectMeshes.entries()];
  const hit = raycaster.intersectObjects(entries.map(([, m]) => m), true);
  const topLevel = new Set(entries.map(([, m]) => m));
  if (hit.length) {
    let obj = hit[0].object;
    while (obj && !topLevel.has(obj)) obj = obj.parent;
    if (obj) {
      for (const [localId, m] of entries) {
        if (m === obj) {
          selectedLocalId = localId;
          const st = objectState.get(localId);
          selectedFullId = st ? st.fullId : null;
          lastPointingDist = hit[0].distance;

          if (st && !st.isAvatar && st.fullId) {
            if (objectPropertiesCache.has(st.fullId)) {
              const cached = objectPropertiesCache.get(st.fullId);
              if (cached.name && !st.name) st.name = cached.name;
              if (cached.desc && !st.desc) st.desc = cached.desc;
            } else if (!requestedObjectProperties.has(st.fullId)) {
              requestedObjectProperties.add(st.fullId);
              send({ type: 'request_object_properties', fullId: st.fullId });
            }
          }

          updateTargetHint(st, hit[0].distance);

          targetHint.style.top = `${lastMouseClientY + 16}px`;
          targetHint.style.left = `${lastMouseClientX}px`;
          targetHint.style.transform = 'translate(-50%, 0)';

          showTargetHint();
          crosshairEl.classList.add('target');
          if (touchBtn) touchBtn.disabled = false;
          if (sitBtn) sitBtn.disabled = false;
          return;
        }
      }
    }
  }
  selectedLocalId = null;
  selectedFullId = null;
  hideTargetHint();
  crosshairEl.classList.remove('target');
  if (touchBtn) touchBtn.disabled = true;
  if (sitBtn) sitBtn.disabled = true;
}

// --------------------------------------------------------------------
// Movement + third-person camera + render loop + animations
// --------------------------------------------------------------------
const MOVE_SPEED = 4.0;
const EYE_HEIGHT = 1.62;
// Matches the real viewer's default rear-view third-person distance:
// app_settings/camera/TPP.xml CameraOffsetRearView (-3, -0.4, -0.2) magnitude
// (~3.03) * CameraOffsetScale (1.1) = ~3.34m. The web viewer previously sat
// noticeably further back (4.8m), which alongside the too-wide FOV made the
// world read as smaller/more distant than in the real client.
let camDistance = 3.34;
document.addEventListener('wheel', (e) => {
  if (cameraMode !== 'rear') return;
  camDistance += e.deltaY * 0.005;
  camDistance = Math.max(2.0, Math.min(30, camDistance));
});
// Front View preset (indra/newview/app_settings/camera/Front.xml
// CameraOffsetRearView (2.2, 0, 0) * CameraOffsetScale 1 -- avatar-local +X is
// "in front of the avatar", so this puts the camera facing back at them.
const FRONT_DISTANCE = 2.2;
const NEAR_FLOOR_EPS = 0.05;
const GRAVITY = 20;
const JUMP_SPEED = 6;
// Holding a movement key past this long switches to a run pace, matching the
// "hold to run" convention (distinct from SL's own double-tap Always Run).
const RUN_HOLD_MS = 300;
const RUN_MULTIPLIER = 1.8;
const clock = new THREE.Clock();
let sendTimer = 0;
let walkPhase = 0;
let isMoving = false;
let moveHoldStart = 0;

// --------------------------------------------------------------------
// Draw distance, frustum culling, and a lightweight LOD.
//
// Frustum culling: THREE already skips the GPU draw call for any mesh whose
// bounding sphere falls outside the camera frustum -- Object3D.frustumCulled
// defaults to true and nothing here turns it off, so that half is already
// free. What THREE does *not* do on its own is distance-based draw distance,
// or stop paying the CPU cost of animating something the GPU is about to
// throw away anyway -- both handled below.
// --------------------------------------------------------------------
// Matches AgentUpdate's Far value sent to the sim (bridge.py send_agent_update)
// -- set to 512m so entire cities and region builds are visible across the sim.
const DRAW_DISTANCE = 512;
// Beyond this, avatars still render (bone pose is a one-time-per-update cost,
// not worth hiding someone over) but stop re-posing every single frame --
// the walk-cycle refresh rate drops instead of the geometry itself, since
// every prim/avatar here is already low-poly with no separate LOD meshes to
// swap between.
const LOD_DISTANCE = 40;
const LOD_SKIP_FRAMES = 4;
const _cullFrustum = new THREE.Frustum();
const _cullMatrix = new THREE.Matrix4();
// Avatars are THREE.Group containers (bone rig, not a single Mesh), so
// Frustum.intersectsObject -- which reads object.geometry.boundingSphere --
// throws on them. Test a hand-rolled sphere against the frustum instead.
const _cullSphere = new THREE.Sphere();
const AVATAR_CULL_RADIUS = 1.2;
let cullTimer = 0;
const CULL_INTERVAL = 0.25; // prim visibility doesn't need per-frame precision
let frameCount = 0;

// Non-avatar prims aren't otherwise touched every frame (they just sit where
// they were last placed), so their distance culling runs as its own
// throttled pass instead of piggybacking on the avatar loop below. Frustum
// culling isn't done manually here -- THREE's renderer already does the
// equivalent per-object bounding-sphere/frustum test for free every draw
// call, so duplicating it here would only cost CPU without changing what
// actually gets drawn.
function updatePrimCulling() {
  syncInstanceMatrices();
  for (const [lid, mesh] of objectMeshes) {
    const st = objectState.get(lid);
    if (st?.isAvatar) continue;
    if (mesh.userData._hud) { mesh.visible = false; continue; }
    // For child prims in a linkset, visibility is governed by the root prim
    if (st?.parentId && st.parentId !== 0) {
      mesh.visible = true;
      continue;
    }
    const dist = mesh.position.distanceTo(playerPos);
    if (mesh.userData._instanceKey) {
      // The proxy is never drawn (it is off the camera's layer) and the
      // instance is not hidden by it, so .visible must stay true here: turning
      // it off would stop projectObject recursing and take any non-instanced
      // mesh/sculpt child prims down with it. Distance is already gated by the
      // bridge, and shared unit geometry has no LOD to swap.
      mesh.visible = true;
      continue;
    }
    mesh.visible = dist <= DRAW_DISTANCE;
    if (mesh.userData._isMeshAsset || mesh.userData._meshId) continue;
    if (mesh.userData._volume) continue;   // swept geometry, not a stock shape
    const shape = mesh.userData._shape;
    const wantDetail = dist <= LOD_DISTANCE ? 'high' : 'low';
    if (mesh.userData._detail === wantDetail) continue;

    const scale = mesh.userData._scale || [1, 1, 1];
    if (mesh.userData._sculptId && mesh.userData._sculptType && mesh.userData._sculptType !== 5 && mesh.userData._sculptType !== 6) {
      applySculptToMesh(mesh, mesh.userData._sculptId, mesh.userData._sculptType, mesh.userData._sculptFlags, scale, wantDetail === 'low');
      mesh.userData._detail = wantDetail;
      continue;
    }

    if (shape !== 'cylinder' && shape !== 'sphere' && shape !== 'tree' && shape !== 'rock' && shape !== 'cone' && shape !== 'torus' && shape !== 'tube' && shape !== 'ring') continue;
    const geom = makePrimGeometry(shape, scale, wantDetail);
    disposeGeometry(mesh.geometry);
    mesh.geometry = geom;
    mesh.userData._detail = wantDetail;
    mesh.userData._scaleKey = `${shape}:${scale[0].toFixed(3)},${scale[1].toFixed(3)},${scale[2].toFixed(3)}:${wantDetail}`;
  }
}

// --------------------------------------------------------------------
// Client-side scene diagnostic (temporary).
//
// A rendering fault -- "my avatar is gone", "there is a giant X here" --
// cannot be read off the bridge log, which only ever sees what was *sent*,
// and the browser console isn't reachable from a session working on the
// server. This ships a compact snapshot of what the browser actually built
// back over the same websocket, so it lands in /tmp/bridge.log right next to
// the object traffic that produced it.
// --------------------------------------------------------------------
// Everything worn by one avatar, straight from objectState, with what the
// viewer did with each piece: whether it is a mesh asset, whether that asset
// turned out to be rigged and got bound to this avatar's skeleton, and how
// big the thing actually came out. `size` is the geometry's own extent in
// metres (a mesh bakes its scale into the geometry, so a too-big attachment
// shows up here and nowhere else); for a skinned piece it is the extent of
// the bind-pose geometry, which is what the skeleton then drives.
const _diagBox = new THREE.Box3();
const _diagSize = new THREE.Vector3();
function geoSize(g) {
  if (!g || !g.attributes || !g.attributes.position || !g.attributes.position.count) return null;
  _diagBox.setFromBufferAttribute(g.attributes.position);
  return _diagBox.getSize(_diagSize).toArray().map(n => +n.toFixed(2));
}
function wornReport(avatarLocalId) {
  const out = [];
  for (const [lid, st] of objectState) {
    if (st.isAvatar || st.parentId !== avatarLocalId) continue;
    const m = objectMeshes.get(lid);
    const rig = m && m.userData._riggedMesh;
    out.push({
      lid,
      ap: st.attachPoint || 0,
      mesh: m ? (m.userData._meshId ? m.userData._meshId.slice(0, 8) : null) : null,
      // Did the asset carry a skin block, and did we bind it to this avatar?
      skin: m && m.userData._meshId ? !!(meshAssetCache.get(m.userData._meshId) || {}).skin : null,
      rigged: !!rig,
      hud: m ? !!m.userData._hud : null,
      scale: m && m.userData._scale ? m.userData._scale.map(n => +n.toFixed(2)) : null,
      size: m ? geoSize(rig ? rig.geometry : m.geometry) : null,
      ws: m ? meshWorldScale(m) : null,
      // How far down the tree it hung: scene means it never reached the body.
      par: m ? (!m.parent ? 'none' : m.parent === scene ? 'scene' : (m.parent.type || 'obj')) : 'no-mesh',
    });
  }
  return out;
}

const _diagVec = new THREE.Vector3();
function meshWorldScale(m) {
  m.updateWorldMatrix(true, false);
  return m.getWorldScale(_diagVec).toArray().map(n => +n.toFixed(2));
}
function sendSceneDiag() {
  if (!loggedIn) return;
  const round1 = (v) => v.toArray().map(n => +n.toFixed(1));
  const avatars = [];
  for (const [lid, st] of objectState) {
    if (!st.isAvatar) continue;
    const m = objectMeshes.get(lid);
    avatars.push({
      lid, name: `${st.firstName || ''} ${st.lastName || ''}`.trim() || null,
      mesh: !!m, vis: m ? m.visible : null, rdy: m ? !!m.userData.ready : null,
      kids: m ? m.children.length : 0,
      // Attachments hang off the avatar group; a giant one is the usual
      // culprit behind "there's a huge hair wrapped around everything".
      err: m ? (m.userData.bodyError || null) : null,
      children: m ? m.children.map(c => ({
        t: c.type, ws: meshWorldScale(c), geo: c.geometry ? c.geometry.type : null,
        n: c.geometry && c.geometry.attributes.position ? c.geometry.attributes.position.count : 0,
        // Size in metres, not scale: a mesh asset bakes its scale into the
        // geometry, so a giant attachment shows up here and nowhere else.
        size: c.geometry ? (c.geometry.computeBoundingBox(), c.geometry.boundingBox
              ? c.geometry.boundingBox.getSize(new THREE.Vector3()).toArray().map(n => +n.toFixed(2)) : null) : null,
      })) : null,
      wscale: m ? meshWorldScale(m) : null,
      parent: m && m.parent ? (m.parent === scene ? 'scene' : `mesh#${m.parent.id}`) : null,
      pos: m ? round1(m.position) : null,
      isGroup: m ? !!m.isGroup : null,
      // `kids` above only counts *direct* children, and a worn object is
      // parented onto a bone pivot several levels down, so it can never show
      // up there. Enumerate what this avatar wears from objectState instead,
      // which is the only view that says whether an attachment arrived at
      // all, and separately whether the viewer managed to skin it.
      worn: wornReport(lid),
    });
  }
  // Whatever is physically biggest -- the thing that would swallow the view.
  let biggest = null;
  for (const [lid, m] of objectMeshes) {
    const ws = meshWorldScale(m);
    const mag = Math.max(ws[0], ws[1], ws[2]);
    if (!biggest || mag > biggest.mag) {
      const st = objectState.get(lid);
      biggest = { lid, mag: +mag.toFixed(1), wscale: ws, isAvatar: !!st?.isAvatar,
                  shape: st?.shape || null, pos: round1(m.position) };
    }
  }
  send({ type: 'diag', text: JSON.stringify({
    build: APP_BUILD,
    self: { pos: round1(selfAvatarMesh.position), wscale: meshWorldScale(selfAvatarMesh),
            vis: selfAvatarMesh.visible, rdy: !!selfAvatarMesh.userData.ready,
            err: selfAvatarMesh.userData.bodyError || null,
            kids: selfAvatarMesh.children.length, inScene: selfAvatarMesh.parent === scene },
    cam: round1(camera.position), camDist: +camDistance.toFixed(1), mode: cameraMode,
    objs: objectMeshes.size, avatars, biggest,
  }) });
}

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);

  if (loggedIn) {
    // Flexible prims wind animation
    const elapsedTime = clock.getElapsedTime();
    for (const [, mesh] of objectMeshes) {
      if (mesh.userData._flexible && mesh.visible) {
        const flex = mesh.userData._flexible;
        const sway = Math.sin(elapsedTime * (1.8 + (flex.wind || 0.4))) * 0.04 * (flex.tension || 1.0);
        mesh.rotation.z += sway * dt;
      }
    }

    if (keyState.a) yawEuler += TURN_RATE * dt;
    if (keyState.d) yawEuler -= TURN_RATE * dt;
    if (camPad.yaw) yawEuler += camPad.yaw * CAM_PAD_RATE * dt;
    if (camPad.pitch) {
      pitchEuler += camPad.pitch * CAM_PAD_RATE * dt;
      pitchEuler = Math.max(-1.4, Math.min(1.4, pitchEuler));   // same clamp as mouse-look
    }
    // Keep yaw wrapped to (-PI, PI]. It's sent to the bridge as the z
    // component of a compressed quaternion (see bridge.py send_agent_update),
    // which reconstructs w = sqrt(1-x^2-y^2-z^2) — always non-negative. If
    // yaw (accumulated from mouse-look + turning, unbounded otherwise) ever
    // drifts past +-PI, cos(yaw/2) goes negative and the sim reconstructs
    // the wrong rotation, silently desyncing server-side movement direction
    // from what's shown locally.
    yawEuler = ((yawEuler + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

    const forward = flying
      ? new THREE.Vector3(0, 0, -1).applyEuler(new THREE.Euler(pitchEuler, yawEuler, 0, 'YXZ'))
      : new THREE.Vector3(0, 0, -1).applyEuler(new THREE.Euler(0, yawEuler, 0));
    const move = new THREE.Vector3();
    // both mouse buttons held together always means forward (matches SL's
    // own both-buttons-down convention), so it overrides a lone right-button
    // backward rather than the two canceling out.
    const mouseForward = mouseState.left && mouseState.right;
    const mouseBackward = mouseState.right && !mouseState.left;
    if (keyState.w || mouseForward) move.add(forward);
    if (keyState.s || mouseBackward) move.sub(forward);
    isMoving = move.lengthSq() > 0;
    if (isMoving) {
      if (!moveHoldStart) moveHoldStart = performance.now();
    } else {
      moveHoldStart = 0;
    }
    // Shift runs immediately; holding a direction for RUN_HOLD_MS still ramps
    // into a run on its own. Shift already means "descend" while flying, so it
    // only means "run" with both feet on the ground.
    const shiftRun = keyState.shift && !flying;
    const running = isMoving && (shiftRun || (moveHoldStart && (performance.now() - moveHoldStart) > RUN_HOLD_MS));
    if (isMoving) {
      move.normalize().multiplyScalar(MOVE_SPEED * (running ? RUN_MULTIPLIER : 1) * dt);
      walkPhase += dt * (flying ? 4 : (running ? 12 : 8));
    }
    playerPos.add(move);

    const groundY = terrainHeightAt(playerPos.x, -playerPos.z);
    if (flying && keyState.pgdn) {
      if (playerPos.y <= groundY + NEAR_FLOOR_EPS) {
        setFlying(false);
      } else {
        playerPos.y -= MOVE_SPEED * dt;
      }
    }
    if (flying) {
      verticalVel = 0;
      if (keyState.space) playerPos.y += MOVE_SPEED * dt;
      if (keyState.shift) playerPos.y -= MOVE_SPEED * dt;
    } else {
      // Grounded: simple gravity arc so Space can jump instead of just
      // snapping straight to terrain height every frame. jumpRequested is a
      // one-shot flag set by the Space keydown handler and consumed here.
      if (jumpRequested && playerPos.y <= groundY + NEAR_FLOOR_EPS) {
        verticalVel = JUMP_SPEED;
      }
      jumpRequested = false;
      verticalVel -= GRAVITY * dt;
      playerPos.y += verticalVel * dt;
      if (playerPos.y <= groundY) {
        playerPos.y = groundY;
        verticalVel = 0;
      }
    }

    selfAvatarMesh.position.copy(playerPos);
    selfAvatarMesh.rotation.y = yawEuler;
    selfNameSprite.position.set(playerPos.x, playerPos.y + EYE_HEIGHT + 0.55, playerPos.z);
    if (selfAvatarMesh.userData.ready) {
      const mode = flying ? 'fly' : (isMoving ? 'walk' : 'idle');
      poseAvatar(selfAvatarMesh.userData.bones, walkPhase, mode);
    }

    // Camera goes first so the frustum test right after it, used below to
    // skip posing off-screen avatars, reflects *this* frame's camera pose
    // rather than lagging a frame behind.
    const lookTarget = playerPos.clone();
    lookTarget.y += EYE_HEIGHT;
    if (cameraMode === 'front') {
      // Camera in front of the avatar looking back at their face -- fixed to
      // avatar yaw only (no mouse pitch), matching Front.xml's non-orbiting preset.
      const faceOffset = new THREE.Vector3(0, 0, -1).applyEuler(new THREE.Euler(0, yawEuler, 0)).multiplyScalar(FRONT_DISTANCE);
      camera.position.copy(lookTarget).add(faceOffset);
    } else {
      const camOffset = new THREE.Vector3(0, 0, camDistance).applyEuler(new THREE.Euler(pitchEuler, yawEuler, 0, 'YXZ'));
      camera.position.copy(lookTarget).add(camOffset);
    }
    camera.position.y = Math.max(camera.position.y, worldFloorY + 0.4);
    camera.lookAt(lookTarget);
    camera.updateMatrixWorld();
    _cullMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _cullFrustum.setFromProjectionMatrix(_cullMatrix);

    // Other avatars: no server-side velocity is sent over this bridge, so
    // movement (for picking walk vs. idle pose) is inferred from how far
    // they've moved since the last frame. Draw distance hides them outright;
    // within range, posing (the real per-frame cost here, not the geometry
    // itself) is skipped for anyone off-screen, and throttled to a lower
    // refresh rate -- the LOD lever -- once they're far enough that a choppier
    // walk cycle won't be noticed.
    frameCount++;
    for (const [lid, mesh] of objectMeshes) {
      const st = objectState.get(lid);
      if (!st?.isAvatar || !mesh.userData.ready) continue;
      const ns = avatarNameSprites.get(lid);
      const dist = mesh.position.distanceTo(playerPos);
      const visible = dist <= DRAW_DISTANCE;
      mesh.visible = visible;
      if (ns) ns.sprite.visible = visible;
      if (!visible) continue;
      const isFar = dist > LOD_DISTANCE;
      if (isFar && frameCount % LOD_SKIP_FRAMES !== 0) continue;
      _cullSphere.center.copy(mesh.position);
      _cullSphere.center.y += EYE_HEIGHT * 0.5;
      _cullSphere.radius = AVATAR_CULL_RADIUS;
      if (!_cullFrustum.intersectsSphere(_cullSphere)) continue;
      const ud = mesh.userData;
      const moved = ud._lastPos ? mesh.position.distanceTo(ud._lastPos) : 0;
      ud._lastPos = (ud._lastPos || new THREE.Vector3()).copy(mesh.position);
      const otherMoving = moved > 0.005;
      ud._walkPhase = (ud._walkPhase || 0) + (otherMoving ? dt * 8 : 0);
      poseAvatar(ud.bones, ud._walkPhase, otherMoving ? 'walk' : 'idle');
      if (ns) ns.sprite.position.set(mesh.position.x, mesh.position.y + EYE_HEIGHT + 0.55, mesh.position.z);
    }

    cullTimer += dt;
    if (cullTimer > CULL_INTERVAL) {
      cullTimer = 0;
      updatePrimCulling();
    }

    pickObject();
    for (const ps of particleSystems.values()) ps.update(dt);

    sendTimer += dt;
    if (sendTimer > 0.1) {
      sendTimer = 0;
      updateHudStats();
      let keys = 0;
      if (keyState.w || mouseForward) keys |= CTRL_AT_POS;
      if (keyState.s || mouseBackward) keys |= CTRL_AT_NEG;
      if (running) keys |= CTRL_FAST_AT;
      // AGENT_CONTROL_UP_POS serves double duty in the real protocol: ascend
      // while flying, jump/pre-jump while grounded -- so it's sent for
      // Space regardless of flying, not just while airborne.
      if (keyState.space) keys |= CTRL_UP_POS;
      if (flying) {
        keys |= CTRL_FLY;
        if (keyState.shift || keyState.pgdn) keys |= CTRL_UP_NEG;
      }
      send({ type: 'move', keys, yaw: yawEuler, cameraPos: [camera.position.x, -camera.position.z, camera.position.y] });
    }
  } else {
    for (const ps of particleSystems.values()) ps.update(dt);
  }

  renderer.render(scene, camera);
}
animate();

function makeSLBoxGeometry(sx, sy, sz) {
  const geo = new THREE.BufferGeometry();
  const px = sx/2, py = sy/2, pz = sz/2;
  const nx = -px, ny = -py, nz = -pz;
  const pos = [], norm = [], uv = [], indices = [];
  // tl/tr/bl/br are the corners as the face is seen from *outside* the prim,
  // in SL's own frame; u runs 0 -> 1 left to right, v 0 -> 1 bottom to top,
  // with the picture's bottom row at v=0 (see loadTexture). Winding is
  // derived from the corners and the outward normal rather than hardcoded:
  // four of the six faces previously wound their triangles inward, hidden
  // only because these materials use DoubleSide.
  function addFace(tl, tr, bl, br, normal) {
    const start = pos.length / 3;
    const vts = [tl, tr, bl, br];
    const uvs = [[0,1], [1,1], [0,0], [1,0]];
    for (let i = 0; i < 4; i++) {
      const v = vts[i];
      pos.push(v[0], v[2], -v[1]);
      norm.push(normal[0], normal[2], -normal[1]);
      uv.push(uvs[i][0], uvs[i][1]);
    }
    // (bl - tl) x (tr - tl) points along the outward normal when tl, bl, tr
    // run counter-clockwise as seen from outside; flip the triangle order
    // when it doesn't, so this holds regardless of how a face is authored.
    const e1 = [bl[0]-tl[0], bl[1]-tl[1], bl[2]-tl[2]];
    const e2 = [tr[0]-tl[0], tr[1]-tl[1], tr[2]-tl[2]];
    const c = [e1[1]*e2[2]-e1[2]*e2[1], e1[2]*e2[0]-e1[0]*e2[2], e1[0]*e2[1]-e1[1]*e2[0]];
    const ccw = c[0]*normal[0] + c[1]*normal[1] + c[2]*normal[2] > 0;
    if (ccw) indices.push(start, start+2, start+1, start+1, start+2, start+3);
    else     indices.push(start, start+1, start+2, start+1, start+3, start+2);
  }
  // Face order and per-face UVs are SL's (indra/llmath/llvolume.cpp).
  // LLProfile::generate() emits addCap(LL_FACE_PATH_BEGIN) -- the top --
  // then the four outer sides, then addCap(LL_FACE_PATH_END) for the bottom,
  // so the caps are TE faces 0 and 5 with the sides between them. The sides
  // come off genNGon(square, offset -0.375), whose corners land at -135, -45,
  // +45 and +135 degrees: the profile runs (-X,-Y) -> (+X,-Y) -> (+X,+Y) ->
  // (-X,+Y) and back, and LLVolumeFace::createSide() takes u from the profile
  // (u=0 at each side's first corner, its left edge seen from outside) and v
  // from the path (v=0 at the bottom). createCap() maps the top cap as
  // u = x+0.5, v = y+0.5, and the bottom cap as u = x+0.5, v = 0.5-y
  // ("Mirror for underside").
  addFace([nx, py, pz], [px, py, pz], [nx, ny, pz], [px, ny, pz], [0, 0, 1]);   // 0: top  (+Z)
  addFace([nx, ny, pz], [px, ny, pz], [nx, ny, nz], [px, ny, nz], [0, -1, 0]);  // 1: side (-Y)
  addFace([px, ny, pz], [px, py, pz], [px, ny, nz], [px, py, nz], [1, 0, 0]);   // 2: side (+X)
  addFace([px, py, pz], [nx, py, pz], [px, py, nz], [nx, py, nz], [0, 1, 0]);   // 3: side (+Y)
  addFace([nx, py, pz], [nx, ny, pz], [nx, py, nz], [nx, ny, nz], [-1, 0, 0]);  // 4: side (-X)
  addFace([nx, ny, nz], [px, ny, nz], [nx, py, nz], [px, py, nz], [0, 0, -1]);  // 5: bottom (-Z)
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(indices);
  for(let i=0; i<6; i++) geo.addGroup(i*6, 6, i);
  return geo;
}
