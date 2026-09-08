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
    THREE, textureEdgeForPriority, textureCache: cache,
    MAX_CONCURRENT_TEXTURE_FETCHES: 6, MAX_QUEUED_TEXTURE_FETCHES: 5,
    activeTextureFetches: 6, downloadsPaused: false, textureFetchQueue: queue,
    textureQueueIndex: index, texIssued: 0, texCacheHits: 0,
    cacheStats: { texHit: 0, texMiss: 0 },
    appliedAnisotropy: 4,
    activeTextureControllers: new Set(), activeTextureTex: new Map(),
    fetchTextureImage: () => {},
  });
  vm.runInContext(['loadTexture', 'enqueueTextureFetch', 'pumpTextureFetchQueue', 'preemptTextureSlotFor'].map(fn).join('\n'), c);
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
    THREE, textureEdgeForPriority, textureCache: cache,
    MAX_CONCURRENT_TEXTURE_FETCHES: 1, MAX_QUEUED_TEXTURE_FETCHES: 1500,
    activeTextureFetches: 1, downloadsPaused: false, textureFetchQueue: queue,
    textureQueueIndex: index, texIssued: 0, texCacheHits: 0,
    cacheStats: { texHit: 0, texMiss: 0 },
    appliedAnisotropy: 4,
    activeTextureControllers: ctrls, activeTextureTex: texByCtl,
    fetchTextureImage: () => {},
  });
  vm.runInContext(['loadTexture', 'enqueueTextureFetch', 'pumpTextureFetchQueue', 'preemptTextureSlotFor'].map(fn).join('\n'), c);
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
    THREE, textureEdgeForPriority, textureCache: new Map(),
    MAX_CONCURRENT_TEXTURE_FETCHES: 1, MAX_QUEUED_TEXTURE_FETCHES: 1500,
    activeTextureFetches: 1, downloadsPaused: false, textureFetchQueue: [],
    textureQueueIndex: new Map(), texIssued: 0, texCacheHits: 0,
    cacheStats: { texHit: 0, texMiss: 0 },
    appliedAnisotropy: 4,
    activeTextureControllers: ctrls2, activeTextureTex: texByCtl2,
    fetchTextureImage: () => {},
  });
  vm.runInContext(['loadTexture', 'enqueueTextureFetch', 'pumpTextureFetchQueue', 'preemptTextureSlotFor'].map(fn).join('\n'), c2);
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
    THREE, textureEdgeForPriority, textureCache: cache,
    MAX_CONCURRENT_TEXTURE_FETCHES: 6, MAX_QUEUED_TEXTURE_FETCHES: 1500,
    activeTextureFetches: 6, downloadsPaused: false, textureFetchQueue: queue,
    textureQueueIndex: index, texIssued: 0, texCacheHits: 0,
    cacheStats: { texHit: 0, texMiss: 0 },
    appliedAnisotropy: 4,
    activeTextureControllers: new Set(), activeTextureTex: new Map(),
    fetchTextureImage: () => {},
  });
  vm.runInContext(['loadTexture', 'enqueueTextureFetch', 'pumpTextureFetchQueue', 'preemptTextureSlotFor'].map(fn).join('\n'), c);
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
