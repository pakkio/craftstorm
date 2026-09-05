import * as THREE from 'three';

export function makeSLBoxGeometry(sx, sy, sz) {
  const geo = new THREE.BufferGeometry();
  const px = sx/2, py = sy/2, pz = sz/2;
  const nx = -px, ny = -py, nz = -pz;

  // We need to define 6 faces. Each face has 4 vertices in SL coordinates, mapped to THREE.
  // We'll define them in SL coordinates and translate to THREE on the fly.
  
  // SL axes: X forward, Y left, Z up
  // simToThree: X -> X, Y -> -Z, Z -> Y

  const pos = [];
  const uv = [];
  const norm = [];
  const indices = [];

  function addFace(tl, tr, bl, br, normal) {
    const start = pos.length / 3;
    const vts = [tl, tr, bl, br];
    const uvs = [[0,1], [1,1], [0,0], [1,0]];
    for (let i = 0; i < 4; i++) {
      const v = vts[i];
      // simToThree translation
      pos.push(v[0], v[2], -v[1]);
      norm.push(normal[0], normal[2], -normal[1]);
      uv.push(uvs[i][0], uvs[i][1]);
    }
    indices.push(start, start+2, start+1, start+1, start+2, start+3);
  }

  // 0: Top (+Z)
  // Look from +Z. Up is +X, Right is -Y.
  // TL: +X, +Y. TR: +X, -Y. BL: -X, +Y. BR: -X, -Y.
  addFace([px, py, pz], [px, ny, pz], [nx, py, pz], [nx, ny, pz], [0, 0, 1]);

  // 1: Bottom (-Z)
  // Look from -Z. Up is -X, Right is -Y. (Wait, looking from -Z, Up is +X? If Up is +X, Left is -Y. Right is +Y.)
  // Actually SL: Bottom face: Up is +X, Right is +Y.
  addFace([px, ny, nz], [px, py, nz], [nx, ny, nz], [nx, py, nz], [0, 0, -1]);

  // 2: Front (+X)
  // Look from +X. Up is +Z, Right is -Y.
  addFace([px, py, pz], [px, ny, pz], [px, py, nz], [px, ny, nz], [1, 0, 0]);

  // 3: Left (+Y)
  // Look from +Y. Up is +Z, Right is +X.
  addFace([nx, py, pz], [px, py, pz], [nx, py, nz], [px, py, nz], [0, 1, 0]);

  // 4: Back (-X)
  // Look from -X. Up is +Z, Right is +Y.
  addFace([nx, ny, pz], [nx, py, pz], [nx, ny, nz], [nx, py, nz], [-1, 0, 0]);

  // 5: Right (-Y)
  // Look from -Y. Up is +Z, Right is -X.
  addFace([px, ny, pz], [nx, ny, pz], [px, ny, nz], [nx, ny, nz], [0, -1, 0]);

  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(indices);
  
  // THREE groups mapping. We just add 6 groups, one for each face.
  geo.addGroup(0, 6, 0); // SL Face 0 (Top)
  geo.addGroup(6, 6, 1); // SL Face 1 (Bottom)
  geo.addGroup(12, 6, 2); // SL Face 2 (Front)
  geo.addGroup(18, 6, 3); // SL Face 3 (Left)
  geo.addGroup(24, 6, 4); // SL Face 4 (Back)
  geo.addGroup(30, 6, 5); // SL Face 5 (Right)

  return geo;
}
