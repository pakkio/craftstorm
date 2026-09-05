// Persistent texture blob cache with memory fallback.
//
// The browser refetches every texture on each reload; a busy region is
// hundreds of JPEG2000 decodes + HTTP round trips before avatars even have
// faces. This store keeps decoded-for-browser bytes (JPEG/PNG/WebP as served)
// in IndexedDB so reloads are disk hits, with an in-memory Map fallback when
// IndexedDB is unavailable (private mode, Node tests).
//
// Keys include edge + format: the same texture at 128px and 512px are
// different byte streams and must not alias.

const DB_NAME = 'craftstorm-textures';
const STORE_NAME = 'blobs';
const MEM_CAP = 200; // memory-fallback cap; IndexedDB itself is quota-managed

function memStore() {
  const map = new Map();
  return {
    async get(key) {
      const v = map.get(key);
      if (v !== undefined) {
        // LRU refresh.
        map.delete(key);
        map.set(key, v);
      }
      return v ?? null;
    },
    async put(key, value) {
      map.delete(key);
      map.set(key, value);
      while (map.size > MEM_CAP) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
    },
  };
}

function idbStore() {
  let dbPromise = null;
  const open = () => {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  };
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE_NAME, mode);
      const store = t.objectStore(STORE_NAME);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  };
  return {
    async get(key) {
      try {
        return (await tx('readonly', (s) => s.get(key))) ?? null;
      } catch {
        return null;
      }
    },
    async put(key, value) {
      try {
        await tx('readwrite', (s) => s.put(value, key));
      } catch {
        /* quota / private mode: memory already saved us once, skip */
      }
    },
  };
}

export function textureBlobKey(textureId, edge, format) {
  return `${textureId}:${edge}:${format || 'auto'}`;
}

export function createTextureBlobStore({ indexedDBAvailable = typeof indexedDB !== 'undefined' } = {}) {
  const mem = memStore();
  const disk = indexedDBAvailable ? idbStore() : null;
  return {
    async get(textureId, edge, format) {
      const key = textureBlobKey(textureId, edge, format);
      const hit = await mem.get(key);
      if (hit) return hit;
      if (!disk) return null;
      const stored = await disk.get(key);
      if (stored) await mem.put(key, stored); // promote to memory
      return stored;
    },
    async put(textureId, edge, format, value) {
      const key = textureBlobKey(textureId, edge, format);
      await mem.put(key, value);
      if (disk) await disk.put(key, value);
    },
  };
}
