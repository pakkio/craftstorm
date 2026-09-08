// Pure sculpt-map displacement + normal math.
//
// Shared by the main thread (sync fallback for small grids) and geo_worker.js
// (off-thread builds for large grids). No THREE, no DOM: everything in/out is
// typed arrays, so the worker can transfer result buffers back zero-copy.
//
// The displacement below is a verbatim port of the buildSculptGeometry loop
// that used to live in app.js -- stitching, mirror/invert and the SL->three
// axis mapping are unchanged, only the THREE.BufferGeometry wrap moved out.
export function sculptGridPositions(pixels, width, height, sizeS, sizeT, sculptType, sculptFlags, scale) {
  const sculptStitching = (sculptType || 1) & 0x07;
  const sculptInvert = !!(sculptFlags & 0x80);
  const sculptMirror = !!(sculptFlags & 0x40);
  const reverseHorizontal = sculptInvert ? !sculptMirror : sculptMirror;

  const vertexCount = sizeS * sizeT;
  const posArr = new Float32Array(vertexCount * 3);
  const uvArr = new Float32Array(vertexCount * 2);
  const indexCount = (sizeS - 1) * (sizeT - 1) * 6;
  const index32 = vertexCount > 65535;
  const indexArr = index32 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);

  let vIdx = 0;
  for (let s = 0; s < sizeS; s++) {
    for (let t = 0; t < sizeT; t++) {
      let revT = t;
      if (reverseHorizontal) revT = sizeT - t - 1;

      // The official viewer intentionally maps the last sample to width or
      // height and then applies the stitching rule below.
      let x = Math.floor((revT / (sizeT - 1)) * width);
      let y = Math.floor((s / (sizeS - 1)) * height);

      if (s === 0 && sculptStitching === 1) x = Math.floor(width / 2);
      if (y === height) {
        if (sculptStitching === 2) y = 0;
        else if (sculptStitching === 1) x = Math.floor(width / 2);
        else y = height - 1;
      }
      if (x === width) {
        if (sculptStitching === 1 || sculptStitching === 2 || sculptStitching === 4) x = 0;
        else x = width - 1;
      }

      const pIdx = (y * width + x) * 4;
      const r = pixels[pIdx] || 0;
      const g = pixels[pIdx + 1] || 0;
      const b = pixels[pIdx + 2] || 0;

      let vx = (r / 255.0 - 0.5) * scale[0];
      let vy = (b / 255.0 - 0.5) * scale[2];
      let vz = -(g / 255.0 - 0.5) * scale[1];

      if (sculptMirror) vx = -vx;

      posArr[vIdx * 3] = vx;
      posArr[vIdx * 3 + 1] = vy;
      posArr[vIdx * 3 + 2] = vz;

      uvArr[vIdx * 2] = t / (sizeT - 1);
      uvArr[vIdx * 2 + 1] = s / (sizeS - 1);
      vIdx++;
    }
  }

  let iIdx = 0;
  const reverseTriangles = sculptMirror !== sculptInvert;
  for (let s = 0; s < sizeS - 1; s++) {
    for (let t = 0; t < sizeT - 1; t++) {
      const a = s * sizeT + t;
      const b = a + 1;
      const c = (s + 1) * sizeT + t;
      const d = c + 1;

      if (reverseTriangles) {
        indexArr[iIdx++] = a; indexArr[iIdx++] = b; indexArr[iIdx++] = c;
        indexArr[iIdx++] = b; indexArr[iIdx++] = d; indexArr[iIdx++] = c;
      } else {
        indexArr[iIdx++] = a; indexArr[iIdx++] = c; indexArr[iIdx++] = b;
        indexArr[iIdx++] = b; indexArr[iIdx++] = c; indexArr[iIdx++] = d;
      }
    }
  }

  return { pos: posArr, uv: uvArr, idx: indexArr, index32 };
}

// Bounding sphere over a position array, same construction as
// THREE.BufferGeometry.computeBoundingSphere (bounding-box center, max vertex
// distance): guaranteed to contain the geometry, so frustum culling and the
// screen-size LOD gate behave identically. Shared by the mesh/sculpt/volume
// workers so the ~1ms pass moves off the main thread with the builds.
export function boundingSphereOfPositions(pos) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  let radius = 0;
  for (let i = 0; i < pos.length; i += 3) {
    const dx = pos[i] - cx, dy = pos[i + 1] - cy, dz = pos[i + 2] - cz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > radius) radius = d;
  }
  return { center: [cx, cy, cz], radius };
}
// THREE.BufferGeometry.computeVertexNormals equivalent for indexed geometry:
// per-face unnormalized cross products accumulated per vertex (area-weighted),
// then normalized with three's own zero-guard (length || 1, so degenerate
// vertices keep a zero normal instead of NaN).
export function computeIndexedNormals(pos, idx) {
  const norm = new Float32Array(pos.length);
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
    const bx = pos[b], by = pos[b + 1], bz = pos[b + 2];
    const cx = pos[c], cy = pos[c + 1], cz = pos[c + 2];
    // cb = C - B, ab = A - B, n = cb x ab (matches three's operand order).
    const cbx = cx - bx, cby = cy - by, cbz = cz - bz;
    const abx = ax - bx, aby = ay - by, abz = az - bz;
    const nx = cby * abz - cbz * aby;
    const ny = cbz * abx - cbx * abz;
    const nz = cbx * aby - cby * abx;
    norm[a] += nx; norm[a + 1] += ny; norm[a + 2] += nz;
    norm[b] += nx; norm[b + 1] += ny; norm[b + 2] += nz;
    norm[c] += nx; norm[c + 1] += ny; norm[c + 2] += nz;
  }
  for (let i = 0; i < norm.length; i += 3) {
    const len = Math.sqrt(norm[i] * norm[i] + norm[i + 1] * norm[i + 1] + norm[i + 2] * norm[i + 2]) || 1;
    norm[i] /= len; norm[i + 1] /= len; norm[i + 2] /= len;
  }
  return norm;
}
