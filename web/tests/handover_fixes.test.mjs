import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { BridgeClient } from '../runtime/bridge_client.js';
import { VoiceClient } from '../voice/voice_client.js';
import { intersectObjectsAccelerated, peekGeometryBVH, queueGeometryBVH, bvhBuildStats, buildBVH, buildSerializedBVH, attachSerializedBVH, BVH_MAX_HITS_PER_MESH } from '../assets/bvh.js';
import { MeshBVH } from '../vendor/three-mesh-bvh.module.js';

class FakeSocket {
  static OPEN = 1;
  constructor() { this.readyState = 0; }
  close() { this.readyState = 3; }
}

// #1: stale WebSocket events must not touch the new connection.
test('stale socket message and close are ignored after reconnect', async () => {
  let closes = 0;
  const client = new BridgeClient({ WebSocketImpl: FakeSocket, onClose: () => { closes++; } });
  let pending = client.connect('ws://first');
  const first = client.socket;
  first.readyState = 1; first.onopen();
  await pending;
  pending = client.connect('ws://second');
  const second = client.socket;
  second.readyState = 1; second.onopen();
  await pending;
  first.onmessage({ data: JSON.stringify({ type: 'object', localId: 99 }) });
  first.onclose({ code: 1000 });
  assert.equal(client.isOpen, true);
  assert.equal(closes, 0);
  assert.equal(client.queue.length, 0);
});

test('connect promise rejects when its own socket closes before open', async () => {
  const client = new BridgeClient({ WebSocketImpl: FakeSocket, onClose: () => {} });
  const pending = client.connect('ws://x');
  const sock = client.socket;
  sock.onclose({ code: 1006 });
  await assert.rejects(pending);
});

// #2: voice rejoin restarts negotiation; late old responses are dropped.
test('voice rejoin tears down and negotiates a fresh call', async () => {
  const voice = new VoiceClient({ onState() {}, send() {}, capsAvailable: () => true });
  voice.state = 'on';
  let negotiations = 0;
  voice._negotiate = async () => { negotiations++; };
  voice.pc = { close() {} };
  // Keep getUserMedia/localStream out of it: reuse existing stream object.
  voice.localStream = { getAudioTracks: () => [], getTracks: () => [] };
  await voice.rejoin();
  assert.equal(negotiations, 1);
  assert.equal(voice.state, 'on');
});

test('late capability response from a torn-down call is ignored', async () => {
  const voice = new VoiceClient({ onState() {}, send() {} });
  const p = voice.callCap('ProvisionVoiceAccountRequest', '<llsd/>');
  const id = [...voice._pendingCaps.keys()][0];
  const gen = voice._generation;
  await voice._teardown(true);
  assert.ok(voice._generation !== gen);
  assert.equal(voice.onCapResponse({ id, ok: true }), false);
  await assert.rejects(p, /torn down/);
});

test('voice rejoin works while joining and preserves multiagent P2P calls', async () => {
  const voice = new VoiceClient({ onState() {}, send() {}, capsAvailable: () => true });
  voice.state = 'joining';
  voice.channelType = 'local';
  let negotiations = 0;
  voice._negotiate = async () => { negotiations++; };
  voice.localStream = { getAudioTracks: () => [], getTracks: () => [] };
  await voice.rejoin();
  assert.equal(negotiations, 1);
  assert.equal(voice.state, 'on');

  // Walking across a parcel boundary during a P2P call must not drop the call.
  voice.channelType = 'multiagent';
  await voice.rejoin();
  assert.equal(negotiations, 1);
});

// #12: small uniform scale must match three.js; #14: unbuilt heavy mesh falls
// back to three.js instead of blocking on a synchronous BVH build.
test('heavy sphere at scale 0.05 hits identically via BVH and three.js', () => {
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(1, 64, 48),
    new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  mesh.scale.setScalar(0.05);
  mesh.updateMatrixWorld(true);
  const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, -1), 0, 2);
  const expected = ray.intersectObject(mesh, false);
  assert.ok(expected.length > 0);
  const accelerated = intersectObjectsAccelerated(ray, [mesh], false);
  assert.equal(accelerated.length, expected.length);
  assert.ok(Math.abs(accelerated[0].distance - expected[0].distance) < 1e-3);
});

