import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as THREE from '../vendor/three.module.js';
import { pbrFaces, pbrSignature, resolvePbr, isIdentityTransform, khrUvMatrix, fillSkyEquirect } from '../assets/pbr_material.js';
import { buildTextureUrl } from '../assets/texture_format.js';

const A = '11111111-1111-1111-1111-111111111111', B = '22222222-2222-2222-2222-222222222222';
const NONE = 'ffffffff-ffff-ffff-ffff-ffffffffffff', NULL = '00000000-0000-0000-0000-000000000000';
const ident = () => ({ o: [0, 0], s: [1, 1], r: 0 });
const asset = () => ({ tex: [A, A, null, A], ti: [ident(), ident(), ident(), ident()], bc: [1, 1, 1, 1], ec: [0, 0, 0],
  mf: 1, rf: 1, am: 0, ac: 0.5, ds: false });

test('faces are sparse and the signature follows the overrides', () => {
  const msg = { pbr: [[2, A], [0, B], [1, NULL]], pbrOv: { 2: { rf: 0.5 } } };
  const f = pbrFaces(msg);
  assert.equal(f[0].id, B); assert.equal(f[1], undefined); assert.deepEqual(f[2].ov, { rf: 0.5 });
  assert.notEqual(pbrSignature(f), pbrSignature(pbrFaces({ pbr: msg.pbr })));
  assert.equal(pbrSignature(pbrFaces({})), '');
});

test('overrides: null keeps, the ffff id removes, values replace', () => {
  const r = resolvePbr(asset(), { tex: [null, NONE, B, NULL], mf: 0, bc: [0, 0.5, 1, 1], am: 2, ti: [null, { s: [2, 2] }] });
  assert.deepEqual(r.tex, [A, null, B, A]);
  assert.equal(r.mf, 0); assert.equal(r.rf, 1); assert.equal(r.am, 2);
  assert.deepEqual(r.bc, [0, 0.5, 1, 1]);
  assert.deepEqual(r.ti[1], { o: [0, 0], s: [2, 2], r: 0 });
  assert.deepEqual(resolvePbr(asset(), null), asset());
});

test('uv matrix agrees with the viewer shader (textureUtilV.glsl)', () => {
  const viewer = (u, v, { o, s, r }) => {
    const x = u * s[0], y = (1 - v) * s[1];
    return [Math.cos(r) * x + Math.sin(r) * y + o[0], 1 - (-Math.sin(r) * x + Math.cos(r) * y + o[1])];
  };
  for (const t of [ident(), { o: [0.1, 0.3], s: [2, 3], r: 0 }, { o: [0.2, -0.4], s: [2, 0.5], r: 0.7 }]) {
    const m = new THREE.Matrix3().set(...khrUvMatrix(t));
    for (const [u, v] of [[0, 0], [1, 0], [0.3, 0.8]]) {
      const got = new THREE.Vector2(u, v).applyMatrix3(m), want = viewer(u, v, t);
      assert.ok(Math.abs(got.x - want[0]) < 1e-6 && Math.abs(got.y - want[1]) < 1e-6, `${JSON.stringify(t)} ${u},${v}`);
    }
  }
  assert.ok(isIdentityTransform(ident()));
});

test('sky: ground below, zenith above, glow towards the sun', () => {
  const w = 32, h = 16;
  const px = fillSkyEquirect(new Float32Array(w * h * 4), w, h,
    { zenith: [0, 0, 1], horizon: [0.5, 0.5, 0.5], ground: [0, 1, 0], glow: [1, 0, 0], sunDir: [1, 0, 0] });
  const at = (x, y) => [...px.slice((y * w + x) * 4, (y * w + x) * 4 + 3)];
  assert.ok(at(0, 0)[1] > 0.9); assert.ok(at(0, h - 1)[2] > 0.9);
  assert.ok(at(w / 2, h / 2)[0] > at(0, h / 2)[0] + 0.5);
});

test('suffixed ids use the data format', () => {
  assert.match(buildTextureUrl(`${A}#lin`, 512, 'webp'), new RegExp(`^/texture/${A}\\?edge=1024&format=data&cb=`));
  assert.match(buildTextureUrl(`${A}#rgb`, 128, 'webp'), /edge=128&format=data/);
  assert.doesNotMatch(buildTextureUrl(A, 512, 'webp'), /edge|data/);
});

test('app.js: eviction sees every PBR slot and PBR prims are not instanced', () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(src, /PBR_SLOTS = \['map', 'normalMap', 'roughnessMap', 'emissiveMap'\]/);
  assert.match(src, /for \(const slot of PBR_SLOTS\) \{\s+const mp = m\[slot\]/);
  assert.match(src, /if \(material\.userData\.pbr\) return null/);
});
