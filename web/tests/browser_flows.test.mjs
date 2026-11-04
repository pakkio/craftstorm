import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { BridgeClient } from '../runtime/bridge_client.js';
import { MessageQueue } from '../runtime/message_queue.js';
import { parseChatCommand } from '../input/chat_commands.js';
import { textureEdgeForPriority } from '../assets/texture_lod.js';
import { estimateScreenPx, tinyVisibility } from '../assets/screen_lod.js';
import { triCountOf, isHeavyGeometry, filterPickRoots, distSqToSphere } from '../assets/raycast_budget.js';
import { buildTextureUrl } from '../assets/texture_format.js';
import { createTextureBlobStore, textureBlobKey } from '../assets/idb_texture_store.js';
import { buildBVH, raycastBVH, getGeometryBVH, intersectObjectsAccelerated, stats as bvhStats, resetStats as bvhResetStats } from '../assets/bvh.js';
import { MeshBVH } from '../vendor/three-mesh-bvh.module.js';
import { BenchRecorder, formatBenchSummary, BENCH_DEFAULT_SECONDS, BENCH_WARMUP_MS } from '../assets/benchmark.js';
import { spinStep, isSpinning, OMEGA_MIN_MAG_SQ } from '../assets/object_spin.js';
import { texAnimFrame, isTexAnimActive, texAnimFaceIndices } from '../assets/texture_anim.js';
import { sampleClip, sampleJoint, slQuatToThree, slPosToThree, clipTime, blendRotations, blendPositions } from '../assets/anim_clip.js';
import { createAnimTarget, reconcileTracks, jointContributors, trackStatus, targetJoints, cubicStep } from '../assets/anim_state.js';
import { sculptGridResolution } from '../assets/sculpt_grid.js';

const asDataModule = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
// three r186 ships split (three.module.js re-exports ./three.core.js) and the
// vendored three-mesh-bvh bundle imports ./three.module.js: inline both so the
// data-URL collision module below has no relative or bare imports left.
const threeCoreModule = asDataModule(fs.readFileSync(new URL('../vendor/three.core.js', import.meta.url), 'utf8'));
const threeModule = asDataModule(fs.readFileSync(new URL('../vendor/three.module.js', import.meta.url), 'utf8')
  .replaceAll(`from './three.core.js'`, `from '${threeCoreModule}'`));
const bvhVendorModule = asDataModule(fs.readFileSync(new URL('../vendor/three-mesh-bvh.module.js', import.meta.url), 'utf8')
  .replace(`} from './three.module.js';`, `} from '${threeModule}';`));
const spatialHashModule = asDataModule(fs.readFileSync(new URL('../spatial_hash.js', import.meta.url), 'utf8'));
const bvhModule = asDataModule(fs.readFileSync(new URL('../assets/bvh.js', import.meta.url), 'utf8')
  .replace(`'../vendor/three.module.js'`, `'${threeModule}'`)
  .replace(`'../vendor/three-mesh-bvh.module.js'`, `'${bvhVendorModule}'`));
const collisionSource = fs.readFileSync(new URL('../collision.js', import.meta.url), 'utf8')
  .replace('./vendor/three.module.js', threeModule)
  .replace('./spatial_hash.js', spatialHashModule)
  .replace('./assets/bvh.js', bvhModule);
const { createCollisionSystem } = await import(asDataModule(collisionSource));

class FakeWebSocket {
  static OPEN = 1;
  static last = null;
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; FakeWebSocket.last = this; }
  open() { this.readyState = FakeWebSocket.OPEN; this.onopen(); }
  receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
  send(message) { this.sent.push(message); }
  close() { this.readyState = 3; this.onclose?.({ code: 1000, reason: 'closed' }); }
}

test('browser transport preserves login, object, teleport, and IM events in FIFO order', async () => {
  const client = new BridgeClient({ WebSocketImpl: FakeWebSocket });
  const connected = client.connect('ws://bridge.example/');
  FakeWebSocket.last.open();
  await connected;

  const events = [
    { type: 'login_ok', firstName: 'Guest' },
    { type: 'object', localId: 7, pos: [10, 20, 30] },
    { type: 'self_pos', pos: [40, 50, 25] },
    { type: 'im', from: 'Syra', message: 'Hello' },
  ];
  events.forEach((event) => FakeWebSocket.last.receive(event));
  const drained = [];
  client.drain((event) => drained.push(event), { budgetMs: 100, maxMessages: 20 });
  assert.deepEqual(drained, events);
});

test('browser transport expands bridge object and transform batches into budgeted events', async () => {
  const client = new BridgeClient({ WebSocketImpl: FakeWebSocket });
  const connected = client.connect('ws://bridge.example/');
  FakeWebSocket.last.open();
  await connected;
  FakeWebSocket.last.receive({ type: 'objects', objects: [{ localId: 1 }, { localId: 2 }] });
  FakeWebSocket.last.receive({ type: 'object_transforms', objects: [{ localId: 1, pos: [1, 2, 3] }] });
  const events = [];
  client.drain((event) => events.push(event), { budgetMs: 100, maxMessages: 10 });
  assert.deepEqual(events, [
    { type: 'object', localId: 1 }, { type: 'object', localId: 2 },
    { type: 'object_transform', localId: 1, pos: [1, 2, 3] },
  ]);
});

test('browser transport drops buffered messages when reconnecting', async () => {
  const client = new BridgeClient({ WebSocketImpl: FakeWebSocket });
  let connected = client.connect('ws://bridge.example/one');
  FakeWebSocket.last.open();
  await connected;
  FakeWebSocket.last.receive({ type: 'object', localId: 1 });
  connected = client.connect('ws://bridge.example/two');
  FakeWebSocket.last.open();
  await connected;
  const events = [];
  client.drain((event) => events.push(event), { budgetMs: 100, maxMessages: 10 });
  assert.deepEqual(events, []);
});

