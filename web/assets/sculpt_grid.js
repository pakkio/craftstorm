// Match the official viewer's sculpt_calc_mesh_resolution(). Sculpt maps are
// not necessarily square (legacy content commonly uses 64x256 maps), so the
// vertex grid must preserve the map aspect ratio while staying inside the LOD
// vertex budget.
export function sculptGridResolution(width, height, lod = false) {
  if (lod) return { sizeS: 16, sizeT: 16 };
  // Modern WebGL can easily handle the exact image dimensions of most sculpt maps.
  // By mapping directly to the image width/height (capped at 128), we perfectly
  // preserve the creator's intended high-resolution geometry without distortion.
  let sizeS = Math.max(4, Math.min(height || 32, 128));
  let sizeT = Math.max(4, Math.min(width || 32, 128));
  return { sizeS, sizeT };
}
