import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSlurl } from '../ui/linkify.js';

test('parseSlurl reads secondlife and hop links', () => {
  assert.deepEqual(parseSlurl('secondlife://Fabularia/128/64/25'), { region: 'Fabularia', x: 128, y: 64, z: 25 });
  assert.deepEqual(parseSlurl('hop://craft-world.org:8002/Scheria%20Port/10/20/30'), { region: 'Scheria Port', x: 10, y: 20, z: 30 });
  assert.deepEqual(parseSlurl('secondlife://Poseidon'), { region: 'Poseidon', x: null, y: null, z: null });
  assert.equal(parseSlurl('secondlife:///app/agent/abc/about'), null);
  assert.equal(parseSlurl('https://example.org'), null);
});