test('browser transport sends login, teleport, chat, and IM commands as JSON', async () => {
  const client = new BridgeClient({ WebSocketImpl: FakeWebSocket });
  const connected = client.connect('ws://bridge.example/');
  FakeWebSocket.last.open();
  await connected;
  client.send({ type: 'login', first: 'Guest', last: 'User' });
  client.send({ type: 'teleport', x: 12, y: 34, z: 56 });
  client.send({ type: 'chat', message: 'hello', channel: 0 });
  client.send({ type: 'im', targetId: 'agent-id', message: 'private hello' });
  assert.deepEqual(FakeWebSocket.last.sent.map(JSON.parse), [
    { type: 'login', first: 'Guest', last: 'User' },
    { type: 'teleport', x: 12, y: 34, z: 56 },
    { type: 'chat', message: 'hello', channel: 0 },
    { type: 'im', targetId: 'agent-id', message: 'private hello' },
  ]);
});

test('message queue drains without shift and retains FIFO order after compaction', () => {
  const queue = new MessageQueue();
  for (let i = 0; i < 300; i++) queue.enqueue(i);
  const first = [];
  queue.drain((value) => first.push(value), { budgetMs: 100, maxMessages: 200, now: () => 0 });
  assert.deepEqual(first, Array.from({ length: 200 }, (_, i) => i));
  assert.equal(queue.length, 100);
  assert.equal(queue.dequeue(), 200);
});

test('chat command parser recognizes teleport coordinates, named destinations, and IMs', () => {
  assert.deepEqual(parseChatCommand('/tp 1 2 3'), { type: 'teleport-coordinates', x: 1, y: 2, z: 3 });
  assert.deepEqual(parseChatCommand('/goto Sanctum'), { type: 'teleport-name', query: 'sanctum' });
  assert.deepEqual(parseChatCommand('/im Syra hello there'), { type: 'im', args: ['Syra', 'hello', 'there'] });
});

test('distance-graded textures request full res close and tiny res far', () => {
  assert.equal(textureEdgeForPriority(0), 512);
  assert.equal(textureEdgeForPriority(3), 512);
  assert.equal(textureEdgeForPriority(4), 256);
  assert.equal(textureEdgeForPriority(5), 256);
  assert.equal(textureEdgeForPriority(6), 128);
  assert.equal(textureEdgeForPriority(9), 128);
});

test('bridge client expands packed transform arrays and legacy dicts', async () => {
  const client = new BridgeClient({ WebSocketImpl: FakeWebSocket });
  const connected = client.connect('ws://bridge.example/');
  FakeWebSocket.last.open();
  await connected;
  FakeWebSocket.last.receive({ type: 'object_transforms', objects: [
    [7, 1.5, 2.25, 3.125, 0, 0, 0, 1],
    { localId: 8, pos: [1, 2, 3], rot: [0, 0, 0, 1] },
  ] });
  const events = [];
  client.drain((event) => events.push(event), { budgetMs: 100, maxMessages: 10 });
  assert.deepEqual(events, [
    { type: 'object_transform', localId: 7, pos: [1.5, 2.25, 3.125], rot: [0, 0, 0, 1] },
    { type: 'object_transform', localId: 8, pos: [1, 2, 3], rot: [0, 0, 0, 1] },
  ]);
});

test('screen LOD hides sub-pixel specks with hysteresis', () => {
  // 0.5m radius at 100m on 1080p/60deg: ~7px -> visible.
  const near = estimateScreenPx(0.5, 100, 1080, 60);
  assert.ok(near > 4, `expected visible, got ${near}`);
  // Same object at 500m: ~1.4px -> hidden.
  const far = estimateScreenPx(0.5, 500, 1080, 60);
  assert.ok(far < 2, `expected hidden, got ${far}`);
  assert.equal(tinyVisibility(true, 1.0), false);
  assert.equal(tinyVisibility(false, 10.0), true);
  assert.equal(tinyVisibility(true, 3.0), true);
  assert.equal(tinyVisibility(false, 3.0), false);
  assert.equal(estimateScreenPx(0, 10, 1080, 60), 0);
  assert.equal(estimateScreenPx(1, 0, 1080, 60), 0);
});

test('raycast budget classifies heavy meshes and prefilters picks', () => {
  assert.equal(triCountOf({ attributes: { position: { count: 9000 } } }), 3000);
  assert.equal(isHeavyGeometry({ attributes: { position: { count: 30000 } } }), true);
  assert.equal(isHeavyGeometry({ attributes: { position: { count: 300 } } }), false);
  assert.equal(distSqToSphere(0, 0, 0, 0, 0, 0, 5), 0);
  assert.ok(distSqToSphere(10, 0, 0, 0, 0, 0, 1) > 0);
  const mk = (x) => ({ mesh: { id: x }, x, y: 0, z: 0, radius: 1 });
  assert.equal(filterPickRoots([mk(0), mk(1)], { x: 0, y: 0, z: 0 }, 40), null);
  const far = filterPickRoots([mk(0), mk(100)], { x: 0, y: 0, z: 0 }, 40);
  assert.deepEqual(far.map((m) => m.id), [0]);
});

test('texture wire format builds graded webp urls', () => {
  // v100.53 appends a cb= cache-buster to every URL to defeat sticky 404s,
  // so assert on the static prefix rather than an exact string.
  const withoutCb = (url) => url.replace(/[?&]cb=\d+/, '');
  assert.equal(withoutCb(buildTextureUrl('abc', 512, 'auto')), '/texture/abc');
  assert.equal(withoutCb(buildTextureUrl('abc', 128, 'auto')), '/texture/abc?edge=128');
  assert.equal(withoutCb(buildTextureUrl('abc', 128, 'webp')), '/texture/abc?edge=128&format=webp');
  assert.equal(withoutCb(buildTextureUrl('abc', 512, 'webp')), '/texture/abc?format=webp');
  assert.match(buildTextureUrl('abc', 512, 'auto'), /^\/texture\/abc\?cb=\d+$/);
  assert.equal(textureBlobKey('abc', 128, 'webp'), 'abc:128:webp');
});

test('texture blob store falls back to memory get/put', async () => {
  const store = createTextureBlobStore({ indexedDBAvailable: false });
  assert.equal(await store.get('id1', 128, 'auto'), null);
  const val = { blob: { size: 3 }, contentType: 'image/jpeg' };
  await store.put('id1', 128, 'auto', val);
  assert.deepEqual(await store.get('id1', 128, 'auto'), val);
  assert.equal(await store.get('id1', 512, 'auto'), null);
});

