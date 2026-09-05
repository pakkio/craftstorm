// Builds static mesh buffers off the UI thread. Rigged meshes stay on the main
// thread because their bind-shape transform is coupled to THREE's skeleton.
self.onmessage = ({ data }) => {
  const { id, faces, scale } = data;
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
      pos[to] = face.positions[i * 3] * sx;
      pos[to + 1] = face.positions[i * 3 + 1] * sy;
      pos[to + 2] = face.positions[i * 3 + 2] * sz;
      if (face.normals?.length >= (i + 1) * 3) {
        norm[to] = face.normals[i * 3]; norm[to + 1] = face.normals[i * 3 + 1]; norm[to + 2] = face.normals[i * 3 + 2];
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
  self.postMessage({ id, pos: pos.buffer, norm: norm.buffer, uv: uv.buffer, idx: idx.buffer, groups, hasNormals, index32: vertices > 65535 },
                   [pos.buffer, norm.buffer, uv.buffer, idx.buffer]);
};
