// Sculpt-map displacement off the UI thread. Same role as mesh_worker.js for
// static mesh assets: the fan-out in startSculptBuild (one sculpt map shared
// by dozens of trees) used to run buildSculptGeometry per mesh on the main
// thread -- up to 16k verts + normals each, i.e. a multi-second block for one
// map. Here only plain array math runs; the main thread keeps the THREE wrap
// (setAttribute + bounding sphere, ~1ms) and the cache/attach logic.
//
// Volume (hollow/cut/taper) builders stay synchronous on purpose: their sweeps
// top out around ~2k verts (sub-ms to a few ms for pathological revolutions),
// they run only in upsert where the geometry answer is needed immediately for
// the instancing decision, and the cull pass already skips them. Moving them
// would buy nothing measurable for real regression risk.
import { sculptGridPositions, computeIndexedNormals, boundingSphereOfPositions } from './sculpt_build.js';
import { buildVolumePositions, finishVolumePositions } from './volume_build.js';

self.onmessage = ({ data }) => {
  if (!data) return;
  if (data.kind === 'sculpt') {
    const t0 = performance.now();
    const pixels = new Uint8ClampedArray(data.pixels);
    const { pos, uv, idx, index32 } = sculptGridPositions(
      pixels, data.width, data.height, data.sizeS, data.sizeT,
      data.sculptType, data.sculptFlags, data.scale);
    const norm = computeIndexedNormals(pos, idx);
    const sphere = boundingSphereOfPositions(pos);
    self.postMessage({ id: data.id, pos: pos.buffer, norm: norm.buffer, uv: uv.buffer, idx: idx.buffer, index32, sphere,
      ms: performance.now() - t0 },
      [pos.buffer, norm.buffer, uv.buffer, idx.buffer]);
    return;
  }
  if (data.kind === 'volume') {
    const t0 = performance.now();
    const built = buildVolumePositions(data.vp, data.detail);
    if (built.error) { self.postMessage({ id: data.id, error: built.error, ms: performance.now() - t0 }); return; }
    const done = finishVolumePositions(built.pos, data.scale);
    self.postMessage({ id: data.id, pos: done.pos.buffer, norm: done.norm.buffer, sphere: done.sphere,
      uv: built.uv.buffer, groups: built.groups, ms: performance.now() - t0 },
      [done.pos.buffer, done.norm.buffer, built.uv.buffer]);
    return;
  }
};
