// JPEG2000 -> RGBA decode, via the WASM build of the real OpenJPEG C
// library (@cornerstonejs/codec-openjpeg -- no reimplementation, so it
// handles the same codestreams imagecodecs/OpenJPEG does on the Python
// side). See bridge.js's module docstring for why a real OpenJPEG decoder
// is required here instead of a simpler JS JP2 reader: some of this grid's
// baked avatar textures carry a 5th color component beyond RGBA, which
// most JP2 decoders (including browsers' and Pillow's own) reject outright.
'use strict';

let decoderModulePromise = null;

function loadDecoderModule() {
  if (!decoderModulePromise) {
    const OpenJPEGJS = require('@cornerstonejs/codec-openjpeg/dist/openjpegjs_decode.js');
    decoderModulePromise = OpenJPEGJS();
  }
  return decoderModulePromise;
}

// Returns {width, height, channels, pixels}: `pixels` is a tightly packed
// Buffer of `channels` (1 or 4) bytes/pixel, row-major -- ready for png.js.
// Mirrors the component-count handling in bridge.py's _fetch_and_decode_texture:
// >=4 components -> keep the leading 4 (RGBA); ==3 -> RGB widened to RGBA;
// otherwise -> first component as grayscale.
async function decodeJ2kToRgba(raw) {
  const openjpegjs = await loadDecoderModule();
  const decoder = new openjpegjs.J2KDecoder();
  try {
    const encodedBuffer = decoder.getEncodedBuffer(raw.length);
    encodedBuffer.set(raw);
    decoder.readHeader();
    decoder.decode();
    const frameInfo = decoder.getFrameInfo();
    const { width, height, componentCount } = frameInfo;
    const decoded = decoder.getDecodedBuffer();
    // decoder output is interleaved per pixel (component-minor), the same
    // layout as imagecodecs/numpy's (h, w, ncomp) array on the Python side.
    const npix = width * height;

    if (componentCount >= 4) {
      const out = Buffer.alloc(npix * 4);
      for (let i = 0; i < npix; i++) {
        const s = i * componentCount;
        const d = i * 4;
        out[d] = decoded[s];
        out[d + 1] = decoded[s + 1];
        out[d + 2] = decoded[s + 2];
        out[d + 3] = decoded[s + 3];
      }
      return { width, height, channels: 4, pixels: out };
    }
    if (componentCount === 3) {
      const out = Buffer.alloc(npix * 4);
      for (let i = 0; i < npix; i++) {
        const s = i * 3;
        const d = i * 4;
        out[d] = decoded[s];
        out[d + 1] = decoded[s + 1];
        out[d + 2] = decoded[s + 2];
        out[d + 3] = 255;
      }
      return { width, height, channels: 4, pixels: out };
    }
    // 1 or 2 components: take the first as grayscale, matching
    // imagecodecs's arr[:, :, 0] fallback for the "else" branch.
    const out = Buffer.alloc(npix);
    for (let i = 0; i < npix; i++) {
      out[i] = decoded[i * componentCount];
    }
    return { width, height, channels: 1, pixels: out };
  } finally {
    if (typeof decoder.delete === 'function') decoder.delete();
  }
}

module.exports = { decodeJ2kToRgba };
