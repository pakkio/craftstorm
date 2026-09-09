// GPU wall-time via EXT_disjoint_timer_query_webgl2, kept separate from the
// CPU milliseconds measured around renderer.render. The render phase mixes
// both: the CPU cost of submitting commands AND the stall waiting on an
// overloaded GPU read as one number, which sends CPU optimization after a
// GPU problem. This module isolates the GPU half (async, 1+ frames of
// latency) so the HUD/diag can show draw <cpu>ms / gpu <gpu>ms honestly.
//
// No THREE dependency: constructed with the raw WebGL2 context. Every call
// is guarded — unsupported contexts (WebGL1, SwiftShader without the ext,
// disjoint events) degrade to { supported: false, gpuMs: null } and cost
// nothing per frame.
//
// The query API itself (createQuery/beginQuery/endQuery/getQueryParameter) is
// CORE WebGL2 and lives on the context. EXT_disjoint_timer_query_webgl2 adds
// only the enums used here — TIME_ELAPSED_EXT, GPU_DISJOINT_EXT — plus
// queryCounterEXT, which this module does not use. Calling begin/endQuery on
// the extension object instead is not a no-op that merely loses timings: the
// undefined method throws, the slot is left claimed but never begun, and
// poll() then calls getQueryParameter on a query GL has never seen — an
// INVALID_OPERATION every frame, for every slot, until the browser mutes all
// WebGL errors for the context ("too many errors").

export function createGPUTimer(gl) {
  const state = {
    supported: false,
    gpuMs: null,      // EMA of completed GPU frame times; null until first result
    pending: 0,       // queries in flight (diagnostic: stuck >4 means trouble)
    disjoint: 0,      // disjoint events seen (clock unreliable across these)
    samples: 0,
  };
  let ext = null;
  let pool = [];
  let active = null;

  try {
    if (!gl || typeof gl.getExtension !== 'function') return api();
    ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if (!ext) return api();
    // Small pool so begin/end never blocks waiting for a free query object.
    for (let i = 0; i < 3; i++) {
      const q = gl.createQuery();
      if (q) pool.push({ query: q, busy: false, issuedAt: 0 });
    }
    if (!pool.length) { ext = null; return api(); }
    state.supported = true;
  } catch {
    ext = null;
    return api();
  }

  function api() {
    return {
      state,
      beginFrame,
      endFrame,
      poll,
    };
  }

  function freeQuery() {
    for (const slot of pool) if (!slot.busy) return slot;
    return null;
  }

  function beginFrame() {
    if (!ext) return;
    try {
      // Never nest: a previous frame that forgot endFrame is dropped, not stacked.
      if (active) {
        try { gl.endQuery(ext.TIME_ELAPSED_EXT); } catch {}
        active.busy = false;
        active = null;
      }
      const slot = freeQuery();
      if (!slot) return; // pool exhausted (GPU very behind): skip, don't stall
      try { slot.issuedAt = performance.now(); } catch { slot.issuedAt = 0; }
      // Claim the slot only once the query is actually begun. Marking it busy
      // first strands it when beginQuery fails: poll() would then call
      // getQueryParameter on a query object that was never begun, which is an
      // INVALID_OPERATION on every frame for the rest of the session.
      gl.beginQuery(ext.TIME_ELAPSED_EXT, slot.query);
      slot.busy = true;
      active = slot;
      state.pending = pool.filter((s) => s.busy).length;
    } catch {}
  }

  function endFrame() {
    if (!ext || !active) return;
    try {
      gl.endQuery(ext.TIME_ELAPSED_EXT);
    } catch {
      // Dropped below regardless.
    }
    // Closed but not collected: the slot stays busy so poll() can harvest
    // its result; only the nesting guard is released.
    active = null;
    // Slot stays busy until poll() collects its result.
  }

  function poll() {
    if (!ext) return null;
    try {
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
      if (disjoint) {
        // Clock unreliable: drop everything in flight, keep old average.
        state.disjoint++;
        // End the query that is still open on the CONTEXT first. Dropping our
        // reference without it leaves GL with a permanently active query, and
        // every later beginQuery then fails -- so no slot is ever really
        // begun, yet each looks busy to the loop below, and the harvest turns
        // into an unbounded INVALID_OPERATION storm ("not a query object yet,
        // since it hasn't been used by beginQuery") that ends only when the
        // browser stops reporting errors for the context entirely.
        if (active) { try { gl.endQuery(ext.TIME_ELAPSED_EXT); } catch {} }
        for (const slot of pool) slot.busy = false;
        active = null;
        state.pending = 0;
        return null;
      }
      for (const slot of pool) {
        if (!slot.busy || slot === active) continue;
        // Never interrogate a query GL does not consider begun. isQuery is
        // false for a name from createQuery that has not been through
        // beginQuery -- precisely the stranded slot whose harvest raises
        // INVALID_OPERATION every frame. Reclaim it instead of asking: a
        // beginQuery can fail without throwing (GL records the error and
        // returns), so no ordering of the claim in beginFrame can rule this
        // out on its own.
        if (gl.isQuery && !gl.isQuery(slot.query)) { slot.busy = false; continue; }
        const available = gl.getQueryParameter(slot.query, gl.QUERY_RESULT_AVAILABLE);
        if (!available) continue;
        const ns = gl.getQueryParameter(slot.query, gl.QUERY_RESULT);
        slot.busy = false;
        if (typeof ns === 'number' && ns >= 0) {
          const ms = ns / 1e6;
          state.gpuMs = state.gpuMs === null ? ms : state.gpuMs + (ms - state.gpuMs) * 0.15;
          state.samples++;
        }
      }
      state.pending = pool.filter((s) => s.busy).length;
      return state.gpuMs;
    } catch {
      return state.gpuMs;
    }
  }

  return api();
}
