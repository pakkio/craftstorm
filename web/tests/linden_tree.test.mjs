import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as THREE from '../vendor/three.module.js';

const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = source.indexOf('const LINDEN_TREE_SPECIES');
const end = source.indexOf('function makeTreeGeometry(');
const ctx = { THREE };
vm.runInNewContext(source.slice(start, end) + '; this.h = lindenTreeHeight; this.geo = makeLindenTreeGeometry; this.tex = lindenTreeTexture;', ctx);

test('Linden plants are sized by species, not by the raw prim scale', () => {
  // A fern rezzed at 17x4x4 is about 2.7 m tall in the viewer, not 17 m wide.
  assert.ok(Math.abs(ctx.h(15, [17, 4, 4]) - 2.66) < 0.05);
  // A dogwood at 11x11x11: about 9.5 m.
  assert.ok(Math.abs(ctx.h(4, [11, 11, 11]) - 9.53) < 0.05);
  // Unknown species falls back to the first one (Pine 1), as LLVOTree does.
  assert.equal(ctx.h(99, [10, 10, 10]), ctx.h(0, [10, 10, 10]));
});

test('Linden plants are crossed quads showing the leaf part of the species texture', () => {
  const g = ctx.geo(15, [17, 4, 4]);
  g.computeBoundingBox();
  assert.equal(g.boundingBox.min.y, 0);                       // grows up from its position
  assert.ok(Math.abs(g.boundingBox.max.y - ctx.h(15, [17, 4, 4])) < 1e-6);
  const uv = g.getAttribute('uv').array;
  for (let i = 0; i < uv.length; i += 2) {
    const e = 1e-6;   // Float32 storage
    assert.ok(uv[i] >= 0.52 - e && uv[i] <= 0.98 + e && uv[i + 1] >= 0.52 - e && uv[i + 1] <= 1.0 + e);
  }
  assert.equal(ctx.tex(15), '8872f2b8-31db-42d8-580a-b3e4a91262de');   // Fern
  assert.equal(ctx.tex(99), ctx.tex(0));
});