test('sculpt grid preserves legacy non-square map aspect ratios', () => {
  // v5+ maps the vertex grid directly to the source map's pixel dimensions
  // (capped at 128/side) instead of a fixed budget, so a 64x256 map keeps its
  // 1:4 aspect ratio instead of being squashed into a 32x32 grid.
  assert.deepEqual(sculptGridResolution(256, 256, false), { sizeS: 128, sizeT: 128 });
  assert.deepEqual(sculptGridResolution(64, 256, false), { sizeS: 128, sizeT: 64 });
  assert.deepEqual(sculptGridResolution(128, 128, true), { sizeS: 16, sizeT: 16 });
});

test('collision blocks visible, culled, and instanced-proxy walls but not phantom prims', () => {
  globalThis.window = { location: { search: '' } };
  const wall = new THREE.Mesh(new THREE.BoxGeometry(0.2, 3, 4), new THREE.MeshBasicMaterial());
  wall.position.set(0.35, 1.5, 0);
  const meshes = new Map([[1, wall]]);
  const states = new Map([[1, {}]]);
  const collision = createCollisionSystem({ objectMeshes: meshes, objectState: states });
  collision.updateSpatialHash(1);
  const move = () => collision.checkCollision(new THREE.Vector3(), new THREE.Vector3(0.1, 0, 0)).move.x;
  for (const layer of [0, 1]) for (const visible of [true, false]) {
    wall.layers.set(layer);
    wall.visible = visible;
    assert.equal(move(), 0);
  }
  states.get(1).isPhantom = true;
  collision.updateSpatialHash(1);
  assert.equal(move(), 0.1);
});

test('collision probes are measured from the feet: a 1 m counter is not floor, a 0.3 m step is', () => {
  // app.js passes feet = centre - AVATAR_HALF_HEIGHT. It used to pass the centre,
  // which started the floor ray 1.3 m above the feet: walking past a counter or
  // sign lifted the avatar onto it and the next server tick pulled it back down.
  globalThis.window = { location: { search: '' } };
  const slab = (topY, x) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(2, 0.2, 2), new THREE.MeshBasicMaterial());
    m.position.set(x, topY - 0.1, 0);
    return m;
  };
  const meshes = new Map([[1, slab(0, 0)], [2, slab(1.0, 3)], [3, slab(0.3, 6)]]);
  const states = new Map([[1, {}], [2, {}], [3, {}]]);
  const collision = createCollisionSystem({ objectMeshes: meshes, objectState: states });
  for (const lid of [1, 2, 3]) collision.updateSpatialHash(lid);
  const floorAt = (x) => collision.checkCollision(new THREE.Vector3(x, 0, 0), new THREE.Vector3(),
    { probeFloor: true, checkCeiling: false }).floorY;
  assert.ok(Math.abs(floorAt(0) - 0) < 1e-6, 'standing on the floor slab');
  assert.equal(floorAt(3), null, 'a surface 1 m above the feet is an obstacle, not floor');
  assert.ok(Math.abs(floorAt(6) - 0.3) < 1e-6, 'a 0.3 m step is walked onto');
});

test('collision reports which prim supplied the floor (used by ?recordheights)', () => {
  globalThis.window = { location: { search: '' } };
  const slab = (x) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(2, 0.2, 2), new THREE.MeshBasicMaterial());
    m.position.set(x, -0.1, 0);
    return m;
  };
  const meshes = new Map([[41, slab(0)], [42, slab(5)]]);
  const states = new Map([[41, {}], [42, {}]]);
  const collision = createCollisionSystem({ objectMeshes: meshes, objectState: states });
  collision.updateSpatialHash(41); collision.updateSpatialHash(42);
  const at = (x) => collision.checkCollision(new THREE.Vector3(x, 0, 0), new THREE.Vector3(), { probeFloor: true, checkCeiling: false });
  assert.equal(at(0).floorLid, 41);
  assert.equal(at(5).floorLid, 42);
  assert.equal(at(20).floorLid, null);
  assert.equal(at(20).floorY, null);
});

test('prims worn by an avatar, at any linkset depth, are not solid to the wearer', () => {
  // Child prims of a worn multi-prim attachment have the attachment ROOT as
  // parent, not the avatar. Only checking the direct parent left them solid, so
  // the avatar stood on its own skirt/greaves and lifted itself while walking.
  globalThis.window = { location: { search: '' } };
  const box = (x, y, w = 1) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, 0.1, w), new THREE.MeshBasicMaterial());
    m.position.set(x, y, 0);
    return m;
  };
  const meshes = new Map([[1, box(0, -0.05, 20)],   // world floor, top at 0
                          [3, box(0, 0.25)],          // child of the worn root: a surface 0.3 m up
                          [5, box(0, 0.35)]]);        // directly worn prim
  const states = new Map([
    [10, { isAvatar: true }],
    [1, {}],
    [2, { parentId: 10 }],           // attachment root (no mesh of its own)
    [3, { parentId: 2 }],            // child prim of the attachment
    [5, { parentId: 10 }],           // single-prim attachment
  ]);
  const collision = createCollisionSystem({ objectMeshes: meshes, objectState: states });
  for (const lid of [1, 3, 5]) collision.updateSpatialHash(lid);
  const probe = () => collision.checkCollision(new THREE.Vector3(0, 0, 0), new THREE.Vector3(),
    { probeFloor: true, checkCeiling: false });
  const r = probe();
  assert.equal(r.floorLid, 1, "the world floor, not the avatar's own clothing");
  assert.ok(Math.abs(r.floorY - 0) < 1e-6);
  // The same prim, unworn, is a real step and must still count.
  states.get(2).parentId = 0;
  for (const lid of [1, 3, 5]) collision.updateSpatialHash(lid);
  assert.equal(probe().floorLid, 3, 'once it is rezzed in the world it is solid again');
});

