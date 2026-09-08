import assert from 'node:assert/strict';
import test from 'node:test';
import { sculptGridPositions, computeIndexedNormals } from '../assets/sculpt_build.js';

const flatMap = (w, h, v) => {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    px[i * 4] = v; px[i * 4 + 1] = v; px[i * 4 + 2] = v; px[i * 4 + 3] = 255;
  }
  return px;
};

test('white sculpt map displaces every vertex to the same corner', () => {
  // sculptType 8: stitching 0, so no seam remapping -- every vertex reads a
  // real pixel (type 1 would remap the seam row out of bounds, which reads 0
  // by design, exactly as the original loop did).
  const { pos, uv, idx, index32 } = sculptGridPositions(
    flatMap(4, 4, 255), 4, 4, 4, 4, 8, 0, [2, 2, 2]);
  assert.equal(pos.length, 16 * 3);
  assert.equal(uv.length, 16 * 2);
  assert.equal(idx.length, 9 * 6);
  assert.equal(index32, false);
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(pos[i * 3] - 1) < 1e-6, `vx ${i}`);
    assert.ok(Math.abs(pos[i * 3 + 1] - 1) < 1e-6, `vy ${i}`);
    assert.ok(Math.abs(pos[i * 3 + 2] + 1) < 1e-6, `vz ${i}`);
  }
});

test('mirror flag flips x and the triangle winding', () => {
  const plain = sculptGridPositions(flatMap(4, 4, 255), 4, 4, 4, 4, 1, 0, [2, 2, 2]);
  const mirrored = sculptGridPositions(flatMap(4, 4, 255), 4, 4, 4, 4, 1, 0x40, [2, 2, 2]);
  assert.ok(Math.abs(mirrored.pos[0] + 1) < 1e-6);
  assert.notDeepEqual([...mirrored.idx.slice(0, 6)], [...plain.idx.slice(0, 6)]);
  // (a,c,b)/(b,c,d) without mirror, (a,b,c)/(b,d,c) with mirror.
  assert.deepEqual([...plain.idx.slice(0, 6)], [0, 4, 1, 1, 4, 5]);
  assert.deepEqual([...mirrored.idx.slice(0, 6)], [0, 1, 4, 1, 5, 4]);
});

test('invert flag samples the map columns reversed', () => {
  const w = 8, h = 4;
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px[i] = Math.round((x / (w - 1)) * 255); px[i + 1] = 128; px[i + 2] = 128; px[i + 3] = 255;
    }
  }
  const normal = sculptGridPositions(px, w, h, 4, 8, 8, 0, [2, 2, 2]);
  const inverted = sculptGridPositions(px, w, h, 4, 8, 8, 0x80, [2, 2, 2]);
  // First vertex (s=0,t=0): plain reads column 0, inverted reads column w-1.
  assert.ok(normal.pos[0] < inverted.pos[0]);
  assert.ok(Math.abs(normal.pos[0] + 1) < 0.05);
  assert.ok(Math.abs(inverted.pos[0] - 1) < 0.05);
});

test('indexed normals of a flat square are uniform unit vectors', () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
  const idx = new Uint16Array([0, 2, 1, 1, 2, 3]);
  const norm = computeIndexedNormals(pos, idx);
  assert.equal(norm.length, 12);
  for (let i = 0; i < 4; i++) {
    const nx = norm[i * 3], ny = norm[i * 3 + 1], nz = norm[i * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(len - 1) < 1e-6, `unit ${i}`);
    assert.ok(Math.abs(Math.abs(nz) - 1) < 1e-6, `axial ${i}`);
  }
});

test('degenerate triangles keep zero normals instead of NaN', () => {
  const pos = new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1]);
  const norm = computeIndexedNormals(pos, new Uint16Array([0, 1, 2]));
  for (const v of norm) {
    assert.equal(v, 0);
    assert.ok(!Number.isNaN(v));
  }
});
