// PBR (glTF) materials: the pure half. No THREE and no fetching here, so it
// can be tested on its own; app.js turns the result into materials.
//
// The sim sends a material id per face (msg.pbr = [[face, id], ...]) and, in
// a message of its own, per-face overrides (msg.pbrOv = {face: override}). The
// bridge serves the material asset at /material/<id>, already flattened to the
// override's keys (LLGLTFMaterial::applyOverrideLLSD):
//   tex [base colour, normal, occlusion/roughness/metallic, emissive]
//   ti  [{o: offset, s: scale, r: rotation} x4]   KHR_texture_transform
//   bc/ec colour factors (linear), mf/rf metallic and roughness factors,
//   am alpha mode (0 opaque, 1 blend, 2 mask), ac cutoff, ds double sided

const NULL_ID = '00000000-0000-0000-0000-000000000000';
// GLTF_OVERRIDE_NULL_UUID: "this face has no such texture", as opposed to the
// plain null id, which means "not overridden".
const OVERRIDE_NONE = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

export const TEX_BASE = 0, TEX_NORMAL = 1, TEX_ORM = 2, TEX_EMISSIVE = 3;
export const ALPHA_OPAQUE = 0, ALPHA_BLEND = 1, ALPHA_MASK = 2;

const NO_FACES = [];

// Sparse array: face -> { id, ov, key }.
export function pbrFaces(msg) {
  if (!msg || !Array.isArray(msg.pbr) || !msg.pbr.length) return NO_FACES;
  const out = [];
  for (const [face, id] of msg.pbr) {
    if (!id || id === NULL_ID) continue;
    const ov = (msg.pbrOv && msg.pbrOv[face]) || null;
    out[face] = { id, ov, key: ov ? `${id}${JSON.stringify(ov)}` : id };
  }
  return out;
}

export function pbrSignature(faces) {
  let sig = '';
  for (let i = 0; i < faces.length; i++) if (faces[i]) sig += `${i}:${faces[i].key};`;
  return sig;
}

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const vec = (v, d) => (Array.isArray(v) && v.length >= d.length ? d.map((x, i) => num(v[i], x)) : d);
const unit = (v) => Math.min(1, Math.max(0, v));

export function resolvePbr(asset, ov) {
  const o = ov || {};
  const tex = [0, 1, 2, 3].map((i) => {
    const over = Array.isArray(o.tex) ? o.tex[i] : null;
    if (over === OVERRIDE_NONE) return null;
    return over && over !== NULL_ID ? over : (asset.tex[i] || null);
  });
  const ti = [0, 1, 2, 3].map((i) => {
    const base = asset.ti[i], over = (Array.isArray(o.ti) && o.ti[i]) || {};
    return { o: vec(over.o, base.o), s: vec(over.s, base.s), r: num(over.r, base.r) };
  });
  return {
    tex, ti,
    bc: vec(o.bc, asset.bc), ec: vec(o.ec, asset.ec),
    mf: unit(num(o.mf, asset.mf)), rf: unit(num(o.rf, asset.rf)),
    am: num(o.am, asset.am), ac: unit(num(o.ac, asset.ac)),
    ds: typeof o.ds === 'boolean' ? o.ds : asset.ds,
  };
}

export function isIdentityTransform({ o, s, r }) {
  return o[0] === 0 && o[1] === 0 && s[0] === 1 && s[1] === 1 && r === 0;
}

// UV matrix, row-major, for Texture.matrix.set(). KHR_texture_transform is
// defined with v running down and SL's UVs run up, so v is flipped before and
// after it (texture_transform in textureUtilV.glsl).
export function khrUvMatrix({ o, s, r }) {
  const c = Math.cos(r), n = Math.sin(r);
  return [
    c * s[0], -n * s[1], n * s[1] + o[0],
    n * s[0], c * s[1], 1 - c * s[1] - o[1],
    0, 0, 1,
  ];
}

// Fills an RGBA float equirectangular sky for reflections: sky colour overhead,
// haze at the horizon, ground below, a soft glow around the sun. The disc
// itself is left out, the sun light already makes that highlight. Row 0 is the
// bottom, as three.js samples it. Colours are linear [r, g, b]; sunDir is y-up.
export function fillSkyEquirect(out, w, h, { zenith, horizon, ground, glow, sunDir }) {
  for (let y = 0, at = 0; y < h; y++) {
    const el = ((y + 0.5) / h - 0.5) * Math.PI;
    const dy = Math.sin(el), flat = Math.cos(el);
    const t = dy >= 0 ? Math.sqrt(dy) : Math.min(1, -dy * 6);
    const far = dy >= 0 ? zenith : ground;
    for (let x = 0; x < w; x++, at += 4) {
      const a = ((x + 0.5) / w - 0.5) * 2 * Math.PI;
      const d = Math.cos(a) * flat * sunDir[0] + dy * sunDir[1] + Math.sin(a) * flat * sunDir[2];
      const g = dy > -0.05 && d > 0 ? d ** 24 : 0;
      for (let k = 0; k < 3; k++) out[at + k] = horizon[k] + (far[k] - horizon[k]) * t + glow[k] * g;
      out[at + 3] = 1;
    }
  }
  return out;
}