test("the wearer's OWN attachments are not solid even though self has no objectState entry", () => {
  // app.js never stores an objectState entry for the self avatar (self updates
  // return early), so walking the parent chain dead-ends at selfLocalId unless
  // collision is told which ids are avatars.
  globalThis.window = { location: { search: '' } };
  const box = (x, y, w = 1) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, 0.1, w), new THREE.MeshBasicMaterial());
    m.position.set(x, y, 0);
    return m;
  };
  const SELF = 77;
  const meshes = new Map([[1, box(0, -0.05, 20)], [3, box(0, 0.25)]]);
  const states = new Map([[1, {}], [2, { parentId: SELF }], [3, { parentId: 2 }]]);   // no entry for SELF
  const probe = (c) => c.checkCollision(new THREE.Vector3(0, 0, 0), new THREE.Vector3(),
    { probeFloor: true, checkCeiling: false }).floorLid;
  const without = createCollisionSystem({ objectMeshes: meshes, objectState: states });
  for (const lid of [1, 3]) without.updateSpatialHash(lid);
  assert.equal(probe(without), 3, 'without the hint the own skirt is (wrongly) floor -- the bug');
  const withHint = createCollisionSystem({ objectMeshes: meshes, objectState: states, isAvatarId: (id) => id === SELF });
  for (const lid of [1, 3]) withHint.updateSpatialHash(lid);
  assert.equal(probe(withHint), 1, 'with it the own skirt is ignored');
});

test('app.js tells collision which ids are avatars (self has no objectState entry)', () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(src, /createCollisionSystem\(\{ objectMeshes, objectState, isAvatarId: isAvatarLocalId \}\)/);
  assert.match(src, /function isAvatarLocalId\(id\) \{\s*if \(!id\) return false;\s*if \(selfLocalId && id === selfLocalId\) return true;/);
});

test('app.js hands collision the feet position, not the avatar centre', () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(src, /_collFeet\.set\(playerPos\.x, playerPos\.y - AVATAR_HALF_HEIGHT, playerPos\.z\);\s*coll = checkCollision\(_collFeet,/);
  assert.doesNotMatch(src, /checkCollision\(playerPos,/);
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Independent brute-force Moller-Trumbore over a tri soup (no BVH, no three).
function bruteFirstHit(positions, ox, oy, oz, dx, dy, dz, far) {
  let best = Infinity;
  const triCount = Math.floor(positions.length / 9);
  for (let t = 0; t < triCount; t++) {
    const ax = positions[t * 9], ay = positions[t * 9 + 1], az = positions[t * 9 + 2];
    const bx = positions[t * 9 + 3], by = positions[t * 9 + 4], bz = positions[t * 9 + 5];
    const cx = positions[t * 9 + 6], cy = positions[t * 9 + 7], cz = positions[t * 9 + 8];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det > -1e-12 && det < 1e-12) continue;
    const inv = 1 / det;
    const tx = ox - ax, ty = oy - ay, tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) continue;
    const tt = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (tt >= 0 && tt <= far && tt < best) best = tt;
  }
  return best;
}

test('bvh core agrees with brute force on random tri soup', () => {
  const rand = mulberry32(1337);
  const tris = 80;
  const positions = new Float32Array(tris * 9);
  for (let i = 0; i < positions.length; i++) positions[i] = rand() * 4 - 2;
  const geo = { attributes: { position: { array: positions } }, index: null };
  const bvh = buildBVH(geo, { maxLeafTris: 4 });
  assert.ok(bvh instanceof MeshBVH);
  assert.ok(bvh.triCount > 0);
  for (let r = 0; r < 40; r++) {
    const ox = rand() * 10 - 5, oy = rand() * 10 - 5, oz = rand() * 10 - 5;
    let dx = rand() - 0.5, dy = rand() - 0.5, dz = rand() - 0.5;
    const l = Math.hypot(dx, dy, dz) || 1;
    dx /= l; dy /= l; dz /= l;
    const expected = bruteFirstHit(positions, ox, oy, oz, dx, dy, dz, 50);
    const hits = raycastBVH(bvh, ox, oy, oz, dx, dy, dz, 50, []);
    const got = hits.length ? Math.min(...hits.map((h) => h.t)) : Infinity;
    if (expected === Infinity) assert.equal(hits.length, 0, `ray ${r}: BVH phantom hit`);
    else assert.ok(Math.abs(got - expected) < 1e-6, `ray ${r}: BVH t=${got} brute t=${expected}`);
  }
});

test('accelerated intersect matches three.js on dense geometry', () => {
  // 22-seg box = 5808 tris: over the BVH threshold with a DoubleSide material.
  const geo = new THREE.BoxGeometry(4, 3, 4, 22, 22, 22);
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  mesh.position.set(5, 1.5, -3);
  mesh.rotation.y = 0.7;
  mesh.updateMatrixWorld(true, false);
  bvhResetStats();
  assert.ok(getGeometryBVH(geo));
  assert.ok(bvhStats.builds >= 1);
  const rand = mulberry32(4242);
  for (let r = 0; r < 30; r++) {
    const o = new THREE.Vector3(rand() * 20 - 5, rand() * 6, rand() * 20 - 5);
    const d = new THREE.Vector3(5 - o.x, 1.5 - o.y, -3 - o.z).normalize();
    const refRay = new THREE.Raycaster(o.clone(), d.clone(), 0, 60);
    const expected = refRay.intersectObject(mesh, false);
    const accRay = new THREE.Raycaster(o.clone(), d.clone(), 0, 60);
    const got = intersectObjectsAccelerated(accRay, [mesh], false);
    assert.equal(got.length > 0, expected.length > 0, `ray ${r}: hit mismatch`);
    if (expected.length) {
      assert.ok(Math.abs(got[0].distance - expected[0].distance) < 1e-3,
        `ray ${r}: dist ${got[0].distance} vs ${expected[0].distance}`);
      assert.ok(got[0].point.distanceTo(expected[0].point) < 1e-3, `ray ${r}: point mismatch`);
    }
  }
  // Miss rays agree too.
  const missRay = new THREE.Raycaster(new THREE.Vector3(0, 50, 0), new THREE.Vector3(0, 1, 0), 0, 60);
  assert.deepEqual(intersectObjectsAccelerated(missRay, [mesh], false), []);
});

test('accelerated intersect recursively visits mesh descendants', () => {
  const root = new THREE.Group();
  const meshParent = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  const child = new THREE.Mesh(
    new THREE.BoxGeometry(4, 3, 4, 22, 22, 22),
    new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  child.position.set(0, 0, -5);
  meshParent.add(child);
  root.add(meshParent);
  root.updateMatrixWorld(true);
  const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1), 0, 60);
  const hits = intersectObjectsAccelerated(ray, [root], true);
  assert.ok(hits.some((hit) => hit.object === child));
});

