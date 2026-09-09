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
    createQuery: () => ({ id: nextId++, begun: false }),
    beginQuery: (_t, q) => { q.begun = true; },
    endQuery: () => {},
    isQuery: (q) => !!q.begun,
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

// A GL mock that enforces the real driver's rules: only one query may be
// active on the context at a time, and getQueryParameter on a query that was
// never begun is an error. The looser mocks above cannot see the failure this
// guards -- an unbounded per-frame INVALID_OPERATION storm after a disjoint
// event, which ends with the browser muting every WebGL error for the context.
function strictGL() {
  const TIME_ELAPSED_EXT = 0x88bf;
  const GPU_DISJOINT_EXT = 0x8fbb;
  const errors = [];
  let activeQuery = null;
  let disjoint = false;
  let nextId = 1;
  const gl = {
    TIME_ELAPSED_EXT,
    GPU_DISJOINT_EXT,
    QUERY_RESULT_AVAILABLE: 0x8867,
    QUERY_RESULT: 0x8866,
    getExtension: () => ({ TIME_ELAPSED_EXT, GPU_DISJOINT_EXT }),
    createQuery: () => ({ id: nextId++, begun: false, result: null }),
    isQuery: (q) => !!q.begun,
    beginQuery: (_target, q) => {
      // GL records an error and does nothing; it does not throw.
      if (activeQuery) { errors.push('beginQuery while a query is active'); return; }
      activeQuery = q;
      q.begun = true;
    },
    endQuery: () => {
      if (!activeQuery) { errors.push('endQuery with no active query'); return; }
      activeQuery.result = 5e6;
      activeQuery = null;
    },
    getParameter: () => disjoint,
    getQueryParameter: (q, p) => {
      if (!q.begun) {
        errors.push("getQueryParameter: 'query' is not a query object yet");
        return null;
      }
      if (p === 0x8867) return q.result !== null;
      return q.result;
    },
  };
  return {
    gl, errors,
    setDisjoint: (v) => { disjoint = v; },
    hasActiveQuery: () => activeQuery !== null,
  };
}

test('a disjoint event does not strand an open query on the context', () => {
  const h = strictGL();
  const t = createGPUTimer(h.gl);
  assert.equal(t.state.supported, true);

  // Disjoint fires mid-frame, between beginFrame and endFrame -- the window
  // where poll() sees a query that is open on the context.
  t.beginFrame();
  h.setDisjoint(true);
  t.poll();
  h.setDisjoint(false);
  assert.equal(h.hasActiveQuery(), false,
    'the in-flight query must be ended, or GL keeps one active forever');

  // Everything must keep working afterwards, quietly, for many frames.
  for (let i = 0; i < 30; i++) { t.beginFrame(); t.endFrame(); t.poll(); }
  assert.deepEqual(h.errors, [], `expected no GL errors, got: ${h.errors.join(' | ')}`);
  assert.ok(t.state.gpuMs !== null, 'timing should recover after the disjoint event');
});

test('a failed beginQuery does not leave a slot stranded as busy', () => {
  const h = strictGL();
  const t = createGPUTimer(h.gl);
  // Simulate the context already having an active query from elsewhere: every
  // beginQuery fails. No slot may be marked busy, and poll() must never reach
  // getQueryParameter on a query that was never begun.
  h.gl.beginQuery(h.gl.TIME_ELAPSED_EXT, { id: 99, begun: false });
  h.errors.length = 0;
  for (let i = 0; i < 10; i++) { t.beginFrame(); t.endFrame(); t.poll(); }
  const stranded = h.errors.filter((e) => e.startsWith('getQueryParameter'));
  assert.deepEqual(stranded, [],
    `poll() must not touch never-begun queries, got ${stranded.length} such errors`);
});
