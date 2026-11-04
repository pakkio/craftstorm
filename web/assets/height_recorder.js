// Height recorder for diagnosing vertical stutter (page URL ?recordheights).
//
// Each frame the animate loop hands in one row; after `secs` seconds the rows
// are reduced to a summary that separates the causes of a bobbing avatar:
//   * displayY  what is drawn (smoothed)
//   * playerY   the client's predicted centre
//   * serverY   the simulator's last reported centre (10 Hz, only changes on a tick)
//   * floorY    top of the surface the client's floor ray found (feet-relative world Y)
//   * floorLid  which prim that surface belongs to
// If displayY moves while floorY is flat, the server is the source; if floorY
// itself steps, the geometry under the avatar is.

export const JUMP_THRESHOLD = 0.03; // metres between consecutive frames

// Row layout (kept as arrays so a few hundred frames cost nothing).
export const COL = { t: 0, displayY: 1, playerY: 2, serverY: 3, floorY: 4, groundY: 5, floorLid: 6, moving: 7, x: 8, z: 9 };

const r = (v, n = 3) => (v === null || v === undefined || Number.isNaN(v) ? null : +v.toFixed(n));

export function summarizeHeightSamples(rows, nameOf = () => null) {
  const n = rows.length;
  if (n < 2) return { frames: n, note: 'not enough frames' };
  const secs = (rows[n - 1][COL.t] - rows[0][COL.t]) / 1000;
  const moving = rows.filter((row) => row[COL.moving]);
  const out = {
    frames: n,
    seconds: r(secs, 1),
    fps: r(n / secs, 1),
    movingFrames: moving.length,
  };
  if (!moving.length) { out.note = 'no frames with the avatar moving - hold a movement key while recording'; return out; }

  const range = (col) => {
    const v = moving.map((row) => row[col]).filter((x) => x !== null && x !== undefined);
    return v.length ? { min: r(Math.min(...v)), max: r(Math.max(...v)), range: r(Math.max(...v) - Math.min(...v)) } : null;
  };
  out.displayY = range(COL.displayY);
  out.playerY = range(COL.playerY);
  out.serverY = range(COL.serverY);
  out.floorY = range(COL.floorY);

  // Server height: how often it changes and by how much (tick-sized steps).
  const sv = moving.map((row) => row[COL.serverY]).filter((x) => x !== null && x !== undefined);
  let svChanges = 0, svMaxStep = 0;
  for (let i = 1; i < sv.length; i++) {
    const d = Math.abs(sv[i] - sv[i - 1]);
    if (d > 1e-4) { svChanges++; svMaxStep = Math.max(svMaxStep, d); }
  }
  out.serverStepCount = svChanges;
  out.serverMaxStep = r(svMaxStep);

  // Floor height steps: the surface under the feet changing between frames.
  let flChanges = 0, flMaxStep = 0;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1][COL.floorY], b = rows[i][COL.floorY];
    if (!rows[i][COL.moving] || a === null || b === null) continue;
    const d = Math.abs(b - a);
    if (d > 0.01) { flChanges++; flMaxStep = Math.max(flMaxStep, d); }
  }
  out.floorStepCount = flChanges;
  out.floorMaxStep = r(flMaxStep);

  // Visible jumps: the drawn height moving more than the threshold in one frame.
  const jumps = [];
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i][COL.displayY] - rows[i - 1][COL.displayY];
    if (rows[i][COL.moving] && Math.abs(d) > JUMP_THRESHOLD) {
      jumps.push({ tMs: Math.round(rows[i][COL.t] - rows[0][COL.t]), dy: r(d), floorY: r(rows[i][COL.floorY]),
        serverY: r(rows[i][COL.serverY]), floorLid: rows[i][COL.floorLid], floorName: nameOf(rows[i][COL.floorLid]),
        at: [r(rows[i][COL.x], 2), r(rows[i][COL.z] === null ? null : -rows[i][COL.z], 2)] });
    }
  }
  out.jumpCount = jumps.length;
  out.biggestJumps = jumps.sort((a, b) => Math.abs(b.dy) - Math.abs(a.dy)).slice(0, 6);

  // Which surfaces supplied the floor while moving.
  const byLid = new Map();
  for (const row of moving) {
    const k = row[COL.floorLid];
    const e = byLid.get(k) || { lid: k, name: nameOf(k), frames: 0, min: Infinity, max: -Infinity };
    e.frames++;
    if (row[COL.floorY] !== null) { e.min = Math.min(e.min, row[COL.floorY]); e.max = Math.max(e.max, row[COL.floorY]); }
    byLid.set(k, e);
  }
  out.floorSources = [...byLid.values()].sort((a, b) => b.frames - a.frames).slice(0, 6)
    .map((e) => ({ lid: e.lid, name: e.name, frames: e.frames, minY: r(e.min), maxY: r(e.max) }));

  // One-line reading of the result.
  if (out.jumpCount === 0) out.verdict = 'no visible height jumps while moving';
  else if (out.floorStepCount > 0 && out.floorMaxStep >= JUMP_THRESHOLD) out.verdict = 'the surface under the feet steps: geometry (see floorSources)';
  else out.verdict = 'height jumps while the surface under the feet is flat: server height or client easing';
  return out;
}

// On-screen panel: Record button, countdown, result text, Copy button.
export function createHeightRecorder({ secs = 8, nameOf, copyText, container = document.body } = {}) {
  let rows = null, endAt = 0;
  const panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;left:8px;bottom:60px;z-index:99999;width:340px;max-height:60vh;overflow:auto;'
    + 'background:rgba(8,12,20,.92);color:#cfe;font:11px/1.35 monospace;padding:8px;border:1px solid #356;border-radius:6px;';
  const head = document.createElement('div');
  head.textContent = 'height recorder';
  head.style.cssText = 'font-weight:bold;margin-bottom:4px;';
  const btn = document.createElement('button');
  btn.textContent = `Record ${secs} s`;
  btn.style.cssText = 'margin-right:6px;';
  const copy = document.createElement('button');
  copy.textContent = 'Copy result';
  copy.disabled = true;
  const out = document.createElement('pre');
  out.style.cssText = 'white-space:pre-wrap;margin:6px 0 0;';
  out.textContent = `Click Record, then walk or run across the spot for ${secs} s.`;
  panel.append(head, btn, copy, out);
  container.appendChild(panel);
  // Keep clicks off the 3D view (they would be taken as a world click).
  for (const ev of ['mousedown', 'pointerdown', 'click', 'keydown']) panel.addEventListener(ev, (e) => e.stopPropagation());

  let lastText = '';
  btn.onclick = () => { rows = []; endAt = performance.now() + secs * 1000; copy.disabled = true; out.textContent = 'recording...'; btn.blur(); };
  copy.onclick = () => { if (copyText) copyText(lastText); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy result'; }, 1500); };

  return {
    get recording() { return rows !== null; },
    // Called once per frame with: now, displayY, playerY, serverY|null, floorY|null, groundY, floorLid|null, moving, x, z.
    sample(row) {
      if (rows === null) return;
      rows.push(row);
      const left = Math.max(0, (endAt - row[COL.t]) / 1000);
      out.textContent = `recording... ${left.toFixed(1)} s left (${rows.length} frames)`;
      if (row[COL.t] >= endAt) {
        const summary = summarizeHeightSamples(rows, nameOf);
        rows = null;
        lastText = JSON.stringify(summary, null, 1);
        out.textContent = lastText;
        copy.disabled = false;
        // eslint-disable-next-line no-console
        console.log('[recordheights]', lastText);
      }
    },
  };
}
