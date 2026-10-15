import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { BridgeClient } from '../runtime/bridge_client.js';
import { VoiceClient } from '../voice/voice_client.js';
import { intersectObjectsAccelerated, peekGeometryBVH, queueGeometryBVH, bvhBuildStats, buildBVH } from '../assets/bvh.js';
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

// Worker protocol: bvh_worker.js posts MeshBVH.serialize() and bvh.js
// deserializes onto the live geometry. Prove the round-trip keeps hits.
test('MeshBVH serialize/deserialize round-trip keeps raycast hits', () => {
  const geo = new THREE.SphereGeometry(1, 16, 12);
  const bvh = buildBVH(geo);
  assert.ok(bvh instanceof MeshBVH);
  const serialized = MeshBVH.serialize(bvh);
  const back = MeshBVH.deserialize(serialized, geo, { setIndex: false });
  assert.ok(back instanceof MeshBVH);
  const ray = new THREE.Ray(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
  const a = bvh.raycast(ray, THREE.DoubleSide, 0, 10);
  const c = back.raycast(ray, THREE.DoubleSide, 0, 10);
  assert.ok(a.length > 0);
  assert.equal(c.length, a.length);
  assert.ok(Math.abs(c[0].distance - a[0].distance) < 1e-6);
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
