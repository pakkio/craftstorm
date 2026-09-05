let wireframeMode = false;

export function isWireframe() { return wireframeMode; }

export function setWireframe(material, on) {
  if (!material) return;
  if (Array.isArray(material)) material.forEach(m => { m.wireframe = on; });
  else material.wireframe = on;
}

export function toggleWireframe(scene) {
  wireframeMode = !wireframeMode;
  scene.traverse((node) => {
    if (node.isMesh) setWireframe(node.material, wireframeMode);
  });
}
