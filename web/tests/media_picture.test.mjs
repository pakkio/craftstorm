import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { pictureQuadGeometry, createMediaLayer, PICTURE_REFRESH_MS, PICTURE_BRIGHTNESS } from '../ui/media.js';

test('picture quad faces outward, with the top of the image along the top edge', () => {
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  // A wall in the XY plane, seen from +Z: tl, tr, br, bl.
  const geo = pictureQuadGeometry(THREE, [V(0, 2, 0), V(2, 2, 0), V(2, 0, 0), V(0, 0, 0)]);
  const pos = geo.attributes.position, idx = geo.index, uv = geo.attributes.uv;
  assert.equal(uv.getX(0), 0); assert.equal(uv.getY(0), 1);   // tl
  assert.equal(uv.getX(2), 1); assert.equal(uv.getY(2), 0);   // br
  for (let i = 0; i < 4; i++) assert.ok(pos.getZ(i) > 0, 'pushed off the face, toward the viewer');
  for (let t = 0; t < idx.count; t += 3) {
    const a = new THREE.Vector3().fromBufferAttribute(pos, idx.getX(t));
    const b = new THREE.Vector3().fromBufferAttribute(pos, idx.getX(t + 1));
    const c = new THREE.Vector3().fromBufferAttribute(pos, idx.getX(t + 2));
    const n = b.sub(a).cross(c.sub(a));
    assert.ok(n.z > 0, 'front side points outward');
  }
});

function harness() {
  const created = [];
  globalThis.document = { createElement: () => {
    const el = { style: {}, appendChild() {}, append() {}, addEventListener() {}, setAttribute() {},
      remove() { el.removed = true; } };
    created.push(el);
    return el;
  } };
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 500);
  camera.position.set(0.5, 0.5, 5);
  camera.updateMatrixWorld();
  // One face (materialIndex 1) facing the camera.
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 1, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 0, 0, 1, 0], 2));
  geo.setIndex([0, 2, 1, 1, 2, 3]);
  geo.addGroup(0, 6, 1);
  const prim = new THREE.Mesh(geo);
  const requests = [], opened = [];
  let clock = 1000;
  const layer = createMediaLayer({ THREE, camera, renderer: { domElement: { clientWidth: 800, clientHeight: 600 } },
    container: { appendChild() {} }, objectMeshes: new Map([[7, prim]]), objectState: new Map(), pickRoots: [],
    pickLocalId: new Map(), intersect: () => [], scene, now: () => clock,
    loadTexture: (url, done, failed) => requests.push({ url, done, failed }), openUrl: (u) => opened.push(u) });
  const quads = () => scene.children.filter((c) => c.name === 'media-picture');
  const tick = (ms = 1000) => { clock += ms; layer.update(clock); };
  return { layer, requests, opened, created, quads, tick, camera };
}

const refused = () => ({ face: 1, url: 'https://x.example/', originalUrl: 'https://x.example/orig',
  frameable: false, snapshot: '/media-snapshot/k.jpg' });

test('a refused page becomes a picture in the scene, not an element over the canvas', () => {
  const h = harness();
  h.layer.setFaces(7, [refused()]);
  h.tick();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, '/media-snapshot/k.jpg');
  assert.equal(h.quads().length, 1);
  assert.equal(h.quads()[0].visible, false, 'hidden until the picture arrives');
  assert.equal(h.layer.openPicture(7), false, 'nothing to click yet');
  const texture = new THREE.Texture();
  h.requests[0].done(texture);
  assert.equal(h.quads()[0].visible, true);
  assert.equal(h.quads()[0].material.map, texture);
  assert.equal(h.quads()[0].material.toneMapped, true, 'tone mapped like the scene');
  const color = h.quads()[0].material.color;
  assert.ok(Math.abs(color.r - PICTURE_BRIGHTNESS) < 1e-6 && color.g === color.r && color.b === color.r,
    `a grey at ${PICTURE_BRIGHTNESS}, not black or full white (got ${color.getHexString()})`);
  assert.ok(PICTURE_BRIGHTNESS > 0.3 && PICTURE_BRIGHTNESS < 1);
  assert.equal(h.layer.stats.shown, 0);
  assert.equal(h.layer.openPicture(7), true);
  assert.deepEqual(h.opened, ['https://x.example/orig']);
});

test('a picture refreshes on its timer and keeps the old one if the refresh fails', () => {
  const h = harness();
  h.layer.setFaces(7, [refused()]);
  h.tick();
  const first = new THREE.Texture();
  h.requests[0].done(first);
  h.tick();
  assert.equal(h.requests.length, 1, 'no refresh yet');
  h.tick(PICTURE_REFRESH_MS);
  assert.equal(h.requests.length, 2);
  assert.match(h.requests[1].url, /\?t=\d+$/);
  h.requests[1].failed(new Error('503'));
  h.tick();
  assert.equal(h.quads()[0].material.map, first);
  assert.equal(h.layer.stats.pictures, 1);
});

test('no picture available falls back to the placeholder element', () => {
  const h = harness();
  h.layer.setFaces(7, [refused()]);
  h.tick();
  h.requests[0].failed(new Error('503'));
  h.tick();
  assert.equal(h.layer.stats.pictures, 0);
  assert.equal(h.quads().length, 0);
  assert.equal(h.layer.stats.shown, 1);
});

test('moving out of range or removing the prim frees the picture', () => {
  const h = harness();
  h.layer.setFaces(7, [refused()]);
  h.tick();
  const texture = new THREE.Texture();
  let disposed = false;
  texture.addEventListener('dispose', () => { disposed = true; });
  h.requests[0].done(texture);
  h.camera.position.set(0.5, 0.5, 500);
  h.tick();
  assert.equal(h.quads().length, 0);
  assert.equal(disposed, true);
  h.camera.position.set(0.5, 0.5, 5);
  h.tick();
  assert.equal(h.quads().length, 1, 'comes back');
  h.layer.remove(7);
  assert.equal(h.quads().length, 0);
});

test('pictureHit finds the picture under the ray, not the prim behind it', () => {
  const h = harness();
  h.layer.setFaces(7, [refused()]);
  h.tick();
  h.requests[0].done(new THREE.Texture());
  const rc = new THREE.Raycaster();
  rc.set(new THREE.Vector3(0.5, 0.5, 5), new THREE.Vector3(0, 0, -1));
  const hit = h.layer.pictureHit(rc);
  assert.ok(hit && hit.lid === 7 && hit.distance > 4 && hit.distance < 5.1);
  rc.set(new THREE.Vector3(5, 5, 5), new THREE.Vector3(0, 0, -1));
  assert.equal(h.layer.pictureHit(rc), null, 'a ray that misses the picture hits nothing');
});
