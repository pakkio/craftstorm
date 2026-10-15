import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { createStaticBatcher, BATCH_MAX_TRIS } from '../assets/static_batch.js';

const PROXY = 1;
const std = (opts = {}) => new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, ...opts });

function setup(opts = {}) {
  const scene = new THREE.Scene();
  const batcher = createStaticBatcher({ THREE, scene, proxyLayer: PROXY, ...opts });
  return { scene, batcher };
}

function place(scene, mesh, x = 0, y = 0, z = 0) {
  mesh.position.set(x, y, z);
  scene.add(mesh);
  mesh.updateMatrixWorld(true);
  return mesh;
}

const key = (v) => v.toArray().map((n) => n.toFixed(4)).join(',');
const triKey = (a, b, c) => [key(a), key(b), key(c)].join('|');

// World-space triangles a source mesh draws with `material`, as three.js would.
function sourceTris(mesh, material) {
  const g = mesh.geometry;
  const pos = g.getAttribute('position');
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const ranges = [];
  if (Array.isArray(mesh.material)) {
    for (const gr of g.groups) if (mats[gr.materialIndex] === material) ranges.push([gr.start, gr.count]);
  } else if (mesh.material === material) {
    ranges.push([0, g.index ? g.index.count : pos.count]);
  }
  const out = [];
  const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  for (const [s, c] of ranges) {
    for (let i = s; i < s + c; i += 3) {
      for (let k = 0; k < 3; k++) {
        const vi = g.index ? g.index.getX(i + k) : i + k;
        v[k].fromBufferAttribute(pos, vi).applyMatrix4(mesh.matrixWorld);
      }
      out.push(triKey(...v));
    }
  }
  return out.sort();
}

// World-space triangles the batch draws for every active instance of `material`.
function batchTris(batcher, material) {
  const out = [];
  const m = new THREE.Matrix4();
  const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  for (const b of batcher.batches.values()) {
    if (b.material !== material) continue;
    const bm = b.mesh;
    const idx = bm.geometry.index, pos = bm.geometry.getAttribute('position');
    for (let inst = 0; inst < bm._instanceInfo.length; inst++) {
      const info = bm._instanceInfo[inst];
      if (!info.active) continue;
      bm.getMatrixAt(inst, m);
      const r = bm.getGeometryRangeAt(info.geometryIndex);
      for (let i = r.indexStart; i < r.indexStart + r.indexCount; i += 3) {
        for (let k = 0; k < 3; k++) v[k].fromBufferAttribute(pos, idx.getX(i + k)).applyMatrix4(m);
        out.push(triKey(...v));
      }
    }
  }
  return out.sort();
}

test('static meshes sharing a material in one cell become one batch with identical triangles', () => {
  const { scene, batcher } = setup();
  const mat = std();
  const a = place(scene, new THREE.Mesh(new THREE.SphereGeometry(1, 8, 6), mat), 1, 0, 2);
  const b = place(scene, new THREE.Mesh(new THREE.TorusGeometry(1, 0.3, 6, 12), mat), 5, 1, 3);
  b.rotation.set(0.3, 1.1, 0); b.scale.set(2, 1, 0.5); b.updateMatrixWorld(true);
  assert.equal(batcher.sync(1, a, true), true);
  assert.equal(batcher.sync(2, b, true), true);
  assert.equal(batcher.batches.size, 1);
  assert.deepEqual(batchTris(batcher, mat), [...sourceTris(a, mat), ...sourceTris(b, mat)].sort());
  assert.equal(a.layers.mask, 1 << PROXY, 'source parked off the camera layer');
  const batch = [...batcher.batches.values()][0].mesh;
  assert.ok(batch.isBatchedMesh && batch.parent === scene);
  const hits = [];
  batch.raycast(new THREE.Raycaster(), hits);
  assert.equal(hits.length, 0, 'batches are never picked');
});

test('multi-material faces split per material, same-material faces share a part', () => {
  const { scene, batcher } = setup();
  const red = std({ color: 0xff0000 }), blue = std({ color: 0x0000ff });
  // BoxGeometry: 6 groups, materialIndex 0..5 -> alternate two materials.
  const box = place(scene, new THREE.Mesh(new THREE.BoxGeometry(1, 2, 3), [red, blue, red, blue, red, blue]), 3, 0, 3);
  assert.equal(batcher.sync(7, box, true), true);
  assert.equal(batcher.batches.size, 2);
  assert.equal(batcher.info().parts, 2);
  assert.deepEqual(batchTris(batcher, red), sourceTris(box, red));
  assert.deepEqual(batchTris(batcher, blue), sourceTris(box, blue));
});

test('one batch per material across a region; separate cells beyond it', () => {
  const { scene, batcher } = setup();
  const mat = std();
  batcher.sync(1, place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat), 10, 0, 10), true);
  batcher.sync(2, place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat), 200, 0, 150), true);
  assert.equal(batcher.batches.size, 1);
  batcher.sync(3, place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat), 300, 0, 10), true);
  assert.equal(batcher.batches.size, 2);
});

