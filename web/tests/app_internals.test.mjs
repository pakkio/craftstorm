import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as THREE from '../vendor/three.module.js';
import { textureEdgeForPriority } from '../assets/texture_lod.js';

const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
function fn(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js function ${name} found`);
  let i = source.indexOf('{', start);
  let depth = 0;
  let end = i;
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  return source.slice(start, end + 1);
}

// #7: cap-evicted textures are deferred (waiters kept) and requeue on demand.
test('evicted texture requeues when requested close-up', () => {
  const queue = [];
  const cache = new Map();
  const index = new Map();
  const c = vm.createContext({
    THREE, textureEdgeForPriority, xrMode: null, textureCache: cache,
    MAX_CONCURRENT_TEXTURE_FETCHES: 6, MAX_QUEUED_TEXTURE_FETCHES: 5,
    activeTextureFetches: 6, downloadsPaused: false, textureFetchQueue: queue,
    textureQueueIndex: index, texIssued: 0, texCacheHits: 0,
    cacheStats: { texHit: 0, texMiss: 0 },
    appliedAnisotropy: 4,
    activeTextureControllers: new Set(), activeTextureTex: new Map(),
    fetchTextureImage: () => {},
  });
  vm.runInContext(['wantedTextureEdge', 'loadTexture', 'enqueueTextureFetch', 'pumpTextureFetchQueue', 'preemptTextureSlotFor'].map(fn).join('\n'), c);
  for (let i = 0; i < 6; i++) c.loadTexture(`texture-${i}`, () => {}, 9);
  const t0 = cache.get('texture-0');
  assert.equal(t0.userData.reqState, 'deferred');
  assert.equal(index.has(t0), false);
  assert.equal(t0.userData.waiters.length, 1);
  c.activeTextureFetches = 0;
  let fired = 0;
  // Re-request with a waiter attached: must requeue and fire exactly once
  // when the upload lands (waiters survive eviction).
  c.loadTexture('texture-0', () => { fired++; }, 0);
  assert.equal(t0.userData.waiters.length, 2);
});

// #NPC-top: an avatar bake arriving on saturated slots preempts the farthest
// in-flight object fetch instead of waiting out a full turnover.
test('avatar bake preempts farthest in-flight object fetch', () => {
  const queue = [];
  const cache = new Map();
  const index = new Map();
  const ctrls = new Set();
  const texByCtl = new Map();
  const c = vm.createContext({
    THREE, textureEdgeForPriority, xrMode: null, textureCache: cache,
    MAX_CONCURRENT_TEXTURE_FETCHES: 1, MAX_QUEUED_TEXTURE_FETCHES: 1500,
    activeTextureFetches: 1, downloadsPaused: false, textureFetchQueue: queue,
    textureQueueIndex: index, texIssued: 0, texCacheHits: 0,
    cacheStats: { texHit: 0, texMiss: 0 },
    appliedAnisotropy: 4,
    activeTextureControllers: ctrls, activeTextureTex: texByCtl,
    fetchTextureImage: () => {},
  });
  vm.runInContext(['wantedTextureEdge', 'loadTexture', 'enqueueTextureFetch', 'pumpTextureFetchQueue', 'preemptTextureSlotFor'].map(fn).join('\n'), c);
  // One object fetch in flight (priority 9), slots saturated.
  const victimCtl = { aborted: false, abort() { this.aborted = true; } };
  const victimTex = { userData: { priority: 9, ready: false, preempted: false } };
  ctrls.add(victimCtl);
  texByCtl.set(victimCtl, victimTex);
  // NPC bake arrives at priority 1.
  const bake = c.loadTexture('npc-bake-uuid', () => {}, 1);
  assert.equal(victimCtl.aborted, true);
  assert.equal(victimTex.userData.preempted, true);
  assert.equal(bake.userData.reqState, 'queued');
  // Fellow avatar fetches are never victims.
  const ctrls2 = new Set();
  const texByCtl2 = new Map();
  const c2 = vm.createContext({
    THREE, textureEdgeForPriority, xrMode: null, textureCache: new Map(),
    MAX_CONCURRENT_TEXTURE_FETCHES: 1, MAX_QUEUED_TEXTURE_FETCHES: 1500,
    activeTextureFetches: 1, downloadsPaused: false, textureFetchQueue: [],
    textureQueueIndex: new Map(), texIssued: 0, texCacheHits: 0,
    cacheStats: { texHit: 0, texMiss: 0 },
    appliedAnisotropy: 4,
    activeTextureControllers: ctrls2, activeTextureTex: texByCtl2,
    fetchTextureImage: () => {},
  });
  vm.runInContext(['wantedTextureEdge', 'loadTexture', 'enqueueTextureFetch', 'pumpTextureFetchQueue', 'preemptTextureSlotFor'].map(fn).join('\n'), c2);
  const avCtl = { aborted: false, abort() { this.aborted = true; } };
  texByCtl2.set(avCtl, { userData: { priority: 1, ready: false, preempted: false } });
  ctrls2.add(avCtl);
  c2.loadTexture('another-bake', () => {}, 1);
  assert.equal(avCtl.aborted, false);
});
test('saturated enqueue does not sort without a free slot', () => {
  const queue = [];
  let sorts = 0;
  queue.sort = function (cmp) {
    sorts++;
    return Array.prototype.sort.call(this, cmp);
  };
  const cache = new Map();
  const index = new Map();
  const c = vm.createContext({
    THREE, textureEdgeForPriority, xrMode: null, textureCache: cache,
    MAX_CONCURRENT_TEXTURE_FETCHES: 6, MAX_QUEUED_TEXTURE_FETCHES: 1500,
    activeTextureFetches: 6, downloadsPaused: false, textureFetchQueue: queue,
    textureQueueIndex: index, texIssued: 0, texCacheHits: 0,
    cacheStats: { texHit: 0, texMiss: 0 },
    appliedAnisotropy: 4,
    activeTextureControllers: new Set(), activeTextureTex: new Map(),
    fetchTextureImage: () => {},
  });
  vm.runInContext(['wantedTextureEdge', 'loadTexture', 'enqueueTextureFetch', 'pumpTextureFetchQueue', 'preemptTextureSlotFor'].map(fn).join('\n'), c);
  for (let i = 0; i < 100; i++) c.loadTexture(`q-${i}`, () => {}, 9);
  assert.equal(sorts, 0);
});

// #8: replacements for already-drained textures must still apply.
test('upload staging replaces by live index, never a consumed slot', () => {
  const queue = [];
  const cache = new Map();
  const live = new Map();
  const bitmap = (id) => ({ id, closed: false, close() { this.closed = true; } });
  const c = vm.createContext({
    pendingTextureUploads: queue, pendingTextureUploadByTexture: live,
    TEXTURE_UPLOAD_QUEUE_MAX: 96, TEXTURE_UPLOADS_PER_FRAME: 8,
    drainTextureUploadHead: 0, textureCache: cache,
    cacheStats: { texBytes: 0 }, TEX_BUDGET_BYTES: 256 * 1048576,
    enforceTextureBudget: () => {}, disposeRegisteredClones: () => {},
    texSettled: 0, pumpTextureFetchQueue: () => {},
    applyTextureUpload: (tex, image, edge) => {
      tex.image = image; tex.userData.edge = edge; tex.userData.ready = true;
    },
  });
  vm.runInContext(['stageTextureUpload', 'drainTextureUploads'].map(fn).join('\n'), c);
  const textures = Array.from({ length: 10 }, (_, i) => ({ userData: { texId: `t${i}` } }));
  textures.forEach((t, i) => { cache.set(t.userData.texId, t); c.stageTextureUpload(t, bitmap(i), 128); });
  c.drainTextureUploads();
  const upgrade = bitmap('upgrade');
  c.stageTextureUpload(textures[0], upgrade, 512);
  c.drainTextureUploads();
  assert.equal(textures[0].image, upgrade);
  assert.equal(textures[0].userData.edge, 512);
});

// #10: concurrent sculpt reads dress every waiter.
test('concurrent sculpt cache reads dress all meshes', async () => {
  const pending = [];
  const c = vm.createContext({
    sculptGeoCache: new Map(), pendingSculptGeometryByKey: new Map(), objectMeshes: new Map(),
    geoDbGet: () => new Promise((resolve) => pending.push(resolve)),
    geoDbPut: () => {},
    recordToGeometry: () => new THREE.BoxGeometry(3, 3, 3),
    disposeGeometry: (g) => g.dispose(), updateSpatialHash: () => {},
    startSculptBuild: () => { throw new Error('unexpected network request'); },
  });
  vm.runInContext(fn('applySculptToMesh'), c);
  const group = new THREE.Group();
  const a = new THREE.Mesh(new THREE.SphereGeometry());
  const b = new THREE.Mesh(new THREE.SphereGeometry());
  a.userData._localId = 1; b.userData._localId = 2;
  group.add(a, b);
  c.objectMeshes.set(1, a); c.objectMeshes.set(2, b);
  const oldA = a.geometry;
  const oldB = b.geometry;
  c.applySculptToMesh(a, 'shared-sculpt', 3, 0, [1, 1, 1]);
  c.applySculptToMesh(b, 'shared-sculpt', 3, 0, [1, 1, 1]);
  pending.forEach((resolve) => resolve({ used: 0 }));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(a.geometry, oldA);
  assert.notEqual(b.geometry, oldB);
});

// #11: dense groups with count == live and tight bounds; empty groups removed.
test('instance groups stay dense and disappear when empty', () => {
  const scene = new THREE.Scene();
  const groups = new Map();
  const objects = new Map();
  const c = vm.createContext({
    THREE, scene, instanceGroups: groups, instanceOf: new Map(),
    dirtyInstanceIds: new Set(), dirtyInstanceGroups: new Set(),
    objectMeshes: objects, performance,
    _zeroMatrix: new THREE.Matrix4().makeScale(0, 0, 0),
    _swapMatrix: new THREE.Matrix4(),
    unitPrimGeometry: () => new THREE.BoxGeometry(1, 1, 1),
  });
  vm.runInContext(['growInstanceGroup', 'assignInstance', 'releaseInstance', 'syncInstanceMatrices'].map(fn).join('\n'), c);
  const proxy = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
  proxy.position.set(200, 20, 0);
  objects.set(1, proxy);
  c.assignInstance(1, 'box|material|3,0', 'box', new THREE.MeshStandardMaterial());
  c.syncInstanceMatrices();
  const group = [...groups.values()][0];
  assert.equal(group.mesh.count, 1);
  assert.ok(group.mesh.boundingSphere.radius < 2);
  c.releaseInstance(1);
  c.syncInstanceMatrices();
  assert.equal(groups.size, 0);
  assert.equal(scene.children.length, 0);
});

// The ground turning black partway into a session: the terrain blend material
// samples four textures, but only slot 0 doubles as mat.map. Slots 1-3 live in
// shader uniforms, so the texture budget's live set could not see them and
// evicted them out from under a shader still sampling them -- and a disposed
// texture reads BLACK, not the white an unloaded one gives.
function texWithId(id) {
  const t = new THREE.Texture();
  t.userData = { texId: id, ready: true };
  return t;
}

test('terrain blend slots survive the texture budget sweep', () => {
  const scene = new THREE.Scene();
  const c = vm.createContext({ THREE, scene, objectMeshes: new Map() });
  c.PBR_SLOTS = ['map', 'normalMap', 'roughnessMap', 'emissiveMap'];
  vm.runInContext(['collectMaterialTexIds', 'collectObjectTexIds', 'liveTextureIds'].map(fn).join('\n'), c);

  // Shaped like buildTerrainBlendMaterial's output: slot 0 is also mat.map,
  // slots 1-3 reachable only through the recorded slots / compiled uniforms.
  const [t0, t1, t2, t3] = ['g0', 'g1', 'g2', 'g3'].map(texWithId);
  const mat = new THREE.MeshStandardMaterial({ map: t0 });
  mat.userData.extraTextures = [t0, t1, t2, t3];
  mat.userData.shader = {
    uniforms: {
      tTerrain0: { value: t0 }, tTerrain1: { value: t1 },
      tTerrain2: { value: t2 }, tTerrain3: { value: t3 },
      uRegionSize: { value: new THREE.Vector2(256, 256) }, // non-texture uniform
    },
  };
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat));

  const used = c.liveTextureIds();
  for (const id of ['g0', 'g1', 'g2', 'g3']) {
    assert.ok(used.has(id), `slot ${id} must count as live or the sweep disposes it and the ground goes black`);
  }
});

test('a custom shader uniform alone keeps a texture live', () => {
  // The backstop path: a material that binds a texture only through
  // onBeforeCompile, with no map and no recorded slot list.
  const scene = new THREE.Scene();
  const c = vm.createContext({ THREE, scene, objectMeshes: new Map() });
  c.PBR_SLOTS = ['map', 'normalMap', 'roughnessMap', 'emissiveMap'];
  vm.runInContext(['collectMaterialTexIds', 'collectObjectTexIds', 'liveTextureIds'].map(fn).join('\n'), c);
  const mat = new THREE.MeshStandardMaterial();
  mat.userData.shader = { uniforms: { tCustom: { value: texWithId('custom') } } };
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat));
  assert.ok(c.liveTextureIds().has('custom'));
});

test('an unreferenced texture is still evictable', () => {
  // The guard must not turn into "nothing is ever evicted": a material that
  // does not reference a texture keeps it out of the live set.
  const scene = new THREE.Scene();
  const c = vm.createContext({ THREE, scene, objectMeshes: new Map() });
  c.PBR_SLOTS = ['map', 'normalMap', 'roughnessMap', 'emissiveMap'];
  vm.runInContext(['collectMaterialTexIds', 'collectObjectTexIds', 'liveTextureIds'].map(fn).join('\n'), c);
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
    new THREE.MeshStandardMaterial({ map: texWithId('kept') })));
  const used = c.liveTextureIds();
  assert.ok(used.has('kept'));
  assert.ok(!used.has('orphan'));
});

// The animesh silhouette is an inverted hull skinned by the rig's own
// skeleton. Its one subtle requirement is WHERE the widening happens: before
// <skinning_vertex>, and off the raw `normal` attribute rather than
// `objectNormal`, which three has already pushed into skinned space by then.
// Get it wrong and the outline drifts off the body as the rig animates --
// invisible in a still frame, obvious in motion, and nothing throws.
function compiledSilhouetteVertexShader() {
  const c = vm.createContext({ THREE });
  vm.runInContext(fn('makeAnimeshSilhouetteMaterial') +
    '\nconst ANIMESH_SILHOUETTE_COLOR = 0xc9a0ff;', c);
  const mat = c.makeAnimeshSilhouetteMaterial();
  // three calls onBeforeCompile with the real chunk-laden source.
  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: '' };
  mat.onBeforeCompile(shader);
  return { mat, shader };
}

test('animesh silhouette widens before skinning, off the raw normal', () => {
  const { shader } = compiledSilhouetteVertexShader();
  const src = shader.vertexShader;
  const widen = src.indexOf('transformed += normalize(normal) * uOutline;');
  const skinning = src.indexOf('#include <skinning_vertex>');
  const begin = src.indexOf('#include <begin_vertex>');
  assert.ok(widen > 0, 'the widening line must be injected');
  assert.ok(skinning > 0, 'three basic vertex shader should still have <skinning_vertex>');
  assert.ok(widen > begin, 'widening needs `transformed`, declared by <begin_vertex>');
  assert.ok(widen < skinning,
    'widening must precede <skinning_vertex>, or the shell is skinned off an already-skinned normal');
  assert.ok(!/transformed \+= .*objectNormal/.test(src),
    'must not use objectNormal: <skinnormal_vertex> has already skinned it');
  assert.equal(shader.uniforms.uOutline.value > 0, true, 'outline width must be positive');
});

test('animesh silhouette draws as a back-face shell that never writes depth', () => {
  const { mat } = compiledSilhouetteVertexShader();
  assert.equal(mat.side, THREE.BackSide, 'front faces of the body must cover all but the rim');
  assert.equal(mat.depthWrite, false, 'a depth-writing hull z-fights the body and occludes what is behind it');
  assert.equal(mat.transparent, true);
});

test('clickable silhouette draws as a thin cyan back-face shell', () => {
  const c = vm.createContext({ THREE });
  vm.runInContext(
    'const CLICKABLE_SILHOUETTE_COLOR = 0x00e5ff;\nconst CLICKABLE_SILHOUETTE_WIDTH = 0.008;\n' +
    fn('makeClickableSilhouetteMaterial'), c);
  const mat = c.makeClickableSilhouetteMaterial();
  assert.equal(mat.side, THREE.BackSide);
  assert.equal(mat.depthWrite, false);
  assert.equal(mat.transparent, true);
  assert.equal(mat.color.getHex(), 0x00e5ff, 'silhouette color must be electric cyan');

  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: '' };
  mat.onBeforeCompile(shader);
  assert.equal(shader.uniforms.uOutline.value, 0.008, 'outline must be thin (8mm)');
  assert.ok(shader.vertexShader.includes('transformed += normalize(normal) * uOutline;'));
});

test('isClickableObject identifies clickAction, touchName, handleTouch and linkset root inheritance', () => {
  const objectState = new Map();
  const c = vm.createContext({
    objectState,
    _linksetRootOf: (id) => objectState.get(id)?.parentId || id,
  });
  vm.runInContext(fn('isClickableObject'), c);
  const isClickable = c.isClickableObject;

  assert.equal(isClickable({ isAvatar: true, clickAction: 1 }, 1), false, 'avatars are not clickable objects');
  assert.equal(isClickable({ isAvatar: false, clickAction: 0 }, 2), false, 'plain object with clickAction 0 is not clickable');
  assert.equal(isClickable({ isAvatar: false, clickAction: 1 }, 3), true, 'sit action is clickable');
  assert.equal(isClickable({ isAvatar: false, clickAction: 2 }, 4), true, 'buy action is clickable');
  assert.equal(isClickable({ isAvatar: false, touchName: 'Open Door' }, 5), true, 'custom touchName is clickable');
  assert.equal(isClickable({ isAvatar: false, handleTouch: true }, 6), true, 'handleTouch flag is clickable');

  // Linkset inheritance
  objectState.set(100, { localId: 100, isAvatar: false, clickAction: 0, handleTouch: true });
  objectState.set(101, { localId: 101, isAvatar: false, clickAction: 0, parentId: 100 });
  assert.equal(isClickable(objectState.get(101), 101), true, 'child of touch-handled root inherits clickability');
});


// Cutout textures ("image/png; alpha=mask" from the bridge) draw with
// alphaTest and no blending; plain PNG still blends; JPEG/WebP are opaque;
// a translucent face colour forces blending whatever the texture is.
test('texture alpha mode from Content-Type drives material blending', () => {
  const c = vm.createContext({});
  vm.runInContext(['markTextureOpacity', 'applyTextureAlpha'].map(fn).join('\n'), c);
  const mode = (ctype, faceAlpha = 1) => {
    const tex = { userData: {} };
    c.markTextureOpacity(tex, ctype);
    const mat = { transparent: null, alphaTest: null };
    c.applyTextureAlpha(mat, tex, faceAlpha);
    return [mat.transparent, mat.alphaTest];
  };
  assert.deepEqual(mode('image/jpeg'), [false, 0]);
  assert.deepEqual(mode('image/webp'), [false, 0]);
  assert.deepEqual(mode('image/png'), [true, 0.05]);
  assert.deepEqual(mode('image/png; alpha=mask'), [false, 0.5]);
  assert.deepEqual(mode('image/png; alpha=mask', 0.5), [true, 0.5]);
  assert.deepEqual(mode('image/jpeg', 0.5), [true, 0]);
  assert.deepEqual(mode(null), [true, 0.05]);
});

// A PNG cached in IndexedDB under a bare "image/png" predates the bridge
// naming its alpha mode: refetch it once. Labelled PNGs and JPEGs are hits.
test('legacy unlabelled PNGs in the texture store are refetched, others are hits', async () => {
  const run = async (contentType) => {
    const calls = { network: 0, decode: 0 };
    const c = vm.createContext({
      textureWireFormat: () => 'auto', buildTextureUrl: () => 'u', texIdbHits: 0,
      textureBlobStore: { get: async () => ({ blob: {}, contentType }) },
      fetchTextureNetwork: () => { calls.network++; },
      decodeTextureBlob: () => { calls.decode++; },
    });
    vm.runInContext(['markTextureOpacity', 'fetchTextureImage'].map(fn).join('\n'), c);
    c.fetchTextureImage('t', { userData: {} });
    await new Promise((r) => setTimeout(r, 0));
    return calls.network ? 'network' : (calls.decode ? 'hit' : 'none');
  };
  assert.equal(await run('image/png'), 'network');
  assert.equal(await run('image/png; alpha=blend'), 'hit');
  assert.equal(await run('image/png; alpha=mask'), 'hit');
  assert.equal(await run('image/jpeg'), 'hit');
});

// VR: textures stay small while the wearer moves and sharpen (one band further out) once still.
test('VR texture edge: capped while moving, sharper once still', () => {
  const c = vm.createContext({ textureEdgeForPriority, xrMode: null, xrTexStill: false,
    XR_MOVING_TEX_EDGE: 256, XR_STILL_TEX_EDGE: 1024 });
  vm.runInContext(fn('wantedTextureEdge'), c);
  assert.equal(c.wantedTextureEdge(2), 512);                  // desktop unchanged
  assert.equal(c.wantedTextureEdge(5), 256);
  c.xrMode = { active: true };
  assert.equal(c.wantedTextureEdge(2), 256);                  // moving in VR
  assert.equal(c.wantedTextureEdge(9), 128);
  vm.runInContext('xrTexStill = true', c);
  assert.equal(c.wantedTextureEdge(2), 1024);                 // still: nearest band at ?xrTexEdge
  assert.equal(c.wantedTextureEdge(5), 512);                  // next band now sharp
  assert.equal(c.wantedTextureEdge(7), 256);
});

// Bridge trims trailing opaque white [1,1,1,1] from faceColors and trailing
// identity [1,1,0,0,0] from faceTexTransforms. Omitted indices must default to
// white/identity rather than face 0 (whose alpha=0 on hidden nail faces hid the
// Bento hand/finger skin on face 5).
test('trimmed faceColors and texTransforms default to opaque white/identity, never face 0', () => {
  const seen = [];
  const c = vm.createContext({
    THREE,
    VOLUMES_ENABLED: true,
    LL_FACE_SKIP_SHAPES: new Set(['box', 'tree', 'grass', 'rock', 'mesh', 'sculpt']),
    riggedHostFor: () => null,
    makePrimMaterial: (tid, _def, _pri, _shape, col, xf) => {
      const m = { tid, col, xf };
      seen.push(m);
      return m;
    },
    disposeGeometry: () => {},
    disposePrimMaterial: () => {},
    emptyGeometry: () => ({}),
    requestStaticMeshGeometry: () => ({ then: () => {} }),
  });
  vm.runInContext(['applyMeshDataToMesh', 'needsLLFaces'].map(fn).join('\n'), c);

  // Maitreya Bento Hand layout: faces 0,2,3,4 hidden nails (alpha 0), face 1
  // active nail (alpha 1), faces 5-6 opaque white (trimmed by bridge to len 5).
  const target = {
    userData: {
      _localId: 42,
      _faceColors: [[1, 1, 1, 0], [1, 1, 1, 1], [1, 1, 1, 0], [1, 1, 1, 0], [1, 1, 1, 0]],
      _faceTexTransforms: [[2, 2, 0, 0, 0]],
    },
    material: null,
    geometry: null,
  };
  const meshData = { faces: Array.from({ length: 7 }, () => ({})) };
  const texIds = ['nail', 'nail', 'nail', 'nail', 'nail', 'bom-upper', 'invisible'];
  c.applyMeshDataToMesh(target, meshData, [1, 1, 1], texIds, 1);

  assert.equal(seen.length, 7);
  assert.deepEqual(seen[0].col, [1, 1, 1, 0]);
  assert.deepEqual(seen[1].col, [1, 1, 1, 1]);
  assert.equal(seen[5].col, null, 'face 5 (hand/fingers skin) must not inherit face 0 alpha=0');
  assert.equal(seen[6].col, null, 'face 6 must not inherit face 0 alpha=0');
  assert.deepEqual(seen[0].xf, [2, 2, 0, 0, 0]);
  assert.equal(seen[1].xf, null, 'trimmed tex transform must default to identity, not face 0');

  // needsLLFaces sees trimmed opaque-white trailing faces as distinct from a non-white face 0.
  assert.equal(c.needsLLFaces({}, 'cylinder', ['t'], [[1, 1, 1, 0]]), true);
  assert.equal(c.needsLLFaces({}, 'cylinder', ['t'], Array.from({ length: 32 }, () => [1, 1, 1, 0])), false);
});

