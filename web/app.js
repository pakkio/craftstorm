import * as THREE from './vendor/three.module.js';

// Bump this string on every real edit -- lets us confirm from the console
// whether a loaded page is actually running the latest app.js or a stale
// cached/in-memory copy from before a fix.
console.log('[craftstorm] app.js build: real-avatar-mesh-orient-fix-2');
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
// lighter fog so distant prims/avatars stay visible (was too dense after upgrade)
scene.fog = new THREE.FogExp2(0x9fc7e8, 0.0035);

const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 2000);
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
  if (window.debugCube) window.debugCube.position.y = worldFloorY + 2.5;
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
const terrainMaterial = new THREE.MeshStandardMaterial({ map: makeGroundTexture(), roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide });

function buildTerrainPatchGeometry(pi, pj, size, heights) {
  // (size-1) quads stretched to span exactly `size` meters so neighboring
  // patches meet edge-to-edge with no seam gap.
  const step = size / (size - 1);
  const positions = new Float32Array(size * size * 3);
  for (let iy = 0; iy < size; iy++) {
    for (let ix = 0; ix < size; ix++) {
      const n = iy * size + ix;
      const simX = pi * size + ix * step;
      const simY = pj * size + iy * step;
      positions[n * 3 + 0] = simX;
      positions[n * 3 + 1] = heights[n];
      positions[n * 3 + 2] = -simY;
    }
  }
  const indices = [];
  for (let iy = 0; iy < size - 1; iy++) {
    for (let ix = 0; ix < size - 1; ix++) {
      const a = iy * size + ix;
      const b = iy * size + ix + 1;
      const c = (iy + 1) * size + ix;
      const d = (iy + 1) * size + ix + 1;
      indices.push(a, b, c, b, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

// Each patch computes geo.computeVertexNormals() from only its own
// triangles, so a vertex shared with a neighboring patch's edge gets two
// independently-computed normals -- close, but rarely identical -- and the
// difference reads as a faint (or, at grazing sun angles, not-so-faint)
// lighting-discontinuity line running along every patch seam. Since both
// patches already carry the exact same edge vertex *positions* (see
// buildTerrainPatchGeometry's comment on step sizing), the shared vertices
// can be identified by grid row/column and their normals averaged and
// written back into both geometries so the seam disappears.
function stitchTerrainNormals(pi, pj, size) {
  const mine = terrainMeshes.get(`${pi},${pj}`);
  if (!mine) return;
  const myNorm = mine.geometry.attributes.normal;

  function blend(otherKey, mineIndexAt, otherIndexAt) {
    const other = terrainMeshes.get(otherKey);
    if (!other || other.geometry.userData.size !== size) return;
    const otherNorm = other.geometry.attributes.normal;
    for (let k = 0; k < size; k++) {
      const a = mineIndexAt(k), b = otherIndexAt(k);
      const ax = myNorm.getX(a), ay = myNorm.getY(a), az = myNorm.getZ(a);
      const bx = otherNorm.getX(b), by = otherNorm.getY(b), bz = otherNorm.getZ(b);
      let nx = ax + bx, ny = ay + by, nz = az + bz;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      myNorm.setXYZ(a, nx, ny, nz);
      otherNorm.setXYZ(b, nx, ny, nz);
    }
    otherNorm.needsUpdate = true;
  }

  blend(`${pi + 1},${pj}`, (k) => k * size + (size - 1), (k) => k * size + 0);           // east edge
  blend(`${pi - 1},${pj}`, (k) => k * size + 0, (k) => k * size + (size - 1));           // west edge
  blend(`${pi},${pj + 1}`, (k) => (size - 1) * size + k, (k) => 0 * size + k);           // north edge
  blend(`${pi},${pj - 1}`, (k) => 0 * size + k, (k) => (size - 1) * size + k);           // south edge
  myNorm.needsUpdate = true;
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
  stitchTerrainNormals(msg.pi, msg.pj, msg.size);
}

function sampleHeightsBilinear(heights, size, fx, fy) {
  const x0 = Math.max(0, Math.min(size - 1, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(size - 1, Math.floor(fy)));
  const x1 = Math.min(size - 1, x0 + 1);
  const y1 = Math.min(size - 1, y0 + 1);
  const tx = fx - x0, ty = fy - y0;
  const h00 = heights[y0 * size + x0], h10 = heights[y0 * size + x1];
  const h01 = heights[y1 * size + x0], h11 = heights[y1 * size + x1];
  const h0 = h00 + (h10 - h00) * tx;
  const h1 = h01 + (h11 - h01) * tx;
  return h0 + (h1 - h0) * ty;
}

// simX/simY are region-local sim coordinates (see simToThree). Falls back
// to the flat-placeholder guess wherever real terrain hasn't loaded yet.
function terrainHeightAt(simX, simY) {
  if (terrainPatches.size === 0) return worldFloorY;
  const pi = Math.floor(simX / terrainPatchSize);
  const pj = Math.floor(simY / terrainPatchSize);
  const patch = terrainPatches.get(`${pi},${pj}`);
  if (!patch) return worldFloorY;
  const localX = simX - pi * terrainPatchSize;
  const localY = simY - pj * terrainPatchSize;
  const fx = (localX / terrainPatchSize) * (patch.size - 1);
  const fy = (localY / terrainPatchSize) * (patch.size - 1);
  return sampleHeightsBilinear(patch.heights, patch.size, fx, fy);
}

// debug test island & prims to verify renderer even without bridge objects
(() => {
  const testCube = new THREE.Mesh(new THREE.BoxGeometry(2,2,2), new THREE.MeshStandardMaterial({ color: 0xff4444 }));
  testCube.position.set(5, worldFloorY+2, -5);
  testCube.castShadow = true; testCube.receiveShadow = true;
  testCube.name = 'debugCube';
  scene.add(testCube);
  window.debugCube = testCube;
})();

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
function loadTexture(textureId, onReady) {
  if (!textureId || textureId === '00000000-0000-0000-0000-000000000000') return null;
  let tex = textureCache.get(textureId);
  if (!tex) {
    tex = new THREE.Texture();
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    tex.userData = { ready: false, waiters: [] };
    textureCache.set(textureId, tex);
    fetchTextureImage(textureId, tex);
  }
  if (onReady) {
    if (tex.userData.ready) onReady(tex);
    else tex.userData.waiters.push(onReady);
  }
  return tex;
}

function fetchTextureImage(textureId, tex, attempt = 0) {
  const img = new Image();
  img.onload = () => {
    tex.image = img;
    tex.needsUpdate = true;
    tex.userData.ready = true;
    for (const cb of tex.userData.waiters) cb(tex);
    tex.userData.waiters.length = 0;
  };
  img.onerror = () => {
    if (attempt >= 10) return;
    const delay = Math.min(500 * 1.6 ** attempt, 8000);
    setTimeout(() => fetchTextureImage(textureId, tex, attempt + 1), delay);
  };
  img.src = `/texture/${textureId}`;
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
const avatarPartCache = new Map(); // 'head'|'upper_body'|'lower_body' -> Promise<THREE.BufferGeometry>
function loadAvatarPartGeometry(part) {
  let p = avatarPartCache.get(part);
  if (p) return p;
  p = fetch(`/avatar_data/${part}.json`)
    .then((r) => r.json())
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
  if (!skeletonDataPromise) skeletonDataPromise = fetch('/avatar_data/skeleton.json').then((r) => r.json());
  return skeletonDataPromise;
}

function buildBoneHierarchy(skeletonData) {
  const byName = new Map();
  for (const name of skeletonData.order) {
    const bone = new THREE.Bone();
    bone.name = name;
    const [x, y, z] = skeletonData.joints[name].pos;
    bone.position.set(x, y, z);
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

function makeAvatarMesh(skinColor, sex = 'U') {
  const group = new THREE.Group();
  sex = (sex || 'U').toUpperCase();
  if (!['M','F','U'].includes(sex)) sex = 'U';

  const skin = new THREE.Color(skinColor);
  const { map: skinMap, roughnessMap: skinRough } = getSkinDetailTextures();
  const skinParams = {
    color: skin, map: skinMap, roughnessMap: skinRough,
    roughness: 0.6, metalness: 0.0,
    // render both sides defensively regardless of the real mesh's winding
    side: THREE.DoubleSide,
  };
  const headMat = new THREE.MeshStandardMaterial(skinParams);
  const upperMat = new THREE.MeshStandardMaterial(skinParams);
  const lowerMat = new THREE.MeshStandardMaterial(skinParams);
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

  Promise.all([
    loadSkeletonData(),
    loadAvatarPartGeometry('head'),
    loadAvatarPartGeometry('upper_body'),
    loadAvatarPartGeometry('lower_body'),
  ]).then(([skelData, headGeo, upperGeo, lowerGeo]) => {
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

    // Hair/eyes hang off the real mSkull/mEyeLeft/mEyeRight joints now
    // (present in avatar_skeleton.xml) instead of hand-tuned absolute
    // offsets -- local offsets below were reverse-derived from the old
    // absolute placements to keep the same look.
    const hairGeo = new THREE.SphereGeometry(0.105, 20, 14, 0, Math.PI*2, 0, Math.PI*0.6);
    const hair = new THREE.Mesh(hairGeo, hairMat);
    hair.position.set(0.005, 0.028, 0);
    hair.castShadow = true;
    byName.get('mSkull').add(hair);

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
    ud.ready = true;
  }).catch((err) => console.error('[avatar] failed to load real skinned body mesh', err));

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
    // arms swing opposite the same-side leg, elbows bend a bit on the
    // forward swing so the arc doesn't look like a stiff pendulum
    shoulderL.rotation.x = SHOULDER_DOWN_L + swing * 0.5;
    shoulderR.rotation.x = SHOULDER_DOWN_R - swing * 0.5;
    elbowL.rotation.x = 0.15 + Math.max(0, -swing) * 0.35;
    elbowR.rotation.x = -(0.15 + Math.max(0, swing) * 0.35);
    hipL.rotation.x = -swing * 0.55;
    hipR.rotation.x = swing * 0.55;
    kneeL.rotation.x = Math.max(0, swing) * 0.8;
    kneeR.rotation.x = Math.max(0, -swing) * 0.8;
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
  if (tex.head) loadTexture(tex.head, (t) => { headMat.map = t; headMat.needsUpdate = true; });
  if (tex.upper) loadTexture(tex.upper, (t) => { upperMat.map = t; upperMat.needsUpdate = true; });
  if (tex.lower) loadTexture(tex.lower, (t) => { lowerMat.map = t; lowerMat.needsUpdate = true; });
}

const avatarMeshByFullId = new Map();
const avatarTexByFullId = new Map();

// sex selection persisted — chooser in login form
function getSelectedSex() {
  const el = document.getElementById('sex');
  const v = el ? el.value : localStorage.getItem('craftstorm_sex');
  return (v && ['M','F','U'].includes(v)) ? v : 'U';
}
let selectedSex = localStorage.getItem('craftstorm_sex') || 'U';
const sexEl = document.getElementById('sex');
let selfAvatarMesh = makeAvatarMesh(0x4a90d9, selectedSex);
scene.add(selfAvatarMesh);
window.selfAvatarMesh = selfAvatarMesh; // expose for console
window.scene = scene;
window.camera = camera;
if (sexEl) {
  sexEl.value = selectedSex;
  sexEl.addEventListener('change', () => {
    selectedSex = sexEl.value;
    localStorage.setItem('craftstorm_sex', selectedSex);
    const pos = selfAvatarMesh.position.clone();
    const rot = selfAvatarMesh.rotation.clone();
    scene.remove(selfAvatarMesh);
    // body-part geometries are shared across all avatar instances (see
    // loadAvatarPartGeometry) -- only dispose per-instance geometry/materials
    selfAvatarMesh.traverse(n=>{ if(n.geometry && !n.geometry.userData.shared) n.geometry.dispose(); if(n.material){ if(Array.isArray(n.material)) n.material.forEach(m=>m.dispose()); else n.material.dispose(); }});
    selfAvatarMesh = makeAvatarMesh(0x4a90d9, selectedSex);
    selfAvatarMesh.position.copy(pos);
    selfAvatarMesh.rotation.y = rot.y;
    scene.add(selfAvatarMesh);
    window.selfAvatarMesh = selfAvatarMesh;
    // re-apply baked textures if we had them (self avatar)
    const cached = avatarTexByFullId.get('self');
    if (cached) applyBakedTextures(selfAvatarMesh, cached);
  });
}

// --------------------------------------------------------------------
// Object / prim rendering — box/sphere/cylinder + per-face textures + particles
// --------------------------------------------------------------------
const objectMeshes = new Map(); // localId -> THREE.Object3D
const objectState = new Map();  // localId -> {fullId, pcode, isAvatar, textureId, textureIds, particle, shape}
const particleSystems = new Map(); // localId -> ParticleSystem
const pendingTextures = new Map();
window.objectMeshes = objectMeshes; window.objectState = objectState; window.particleSystems = particleSystems;

let _objCount = 0, _avatarCount = 0;
function updateHudStats() {
  const el = document.getElementById('hud-stats');
  if (el) el.textContent = `Objs: ${_objCount} | Avatars: ${_avatarCount} | Particles: ${particleSystems.size} | Sex: ${selectedSex}`;
}

function makePrimMaterial(faceTextureId, defaultTextureId) {
  const tid = faceTextureId || defaultTextureId;
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0.02, side: THREE.DoubleSide });
  if (tid) {
    const t = loadTexture(tid);
    if (t) { mat.map = t; mat.needsUpdate = true; mat.transparent = true; mat.alphaTest = 0.05; }
  } else {
    mat.color.set(0xcccccc);
  }
  return mat;
}

function makePrimGeometry(shape, scale) {
  const sx = Math.max(scale[0], 0.05), sy = Math.max(scale[2], 0.05), sz = Math.max(scale[1], 0.05);
  // shape hint from bridge: 0=box,1=cylinder,2=prism,3=sphere,4=torus etc simplified
  switch (shape) {
    case 'cylinder': {
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 16);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'sphere': {
      const geo = new THREE.SphereGeometry(0.5, 16, 12);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'prism': {
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 3);
      geo.scale(sx, sy, sz);
      return geo;
    }
    default: {
      return new THREE.BoxGeometry(sx, sy, sz);
    }
  }
}

function upsertObject(msg) {
  if (msg.isSelf) {
    if (!flying) {
      // sim pos.z is the agent's terrain-following height; use it to keep the
      // flat placeholder island roughly under the avatar until real terrain
      // patches arrive (applyTerrainPatch removes the placeholder once they do).
      worldFloorY = simToThree(msg.pos).y - 0.8;
      repositionGroundWater();
    }
    return;
  }
  const isAvatar = !!msg.isAvatar;
  let mesh = objectMeshes.get(msg.localId);
  if (!mesh) {
    if (isAvatar) {
      // other avatars: use androgynous by default (baked textures will differentiate M/F)
      mesh = makeAvatarMesh(0xe0a878, 'U');
      avatarMeshByFullId.set(msg.fullId, mesh);
      const cachedTex = avatarTexByFullId.get(msg.fullId);
      if (cachedTex) applyBakedTextures(mesh, cachedTex);
    } else {
      const shape = msg.shape || 'box';
      const scale = msg.scale || [1,1,1];
      const geom = makePrimGeometry(shape, scale);
      // handle per-face textures: create 6 materials for box
      const texIds = msg.textureIds && msg.textureIds.length ? msg.textureIds : (msg.textureId ? [msg.textureId] : []);
      let materials;
      if (shape === 'box' && texIds.length > 1) {
        materials = [0,1,2,3,4,5].map(i => makePrimMaterial(texIds[i] || texIds[0], null));
      } else {
        const mat = makePrimMaterial(texIds[0] || msg.textureId, null);
        materials = mat;
      }
      mesh = new THREE.Mesh(geom, materials);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
    }
    objectMeshes.set(msg.localId, mesh);
  } else if (!isAvatar && msg.scale) {
    // update scale via geometry recreate if shape changed or scale large delta
    const shape = msg.shape || 'box';
    const prevScale = mesh.userData._scaleKey;
    const newKey = `${shape}:${msg.scale[0].toFixed(3)},${msg.scale[1].toFixed(3)},${msg.scale[2].toFixed(3)}`;
    if (prevScale !== newKey) {
      const geom = makePrimGeometry(shape, msg.scale);
      mesh.geometry.dispose();
      mesh.geometry = geom;
      mesh.userData._scaleKey = newKey;
    }
    // update textures if changed
    if (msg.textureIds || msg.textureId) {
      const texIds = msg.textureIds && msg.textureIds.length ? msg.textureIds : (msg.textureId ? [msg.textureId] : []);
      if (Array.isArray(mesh.material)) {
        mesh.material.forEach((m, i) => {
          const tid = texIds[i] || texIds[0];
          if (tid) {
            const t = loadTexture(tid);
            if (t) { m.map = t; m.needsUpdate = true; m.transparent = true; }
          }
        });
      } else if (texIds[0]) {
        const t = loadTexture(texIds[0]);
        if (t) { mesh.material.map = t; mesh.material.transparent = true; mesh.material.needsUpdate = true; }
      }
    }
  }

  // Parenting for linked sets / seated avatars
  const desiredParent = msg.parentId ? (objectMeshes.get(msg.parentId) || scene) : scene;
  if (mesh.parent !== desiredParent) desiredParent.add(mesh);

  const pos = simToThree(msg.pos);
  if (isAvatar) {
    // ObjectUpdate/Compressed position for avatars is reported near pelvis
    // height (see llvoavatar.cpp: root_pos.z -= 0.5*bodySize - pelvisToFoot
    // before the real viewer places the avatar), but our body mesh's local
    // origin is at the feet. Without this correction every other avatar's
    // feet/legs/torso sink underground, leaving only the head visible above
    // the terrain. Matches the offset already assumed for the self avatar's
    // ground placement above (worldFloorY = ... - 0.8).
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
    // keep existing system briefly if removed? remove after 2s
    // Do not immediately kill — particles fade out
  }

  const prev = objectState.get(msg.localId);
  objectState.set(msg.localId, { fullId: msg.fullId, pcode: msg.pcode, isAvatar, textureId: msg.textureId, textureIds: msg.textureIds, shape: msg.shape, particle: msg.particle });
  // update hud counts
  _objCount = [...objectState.values()].filter(v=>!v.isAvatar).length;
  _avatarCount = [...objectState.values()].filter(v=>v.isAvatar).length;
  updateHudStats();
  // debug first object
  if (objectState.size <= 3) console.log('[obj] upsert', msg.localId, msg);
}

function applyAvatarTextures(msg) {
  avatarTexByFullId.set(msg.avatarId, msg);
  const mesh = msg.isSelf ? selfAvatarMesh : avatarMeshByFullId.get(msg.avatarId);
  if (mesh) applyBakedTextures(mesh, msg);
}

function killObject(localId) {
  const mesh = objectMeshes.get(localId);
  if (mesh) {
    if (mesh.parent) mesh.parent.remove(mesh);
    // avatar body-part geometries are shared across instances -- never free them here
    mesh.traverse((n) => { if (n.geometry && !n.geometry.userData.shared) n.geometry.dispose(); if (n.material) { if (Array.isArray(n.material)) n.material.forEach(m=>m.dispose()); else n.material.dispose(); } });
    objectMeshes.delete(localId);
  }
  const st = objectState.get(localId);
  if (st?.fullId) avatarMeshByFullId.delete(st.fullId);
  objectState.delete(localId);
  const ps = particleSystems.get(localId);
  if (ps) { scene.remove(ps.points); particleSystems.delete(localId); }
  _objCount = [...objectState.values()].filter(v=>!v.isAvatar).length;
  _avatarCount = [...objectState.values()].filter(v=>v.isAvatar).length;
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
    const url = `${scheme}//${location.host}/`;
    ws = new WebSocket(url);
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(e);
    ws.onmessage = (ev) => handleBridgeMessage(JSON.parse(ev.data));
    ws.onclose = () => { loggedIn = false; };
  });
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function handleBridgeMessage(msg) {
  switch (msg.type) {
    case 'login_ok':
      loggedIn = true;
      onLoggedIn(msg);
      break;
    case 'error':
      setLoginStatus(msg.message || 'login failed');
      break;
    case 'self_pos': {
      const p = simToThree(msg.pos);
      playerPos.copy(p);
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
      repositionGroundWater();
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
    case 'kill':
      console.log('[bridge kill]', msg);
      killObject(msg.localId);
      break;
    case 'terrain_patch':
      applyTerrainPatch(msg);
      break;
    case 'chat':
      addChatLine(msg.from, msg.message);
      break;
  }
}

// --------------------------------------------------------------------
// Login form
// --------------------------------------------------------------------
const loginDiv = document.getElementById('login');
const loginForm = document.getElementById('login-form');
const loginStatus = document.getElementById('login-status');
function setLoginStatus(text) { loginStatus.textContent = text; }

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
  send({
    type: 'login',
    loginUri: document.getElementById('login-uri').value.trim(),
    first: document.getElementById('first').value.trim(),
    last: document.getElementById('last').value.trim(),
    passwd: document.getElementById('passwd').value,
  });
});

function onLoggedIn(msg) {
  loginDiv.style.display = 'none';
  document.getElementById('hud').style.display = 'block';
  document.getElementById('chatlog').style.display = 'block';
  document.getElementById('chatbar').style.display = 'flex';
  document.getElementById('toolbar').style.display = 'flex';
  document.getElementById('crosshair').style.display = 'block';
  addChatLine('System', `Logged in as ${msg.firstName} ${msg.lastName}. Click the 3D view to look around. Double-click or T to touch, G to sit.`);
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

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && chatInput.value.trim()) {
    send({ type: 'chat', message: chatInput.value.trim(), channel: 0 });
    chatInput.value = '';
    chatInput.blur();
  }
});

// --------------------------------------------------------------------
// Mouse look (pointer lock) + WASD/arrows + touch/sit
// --------------------------------------------------------------------
const CTRL_AT_POS = 0x1, CTRL_AT_NEG = 0x2;
const CTRL_UP_POS = 0x10, CTRL_UP_NEG = 0x20, CTRL_FLY = 0x2000;
const TURN_RATE = 2.2;

const keyState = { w: false, a: false, s: false, d: false, space: false, shift: false, pgdn: false };
// Held mouse buttons drive movement while pointer-locked, SL-style: left
// alone walks forward, right alone walks backward, and (matching SL's own
// convention) both held together always means forward, overriding the lone
// right-button backward.
const mouseState = { left: false, right: false };
let flying = false;
let yawEuler = 0, pitchEuler = 0;

function setFlying(on) {
  if (on === flying) return;
  flying = on;
  addChatLine('System', flying ? 'Flying on.' : 'Flying off.');
}

renderer.domElement.addEventListener('click', () => {
  if (loggedIn && document.pointerLockElement !== renderer.domElement) renderer.domElement.requestPointerLock();
});
// double-click to touch pointed object without needing T
renderer.domElement.addEventListener('dblclick', (e) => {
  if (selectedLocalId != null) {
    send({ type: 'touch', localId: selectedLocalId });
    addChatLine('System', `Touched ${selectedLocalId}`);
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
    send({ type: 'touch', localId: selectedLocalId });
    e.preventDefault();
  }
});
renderer.domElement.addEventListener('mousedown', (e) => {
  if (document.pointerLockElement !== renderer.domElement) return;
  if (e.button === 0) { mouseState.left = true; e.preventDefault(); }
  else if (e.button === 2) { mouseState.right = true; e.preventDefault(); }
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 0) mouseState.left = false;
  else if (e.button === 2) mouseState.right = false;
});

document.addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== renderer.domElement) return;
  yawEuler -= e.movementX * 0.0025;
  pitchEuler -= e.movementY * 0.0025;
  pitchEuler = Math.max(-1.4, Math.min(1.4, pitchEuler));
});