test('batches reserve memory in proportion to what they hold', () => {
  const { scene, batcher } = setup();
  for (let i = 0; i < 50; i++) batcher.sync(i, place(scene, new THREE.Mesh(new THREE.BoxGeometry(), std()), i, 0, 0), true);
  const inf = batcher.info();
  assert.equal(inf.batches, 50);
  assert.equal(inf.usedVertices, 50 * 24);
  assert.ok(inf.reservedVertices <= 50 * 512, `reserved ${inf.reservedVertices}`);
});

test('a transparent face keeps the whole object out (it would vanish with the source)', () => {
  const { scene, batcher } = setup();
  const glass = std({ transparent: true, opacity: 0.5 });
  const mesh = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), [std(), glass, std(), std(), std(), std()]));
  const mask = mesh.layers.mask;
  assert.equal(batcher.sync(1, mesh, true), false);
  assert.equal(batcher.batches.size, 0);
  assert.equal(mesh.layers.mask, mask);
});

test('an invisible-material face is simply skipped', () => {
  const { scene, batcher } = setup();
  const hidden = std({ visible: false });
  const mat = std();
  const mesh = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), [mat, hidden, mat, mat, mat, mat]));
  assert.equal(batcher.sync(1, mesh, true), true);
  assert.deepEqual(batchTris(batcher, mat), sourceTris(mesh, mat));
  assert.equal(batchTris(batcher, hidden).length, 0);
});

test('a material turning transparent after its texture loads releases the object', () => {
  const { scene, batcher } = setup();
  const mat = std();
  const mesh = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat));
  const mask = mesh.layers.mask;
  batcher.sync(1, mesh, true);
  mat.transparent = true;
  assert.equal(batcher.sync(1, mesh, true), false);
  assert.equal(batcher.batches.size, 0);
  assert.equal(mesh.layers.mask, mask);
});

test('geometry swap (LOD, asset arrival) rebuilds with the new triangles', () => {
  const { scene, batcher } = setup();
  const mat = std();
  const mesh = place(scene, new THREE.Mesh(new THREE.SphereGeometry(1, 6, 4), mat));
  batcher.sync(1, mesh, true);
  mesh.geometry = new THREE.SphereGeometry(1, 16, 12);
  assert.equal(batcher.sync(1, mesh, true), true);
  assert.deepEqual(batchTris(batcher, mat), sourceTris(mesh, mat));
  assert.equal(batcher.info().rebuilds, 1);
});

test('material swap rebuilds into the new material batch', () => {
  const { scene, batcher } = setup();
  const a = std(), b = std();
  const mesh = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), a));
  batcher.sync(1, mesh, true);
  mesh.material = b;
  batcher.sync(1, mesh, true);
  assert.equal(batchTris(batcher, a).length, 0);
  assert.deepEqual(batchTris(batcher, b), sourceTris(mesh, b));
});

test('visibility follows the source and its ancestors', () => {
  const { scene, batcher } = setup();
  const root = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), std()));
  const child = new THREE.Mesh(new THREE.BoxGeometry(), std());
  child.position.set(1, 0, 0);
  root.add(child);
  root.updateMatrixWorld(true);
  batcher.sync(2, child, true);
  const part = () => [...batcher.batches.values()].find((b) => b.material === child.material).mesh;
  assert.equal(part().getVisibleAt(0), true);
  root.visible = false;
  batcher.sync(2, child, true);
  assert.equal(part().getVisibleAt(0), false);
  root.visible = true;
  batcher.sync(2, child, true);
  assert.equal(part().getVisibleAt(0), true);
});

test('a moved source updates its instance matrix', () => {
  const { scene, batcher } = setup();
  const mat = std();
  const mesh = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat), 1, 1, 1);
  batcher.sync(1, mesh, true);
  mesh.position.set(2, 3, 4);
  mesh.updateMatrixWorld(true);
  batcher.sync(1, mesh, true);
  assert.deepEqual(batchTris(batcher, mat), sourceTris(mesh, mat));
});

test('ineligible or released objects go back on their own layer; empty batches leave the scene', () => {
  const { scene, batcher } = setup();
  const mesh = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), std()));
  mesh.layers.set(0);
  batcher.sync(1, mesh, true);
  assert.equal(scene.children.filter((o) => o.isBatchedMesh).length, 1);
  batcher.sync(1, mesh, false);
  assert.equal(mesh.layers.mask, 1);
  assert.equal(scene.children.filter((o) => o.isBatchedMesh).length, 0);
  assert.equal(batcher.has(1), false);
});

test('releaseTree releases a root and its linked children', () => {
  const { scene, batcher } = setup();
  const mat = std();
  const root = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat));
  root.userData._localId = 1;
  const child = new THREE.Mesh(new THREE.BoxGeometry(), mat);
  child.userData._localId = 2;
  root.add(child);
  root.updateMatrixWorld(true);
  batcher.sync(1, root, true);
  batcher.sync(2, child, true);
  batcher.releaseTree(root, (o) => o.userData._localId);
  assert.equal(batcher.info().objects, 0);
  assert.equal(batcher.batches.size, 0);
});

