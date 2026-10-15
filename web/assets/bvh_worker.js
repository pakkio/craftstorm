// Off-main-thread MeshBVH builds (see queueGeometryBVH in bvh.js). A
// 65k-triangle build is ~250ms of pure CPU; on the UI thread that was a
// frozen frame every time a heavy mesh landed. The worker gets copies of the
// position/index arrays, builds an indirect three-mesh-bvh MeshBVH, and hands
// back its serialized form -- the main thread attaches it to its own live
// geometry (buildSerializedBVH / attachSerializedBVH in bvh.js).
import { buildSerializedBVH } from './bvh.js';

self.onmessage = ({ data }) => {
  const { id, positions, index } = data;
  const t0 = performance.now();
  try {
    const { serialized, transfer } = buildSerializedBVH(positions, index);
    self.postMessage({ id, serialized, ms: performance.now() - t0 }, transfer);
  } catch {
    self.postMessage({ id, serialized: null, ms: performance.now() - t0 });
  }
};
