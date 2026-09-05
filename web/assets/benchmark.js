// In-browser frame benchmark (F9): fixed 360-degree camera orbit over a set
// duration, aggregating the same hot-path timings the HUD shows plus draw
// load, then reporting one summary line to console + chat + bridge log.
// Pure logic (injectable clock) so Node tests can verify the math without a
// browser. Warmup samples are excluded: the first ~0.5s after start still
// contains shader compiles and cull-settling from the camera jump.

export const BENCH_DEFAULT_SECONDS = 10;
export const BENCH_WARMUP_MS = 500;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

export class BenchRecorder {
  constructor({ seconds = BENCH_DEFAULT_SECONDS, now = () => performance.now() } = {}) {
    this.seconds = seconds;
    this.now = now;
    this.t0 = null;
    this.frames = [];
    this.stages = { message: [], collision: [], cull: [], pick: [], spin: [], texanim: [], anim: [], render: [] };
    this.draws = [];
    this.tris = [];
  }

  start() {
    this.t0 = this.now();
    this.frames.length = 0;
    this.draws.length = 0;
    this.tris.length = 0;
    for (const k of Object.keys(this.stages)) this.stages[k].length = 0;
  }

  get running() {
    return this.t0 !== null && this.now() - this.t0 < this.seconds * 1000;
  }

  get elapsedMs() {
    return this.t0 === null ? 0 : this.now() - this.t0;
  }

  orbitAngle() {
    // 0..2PI across the run so culling/picking/shadows are exercised in all
    // directions from the same spot (translation stays user-controlled).
    if (this.t0 === null) return 0;
    return (Math.min(this.elapsedMs, this.seconds * 1000) / (this.seconds * 1000)) * Math.PI * 2;
  }

  sample({ frameGap, perf, draws, triangles }) {
    if (this.t0 === null || !this.running) return false;
    // Skip warmup: shader compiles + cull churn, not steady state.
    if (this.elapsedMs < BENCH_WARMUP_MS) return true;
    this.frames.push(frameGap);
    for (const k of Object.keys(this.stages)) {
      if (perf && typeof perf[k] === 'number') this.stages[k].push(perf[k]);
    }
    if (typeof draws === 'number') this.draws.push(draws);
    if (typeof triangles === 'number') this.tris.push(triangles);
    return true;
  }

  finish() {
    const frames = [...this.frames].sort((a, b) => a - b);
    const n = frames.length;
    const sum = frames.reduce((a, b) => a + b, 0);
    const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
    const max = (arr) => (arr.length ? arr.reduce((a, b) => Math.max(a, b), 0) : 0);
    const stages = {};
    for (const k of Object.keys(this.stages)) {
      stages[k] = { avg: +avg(this.stages[k]).toFixed(2), max: +max(this.stages[k]).toFixed(2) };
    }
    const seconds = n && avg(frames) > 0 ? sum / 1000 : 0;
    this.t0 = null;
    return {
      frames: n,
      seconds: +seconds.toFixed(2),
      fps: n && sum > 0 ? +(1000 / (sum / n)).toFixed(1) : 0,
      frameMs: {
        avg: +avg(frames).toFixed(2),
        p50: +percentile(frames, 50).toFixed(2),
        p95: +percentile(frames, 95).toFixed(2),
        max: +max(frames).toFixed(2),
      },
      stages,
      draws: { avg: Math.round(avg(this.draws)), max: Math.round(max(this.draws)) },
      triangles: { avg: Math.round(avg(this.tris)), max: Math.round(max(this.tris)) },
    };
  }
}

export function formatBenchSummary(s) {
  const st = Object.entries(s.stages).map(([k, v]) => `${k} ${v.avg}`).join(' / ');
  return `[bench] ${s.frames} frames in ${s.seconds}s = ${s.fps} fps | ` +
    `frame avg ${s.frameMs.avg}ms p50 ${s.frameMs.p50} p95 ${s.frameMs.p95} max ${s.frameMs.max} | ` +
    `${st} ms | draws avg ${s.draws.avg} max ${s.draws.max} | tris avg ${s.triangles.avg} max ${s.triangles.max}`;
}
