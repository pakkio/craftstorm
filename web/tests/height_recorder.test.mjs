import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { summarizeHeightSamples, COL } from '../assets/height_recorder.js';

// Row: [t, displayY, playerY, serverY, floorY, groundY, floorLid, moving, x, z]
function rows(n, f) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(f(i));
  return out;
}
const names = { 7: 'carpet', 9: 'counter' };
const nameOf = (lid) => names[lid] ?? null;

test('steady walk on a flat floor: no jumps', () => {
  const s = summarizeHeightSamples(rows(120, (i) => [i * 25, 37.455, 37.455, 37.455, 36.655, 37.455, 7, 1, 460 + i * 0.05, -500]), nameOf);
  assert.equal(s.jumpCount, 0);
  assert.equal(s.verdict, 'no visible height jumps while moving');
  assert.equal(s.floorSources[0].name, 'carpet');
  assert.equal(s.movingFrames, 120);
});

test('flat floor but the drawn height steps with the server tick: blamed on server/easing', () => {
  // Server height alternates 5 cm every 100 ms; the floor under the feet never moves.
  const s = summarizeHeightSamples(rows(120, (i) => {
    const sv = 37.455 + (Math.floor(i / 4) % 2 ? 0.08 : 0);
    return [i * 25, sv, sv, sv, 36.655, sv, 7, 1, 460, -500];
  }), nameOf);
  assert.ok(s.jumpCount > 5);
  assert.equal(s.floorStepCount, 0);
  assert.match(s.verdict, /surface under the feet is flat/);
  assert.ok(s.serverStepCount > 5);
});

test('the surface under the feet steps: blamed on geometry, and names the prim', () => {
  const s = summarizeHeightSamples(rows(120, (i) => {
    const onCounter = Math.floor(i / 10) % 2;
    const floor = onCounter ? 37.6 : 36.655;
    return [i * 25, floor + 0.8, floor + 0.8, 37.455, floor, floor + 0.8, onCounter ? 9 : 7, 1, 460, -500];
  }), nameOf);
  assert.match(s.verdict, /geometry/);
  assert.ok(s.floorStepCount > 0);
  assert.deepEqual(s.floorSources.map((e) => e.name).sort(), ['carpet', 'counter']);
  assert.equal(s.biggestJumps[0].floorName === 'counter' || s.biggestJumps[0].floorName === 'carpet', true);
});

test('frames while standing are ignored; a recording with no movement says so', () => {
  const s = summarizeHeightSamples(rows(40, (i) => [i * 25, 37.455, 37.455, 37.455, 36.655, 37.455, 7, 0, 460, -500]), nameOf);
  assert.match(s.note, /no frames with the avatar moving/);
  assert.equal(summarizeHeightSamples([], nameOf).note, 'not enough frames');
});

test('?recordheights is wired into the frame loop with the right columns', () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(src, /has\('recordheights'\)/);
  assert.match(src, /HEIGHT_REC\.sample\(\[performance\.now\(\), selfDisplayPos\.y, playerPos\.y,[\s\S]*?coll\.floorLid \?\? null, isMoving \? 1 : 0, playerPos\.x, playerPos\.z\]\)/);
  assert.equal(COL.floorLid, 6);
  assert.equal(COL.moving, 7);
});