test('heavy bvh wall still blocks and single-sided falls back', () => {  globalThis.window = { location: { search: '' } };
  const heavy = new THREE.Mesh(
    new THREE.BoxGeometry(0.2, 3, 4, 24, 24, 24), // 6912 tris
    new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  heavy.position.set(0.35, 1.5, 0);
  const meshes = new Map([[1, heavy]]);
  const states = new Map([[1, {}]]);
  const collision = createCollisionSystem({ objectMeshes: meshes, objectState: states });
  collision.updateSpatialHash(1);
  assert.ok((states.get(1).triCount || 0) > 5000, `triCount=${states.get(1).triCount}`);
  // NOTE: collision.js runs as a data-URL module with its own bvh instance,
  // so build stats are read off the system (not the file-imported copy).
  const before = collision.bvhStats.builds;
  const blocked = collision.checkCollision(new THREE.Vector3(), new THREE.Vector3(0.1, 0, 0));
  assert.equal(blocked.move.x, 0);
  // #14: the first query must NOT pay a synchronous BVH build on the render
  // path — it falls back to three.js while construction is queued async.
  assert.equal(collision.bvhStats.builds, before, 'no synchronous BVH build on the query path');
  // A FrontSide heavy mesh must NOT take the BVH path (face-culling parity).
  const single = new THREE.Mesh(heavy.geometry, new THREE.MeshBasicMaterial());
  const rc = new THREE.Raycaster(new THREE.Vector3(-5, 1.5, 0), new THREE.Vector3(1, 0, 0), 0, 60);
  bvhResetStats();
  intersectObjectsAccelerated(rc, [single], false);
  assert.equal(bvhStats.builds, 0);
});

test('benchmark recorder aggregates fps, stages, and draws', () => {
  let t = 1000;
  const rec = new BenchRecorder({ seconds: 10, now: () => t });
  rec.start();
  assert.equal(rec.running, true);
  // Warmup samples are excluded from the report.
  rec.sample({ frameGap: 500, perf: { message: 99, collision: 99, cull: 99, pick: 99, render: 99 }, draws: 9999, triangles: 999999 });
  t = 2000; // past the 500ms warmup, inside the 10s window
  for (let i = 0; i < 100; i++) {
    t += 16;
    assert.equal(rec.sample({ frameGap: 16, perf: { message: 1, collision: 2, cull: 3, pick: 4, render: 5 }, draws: 100, triangles: 10000 }), true);
  }
  t += 20000;
  assert.equal(rec.running, false);
  assert.equal(rec.sample({ frameGap: 16, perf: {}, draws: 0, triangles: 0 }), false);
  const s = rec.finish();
  assert.equal(s.frames, 100);
  assert.equal(s.fps, 62.5);
  assert.deepEqual([s.frameMs.avg, s.frameMs.p50, s.frameMs.p95, s.frameMs.max], [16, 16, 16, 16]);
  assert.deepEqual([s.stages.message.avg, s.stages.collision.avg, s.stages.cull.avg, s.stages.pick.avg, s.stages.render.avg], [1, 2, 3, 4, 5]);
  assert.deepEqual([s.draws.avg, s.draws.max], [100, 100]);
  assert.ok(formatBenchSummary(s).startsWith('[bench] 100 frames'));
});

test('benchmark orbit sweeps 0..2PI and honors duration', () => {  let t = 0;
  const rec = new BenchRecorder({ seconds: 10, now: () => t });
  rec.start();
  assert.equal(rec.orbitAngle(), 0);
  t = 5000;
  assert.ok(Math.abs(rec.orbitAngle() - Math.PI) < 1e-9);
  t = 9999;
  assert.ok(rec.orbitAngle() < Math.PI * 2 && rec.running);
  t = 10001;
  assert.equal(rec.running, false);
  assert.equal(rec.orbitAngle(), Math.PI * 2);
  assert.equal(BENCH_DEFAULT_SECONDS, 10);
  assert.equal(BENCH_WARMUP_MS, 500);
});

test('target-omega spin cutoff and local-frame integration', () => {
  assert.equal(isSpinning([0, 0, 1]), true);
  assert.equal(isSpinning([0, 0, 0]), false);
  assert.equal(isSpinning(null), false);
  assert.equal(isSpinning([0.001, 0, 0]), false); // below viewer MAG_CUTOFF
  assert.ok(OMEGA_MIN_MAG_SQ > 0);
  // PI rad/s about z for 1s = half turn from identity.
  const q = new THREE.Quaternion();
  assert.equal(spinStep(q, [0, 0, Math.PI], 1.0), Math.PI);
  assert.ok(Math.abs(q.x) < 1e-6 && Math.abs(q.y) < 1e-6);
  assert.ok(Math.abs(Math.abs(q.z) - 1) < 1e-6 && Math.abs(q.w) < 1e-6);
  // Four quarter-turns close back to identity (double-cover sign-insensitive).
  const q2 = new THREE.Quaternion();
  for (let i = 0; i < 4; i++) spinStep(q2, [0, 0, Math.PI], 0.5);
  assert.ok(Math.abs(Math.abs(q2.w) - 1) < 1e-6);
  // Zero omega leaves the quaternion untouched and reports 0.
  const before = q2.clone();
  assert.equal(spinStep(q2, [0, 0, 0], 1.0), 0);
  assert.deepEqual([q2.x, q2.y, q2.z, q2.w], [before.x, before.y, before.z, before.w]);
  // Local-frame order: spinning about local z after a 90° yaw equals
  // base.multiply(dQ), not dQ.multiply(base).
  const yawed = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
  spinStep(yawed, [0, 0, Math.PI], 0.5);
  const ref = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2)
    .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2));
  assert.ok(yawed.angleTo(ref) < 1e-6);
});

