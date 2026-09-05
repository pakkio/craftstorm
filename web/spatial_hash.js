export class SpatialHash {
  constructor(cellSize) {
    this.cellSize = cellSize;
    this.cells = new Map();
    this.objCells = new Map(); // localId -> Set of cell keys
  }

  key(x, z) {
    return `${Math.floor(x / this.cellSize)},${Math.floor(z / this.cellSize)}`;
  }

  insert(localId, minX, minZ, maxX, maxZ) {
    this.remove(localId);
    // A bad world matrix (an un-decoded mesh, a degenerate scale) can yield an
    // infinite or NaN extent. Infinity is the dangerous one: the loops below
    // are `for (x = -Infinity; x <= Infinity; x++)`, which never terminates and
    // hangs the tab outright.
    if (!Number.isFinite(minX) || !Number.isFinite(minZ) ||
        !Number.isFinite(maxX) || !Number.isFinite(maxZ)) return;
    const keys = new Set();
    const kStartX = Math.floor(minX / this.cellSize);
    const kEndX = Math.floor(maxX / this.cellSize);
    const kStartZ = Math.floor(minZ / this.cellSize);
    const kEndZ = Math.floor(maxZ / this.cellSize);
    // Region-spanning prims would otherwise be rewritten into every cell they
    // cover on every update -- thousands of Set operations per object update,
    // for geometry far too coarse to be useful as a collision volume anyway.
    if ((kEndX - kStartX + 1) * (kEndZ - kStartZ + 1) > SpatialHash.MAX_CELLS) return;

    for (let x = kStartX; x <= kEndX; x++) {
      for (let z = kStartZ; z <= kEndZ; z++) {
        const k = `${x},${z}`;
        keys.add(k);
        let cell = this.cells.get(k);
        if (!cell) {
          cell = new Set();
          this.cells.set(k, cell);
        }
        cell.add(localId);
      }
    }
    this.objCells.set(localId, keys);
  }

  remove(localId) {
    const keys = this.objCells.get(localId);
    if (keys) {
      for (const k of keys) {
        const cell = this.cells.get(k);
        if (cell) {
          cell.delete(localId);
          if (cell.size === 0) this.cells.delete(k);
        }
      }
      this.objCells.delete(localId);
    }
  }

  query(x, z, radius, outSet) {
    outSet.clear();
    const kStartX = Math.floor((x - radius) / this.cellSize);
    const kEndX = Math.floor((x + radius) / this.cellSize);
    const kStartZ = Math.floor((z - radius) / this.cellSize);
    const kEndZ = Math.floor((z + radius) / this.cellSize);

    for (let cx = kStartX; cx <= kEndX; cx++) {
      for (let cz = kStartZ; cz <= kEndZ; cz++) {
        const cell = this.cells.get(`${cx},${cz}`);
        if (cell) {
          for (const id of cell) {
            outSet.add(id);
          }
        }
      }
    }
    return outSet;
  }
}
// ~512m square at the default 16m cell size.
SpatialHash.MAX_CELLS = 1024;