test('batches grow past their initial instance and vertex capacity', () => {
  const { scene, batcher } = setup();
  const mat = std();
  const meshes = [];
  for (let i = 0; i < 300; i++) {
    const m = place(scene, new THREE.Mesh(new THREE.SphereGeometry(0.3, 10, 8), mat), (i % 20) * 2, 0, Math.floor(i / 20) * 2);
    meshes.push(m);
    assert.equal(batcher.sync(i, m, true), true);
  }
  assert.equal(batcher.batches.size, 1);
  assert.deepEqual(batchTris(batcher, mat), meshes.flatMap((m) => sourceTris(m, mat)).sort());
  // Free half and refill: deleted ranges are reclaimed (optimize() compacts
  // and rewrites indices), triangles stay exact.
  let optimized = 0;
  const realOptimize = THREE.BatchedMesh.prototype.optimize;
  THREE.BatchedMesh.prototype.optimize = function () { optimized++; return realOptimize.call(this); };
  for (let i = 0; i < 300; i += 2) batcher.sync(i, meshes[i], false);
  for (let i = 0; i < 300; i += 2) {
    meshes[i].geometry = new THREE.SphereGeometry(0.3, 24, 16);   // bigger: forces the reclaim
    batcher.sync(i, meshes[i], true);
  }
  THREE.BatchedMesh.prototype.optimize = realOptimize;
  assert.ok(optimized > 0, 'the reclaim path actually ran');
  assert.deepEqual(batchTris(batcher, mat), meshes.flatMap((m) => sourceTris(m, mat)).sort());
});

test('heavy meshes, skinned meshes and non-indexed geometry', () => {
  const { scene, batcher } = setup();
  const mat = std();
  const heavy = place(scene, new THREE.Mesh(new THREE.SphereGeometry(1, 128, 64), mat));
  assert.ok(heavy.geometry.index.count / 3 > BATCH_MAX_TRIS);
  assert.equal(batcher.sync(1, heavy, true), false);
  const flat = place(scene, new THREE.Mesh(new THREE.BoxGeometry().toNonIndexed(), mat));
  assert.equal(batcher.sync(2, flat, true), true);
  assert.deepEqual(batchTris(batcher, mat), sourceTris(flat, mat));
});

test('adds respect the slice deadline; already-batched objects still sync', () => {
  let t = 0;
  const { scene, batcher } = setup({ now: () => t });
  const mat = std();
  const a = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat));
  const b = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat), 2, 0, 0);
  batcher.setDeadline(10);
  assert.equal(batcher.sync(1, a, true), true);
  t = 20;
  assert.equal(batcher.sync(2, b, true), false, 'over budget: stays a normal mesh this pass');
  a.position.set(5, 0, 0); a.updateMatrixWorld(true);
  assert.equal(batcher.sync(1, a, true), true);
  assert.deepEqual(batchTris(batcher, mat), sourceTris(a, mat));
});

test('another owner moving the source layer hides its batch instance without corrupting the saved layer', () => {
  const { scene, batcher } = setup();
  const mat = std();
  const mesh = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), mat));
  batcher.sync(1, mesh, true);
  const bm = [...batcher.batches.values()][0].mesh;
  // perf tool: save mask, hide on 31
  const saved = mesh.layers.mask;
  mesh.layers.set(31);
  batcher.sync(1, mesh, true);
  assert.equal(bm.getVisibleAt(0), false, 'hidden object is not drawn by its batch');
  assert.ok(mesh.layers.isEnabled(31) && !mesh.layers.isEnabled(PROXY), 'their mask is left alone');
  // released while hidden (e.g. it got selected), then the tool restores
  batcher.sync(1, mesh, false);
  mesh.layers.mask = saved;
  batcher.sync(1, mesh, false);
  assert.equal(mesh.layers.mask, 1, 'back on the camera layer, not stranded on the proxy layer');
  // restore without a release in between: drawn again
  batcher.sync(1, mesh, true);
  const saved2 = mesh.layers.mask;
  mesh.layers.set(31);
  batcher.sync(1, mesh, true);
  mesh.layers.mask = saved2;
  batcher.sync(1, mesh, true);
  const bm2 = [...batcher.batches.values()][0].mesh;
  assert.equal(bm2.getVisibleAt(0), true);
  batcher.sync(1, mesh, false);
  assert.equal(mesh.layers.mask, 1);
});

test('an object already parked never records the proxy layer as its own', () => {
  const { scene, batcher } = setup();
  const mesh = place(scene, new THREE.Mesh(new THREE.BoxGeometry(), std()));
  mesh.layers.set(PROXY);
  batcher.sync(1, mesh, true);
  batcher.sync(1, mesh, false);
  assert.equal(mesh.layers.mask, 1);
});
