import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { quadHomography, quadMatrix3d, faceCornersLocal } from '../ui/media.js';

const apply = (H, u, v) => {
  const w = H.g * u + H.h * v + 1;
  return { x: (H.a * u + H.b * v + H.c) / w, y: (H.d * u + H.e * v + H.f) / w };
};
const near = (p, q) => Math.abs(p.x - q.x) < 1e-6 && Math.abs(p.y - q.y) < 1e-6;

test('square-to-quad homography hits all four corners (perspective and affine)', () => {
  const persp = [{ x: 100, y: 80 }, { x: 420, y: 120 }, { x: 400, y: 380 }, { x: 90, y: 300 }];
  const affine = [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 260, y: 100 }, { x: 60, y: 100 }];
  for (const q of [persp, affine]) {
    const H = quadHomography(...q);
    assert.ok(near(apply(H, 0, 0), q[0]) && near(apply(H, 1, 0), q[1]));
    assert.ok(near(apply(H, 1, 1), q[2]) && near(apply(H, 0, 1), q[3]));
  }
  assert.equal(quadHomography({ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }), null);
});

test('matrix3d places a w x h element corner-for-corner on the quad', () => {
  const q = [{ x: 100, y: 80 }, { x: 420, y: 120 }, { x: 400, y: 380 }, { x: 90, y: 300 }];
  const css = quadMatrix3d(1024, 768, ...q);
  const m = css.slice(9, -1).split(',').map(Number);   // column-major
  const at = (x, y) => {
    const X = m[0] * x + m[4] * y + m[12], Y = m[1] * x + m[5] * y + m[13], W = m[3] * x + m[7] * y + m[15];
    return { x: X / W, y: Y / W };
  };
  assert.ok(near(at(0, 0), q[0]));
  assert.ok(Math.abs(at(1024, 0).x - q[1].x) < 1e-3 && Math.abs(at(1024, 768).y - q[2].y) < 1e-3);
  assert.ok(Math.abs(at(0, 768).x - q[3].x) < 1e-3);
});

test('face corners come from the face group by UV corner (tl, tr, br, bl)', () => {
  // Two faces; face 1 is a quad at z=2 with v=1 along the top edge.
  const geo = new THREE.BufferGeometry();
  const pos = [0,0,0, 1,0,0, 0,1,0, 1,1,0,   -1,3,2, 1,3,2, -1,1,2, 1,1,2];
  const uv  = [0,0, 1,0, 0,1, 1,1,           0,1, 1,1, 0,0, 1,0];
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex([0,1,2, 1,3,2, 4,6,5, 5,6,7]);
  geo.addGroup(0, 6, 0); geo.addGroup(6, 6, 1);
  assert.deepEqual(faceCornersLocal(geo, 1), [[-1, 3, 2], [1, 3, 2], [1, 1, 2], [-1, 1, 2]]);
  assert.equal(faceCornersLocal(geo, 4), null, 'no group for that face');
  assert.equal(faceCornersLocal(new THREE.BoxGeometry(1, 1, 1).clearGroups() && new THREE.BufferGeometry(), 0), null);
});

test('app.js wires object_media, the per-frame update and the page host', () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(src, /case 'object_media':\s*mediaLayer\.setFaces\(msg\.localId, msg\.faces\);/);
  assert.match(src, /mediaLayer\.update\(\);\s*renderer\.render\(scene, xrMode\?\.active \? xrMode\.camera : camera\);/);
  assert.match(src, /function killObject\(localId\) \{\s*mediaLayer\.remove\(localId\);/);
  assert.match(src, /pageHost: location\.hostname/);
});
