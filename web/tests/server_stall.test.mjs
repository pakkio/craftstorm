import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServerStall, stepServerStall, STALL_LEAD } from '../assets/server_stall.js';

const DT = 100, SPEED = 3.2;
const at = (x) => ({ x, y: 22, z: 0 });

// Walk east for `frames`; the sim's copy is serverAt(t).
function walk(st, player, serverAt, frames, t0 = 0) {
  let began = 0;
  for (let i = 0; i < frames; i++) {
    const t = t0 + i * DT;
    player.x += SPEED * DT / 1000;
    if (stepServerStall(st, serverAt(t), player, true, t)) began++;
  }
  return began;
}

test('a held avatar stays beside the sim position instead of walking away', () => {
  const st = createServerStall(), player = at(0);
  assert.equal(walk(st, player, () => at(0), 100), 1);
  assert.ok(Math.abs(player.x - STALL_LEAD) < 1e-9);
});

test('normal walking with a lagging sim is never clamped', () => {
  const st = createServerStall(), player = at(0);
  const lagged = (t) => at(Math.max(0, SPEED * (t - 2000) / 1000));
  assert.equal(walk(st, player, lagged, 100), 0);
  assert.ok(Math.abs(player.x - SPEED * 10) < 1e-6);
});

test('the clamp survives releasing the key, and ends when the sim moves', () => {
  const st = createServerStall(), player = at(0);
  walk(st, player, () => at(0), 40);
  stepServerStall(st, at(0), player, false, 4000);
  walk(st, player, () => at(0), 10, 4100);
  assert.ok(player.x <= STALL_LEAD + 1e-9);
  walk(st, player, () => at(1), 10, 5100);
  assert.ok(player.x > 1 + STALL_LEAD);
});

test('standing still never stalls', () => {
  const st = createServerStall(), player = at(5);
  for (let t = 0; t < 10000; t += DT) assert.equal(stepServerStall(st, at(0), player, false, t), false);
  assert.equal(player.x, 5);
});

test('late position reports are lag, not a wall: no clamp', () => {
  const st = createServerStall(), player = at(0);
  // The sim reported x=0 once, then nothing for 3 s while we walked on.
  let began = 0;
  for (let i = 0; i < 30; i++) {
    const t = i * DT;
    player.x += SPEED * DT / 1000;
    if (stepServerStall(st, at(0), player, true, t, 1)) began++;
  }
  assert.equal(began, 0);
  assert.ok(Math.abs(player.x - SPEED * 3) < 1e-6);
});

test('reports that keep coming from the same place are a wall: clamp', () => {
  const st = createServerStall(), player = at(0);
  let began = 0, seq = 0;
  for (let i = 0; i < 40; i++) {
    const t = i * DT;
    if (i % 2 === 0) seq++;            // a report every 200 ms, never moving
    player.x += SPEED * DT / 1000;
    if (stepServerStall(st, at(0), player, true, t, seq)) began++;
  }
  assert.equal(began, 1);
  assert.ok(player.x <= STALL_LEAD + 1e-9);
});