test('texture-anim frame math follows the viewer', () => {
  const A = (m) => Object.assign({ mode: 1, face: -1, sizeX: 0, sizeY: 0, start: 0, length: 0, rate: 1 }, m);
  // Smooth looped scroll (the canonical llSetTextureAnim scroll shape).
  let f = texAnimFrame(A({ mode: 1 | 16 | 2, sizeX: 1, sizeY: 1, rate: 1 }), 0.5);
  assert.equal(f.kind, 'translate');
  assert.ok(Math.abs(f.offS - 0.5) < 1e-9, JSON.stringify(f));
  assert.ok(Math.abs(f.offT) < 1e-9);
  // Looped 4-frame strip wraps: t=5 -> frame 1.
  f = texAnimFrame(A({ mode: 1 | 2, length: 4 }), 5);
  assert.equal(f.offS, 1);
  // 4x2 sprite grid at t=5 -> cell (1,1).
  f = texAnimFrame(A({ mode: 1 | 2, sizeX: 4, sizeY: 2 }), 5);
  assert.deepEqual([f.scaleS, f.scaleT, f.offS, f.offT], [0.25, 0.5, -0.125, -0.25]);
  // Rotate/scale report raw counter values.
  assert.equal(texAnimFrame(A({ mode: 1 | 32 | 16 | 2, length: 2 * Math.PI, rate: 0.5 }), 2).rot, 1.0);
  assert.equal(texAnimFrame(A({ mode: 1 | 64 | 2, length: 4, rate: 2 }), 1.5).scale, 3);
  // Reverse and ping-pong mirrors.
  assert.equal(texAnimFrame(A({ mode: 1 | 4, length: 4 }), 1).offS, 2);
  assert.equal(texAnimFrame(A({ mode: 1 | 8 | 2, length: 4 }), 5).offS, 1);
  // Start offset shifts the counter (even onto a clamped frame, like the viewer).
  assert.equal(texAnimFrame(A({ start: 2 }), 1).offS, 2);
  assert.equal(texAnimFrame(A({ mode: 1 | 2, length: 8, start: 2 }), 1).offS, 3);
  // Activity gate.
  assert.equal(isTexAnimActive(A({ mode: 0 })), false);
  assert.equal(isTexAnimActive(A({ rate: 0 })), false);
  assert.equal(isTexAnimActive(null), false);
  assert.equal(isTexAnimActive(A({})), true);
  // Face selector: -1 (ALL_FACES) and out-of-range mean every face.
  assert.deepEqual(texAnimFaceIndices(-1, 6), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(texAnimFaceIndices(2, 6), [2]);
  assert.deepEqual(texAnimFaceIndices(9, 6), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(texAnimFaceIndices(0, 0), []);
});

test('anim sampler follows viewer bracketing, wrap, and hold', () => {
  const clip = { duration: 2, loop: true, loopIn: 0, loopOut: 2, joints: {
    mHipLeft: { pr: 3, r: [[0, 0, 0, 0, 1], [1, 0.5, 0, 0, 0.866], [2, 0, 0, 0, 1]] },
    mPelvis: { pr: 3, p: [[0, 0, 0.9, 0], [2, 0, 0.95, 0]] } } };
  // Midpoint slerp between identity and the 60-degree key.
  const mid = sampleJoint(clip, 'mHipLeft', 0.5, {});
  assert.ok(Math.abs(mid.q.x - 0.2588) < 1e-3 && Math.abs(mid.q.w - 0.9659) < 1e-3);
  // Position mapped SL (x,y,z) -> three (x,z,-y).
  const p = sampleJoint(clip, 'mPelvis', 1.0, {}).p;
  assert.deepEqual([+p.x.toFixed(4), +p.y.toFixed(4), +p.z.toFixed(4)], [0, 0, -0.925]);
  // Loop wrap agrees with the wrapped time; non-loop holds the last key.
  const a = sampleClip(clip, 2.5), b = sampleClip(clip, 0.5);
  assert.ok(Math.abs(a.mHipLeft.q.x - b.mHipLeft.q.x) < 1e-9);
  assert.ok(Math.abs(sampleClip({ ...clip, loop: false }, 9).mHipLeft.q.z) < 1e-12);
  assert.deepEqual(Object.keys(sampleJoint(clip, 'mNope', 1.0, {})), []);
  // Frame map matches simToThree conventions (-0 normalizes to 0 here).
  const q = slQuatToThree([0, 0, 1, 0], new THREE.Quaternion());
  assert.deepEqual([q.x, q.y, q.z + 0, q.w], [0, 1, 0, 0]);
  const v = slPosToThree([1, 2, 3], new THREE.Vector3());
  assert.deepEqual([v.x, v.y, v.z], [1, 3, -2]);
  assert.equal(clipTime(clip, -5), 0);
  assert.equal(clipTime({ duration: 4, loop: true, loopIn: 1, loopOut: 3 }, 5), 1);
});

test('anim track reconcile, contributors, ease, and blend', () => {
  const t = createAnimTarget();
  let need = reconcileTracks(t, [{ id: 'a', seq: 1 }, { id: 'b', seq: 1 }], 1000, new Map());
  assert.deepEqual(need, ['a', 'b']);
  // Same list again: nothing to fetch.
  assert.deepEqual(reconcileTracks(t, [{ id: 'a', seq: 1 }, { id: 'b', seq: 1 }], 2000, new Map()), []);
  // Sequence bump restarts the clock.
  reconcileTracks(t, [{ id: 'a', seq: 2 }, { id: 'b', seq: 1 }], 3000, new Map());
  assert.equal(t.tracks.get('a').t0, 3000);
  // Vanished ids without clips are dropped outright.
  reconcileTracks(t, [{ id: 'a', seq: 2 }], 4000, new Map());
  assert.deepEqual([...t.tracks.keys()], ['a']);
  // Contributors: highest (priority, seq) first; -1 inherits motion priority.
  const clipA = { priority: 3, easeIn: 0, easeOut: 0, duration: 9, loop: true, joints: { mHipLeft: { pr: 2, r: [] } } };
  const clipC = { priority: 3, easeIn: 0, easeOut: 0, duration: 9, loop: true, joints: { mHipLeft: { pr: -1, r: [] } } };
  t.tracks.get('a').clip = clipA;
  t.tracks.set('c', { seq: 9, t0: 4000, clip: clipC, stopping: null, lastW: 1 });
  let con = jointContributors(t, 'mHipLeft', 5000);
  assert.deepEqual(con.map((c) => c.id), ['c', 'a']); // c wins ties by newer seq
  clipC.priority = 2;
  con = jointContributors(t, 'mHipLeft', 5000);
  assert.deepEqual(con.map((c) => c.id), ['a', 'c']);
  assert.deepEqual(jointContributors(t, 'mUnknownJoint', 5000), []);
  assert.deepEqual([...targetJoints(t)], ['mHipLeft']);
  // Ease-in follows the asset curve (cubic smoothstep over easeIn seconds).
  const ramp = { seq: 1, t0: 10000, clip: { priority: 1, easeIn: 1.0, easeOut: 0, duration: 9, loop: true, joints: {} }, stopping: null };
  assert.equal(trackStatus(ramp, 10000).weight, 0);
  assert.equal(trackStatus(ramp, 10500).weight, 0.5);
  assert.equal(trackStatus(ramp, 11000).weight, 1);
  const instant = { seq: 1, t0: 10000, clip: { priority: 1, easeIn: 0, easeOut: 0, duration: 9, loop: true, joints: {} }, stopping: null };
  assert.equal(trackStatus(instant, 10000).weight, 1);
  // Ease-out retention: a removed track keeps blending while fading.
  reconcileTracks(t, [{ id: 'a', seq: 2 }], 20000, new Map()); // 'c' vanishes, easeOut 0 -> dropped
  assert.deepEqual([...t.tracks.keys()], ['a']);
  t.tracks.get('a').clip.easeOut = 1.0;
  t.tracks.get('a').lastW = 1;
  reconcileTracks(t, [], 21000, new Map());
  assert.ok(t.tracks.has('a'), 'easing-out track retained');
  let st = trackStatus(t.tracks.get('a'), 21500);
  assert.equal(st.phase, 'easeout');
  assert.ok(Math.abs(st.weight - 0.5) < 1e-9, st.weight);
  st = trackStatus(t.tracks.get('a'), 22000);
  assert.equal(st.phase, 'done');
  // Non-loop clips stop themselves so the tail eases out at duration.
  const once = { seq: 1, t0: 30000, clip: { priority: 4, easeIn: 0, easeOut: 1.0, duration: 4, loop: false, joints: {} }, stopping: null, lastW: 1 };
  assert.equal(trackStatus(once, 32000).phase, 'active');
  assert.equal(trackStatus(once, 33000).phase, 'easeout'); // stop began at 4-1=3s
  assert.equal(trackStatus(once, 34000).phase, 'done');
  // Blend: at full weights the first (highest-priority) contributor wins
  // outright; a lone fading contributor blends out of the live pose.
  const qid = new THREE.Quaternion();
  const q90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
  const q180 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI);
  let out = blendRotations([{ q: q90, w: 1 }, { q: q180, w: 1 }], qid, undefined);
  assert.ok(Math.abs(out.angleTo(q90)) < 1e-6, 'takeover by first contributor');
  out = blendRotations([{ q: q90, w: 1 }, { q: q180, w: 0.5 }], qid, undefined);
  assert.ok(Math.abs(out.angleTo(q90)) < 1e-6, 'saturated weights keep the leader');
  out = blendRotations([{ q: q180, w: 0.5 }, { q: qid, w: 1 }], qid, undefined);
  assert.ok(Math.abs(out.angleTo(q90)) < 1e-6, 'mid-fade crossfade is proportional');
  out = blendRotations([{ q: q90, w: 0.25 }], qid, undefined);
  assert.ok(Math.abs(out.angleTo(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 8))) < 1e-6);
  assert.equal(blendRotations([], qid, undefined), null);
  assert.equal(blendRotations([{ q: q90, w: 0 }], qid, undefined), null);
  const v0 = new THREE.Vector3(), v1 = new THREE.Vector3(2, 0, 0), v2 = new THREE.Vector3(0, 4, 0);
  const pv = blendPositions([{ p: v1, w: 1 }, { p: v2, w: 1 }], v0, undefined);
  assert.deepEqual([pv.x, pv.y, pv.z], [2, 0, 0]);
  assert.equal(blendPositions([], v0, undefined), null);
  assert.equal(cubicStep(0), 0);
  assert.equal(cubicStep(1), 1);
  assert.equal(cubicStep(0.5), 0.5);
});