// Worker protocol: bvh_worker.js builds on COPIES of the arrays and bvh.js
// attaches the result to the live geometry. Run exactly that (copy, build,
// structured-clone, attach) and require every ray to agree with stock
// three.js, with the live index left byte-for-byte untouched. A tree whose
// leaves assume a reordered index fails this on most rays.
function workerRoundTrip(geo) {
  const positions = geo.attributes.position.array.slice();
  const index = geo.index ? geo.index.array.slice() : null;
  const { serialized } = buildSerializedBVH(positions, index);
  return attachSerializedBVH(geo, structuredClone(serialized));
}

function assertMatchesThree(mesh, rays = 300) {
  let seed = 7;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  mesh.updateMatrixWorld(true);
  let rayHits = 0;
  for (let i = 0; i < rays; i++) {
    const origin = new THREE.Vector3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).setLength(5);
    const target = new THREE.Vector3(rand() - 0.5, rand() - 0.5, rand() - 0.5);
    const rc = new THREE.Raycaster(origin, target.sub(origin).normalize(), 0, 20);
    const expected = rc.intersectObject(mesh, false);
    const got = intersectObjectsAccelerated(rc, [mesh], false);
    assert.equal(got.length, expected.length, `ray ${i}: hit count`);
    for (let h = 0; h < got.length; h++) {
      assert.ok(Math.abs(got[h].distance - expected[h].distance) < 1e-4, `ray ${i} hit ${h}: distance`);
      assert.equal(got[h].faceIndex, expected[h].faceIndex, `ray ${i} hit ${h}: faceIndex`);
    }
    if (expected.length) rayHits++;
  }
  assert.ok(rayHits > rays / 4, 'enough rays actually hit the mesh');
}

// bvh_worker.js is a module worker, and workers don't see the page's import
// map: every module it can reach must use relative specifiers only. The
// npm three-mesh-bvh bundle imports bare 'three', so re-vendoring it without
// rewriting that line to './three.module.js' kills the worker (builds then
// silently fall back to the main thread).
test('modules reachable from the BVH worker have no bare import specifiers', async () => {
  const fs = await import('node:fs');
  const files = ['assets/bvh_worker.js', 'assets/bvh.js', 'vendor/three-mesh-bvh.module.js',
    'vendor/three.module.js', 'vendor/three.core.js'];
  const spec = /^(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]|^\}\s*from\s*['"]([^'"]+)['"]|^import\s*['"]([^'"]+)['"]/gm;
  for (const f of files) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(spec)) {
      const s = m[1] || m[2] || m[3];
      assert.ok(s.startsWith('./') || s.startsWith('../'), `${f} imports bare '${s}'`);
    }
  }
});

const doubleSided = () => new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });

test('worker-built BVH on indexed geometry matches three.js and keeps the index', () => {
  const geo = new THREE.TorusKnotGeometry(1, 0.3, 400, 32);
  const indexBefore = geo.index.array.slice();
  const bvh = workerRoundTrip(geo);
  assert.ok(bvh instanceof MeshBVH);
  assert.equal(peekGeometryBVH(geo), bvh);
  assert.deepEqual(geo.index.array, indexBefore);
  assertMatchesThree(new THREE.Mesh(geo, doubleSided()));
});

test('worker-built BVH on non-indexed geometry matches three.js and adds no index', () => {
  const geo = new THREE.TorusKnotGeometry(1, 0.3, 200, 24).toNonIndexed();
  workerRoundTrip(geo);
  assert.equal(geo.index, null);
  assertMatchesThree(new THREE.Mesh(geo, doubleSided()));
});

