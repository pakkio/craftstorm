import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = source.indexOf('const LINDEN_TREE_SPECIES');
const end = source.indexOf('function makeLindenTreeGeometry');
const ctx = {};
vm.runInNewContext(source.slice(start, end) + '; this.h = lindenTreeHeight;', ctx);

test('Linden plants are sized by species, not by the raw prim scale', () => {
  // A fern rezzed at 17x4x4 is about 2.7 m tall in the viewer, not 17 m wide.
  assert.ok(Math.abs(ctx.h(15, [17, 4, 4]) - 2.66) < 0.05);
  // A dogwood at 11x11x11: about 9.5 m.
  assert.ok(Math.abs(ctx.h(4, [11, 11, 11]) - 9.53) < 0.05);
  // Unknown species falls back to the first one (Pine 1), as LLVOTree does.
  assert.equal(ctx.h(99, [10, 10, 10]), ctx.h(0, [10, 10, 10]));
});
