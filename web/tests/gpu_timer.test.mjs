import assert from 'node:assert/strict';
import test from 'node:test';
import { createGPUTimer } from '../assets/gpu_timer.js';

test('unsupported context degrades to nulls and never throws', () => {
  const t = createGPUTimer(null);
  assert.equal(t.state.supported, false);
  assert.equal(t.state.gpuMs, null);
  t.beginFrame(); t.endFrame();
  assert.equal(t.poll(), null);
  const t2 = createGPUTimer({ getExtension: () => null });
  assert.equal(t2.state.supported, false);
  t2.beginFrame(); t2.endFrame();
  assert.equal(t2.poll(), null);
});

test('timer query round-trip reports GPU milliseconds', () => {
  const TIME_ELAPSED_EXT = 0x88bf;
  const GPU_DISJOINT_EXT = 0x8fbb;
  const store = new Map();
  let nextId = 1;
  const gl = {
    TIME_ELAPSED_EXT,
    GPU_DISJOINT_EXT,
    QUERY_RESULT_AVAILABLE: 0x8867,
    QUERY_RESULT: 0x8866,
    getExtension: (name) => {
      assert.equal(name, 'EXT_disjoint_timer_query_webgl2');
      return { TIME_ELAPSED_EXT, GPU_DISJOINT_EXT };
    },
    createQuery: () => ({ id: nextId++ }),
    beginQuery: () => {},
    endQuery: () => {},
    getParameter: (p) => {
      assert.equal(p, GPU_DISJOINT_EXT);
      return false;
    },
    getQueryParameter: (q, p) => {
      if (p === 0x8867) return store.has(q.id);
      return store.get(q.id);
    },
  };
  const t = createGPUTimer(gl);
  assert.equal(t.state.supported, true);
  t.beginFrame(); t.endFrame();
  // Result not ready yet: stays null, slot stays busy.
  assert.equal(t.poll(), null);
  assert.equal(t.state.gpuMs, null);
  assert.equal(t.state.pending, 1);
  // GPU delivers 8ms; next poll harvests it (async, a frame later).
  store.set(1, 8e6);
  const ms = t.poll();
  assert.ok(typeof ms === 'number' && Math.abs(ms - 8) < 1e-6);
  assert.equal(t.state.pending, 0);
  assert.equal(t.state.samples, 1);
});

test('disjoint event drops in-flight work and keeps the old average', () => {
  const TIME_ELAPSED_EXT = 0x88bf;
  const GPU_DISJOINT_EXT = 0x8fbb;
  let disjoint = false;
  const results = new Map();
  const gl = {
    TIME_ELAPSED_EXT,
    GPU_DISJOINT_EXT,
    QUERY_RESULT_AVAILABLE: 0x8867,
    QUERY_RESULT: 0x8866,
    getExtension: () => ({ TIME_ELAPSED_EXT, GPU_DISJOINT_EXT }),
    createQuery: (() => { let id = 100; return () => ({ id: id++ }); })(),
    beginQuery: () => {},
    endQuery: () => {},
    getParameter: () => disjoint,
    getQueryParameter: (q, p) => (p === 0x8867 ? results.has(q.id) : results.get(q.id)),
  };
  const t = createGPUTimer(gl);
  t.beginFrame(); t.endFrame();
  results.set(100, 4e6);
  assert.equal(t.poll(), 4);
  t.beginFrame(); t.endFrame();
  disjoint = true;
  assert.equal(t.poll(), null);
  assert.equal(t.state.disjoint, 1);
  assert.equal(t.poll(), null);
  assert.equal(t.state.gpuMs, 4);
});
