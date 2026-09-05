// Distance-graded texture resolution: a far wall cannot show 512px of detail,
// so the browser asks the bridge for 128/256px and saves JPEG2000 decode,
// encode, wire bytes and GPU upload. Close surfaces still get full resolution.
export function textureEdgeForPriority(priority) {
  if (priority <= 3) return 512;
  if (priority <= 5) return 256;
  return 128;
}