window.addEventListener('keydown', (e) => {
  if (document.activeElement === chatInput) return;
  switch (e.code) {
    case 'Enter': chatInput.focus(); e.preventDefault(); break;
    case 'KeyW': case 'ArrowUp': keyState.w = true; e.preventDefault(); break;
    case 'KeyS': case 'ArrowDown': keyState.s = true; e.preventDefault(); break;
    case 'KeyA': case 'ArrowLeft': keyState.a = true; e.preventDefault(); break;
    case 'KeyD': case 'ArrowRight': keyState.d = true; e.preventDefault(); break;
    case 'Space': case 'PageUp': keyState.space = true; if (!flying) setFlying(true); e.preventDefault(); break;
    case 'ShiftLeft': case 'ShiftRight': keyState.shift = true; e.preventDefault(); break;
    case 'PageDown': keyState.pgdn = true; e.preventDefault(); break;
    case 'KeyF': setFlying(!flying); break;
    case 'KeyT': if (selectedLocalId != null) send({ type: 'touch', localId: selectedLocalId }); break;
    case 'KeyG': if (selectedFullId) send({ type: 'sit', fullId: selectedFullId }); break;
    case 'KeyE': if (selectedLocalId != null) send({ type: 'touch', localId: selectedLocalId }); break;
    case 'Escape': send({ type: 'stand' }); document.exitPointerLock(); break;
  }
});
window.addEventListener('keyup', (e) => {
  switch (e.code) {
    case 'KeyW': case 'ArrowUp': keyState.w = false; break;
    case 'KeyS': case 'ArrowDown': keyState.s = false; break;
    case 'KeyA': case 'ArrowLeft': keyState.a = false; break;
    case 'KeyD': case 'ArrowRight': keyState.d = false; break;
    case 'Space': case 'PageUp': keyState.space = false; break;
    case 'ShiftLeft': case 'ShiftRight': keyState.shift = false; break;
    case 'PageDown': keyState.pgdn = false; break;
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
  touchBtn.addEventListener('click', () => { if (selectedLocalId!=null) send({ type:'touch', localId:selectedLocalId}); });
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

// object picking for touch/sit — center of screen + optional mouse position when not locked
const raycaster = new THREE.Raycaster();
let selectedLocalId = null, selectedFullId = null;
const TOUCH_RANGE = 40;
const targetHint = document.getElementById('target-hint');
let mouseUV = new THREE.Vector2(0,0);
let useMousePick = false;
renderer.domElement.addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== renderer.domElement) {
    const rect = renderer.domElement.getBoundingClientRect();
    mouseUV.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    mouseUV.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    useMousePick = true;
  } else {
    useMousePick = false;
  }
});
renderer.domElement.addEventListener('click', (e) => {
  // when not locked, clicking an object directly touches it
  if (document.pointerLockElement !== renderer.domElement && selectedLocalId!=null && loggedIn) {
    // only touch if click was on canvas and not UI
    const rect = renderer.domElement.getBoundingClientRect();
    const x = ((e.clientX - rect.left)/rect.width)*2-1;
    const y = -((e.clientY - rect.top)/rect.height)*2+1;
    // quick ray test at click position
    raycaster.setFromCamera(new THREE.Vector2(x,y), camera);
    raycaster.far = TOUCH_RANGE;
    const meshes = [...objectMeshes.values()];
    const hits = raycaster.intersectObjects(meshes, true);
    if (hits.length && hits[0].distance < TOUCH_RANGE) {
      send({ type: 'touch', localId: selectedLocalId });
    }
  }
});

