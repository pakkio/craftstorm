import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as THREE from '../vendor/three.module.js';

const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = source.indexOf('const LINDEN_TREE_PARAMS');
const end = source.indexOf('function makeTreeGeometry(');
const ctx = { THREE };
vm.runInNewContext(source.slice(start, end)
  + '; this.geo = makeLindenTreeGeometry; this.tex = lindenTreeTexture;'
  + ' this.grass = makeLindenGrassGeometry; this.grassTex = lindenGrassTexture;', ctx);

const box = (g) => { g.computeBoundingBox(); return g.boundingBox; };

test('Linden trees are built like Firestorm: size from |scale| * 0.05 and the species', () => {
  // Heights from simulating llvotree.cpp genBranchPipeline at radius 1
  // (Dogwood 8.79, Fern 2.16, Pine 1 35.77), here at radius |scale| * 0.05.
  const dog = box(ctx.geo(4, [11, 11, 11]));
  const r = Math.hypot(11, 11, 11) * 0.05;
  assert.ok(Math.abs(dog.max.y - (8.79 * r - 0.1)) < 0.2, `dogwood ${dog.max.y}`);
  const fern = box(ctx.geo(15, [17, 4, 4]));
  const rf = Math.hypot(17, 4, 4) * 0.05;
  assert.ok(fern.max.y < 2.3 * rf, `fern ${fern.max.y}`);           // a fern stays knee-high
  assert.ok(fern.max.x - fern.min.x < 4.5 * rf);
  // The prim scale's shape does not matter, only its length.
  const a = box(ctx.geo(4, [17, 4, 4])), b = box(ctx.geo(4, [4, 17, 4]));
  assert.ok(Math.abs(a.max.y - b.max.y) < 1e-6);
  // Unknown species falls back to the first one (Pine 1), as LLVOTree does.
  assert.equal(box(ctx.geo(99, [10, 10, 10])).max.y, box(ctx.geo(0, [10, 10, 10])).max.y);
});

test('Linden tree leaves use the leaf part of the species atlas', () => {
  const uv = ctx.geo(15, [17, 4, 4]).getAttribute('uv').array;
  let leaf = 0;
  for (let i = 0; i < uv.length; i += 2) if (uv[i] >= 0.52 - 1e-6) leaf++;
  assert.ok(leaf > 0);
  assert.equal(ctx.tex(15), '8872f2b8-31db-42d8-580a-b3e4a91262de');   // Fern
  assert.equal(ctx.tex(99), ctx.tex(0));
});

test('Linden grass blades keep their species size whatever the prim scale', () => {
  // grass.xml species 0: blades 0.5 * 1.35 * (0.5..1.5) tall at most ~1 m.
  const big = box(ctx.grass(0, [29.5, 19.7, 1.3]));
  assert.ok(big.max.y <= 0.5 * 1.35 * 1.5 + 0.01, `blade ${big.max.y}`);
  assert.ok(big.min.y >= 0);
  // The scale only spreads the clump.
  const small = box(ctx.grass(0, [1, 1, 1]));
  assert.ok(big.max.x - big.min.x > small.max.x - small.min.x);
  assert.equal(ctx.grassTex(0), '6c4727b8-ac79-ba44-3b81-f9aa887b47eb');
});
