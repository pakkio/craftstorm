// Off-main-thread BVH builds (see queueGeometryBVH in bvh.js). A 65k-triangle
// build is ~250ms of pure CPU; on the UI thread that was a frozen frame every
// time a heavy mesh landed. The worker gets copies of the position/index
// arrays, builds with the exact same code, and hands back only the node
// arrays -- the main thread re-attaches its own positions/geometry.
import { buildBVH } from './bvh.js';

self.onmessage = ({ data }) => {
  const { id, positions, index } = data;
  const geometry = {
    attributes: { position: { array: positions } },
    index: index ? { array: index } : null,
  };
  const t0 = performance.now();
  let bvh = null;
  try { bvh = buildBVH(geometry); } catch { bvh = null; }
  const ms = performance.now() - t0;
  if (!bvh) { self.postMessage({ id, bvh: null, ms }); return; }
  const out = {
    min: bvh.min, max: bvh.max, left: bvh.left, right: bvh.right,
    start: bvh.start, count: bvh.count, order: bvh.order, origTri: bvh.origTri,
    triCount: bvh.triCount,
  };
  self.postMessage({ id, bvh: out, ms }, [
    out.min.buffer, out.max.buffer, out.left.buffer, out.right.buffer,
    out.start.buffer, out.count.buffer, out.order.buffer, out.origTri.buffer,
  ]);
};