function pickObject() {
  const uv = useMousePick && document.pointerLockElement !== renderer.domElement ? mouseUV : new THREE.Vector2(0,0);
  raycaster.setFromCamera(uv, camera);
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
          const dist = hit[0].distance.toFixed(1);
          const name = st?.isAvatar ? 'Avatar' : 'Object';
          targetHint.textContent = `${name} ${dist}m — Click/DblClick/E/T touch · G sit`;
          targetHint.style.display = 'block';
          if (touchBtn) touchBtn.disabled = false;
          if (sitBtn) sitBtn.disabled = false;
          return;
        }
      }
    }
  }
  selectedLocalId = null;
  selectedFullId = null;
  targetHint.style.display = 'none';
  if (touchBtn) touchBtn.disabled = true;
  if (sitBtn) sitBtn.disabled = true;
}

// --------------------------------------------------------------------
// Movement + third-person camera + render loop + animations
// --------------------------------------------------------------------
const MOVE_SPEED = 4.0;
const EYE_HEIGHT = 1.62;
const CAM_DISTANCE = 4.8;
const NEAR_FLOOR_EPS = 0.05;
const clock = new THREE.Clock();
let sendTimer = 0;
let walkPhase = 0;
let isMoving = false;

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);

  if (loggedIn) {
    if (keyState.a) yawEuler += TURN_RATE * dt;
    if (keyState.d) yawEuler -= TURN_RATE * dt;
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
    const mouseForward = mouseState.left || (mouseState.left && mouseState.right);
    const mouseBackward = mouseState.right && !mouseState.left;
    if (keyState.w || mouseForward) move.add(forward);
    if (keyState.s || mouseBackward) move.sub(forward);
    isMoving = move.lengthSq() > 0;
    if (isMoving) {
      move.normalize().multiplyScalar(MOVE_SPEED * dt);
      walkPhase += dt * (flying ? 4 : 8);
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
      if (keyState.space) playerPos.y += MOVE_SPEED * dt;
      if (keyState.shift) playerPos.y -= MOVE_SPEED * dt;
    } else {
      // follow real terrain height under the avatar as it moves (WASD)
      playerPos.y = groundY;
    }

    selfAvatarMesh.position.copy(playerPos);
    selfAvatarMesh.rotation.y = yawEuler;
    if (selfAvatarMesh.userData.ready) {
      const mode = flying ? 'fly' : (isMoving ? 'walk' : 'idle');
      poseAvatar(selfAvatarMesh.userData.bones, walkPhase, mode);
    }

    // Other avatars: no server-side velocity is sent over this bridge, so
    // movement (for picking walk vs. idle pose) is inferred from how far
    // they've moved since the last frame.
    for (const [lid, mesh] of objectMeshes) {
      const st = objectState.get(lid);
      if (!st?.isAvatar || !mesh.userData.ready) continue;
      const ud = mesh.userData;
      const moved = ud._lastPos ? mesh.position.distanceTo(ud._lastPos) : 0;
      ud._lastPos = (ud._lastPos || new THREE.Vector3()).copy(mesh.position);
      const otherMoving = moved > 0.005;
      ud._walkPhase = (ud._walkPhase || 0) + (otherMoving ? dt * 8 : 0);
      poseAvatar(ud.bones, ud._walkPhase, otherMoving ? 'walk' : 'idle');
    }

    const lookTarget = playerPos.clone();
    lookTarget.y += EYE_HEIGHT;
    const camOffset = new THREE.Vector3(0, 0, CAM_DISTANCE).applyEuler(new THREE.Euler(pitchEuler, yawEuler, 0, 'YXZ'));
    camera.position.copy(lookTarget).add(camOffset);
    camera.position.y = Math.max(camera.position.y, worldFloorY + 0.4);
    camera.lookAt(lookTarget);

    pickObject();
    for (const ps of particleSystems.values()) ps.update(dt);

    sendTimer += dt;
    if (sendTimer > 0.1) {
      sendTimer = 0;
      let keys = 0;
      if (keyState.w || mouseForward) keys |= CTRL_AT_POS;
      if (keyState.s || mouseBackward) keys |= CTRL_AT_NEG;
      if (flying) {
        keys |= CTRL_FLY;
        if (keyState.space) keys |= CTRL_UP_POS;
        if (keyState.shift || keyState.pgdn) keys |= CTRL_UP_NEG;
      }
      send({ type: 'move', keys, yaw: yawEuler });
    }
  } else {
    for (const ps of particleSystems.values()) ps.update(dt);
  }

  renderer.render(scene, camera);
}
animate();
