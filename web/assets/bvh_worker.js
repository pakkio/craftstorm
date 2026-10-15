// Off-main-thread MeshBVH builds (see queueGeometryBVH in bvh.js). A
// 65k-triangle build is ~250ms of pure CPU; on the UI thread that was a
// frozen frame every time a heavy mesh landed. The worker gets copies of the
// position/index arrays, builds a three-mesh-bvh MeshBVH, and hands back its
// serialized form -- the main thread deserializes it onto its own live
// geometry (see onmessage in bvh.js).
import * as THREE from '../vendor/three.module.js';
import { MeshBVH } from '../vendor/three-mesh-bvh.module.js';

self.onmessage = ({ data }) => {
  const { id, positions, index } = data;
  const t0 = performance.now();
  try {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    if (index) geometry.setIndex(new THREE.BufferAttribute(index, 1));
    const bvh = new MeshBVH(geometry);
    const serialized = MeshBVH.serialize(bvh);
    const ms = performance.now() - t0;
    const transfer = [];
    if (positions.buffer) transfer.push(positions.buffer);
    if (index && index.buffer) transfer.push(index.buffer);
    for (const root of serialized.roots || []) {
      if (root instanceof ArrayBuffer) transfer.push(root);
      else if (root && root.buffer instanceof ArrayBuffer) transfer.push(root.buffer);
    }
    if (serialized.index && serialized.index.buffer instanceof ArrayBuffer) {
      transfer.push(serialized.index.buffer);
    }
    if (serialized.indirectBuffer && serialized.indirectBuffer.buffer instanceof ArrayBuffer) {
      transfer.push(serialized.indirectBuffer.buffer);
    }
    self.postMessage({ id, serialized, ms }, transfer);
  } catch {
    let ms = 0;
    try { ms = performance.now() - t0; } catch {}
    self.postMessage({ id, serialized: null, ms });
  }
};