test('worker-built BVH on multi-material geometry keeps groups intact', () => {
  const geo = new THREE.TorusKnotGeometry(1, 0.3, 400, 32);
  const half = Math.floor(geo.index.count / 6) * 3;
  geo.addGroup(0, half, 0);
  geo.addGroup(half, geo.index.count - half, 1);
  const indexBefore = geo.index.array.slice();
  workerRoundTrip(geo);
  assert.deepEqual(geo.index.array, indexBefore);
  assertMatchesThree(new THREE.Mesh(geo, [doubleSided(), doubleSided()]));
});

// 40 stacked 1x1 sheets of 200 triangles each (8000 tris): a ray through
// the stack has 40 real hits; the BVH path must hand back only the nearest
// BVH_MAX_HITS_PER_MESH of them, in order.
test('BVH path caps hits per heavy mesh to the nearest ones', () => {
  const sheet = new THREE.PlaneGeometry(1, 1, 10, 10).toNonIndexed().attributes.position.array;
  const layers = 40;
  const positions = new Float32Array(sheet.length * layers);
  for (let l = 0; l < layers; l++) {
    for (let i = 0; i < sheet.length; i += 3) {
      const o = l * sheet.length + i;
      positions[o] = sheet[i]; positions[o + 1] = sheet[i + 1]; positions[o + 2] = -l * 0.1;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const mesh = new THREE.Mesh(geo, doubleSided());
  mesh.updateMatrixWorld(true);
  assert.ok(buildBVH(geo));
  workerRoundTrip(geo);
  const rc = new THREE.Raycaster(new THREE.Vector3(0.123, 0.217, 1), new THREE.Vector3(0, 0, -1), 0, 20);
  assert.equal(rc.intersectObject(mesh, false).length, layers);
  const got = intersectObjectsAccelerated(rc, [mesh], false);
  assert.equal(got.length, BVH_MAX_HITS_PER_MESH);
  for (let i = 0; i < got.length; i++) assert.ok(Math.abs(got[i].distance - (1 + i * 0.1)) < 1e-4);
});

test('a BVH raycast that throws falls back to three.js instead of dropping the mesh', () => {
  const geo = new THREE.TorusKnotGeometry(1, 0.3, 400, 32);
  workerRoundTrip(geo);
  geo.boundsTree.raycastObject3D = () => { throw new Error('boom'); };
  const mesh = new THREE.Mesh(geo, doubleSided());
  mesh.updateMatrixWorld(true);
  const rc = new THREE.Raycaster(new THREE.Vector3(0, 5, 0), new THREE.Vector3(0, -1, 0), 0, 20);
  const expected = rc.intersectObject(mesh, false);
  assert.ok(expected.length > 0);
  const got = intersectObjectsAccelerated(rc, [mesh], false);
  assert.equal(got.length, expected.length);
  assert.ok(Math.abs(got[0].distance - expected[0].distance) < 1e-6);
});

test('sync main-thread BVH matches three.js and keeps the index', () => {
  const geo = new THREE.TorusKnotGeometry(1, 0.3, 400, 32);
  const indexBefore = geo.index.array.slice();
  assert.ok(buildBVH(geo) instanceof MeshBVH);
  assert.deepEqual(geo.index.array, indexBefore);
  assertMatchesThree(new THREE.Mesh(geo, doubleSided()));
});

test('unbuilt heavy geometry falls back until the queued build lands', async () => {
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(1, 64, 48),
    new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  mesh.updateMatrixWorld(true);
  assert.equal(peekGeometryBVH(mesh.geometry), null);
  queueGeometryBVH(mesh.geometry);
  // First query: falls back to three.js (returns hits, records fallback).
  const before = bvhBuildStats.fallback;
  const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1), 0, 10);
  const hits = intersectObjectsAccelerated(ray, [mesh], false);
  assert.ok(hits.length > 0);
  assert.ok(bvhBuildStats.fallback > before);
});
