// Shared scene collections live behind one boundary so renderer, collision,
// picking, and bridge handlers do not each create their own source of truth.
export function createObjectRegistry() {
  return {
    meshes: new Map(),
    state: new Map(),
    particles: new Map(),
    pendingTextures: new Map(),
  };
}