// The texture-clone registry, lifted out of app.js so it can be exercised
// against the real vendored three.js rather than a stand-in.
const textureCloneRegistry = await (async () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const start = src.indexOf('const textureClones = new WeakMap();');
  const end = src.indexOf('function finishTextureDecode');
  assert.ok(start > 0 && end > start, 'texture clone registry not found in app.js');
  return import(asDataModule(src.slice(start, end)
    + '\nexport { registerTextureClone, disposeRegisteredClones };'));
})();

test('cloning a shared texture survives a registered clone that shares its userData', () => {
  const { registerTextureClone } = textureCloneRegistry;
  // makePrimMaterial gives every transformed face its own clone of the one
  // shared Texture, and cloneWithTexXform points that clone's .userData at
  // the *shared* texture's object so readiness/opacity flags stay common.
  // Recording the clone inside that shared userData therefore made it
  // reference itself, and Texture.copy() deep-copies userData through
  // JSON.stringify -- so the second face to want any shared texture threw
  // "Converting circular structure to JSON", killing the whole bridge
  // message batch and leaving the scene untextured.
  const shared = new THREE.Texture();
  shared.userData = { ready: true, opaque: true, waiters: [] };

  const first = shared.clone();
  first.userData = shared.userData;
  registerTextureClone(shared, first);

  assert.doesNotThrow(() => shared.clone(),
    'a second clone of a shared texture must not trip Texture.copy on a userData cycle');
  assert.ok(!('_clones' in shared.userData),
    'clone bookkeeping must stay out of userData, which three.js JSON-copies');
});

