// Builds static mesh buffers off the UI thread. Rigged meshes stay on the main
// thread only for full skinning (coupled to THREE's skeleton); their STATIC
// fallback bakes the bind pose here from precomputed matrices (main thread
// has THREE, this worker does plain array math) -- same result as
// buildMeshAssetGeometry's bake, verified by matching extents.
import { boundingSphereOfPositions } from './sculpt_build.js';

self.onmessage = ({ data }) => {
  const t0 = performance.now();
  const { id, faces, scale, bind, bindN } = data;
  let vertices = 0, indices = 0;
  for (const face of faces) {
    vertices += Math.floor((face.positions?.length || 0) / 3);
    indices += face.indices?.length || 0;
  }
  const pos = new Float32Array(vertices * 3);
  const norm = new Float32Array(vertices * 3);
  const uv = new Float32Array(vertices * 2);
  const idx = vertices > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
  const groups = [];
  let vertexOffset = 0, indexOffset = 0, hasNormals = false;
  const sx = Math.max(scale[0], 0.001), sy = Math.max(scale[2], 0.001), sz = Math.max(scale[1], 0.001);
  for (let faceIndex = 0; faceIndex < faces.length; faceIndex++) {
    const face = faces[faceIndex];
    const count = Math.floor((face.positions?.length || 0) / 3);
    for (let i = 0; i < count; i++) {
      const to = (vertexOffset + i) * 3;
      let px = face.positions[i * 3], py = face.positions[i * 3 + 1], pz = face.positions[i * 3 + 2];
      if (bind) { // column-major 4x4, then prim scale on top (matches main thread)
        const x = px, y = py, z = pz;
        px = bind[0] * x + bind[4] * y + bind[8] * z + bind[12];
        py = bind[1] * x + bind[5] * y + bind[9] * z + bind[13];
        pz = bind[2] * x + bind[6] * y + bind[10] * z + bind[14];
      }
      pos[to] = px * sx;
      pos[to + 1] = py * sy;
      pos[to + 2] = pz * sz;
      if (face.normals?.length >= (i + 1) * 3) {
        let nx = face.normals[i * 3], ny = face.normals[i * 3 + 1], nz = face.normals[i * 3 + 2];
        if (bindN) { // column-major 3x3 normal matrix, renormalized
          const x = nx, y = ny, z = nz;
          nx = bindN[0] * x + bindN[3] * y + bindN[6] * z;
          ny = bindN[1] * x + bindN[4] * y + bindN[7] * z;
          nz = bindN[2] * x + bindN[5] * y + bindN[8] * z;
          const il = 1 / (Math.hypot(nx, ny, nz) || 1);
          nx *= il; ny *= il; nz *= il;
        }
        norm[to] = nx; norm[to + 1] = ny; norm[to + 2] = nz;
        hasNormals = true;
      }
      if (face.uvs?.length >= (i + 1) * 2) {
        const uo = (vertexOffset + i) * 2;
        uv[uo] = face.uvs[i * 2]; uv[uo + 1] = face.uvs[i * 2 + 1];
      }
    }
    for (let i = 0; i < (face.indices?.length || 0); i++) idx[indexOffset + i] = face.indices[i] + vertexOffset;
    groups.push([indexOffset, face.indices?.length || 0, faceIndex]);
    vertexOffset += count;
    indexOffset += face.indices?.length || 0;
  }
  self.postMessage({ id, pos: pos.buffer, norm: norm.buffer, uv: uv.buffer, idx: idx.buffer, groups, hasNormals, index32: vertices > 65535,
    sphere: boundingSphereOfPositions(pos), ms: performance.now() - t0 },
    [pos.buffer, norm.buffer, uv.buffer, idx.buffer]);
};
