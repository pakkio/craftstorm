// llSetTextureAnim frame math, ported from LLViewerTextureAnim::calcFrame
// (indra/newview/llviewertextureanim.cpp).
//
// The bridge forwards the decoded block as {mode, face, sizeX, sizeY, start,
// length, rate}. Given absolute client time t (seconds), texAnimFrame returns
// the texture transform for this instant:
//
//   TRANSLATE (default) -> { kind, offS, offT, scaleS, scaleT }
//   ROTATE              -> { kind:'rotate', rot }              (radians)
//   SCALE               -> { kind:'scale', scale }             (uniform factor)
//
// Notes on fidelity:
// - The viewer accumulates SMOOTH time incrementally; with a constant rate
//   that is identical to t*rate, which is what this uses (a rate change
//   restarts the phase instead of continuing it -- visually negligible).
// - Offsets/scales compose OVER the face's static TextureEntry transform in
//   app.js (repeat multiplies, offset/rotation add); the viewer replaces it.
//   Composition preserves authored transforms and matches whenever the static
//   transform is identity, which is the overwhelmingly common case.

export const TA_ON = 0x01;
export const TA_LOOP = 0x02;
export const TA_REVERSE = 0x04;
export const TA_PING_PONG = 0x08;
export const TA_SMOOTH = 0x10;
export const TA_ROTATE = 0x20;
export const TA_SCALE = 0x40;

export function isTexAnimActive(anim) {
  if (!anim || typeof anim !== 'object') return false;
  if (!(anim.mode & TA_ON)) return false;
  const rate = +anim.rate;
  return Number.isFinite(rate) && rate !== 0;
}

export function texAnimFrame(anim, t) {
  const mode = anim.mode >>> 0;
  const sizeX = anim.sizeX >>> 0, sizeY = anim.sizeY >>> 0;
  const start = +anim.start, length = +anim.length, rate = +anim.rate;

  const numFrames = length ? length : Math.max(1, sizeX * sizeY);
  let fullLength;
  if (mode & TA_PING_PONG) {
    if (mode & TA_SMOOTH) fullLength = 2 * numFrames;
    else if (mode & TA_LOOP) fullLength = Math.max(1, 2 * numFrames - 2);
    else fullLength = Math.max(1, 2 * numFrames - 1);
  } else {
    fullLength = numFrames;
  }

  let fc = t * rate;
  if (mode & TA_LOOP) {
    fc = ((fc % fullLength) + fullLength) % fullLength;
  } else {
    fc = Math.min(fullLength - 1, fc);
  }
  if (!(mode & TA_SMOOTH)) {
    fc = Math.floor(fc + 0.01);
    fc = Math.min(fullLength - 1, fc);
  }
  if (mode & TA_PING_PONG) {
    if (fc >= numFrames) {
      fc = (mode & TA_SMOOTH)
        ? numFrames - (fc - numFrames)
        : (numFrames - 1.99) - (fc - numFrames);
    }
  }
  if (mode & TA_REVERSE) {
    fc = (mode & TA_SMOOTH)
      ? numFrames - fc
      : (numFrames - 0.99) - fc;
  }
  fc += start;
  if (!(mode & TA_SMOOTH)) fc = Math.round(fc);

  if (mode & TA_ROTATE) return { kind: 'rotate', rot: fc };
  if (mode & TA_SCALE) return { kind: 'scale', scale: fc };
  if (sizeX && sizeY) {
    const ss = 1 / sizeX, st = 1 / sizeY;
    const xFrame = ((fc % sizeX) + sizeX) % sizeX;
    const yFrame = Math.floor(fc / sizeX);
    return {
      kind: 'translate',
      scaleS: ss, scaleT: st,
      offS: (-0.5 + 0.5 * ss) + xFrame * ss,
      offT: (0.5 - 0.5 * st) - yFrame * st,
    };
  }
  return { kind: 'translate', scaleS: 1, scaleT: 1, offS: fc, offT: 0 };
}

// Which material slots of a mesh an anim face selector covers. face < 0
// (the sim's ALL_FACES arrives as S8 -1) or out of range means every face.
export function texAnimFaceIndices(face, faceCount) {
  if (faceCount <= 0) return [];
  const f = Math.trunc(+face);
  if (!Number.isFinite(f) || f < 0 || f >= faceCount) {
    return Array.from({ length: faceCount }, (_, i) => i);
  }
  return [f];
}