test('a texture upgrade disposes chained clones, not just the first generation', () => {
  const { registerTextureClone, disposeRegisteredClones } = textureCloneRegistry;
  // A static face can already be showing a transformed clone, which
  // ensureTexAnimMaterials then clones again for its animated copy. Every
  // generation holds its own GPU allocation sized to the low-res image, so
  // all of them need disposing when the full-res one lands -- a missed one
  // renders as an opaque white patch that no exposure change can fix.
  const disposed = [];
  const track = (tex, name) => {
    const orig = tex.dispose.bind(tex);
    tex.dispose = () => { disposed.push(name); orig(); };
    return tex;
  };
  const shared = track(new THREE.Texture(), 'shared');
  const xform = track(shared.clone(), 'xform');
  registerTextureClone(shared, xform);
  const animated = track(xform.clone(), 'animated');
  registerTextureClone(xform, animated);
  // Texture.needsUpdate is a write-only accessor in three.js; the readable
  // effect of setting it is the per-instance version counter ticking up.
  const before = [xform.version, animated.version];

  disposeRegisteredClones(shared);
  assert.deepEqual(disposed.sort(), ['animated', 'xform'],
    'both clone generations dispose; the source is disposed by its own caller');
  assert.deepEqual([xform.version, animated.version],
    [before[0] + 1, before[1] + 1],
    'disposed clones must be flagged for re-upload');
});

test('the clone walk terminates even if the registry is given a cycle', () => {
  const { registerTextureClone, disposeRegisteredClones } = textureCloneRegistry;
  const a = new THREE.Texture();
  const b = new THREE.Texture();
  registerTextureClone(a, b);
  registerTextureClone(b, a);   // never built this way; the walk must not hang
  let count = 0;
  for (const t of [a, b]) { const d = t.dispose.bind(t); t.dispose = () => { count++; d(); }; }
  disposeRegisteredClones(a);
  assert.equal(count, 1, 'each texture is visited at most once');
});

// The chat keydown handler, lifted from app.js and run against stubs. A brace
// slip here parses fine and only shows up at runtime, so it needs exercising
// rather than eyeballing.
const chatKeydownHandler = (() => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const start = src.indexOf("chatInput.addEventListener('keydown'");
  assert.ok(start > 0, 'chat keydown handler not found in app.js');
  let depth = 0, end = -1;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = src.indexOf(';', i) + 1; break; }
  }
  assert.ok(end > start, 'chat keydown handler is unbalanced');
  const body = src.slice(start, end);
  return (deps) => {
    let captured = null;
    // Attach onto the caller's object rather than a copy, so writes the
    // handler makes (clearing .value, blurring) are visible to the test.
    deps.chatInput.addEventListener = (_evt, fn) => { captured = fn; };
    const scope = { ...deps };
    const names = Object.keys(scope);
    new Function(...names, body)(...names.map((n) => scope[n]));
    return captured;
  };
})();

const runChat = (text, key = 'Enter') => {
  const sent = [];
  const lines = [];
  const input = { value: text, blur() { this.blurred = true; }, blurred: false };
  const handler = chatKeydownHandler({
    chatInput: input,
    parseChatCommand,
    send: (m) => sent.push(m),
    addChatLine: (who, msg) => lines.push(`${who}: ${msg}`),
    addImLine: (_a, msg, _b, label) => lines.push(`IM->${label}: ${msg}`),
    // The /im branch consults the live session table (module-scope
    // `imSessions` in app.js) to reply inside an open session; the harness
    // has no sessions, so it must provide the empty table itself.
    imSessions: new Map(),
    LANDMARKS: [{ name: 'Plaza' }],
    regionSize: [256, 256],
    terrainHeightAt: () => 20,
    // parseChatCommand lower-cases the query before handing it over.
    resolveTpName: (q) => (q === 'plaza'
      ? { label: 'Plaza', pos: [100, 120, 21] } : null),
    resolveImTarget: (n) => (n === 'syra'
      ? { uuid: 'u-1', label: 'Syra', isNPC: false } : null),
    selfChatName: 'Guest User7',
  });
  handler({ key });
  return { sent, lines, input };
};

test('a non-Enter keystroke in the chat box is a no-op, not a crash', () => {
  // The Enter guard once closed 40 lines early, leaving the rest of the body
  // running on every keydown while referring to `command`, which is scoped
  // inside that guard -- so every keystroke threw ReferenceError and chat was
  // unusable. Braces balanced overall, so it parsed and shipped.
  const { sent, lines } = runChat('hello', 'h');
  assert.deepEqual(sent, [], 'a plain keystroke must not send anything');
  assert.deepEqual(lines, [], 'a plain keystroke must not write chat lines');
});

test('plain chat, /im and /tp each reach their own branch', () => {
  const plain = runChat('hello there');
  assert.deepEqual(plain.sent, [{ type: 'chat', message: 'hello there', channel: 0 }]);
  assert.equal(plain.input.value, '', 'the box is cleared after sending');

  // /im and the plain-chat send were nested inside the teleport-name branch by
  // the missing brace, so neither was reachable for a non-teleport command.
  const im = runChat('/im Syra hi there');
  assert.deepEqual(im.sent, [{ type: 'im', targetId: 'u-1', message: 'hi there' }]);
  assert.ok(im.lines.some((l) => l.startsWith('IM->Syra:')));

  const tp = runChat('/tp Plaza');
  assert.equal(tp.sent.length, 1);
  assert.equal(tp.sent[0].type, 'teleport');
  assert.deepEqual([tp.sent[0].x, tp.sent[0].y], [100, 120]);

  const coords = runChat('/tp 10 20');
  assert.equal(coords.sent[0].type, 'teleport');
  assert.deepEqual([coords.sent[0].x, coords.sent[0].y, coords.sent[0].z], [10, 20, 21.5]);
});
