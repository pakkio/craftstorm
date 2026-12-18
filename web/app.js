import * as THREE from './vendor/three.module.js';
import { createCollisionSystem } from './collision.js';
import { isWireframe, setWireframe, toggleWireframe } from './wireframe.js';
import { textureEdgeForPriority } from './assets/texture_lod.js';
import { createTextureBlobStore } from './assets/idb_texture_store.js';
import { buildTextureUrl, detectWebPSupport } from './assets/texture_format.js';
import { estimateScreenPx, tinyVisibility, meshLodLevel, MESH_LOD_NAMES } from './assets/screen_lod.js?v=2.7.0';
import { filterPickRoots } from './assets/raycast_budget.js';
import { createWorldAudio, DEFAULT_LEVELS } from './assets/world_audio.js';
import { intersectObjectsAccelerated, queueGeometryBVH, cancelGeometryBVH, bvhBuildStats } from './assets/bvh.js';
import { createGPUTimer } from './assets/gpu_timer.js';
import { BenchRecorder, formatBenchSummary, BENCH_DEFAULT_SECONDS } from './assets/benchmark.js';
import { spinStep, isSpinning } from './assets/object_spin.js?v=2.6.8';
import { texAnimFrame, isTexAnimActive, texAnimFaceIndices } from './assets/texture_anim.js';
import { sampleJoint, blendRotations, blendPositions } from './assets/anim_clip.js';
import { createAnimTarget, reconcileTracks, jointContributors, targetJoints } from './assets/anim_state.js';
import { BridgeClient } from './runtime/bridge_client.js';
import { VoiceClient } from './voice/voice_client.js?v=2.6.7';
import { parseChatCommand } from './input/chat_commands.js';
import { createTouchControls, wantsTouchUI, LOOK_RATE } from './input/touch_controls.js';
import { createImPanel } from './ui/im_panel.js?v=2.6.18';
import { linkify } from './ui/linkify.js?v=2.6.18';
import { createScriptDialogs } from './ui/script_dialogs.js';
import { createObjectRegistry } from './scene/object_registry.js';
import { sculptGridResolution } from './assets/sculpt_grid.js';
import { sculptGridPositions, computeIndexedNormals, boundingSphereOfPositions } from './assets/sculpt_build.js';
import { buildVolumePositions, finishVolumePositions, estimateVolumeTris } from './assets/volume_build.js';
import { bindShapeRootQuaternion } from './assets/anim_root.js';
import { createFlySpeedEstimator, observeFlySample, resetFlySpeed } from './assets/fly_speed.js';
import { createServerStall, stepServerStall } from './assets/server_stall.js?v=2.6.19';
import { restFromBind } from './assets/anim_rest.js';
import { slAffineToThree } from './assets/anim_frame.js';
import { pbrFaces, pbrSignature, resolvePbr, isIdentityTransform, khrUvMatrix, fillSkyEquirect,
         TEX_BASE, TEX_NORMAL, TEX_ORM, TEX_EMISSIVE, ALPHA_OPAQUE, ALPHA_BLEND, ALPHA_MASK } from './assets/pbr_material.js';
import { createStaticBatcher } from './assets/static_batch.js';
import { createHeightRecorder } from './assets/height_recorder.js';
import { createMediaLayer } from './ui/media.js';
import { createXRMode } from './scene/xr_mode.js';

// Bump this string on every real edit -- lets us confirm from the console
// whether a loaded page is actually running the latest app.js or a stale
// cached/in-memory copy from before a fix.
// One place, so the console banner and the diagnostic sent to the bridge can
// never disagree about which build is running (they did: the diag string was
// left at v99.9 for several releases, which makes a stale-cache check useless).
const APP_BUILD = "v2.7.12 (2026-12-18) - Object menu: Edit and Delete";
// Decoded-mesh format version. The bridge serves /mesh/<id> with a one-day
// max-age, so the browser holds its own copy of every decoded asset and will
// happily keep serving one from before the decoder learned to read skin
// weights -- a reload does not help, and the symptom is a rigged outfit that
// silently stays static and prim-sized. Putting the version in the URL makes
// a decoder change a different cache key, so the browser refetches exactly
// when the format has actually moved. Bump this together with
// MESH_CACHE_VERSION in bridge.py.
const MESH_FORMAT = 'v3';
// Stamp the on-screen badge and the login-form line from the same constant,
// so what the page claims to be running is what is actually running.
for (const [id, prefix] of [['version-badge', ''], ['login-build', 'Build: ']]) {
  const el = document.getElementById(id);
  if (!el) continue;
  // The full release note used to sit on screen as a banner across the top
  // of the view; show "v2.1.0 (date)" and keep the rest as the tooltip.
  const short = APP_BUILD.split(' - ')[0];
  el.textContent = prefix + short;
  el.title = APP_BUILD;
}
window.addEventListener('error', (e) => {
  console.error('[craftstorm] uncaught error:', e.message, e.error && e.error.stack);
});

function simToThree(p) { return new THREE.Vector3(p[0], p[2], -p[1]); }
function threeToSim(v) { return [v.x, -v.z, v.y]; }

// --------------------------------------------------------------------
// Scene setup — closer to viewer renderer
// --------------------------------------------------------------------
const wrap = document.getElementById('canvas-wrap');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87b9e8);
// lighter fog so distant city/islands stay visible
scene.fog = new THREE.FogExp2(0x9fc7e8, 0.0012);

const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 2500);
camera.position.set(0, 20, 0);

// ?safe=1 boots straight into severe mode (no shadows, half resolution) for
// devices/scenes that cannot survive full quality long enough to click
// anything -- including the pause button. Full quality is NOT restored
// automatically in safe mode; reload without the parameter for that.
const SAFE_MODE = /[?&]safe=1/.test(location.search);
// Shadow pass ON by default since 2026-11-04 (it was off, as an extra scene
// render on heavy regions): without it an interior is lit like open ground in
// full sun and reads as washed-out white next to the desktop viewer. Measured
// 31 fps in SynthSim with it on. ?shadows=0 turns it off; the severe
// auto-rescue still sheds it on a struggling device.
const SHADOWS_DEFAULT = !/[?&]shadows=0/.test(location.search);
// ?debug: log every bridge object/kill/avatar-texture message to the console.
// Off by default -- DevTools keeps each logged object alive (no GC) and
// logging is slow while the console is open.
const DEBUG_LOG = /[?&]debug\b/.test(location.search);
// Routine status lines: quiet unless ?debug. Errors and console tools the user runs still print.
const dbg = (...args) => { if (DEBUG_LOG) console.log(...args); };

// Integrated / mobile GPU, sniffed from a throwaway context because MSAA has
// to be decided before the real one exists. On these the pixel shader is the
// bottleneck (UHD 620-class: 24ms of GPU per frame for a 162k-tri view at 1x),
// so they start without MSAA, cap resolution at 1x and use a smaller shadow
// map. ?aa forces MSAA back on; ?noaa forces it off everywhere.
const GPU_RENDERER_NAME = (() => {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
    return name;
  } catch { return ''; }
})();
const WEAK_GPU = /intel|uhd|iris|mali|adreno|powervr|apple gpu|swiftshader|llvmpipe|software/i.test(GPU_RENDERER_NAME)
  && !/nvidia|geforce|radeon|\barc\b/i.test(GPU_RENDERER_NAME);
const renderer = new THREE.WebGLRenderer({
  // ?noaa: skip MSAA. At 0.5 render scale on a weak GPU, multisample resolve
  // alone can cost more than the whole scene draw — restart-only by nature
  // (the drawing buffer is fixed at context creation).
  antialias: /[?&]aa\b/.test(location.search) || (!WEAK_GPU && !/[?&]noaa\b/.test(location.search)),
  powerPreference: 'high-performance',
});
renderer.setSize(window.innerWidth, window.innerHeight);
const MAX_PIXEL_RATIO = Math.min(window.devicePixelRatio, WEAK_GPU ? 1.0 : 1.5);
const MIN_PIXEL_RATIO = WEAK_GPU ? 0.6 : 0.75;
let renderPixelRatio = 0.5; // half resolution default; climbs back only while frames stay healthy
let renderScaleCooldown = 0;
renderer.setPixelRatio(renderPixelRatio);
renderer.shadowMap.enabled = true;
// PCF, not PCFSoft: same 3x3-ish footprint for a fraction of the taps. The
// map itself is refreshed every SHADOW_UPDATE_EVERY frames (see animate).
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.shadowMap.autoUpdate = false;
const SHADOW_UPDATE_EVERY = 2;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;   // replaced by SCENE_EXPOSURE once the HUD block below runs
wrap.appendChild(renderer.domElement);
// VR (scene/xr_mode.js), created at the end of this file. While a headset session runs the picture is
// lighter (no shadows, shorter draw distance, fewer triangles) unless the page was opened with ?xrfull=1.
let xrMode = null;
let xrRay = null;          // the controller ray that picks instead of the mouse
let xrSaved = null;        // settings to put back when VR ends
const XR_FULL = /[?&]xrfull=1/.test(location.search);
const XR_MIN_DRAW_DISTANCE = 96;
const XR_TRI_BUDGET = 0.5e6;
// VR textures sharpen when you stand still. While the avatar moves they load (and stay) at no more
// than XR_MOVING_TEX_EDGE: fewer decodes and GPU uploads, which a headset feels as dropped frames,
// and nothing is in view long enough to see the detail. After XR_STILL_MS without moving, the
// upgrades run, and the sharp radius reaches one distance band further than on the desktop (in a
// headset everything is seen from closer up). ?xrTexEdge=<px> sets the edge for the
// nearest surfaces (default 2048); the bridge serves it only if started with CRAFTSTORM_TEXTURE_SIZE at least that big.
const XR_MOVING_TEX_EDGE = 256;
const XR_STILL_MS = 1000;
const XR_STILL_SPEED = 0.3;      // m/s: slower than this counts as standing still (sway, settling)
const XR_STILL_TEX_EDGE = (() => {
  const v = parseInt(new URLSearchParams(location.search).get('xrTexEdge'), 10);
  return Number.isFinite(v) && v >= 128 ? Math.min(4096, v) : 2048;
})();
let xrTexStill = false;          // true once the VR wearer has stood still for XR_STILL_MS
let xrStillSince = 0;
const _xrLastFeet = new THREE.Vector3();
let _xrLastFeetAt = 0;
// GPU wall-time, disjoint from the CPU milliseconds around renderer.render
// (see assets/gpu_timer.js): unsupported contexts degrade to nulls and cost
// nothing. Created here so every later frame can bracket the draw.
let gpuTimer = null;
try { gpuTimer = createGPUTimer(renderer.getContext()); } catch { gpuTimer = null; }

window.addEventListener('resize', () => {
  if (xrMode?.active) return;      // the headset owns the picture size
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Dynamic resolution is the browser equivalent of a viewer's render-quality
// slider: preserve input and world simulation under GPU pressure, then recover
// detail gradually once frame time is healthy again. Asymmetric hysteresis:
// step DOWN the instant a frame hurts, step UP only after 5s of sustained
// healthy frames -- without it the ratio flaps at the boundary and the whole
// scene shimmers (every table, chair and floor edge crawls), which reads
// exactly as "everything vibrates slightly".
let renderScaleGoodT = 0;
let renderScaleEmaMs = 16;
// Manual resolution (HUD "Resolution" select): 'auto' keeps the adaptive
// scaler below; anything else pins the pixel ratio so the picture stays sharp
// even when frames are slow.
// _v2: the first version of this menu left people on 'native', which put a
// heavy sim at 2-3 fps; everyone starts back on Auto.
let resolutionChoice = 'auto';
try { resolutionChoice = localStorage.getItem('craftstorm_resolution_v2') || 'auto'; } catch {}
function fixedPixelRatio() {
  if (resolutionChoice === 'auto') return null;
  if (resolutionChoice === 'native') return Math.min(window.devicePixelRatio || 1, 2);
  const v = parseFloat(resolutionChoice);
  return Number.isFinite(v) ? v : null;
}
function applyResolutionChoice() {
  const fixed = fixedPixelRatio();
  if (fixed == null) return;
  renderPixelRatio = fixed;
  renderer.setPixelRatio(renderPixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
}
function updateRenderScale(dt, frameMs) {
  if (fixedPixelRatio() != null || perfProbeRunning || xrMode?.active) return;
  renderScaleCooldown -= dt;
  // Huge hitch (>500ms: the 4000ms freezes): the gradual -0.1 step would need
  // dozens of bad frames to reach the floor. Snap straight to the floor now
  // (one setPixelRatio+setSize, no cooldown) so the very next frame is cheap.
  if (frameMs > 500) {
    const floor = shedLevel >= 2 ? 0.5 : MIN_PIXEL_RATIO;
    if (renderPixelRatio !== floor) {
      renderPixelRatio = floor;
      renderer.setPixelRatio(renderPixelRatio);
      renderer.setSize(window.innerWidth, window.innerHeight, false);
    }
    renderScaleGoodT = 0;
    renderScaleCooldown = 0.5;
    return;
  }
  // Decide on a smoothed frame time, aimed at 50 fps (20ms). The old 22-45ms
  // dead zone parked a 24 fps GPU-bound view at full resolution forever: 41ms
  // frames were never "bad enough" to cut. One-off spikes (a texture upload,
  // a GC) don't move the EMA enough to cost resolution.
  renderScaleEmaMs += (Math.min(frameMs, 200) - renderScaleEmaMs) * 0.1;
  const slow = renderScaleEmaMs > 26;
  if (slow) {
    renderScaleGoodT = 0;
    if (renderScaleCooldown > 0) return;
  } else if (renderScaleEmaMs < 19) {
    renderScaleGoodT += dt;
    if (renderScaleGoodT < 5 || renderScaleCooldown > 0) return;
  } else {
    renderScaleGoodT = 0;
    return; // dead zone: neither bad enough to cut nor good enough to grow
  }
  // In severe shed the floor drops to half resolution: 0.75 still kills weak
  // laptops when a heavy sim triggers shedLevel 2.
  const floor = shedLevel >= 2 ? 0.5 : MIN_PIXEL_RATIO;
  let next = renderPixelRatio;
  if (slow) next = Math.max(floor, renderPixelRatio - 0.1);
  else next = Math.min(MAX_PIXEL_RATIO, renderPixelRatio + 0.05);
  if (next === renderPixelRatio) return;
  renderPixelRatio = Math.round(next * 20) / 20;
  renderer.setPixelRatio(renderPixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderScaleCooldown = slow ? 1.0 : 2.0;
}

// Lights — hemisphere + sun with shadows
const hemiLight = new THREE.HemisphereLight(0xdfefff, 0x4a5a3a, 0.9);
scene.add(hemiLight);
const sun = new THREE.DirectionalLight(0xfff8e8, 1.4);
sun.position.set(120, 180, 80);
// Like Firestorm on integrated graphics (Advanced Lighting off, so no sun
// shadows): on a weak GPU the shadow pass draws the scene a second time and
// measured 12.5k draws instead of 5k per frame on Intel UHD. ?shadows=1 forces it.
const SHADOWS_ON_START = SHADOWS_DEFAULT && !SAFE_MODE &&
  (!WEAK_GPU || /[?&]shadows=1/.test(location.search));
sun.castShadow = SHADOWS_ON_START;
sun.shadow.mapSize.set(WEAK_GPU ? 1024 : 2048, WEAK_GPU ? 1024 : 2048);
sun.shadow.camera.near = 0.5;
sun.shadow.camera.far = 600;
sun.shadow.camera.left = -300;
sun.shadow.camera.right = 300;
sun.shadow.camera.top = 300;
sun.shadow.camera.bottom = -300;
sun.shadow.bias = -0.0005;
sun.shadow.normalBias = 0.05;   // double-sided skinned avatars self-shadowed into near-black without it
scene.add(sun);
// Severe-rescue shadow state (see updateShedLevel): toggling the light's
// shadow flag lets three re-key its programs once (one hitch), then every
// frame skips the whole shadow pass. sun.castShadow=false needs no
// material bookkeeping from us.
let shadowsShed = !SHADOWS_ON_START;
if (SAFE_MODE && SHADOWS_DEFAULT) sun.castShadow = false; // (already false unless ?shadows=1 forced it on)
let shadowRecoverT = 0;
const ambientLight = new THREE.AmbientLight(0xffffff, 0.35);
scene.add(ambientLight);
// Moon: no real moon-direction data exists on the legacy day/night message
// (see applySunUpdate) -- OpenSim's own sun module doesn't send one, and the
// modern viewer's moon comes from the Extended Environment Protocol this
// bridge doesn't implement. Mirroring the sun's direction is the standard
// cheap stand-in every simple day/night implementation uses absent that.
const moon = new THREE.DirectionalLight(0x9fb4ff, 0);
scene.add(moon);

// Ground / water — flat placeholder but with better materials
function makeGroundTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#5a8d4a';
  ctx.fillRect(0, 0, 512, 512);
  // add noise + detail
  for (let i = 0; i < 8000; i++) {
    const x = Math.random() * 512, y = Math.random() * 512;
    const v = Math.random() > 0.5 ? '#4f7f43' : '#6a9d5a';
    ctx.fillStyle = v;
    ctx.fillRect(x, y, 1.5, 1.5);
  }
  ctx.strokeStyle = 'rgba(0,0,0,0.08)';
  for (let i = 0; i < 512; i += 32) {
    ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, 512); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i); ctx.lineTo(512, i); ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(250, 250);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(512, 512),
  new THREE.MeshStandardMaterial({ map: makeGroundTexture(), roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide })
);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// --------------------------------------------------------------------
// Water — animated shader plane fed by a CPU heightmap for shoreline fade.
//
// The old flat MeshStandardMaterial never moved: view-independent color and
// opacity, no waves, no reflection, hard shoreline. The real viewer animates
// scrolling multi-scale normals, mixes sky reflection by fresnel, adds sun
// specular, and fades by water depth over the terrain
// (indra/newview/lldrawpoolwater.cpp, shaders/class3/environment/waterF.glsl).
// This follows the same recipe at a fraction of the cost:
//   * fragment-animated procedural wave normals (3 directional swells +
//     1 chop, in the spirit of the viewer's bigWave/littleWave scrolling),
//   * Schlick fresnel mixing deep/shallow body color with the live sky color,
//   * Blinn sun glint driven by the same DirectionalLight updateDayNightTheme
//     already maintains, so day/night/twilight just work,
//   * depth-based shore fade + shallow tint from a 1 texel/m R8 heightmap the
//     CPU repaints as terrain patches stream in (a depth texture like the
//     viewer's would need an extra render target per frame; this bakes the
//     same answer once per patch instead).
// --------------------------------------------------------------------
const WATER_TEX_RES = 256;   // heightmap texels per region edge (uv-mapped, so any region size fits)
const WATER_DEPTH_RANGE = 8; // metres of water depth encoded by one byte each way of the surface
const waterDepthData = new Uint8Array(WATER_TEX_RES * WATER_TEX_RES).fill(255); // unknown = deep
const waterDepthTex = new THREE.DataTexture(waterDepthData, WATER_TEX_RES, WATER_TEX_RES, THREE.RedFormat, THREE.UnsignedByteType);
waterDepthTex.magFilter = THREE.LinearFilter;
waterDepthTex.minFilter = THREE.LinearFilter;
waterDepthTex.wrapS = waterDepthTex.wrapT = THREE.ClampToEdgeWrapping;
waterDepthTex.needsUpdate = true;
// Armed once the terrain maps below exist (repositionGroundWater runs once at
// module scope before they do -- see the note there). All paint/refresh entry
// points below are runtime-only after that.
let waterHeightmapArmed = false;
let waterMapWaterY = NaN;
function waterDepthByte(h) {
  const d = (waterHeight - h) / WATER_DEPTH_RANGE; // +1 deep .. -1 dry
  return Math.max(0, Math.min(255, Math.round((d * 0.5 + 0.5) * 255)));
}
function paintWaterDepthTex(gx, gy, h) {
  const tx = Math.max(0, Math.min(WATER_TEX_RES - 1, Math.floor(gx / regionSize[0] * WATER_TEX_RES)));
  const ty = Math.max(0, Math.min(WATER_TEX_RES - 1, Math.floor(gy / regionSize[1] * WATER_TEX_RES)));
  waterDepthData[ty * WATER_TEX_RES + tx] = waterDepthByte(h);
}
function refreshWaterHeightmap() {
  waterDepthData.fill(255);
  for (const patch of terrainPatches.values()) {
    for (let iy = 0; iy < patch.size; iy++) {
      for (let ix = 0; ix < patch.size; ix++) {
        paintWaterDepthTex(patch.pi * patch.size + ix, patch.pj * patch.size + iy,
          patch.heights[iy * patch.size + ix]);
      }
    }
  }
  waterDepthTex.needsUpdate = true;
  waterMapWaterY = waterHeight;
}
// NOTE: Object.assign, not UniformsUtils.merge/clone -- cloning would detach
// the uHeightTex value from waterDepthTex (three tracks GPU uploads per
// texture instance), silently freezing the shore fade at its first frame.
const waterUniforms = Object.assign({}, THREE.UniformsUtils.clone(THREE.UniformsLib.fog), {
  uTime: { value: 0 },
  uSunDir: { value: new THREE.Vector3(120, 180, 80).normalize() },
  uSunLight: { value: new THREE.Color(0xfff8e8).multiplyScalar(1.4) },
  uSkyColor: { value: new THREE.Color(0x87b9e8) },
  uDeepColor: { value: new THREE.Color(0x14587f) },
  uShallowColor: { value: new THREE.Color(0x3f9db5) },
  uOpacity: { value: 0.82 },
  uHeightTex: { value: waterDepthTex },
  uRegionSize: { value: new THREE.Vector2(256, 256) },
  uWaterY: { value: 18 },
  uDepthRange: { value: WATER_DEPTH_RANGE },
});
let waterTime = 0;
const water = new THREE.Mesh(
  new THREE.PlaneGeometry(6000, 6000),
  // depthWrite:false keeps this large, roughly-terrain-height plane from
  // occluding things behind it, but the depth *test* still runs -- wherever
  // undulating real terrain crosses this flat sea-level plane, the two
  // surfaces are momentarily coplanar and the GPU flickers pixel-by-pixel
  // between them (classic z-fighting, seen as transparent/opaque stripes
  // along the shoreline). polygonOffset biases water's tested depth just
  // far enough that ties resolve to the terrain every time, killing the
  // flicker with no visible shoreline change -- kept under the new shader,
  // which additionally fades alpha out across the tie zone.
  new THREE.ShaderMaterial({
    uniforms: waterUniforms,
    fog: true,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 4,
    vertexShader: `
      #include <common>
      #include <fog_pars_vertex>
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vec4 mvPosition = viewMatrix * wp;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: `
      #include <common>
      #include <fog_pars_fragment>
      varying vec3 vWorldPos;
      uniform float uTime, uOpacity, uWaterY, uDepthRange;
      uniform vec3 uSunDir, uSunLight, uSkyColor, uDeepColor, uShallowColor;
      uniform sampler2D uHeightTex;
      uniform vec2 uRegionSize;
      vec3 waveNormal(vec2 p, float t) {
        vec2 d1 = normalize(vec2(1.0, 0.3));
        vec2 d2 = normalize(vec2(-0.7, 1.0));
        vec2 d3 = normalize(vec2(0.4, -1.0));
        float a1 = dot(p, d1) * 0.35 + t * 1.1;
        float a2 = dot(p, d2) * 0.9 + t * 1.7;
        float a3 = dot(p, d3) * 2.3 - t * 2.6;
        float a4 = p.x * 3.1 + p.y * 2.7 + t * 3.4;
        float gx = 0.35 * d1.x * cos(a1) * 0.45
                 + 0.9 * d2.x * cos(a2) * 0.22
                 + 2.3 * d3.x * cos(a3) * 0.10
                 + 3.1 * cos(a4) * 0.05;
        float gz = 0.35 * d1.y * cos(a1) * 0.45
                 + 0.9 * d2.y * cos(a2) * 0.22
                 + 2.3 * d3.y * cos(a3) * 0.10
                 + 2.7 * cos(a4) * 0.05;
        return normalize(vec3(-gx * 0.35, 1.0, -gz * 0.35));
      }
      void main() {
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 N = waveNormal(vWorldPos.xz, uTime);
        if (!gl_FrontFacing) N = -N;
        // Shore depth from the CPU heightmap (world -> sim -> region uv).
        vec2 rUv = vec2(vWorldPos.x / uRegionSize.x, -vWorldPos.z / uRegionSize.y);
        float depth = uDepthRange; // deep default outside the region
        if (rUv.x >= 0.0 && rUv.x <= 1.0 && rUv.y >= 0.0 && rUv.y <= 1.0) {
          depth = (texture2D(uHeightTex, rUv).r * 2.0 - 1.0) * uDepthRange;
        }
        float shoreFade = smoothstep(-0.5, 1.5, depth);
        float shallowF = 1.0 - smoothstep(0.0, 3.0, depth);
        vec3 base = mix(uDeepColor, uShallowColor, shallowF * 0.7);
        float cosT = max(dot(N, V), 0.0);
        float F = 0.02 + 0.98 * pow(1.0 - cosT, 5.0);
        vec3 col = mix(base, uSkyColor, F);
        vec3 H = normalize(V + normalize(uSunDir));
        col += uSunLight * pow(max(dot(N, H), 0.0), 240.0);
        if (!gl_FrontFacing) col *= 0.6; // seen from below: dark body, no sky
        float alpha = clamp(uOpacity * shoreFade + F * 0.35, 0.0, 1.0);
        gl_FragColor = vec4(col, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  })
);
water.rotation.x = -Math.PI / 2;
scene.add(water);

// Smooth distant sky around the sea horizon. The old transparent 32-sided
// cylinder was affected by distance fog, exposing each broad face as a pale
// vertical band that looked like enormous rectangular clouds.
const skyDome = new THREE.Mesh(
  new THREE.SphereGeometry(2400, 64, 32),
  new THREE.MeshBasicMaterial({
    color: 0x87b9e8,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  })
);
skyDome.position.y = -50;
skyDome.frustumCulled = false;
skyDome.renderOrder = -100;
scene.add(skyDome);

// --------------------------------------------------------------------
// Day/night cycle — synced to the sim's own clock (bridge.py forwards
// SimulatorViewerTimeMessage as a 'sun' message; see its handler for why
// that legacy message, not the modern viewer's Extended Environment
// Protocol, is the right source for an OpenSim grid). Everything here is
// event-driven off that message, not animated per frame -- a real day
// cycle moves far too slowly for interpolation to matter, and the sim
// re-sends its own update on whatever cadence its sun module uses.
// Until the first one arrives, the fixed colors/lights set up above are
// left exactly as they were -- there is no "night" default to fall into.
// --------------------------------------------------------------------
let pbrEnv = null;      // see pbrEnvironment; up here because the theme code runs during load
let sunDirThree = null; // three.js space, unit-ish vector toward the sun
let lastSunPhase = null; // radians, straight off the wire; see formatSimClock
const DAY_SKY = new THREE.Color(0x87b9e8), DAY_FOG = new THREE.Color(0x9fc7e8);
const NIGHT_SKY = new THREE.Color(0x060a1a), NIGHT_FOG = new THREE.Color(0x0a1030);
const TWILIGHT_TINT = new THREE.Color(0xff9a56);
const DAY_SUN_COLOR = new THREE.Color(0xfff8e8);
const DAY_HEMI_SKY = new THREE.Color(0xdfefff), DAY_HEMI_GROUND = new THREE.Color(0x4a5a3a);
const NIGHT_HEMI_SKY = new THREE.Color(0x141a30), NIGHT_HEMI_GROUND = new THREE.Color(0x0a0d18);
const _themeColor = new THREE.Color(); // scratch, avoids an allocation per blended color per update

function smoothstep01(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function makeSkyBodyTexture(rgb) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const grd = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, `rgba(${rgb},1)`);
  grd.addColorStop(0.4, `rgba(${rgb},0.9)`);
  grd.addColorStop(1, `rgba(${rgb},0)`);
  ctx.fillStyle = grd;
  ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}
function makeSkyBodySprite(rgb, size) {
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: makeSkyBodyTexture(rgb), transparent: true, depthWrite: false, depthTest: false, fog: false, toneMapped: false,
  }));
  sprite.scale.set(size, size, 1);
  sprite.renderOrder = -90; // in front of skyDome (-100), behind everything else
  sprite.visible = false; // hidden until the first real sun direction arrives
  scene.add(sprite);
  return sprite;
}
const sunSprite = makeSkyBodySprite('255,250,220', 90);
const moonSprite = makeSkyBodySprite('205,215,255', 55);
const SKY_BODY_DISTANCE = 2000; // inside skyDome's 2400 radius

// Repositions the visible sun/moon discs to stay centered around wherever
// the player currently is -- called every frame (animate()), unlike the
// heavier theme/light update below which only runs when new sun data
// arrives. Cheap: two scaled vector adds, no allocations after startup.
function updateSkyBodyPositions() {
  // Second guard on the same hazard applySunUpdate rejects: these sprites are
  // depthTest:false and toneMapped:false, so one placed near the camera is an
  // unmissable white sheet over the whole scene rather than a subtle glitch.
  // Never trust a direction that cannot actually push them out to the sky.
  if (!sunDirThree || sunDirThree.lengthSq() < 1e-6) {
    sunSprite.visible = false;
    moonSprite.visible = false;
    return;
  }
  sunSprite.position.copy(playerPos).addScaledVector(sunDirThree, SKY_BODY_DISTANCE);
  moonSprite.position.copy(playerPos).addScaledVector(sunDirThree, -SKY_BODY_DISTANCE);
  // Strictly opposite hemispheres: the moon is the anti-sun here, so the two
  // can never both be up (and so can never both sit on the horizon line at
  // once, which is where the degenerate case put them).
  sunSprite.visible = sunDirThree.y > -0.05;
  moonSprite.visible = !sunSprite.visible;
}

// The one heavier update: sky/fog color, hemisphere/ambient light color and
// intensity, and the sun/moon DirectionalLights' color, intensity and
// direction. All driven by a single scalar -- the sun's elevation (its
// three.js-space Y component, since sunDirThree is a unit direction) -- so
// day, night and a twilight band around the horizon are one continuous
// blend rather than three hardcoded states.
function updateDayNightTheme() {
  const elevation = sunDirThree.y;
  const dayT = smoothstep01(-0.2, 0.15, elevation);              // 0 night .. 1 day
  const twilight = Math.max(0, 1 - Math.abs(elevation) / 0.25);  // peaks at the horizon

  _themeColor.copy(NIGHT_SKY).lerp(DAY_SKY, dayT).lerp(TWILIGHT_TINT, twilight * 0.35);
  scene.background.copy(_themeColor);
  skyDome.material.color.copy(_themeColor);
  scene.fog.color.copy(NIGHT_FOG).lerp(DAY_FOG, dayT).lerp(TWILIGHT_TINT, twilight * 0.3);

  hemiLight.color.copy(NIGHT_HEMI_SKY).lerp(DAY_HEMI_SKY, dayT);
  hemiLight.groundColor.copy(NIGHT_HEMI_GROUND).lerp(DAY_HEMI_GROUND, dayT);
  hemiLight.intensity = 0.25 + dayT * 0.65;
  ambientLight.intensity = 0.08 + dayT * 0.27;

  sun.position.copy(sunDirThree).multiplyScalar(250);
  sun.intensity = Math.max(0, elevation) * 1.4;
  sun.color.copy(DAY_SUN_COLOR).lerp(TWILIGHT_TINT, twilight * 0.6);

  moon.position.copy(sunDirThree).multiplyScalar(-250);
  moon.intensity = Math.max(0, -elevation) * 0.28;

  // Water follows the same sky/sun: reflection color, glint direction and
  // strength. uSunLight carries intensity (>= 0: no glint at night for free).
  waterUniforms.uSkyColor.value.copy(scene.background);
  waterUniforms.uSunDir.value.copy(sunDirThree).normalize();
  waterUniforms.uSunLight.value.copy(sun.color).multiplyScalar(sun.intensity);

  updateSkyBodyPositions();
  refreshPbrEnvironment();
}

function applySunUpdate(msg) {
  if (!Array.isArray(msg.direction) || msg.direction.length !== 3) return;
  const dir = simToThree(msg.direction);
  // A sim with no sun module still broadcasts SimulatorViewerTimeMessage, it
  // just leaves SunDirection as zeros. Vector3.normalize() maps (0,0,0) to
  // (0,0,0) rather than failing, and a zero direction is catastrophic here:
  // it reads as "sun exactly on the horizon", so both sky bodies pass their
  // visibility test at once, and scaling it by SKY_BODY_DISTANCE puts both
  // sprites at the player's own position -- a 90m sprite ~3m from the
  // camera, drawn depthTest:false in the transparent pass, which is an
  // opaque white sheet over the entire scene that no exposure setting can
  // affect. Reject it and keep whatever the scene had.
  if (dir.lengthSq() < 1e-6) return;
  sunDirThree = dir.normalize();
  if (typeof msg.phase === 'number') lastSunPhase = msg.phase;
  updateDayNightTheme();
  updateHudStats();
}

// SunPhase -> hour-of-day, the same conversion the real viewer's own debug
// log uses (llviewermessage.cpp's process_time_synch): a quarter-turn offset
// puts phase 0 at 6am rather than noon, then wraps to a 0..1 day fraction.
// Returns a fractional hour (e.g. 14.5) or null before the first sun update.
function simHourOfDay() {
  if (lastSunPhase === null) return null;
  const dayFrac = (((lastSunPhase / (2 * Math.PI)) + 0.25) % 1 + 1) % 1;
  return dayFrac * 24;
}

function formatSimClock() {
  const hour = simHourOfDay();
  if (hour === null) return null;
  const totalMinutes = Math.round(hour * 60);
  const hh = Math.floor(totalMinutes / 60) % 24;
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

let worldFloorY = 18; // fallback terrain guess, used only until real terrain patches arrive
let waterHeight = 18; // sea level — comes from the region handshake, independent of terrain
let haveRealWaterHeight = false;
let minTerrainHeight = null; // lowest height seen across all loaded real patches
function repositionGroundWater() {
  water.position.y = waterHeight;
  waterUniforms.uWaterY.value = waterHeight;
  // Sea level moved (region handshake): stored depths are relative to the
  // old level, so repaint the whole heightmap. Guarded by the armed flag --
  // this runs once at module scope before the terrain maps below exist.
  if (waterHeightmapArmed && waterHeight !== waterMapWaterY) refreshWaterHeightmap();
  // Before any real terrain arrives, `ground` acts as the visible flat
  // placeholder island. Once real patches start streaming in it stays in
  // the scene (see applyTerrainPatch) but drops below the lowest real
  // terrain seen so far, so loaded patches always render in front of it --
  // it only becomes visible again through a genuine gap where a patch
  // hasn't streamed in yet, giving a plausible ground plane instead of a
  // hole showing bare sky/water.
  ground.position.y = minTerrainHeight === null ? worldFloorY + 0.8 : minTerrainHeight - 2;
  skyDome.position.y = waterHeight - 60;
}
repositionGroundWater();

// --------------------------------------------------------------------
// Real terrain — decoded from LayerData patches forwarded by the bridge
// (see bridge.py's DCT patch decoder). Each patch covers a size×size
// meter square of the region; patches stream in over time, each building
// its own small mesh so terrain of any region size renders progressively
// without needing to know the full region extent up front. The flat
// placeholder `ground` is never removed -- it drops below the real terrain
// once any arrives (see repositionGroundWater) and stays as a fallback
// floor for any patch that hasn't streamed in yet, instead of leaving a
// hole showing bare sky/water there.
// --------------------------------------------------------------------
let terrainPatchSize = 16;
const terrainPatches = new Map();   // "pi,pj" -> {pi,pj,size,heights}
const terrainMeshes = new Map();    // "ci,cj" -> THREE.Mesh (merged chunk, see TERRAIN_CHUNK)
const terrainGroup = new THREE.Group();
scene.add(terrainGroup);
// From here on the terrain maps exist, so the water heightmap may paint.
waterHeightmapArmed = true;
// FrontSide, not DoubleSide: at only 1 height sample/meter, real multi-
// meter grade changes between adjacent samples put some triangles' actual
// screen-space winding on the far side of 90 degrees from the camera at
// certain viewing angles (mostly near ridgelines) -- normal, correct
// backface behavior for a low-poly curved surface, not a bug, and no
// normal-attribute fix changes it (backface culling is decided by
// triangle winding, not by whatever's in the "normal" buffer -- confirmed
// by testing forced-uniform normals against this exact pattern with no
// effect; see buildTerrainPatchGeometry's normal-computation comment).
// The only real choice is which failure mode to accept: DoubleSide
// renders those triangles anyway, but three.js flips the *effective*
// fragment normal for back-facing triangles, and under this scene's
// HemisphereLight that flip swaps in the dark ground-color term, reading
// as bold dark seams along ridgelines; FrontSide just culls them,
// producing thin gaps that show whatever's behind (usually sky, or the
// flat placeholder ground) instead. A/B tested both directly -- the thin
// FrontSide gaps are markedly less objectionable than DoubleSide's dark
// creases, so that's the tradeoff taken here.
let terrainMaterial = new THREE.MeshStandardMaterial({ map: makeGroundTexture(), roughness: 0.95, metalness: 0.0, side: THREE.FrontSide });
// buildTerrainPatchGeometry's uv attribute already encodes world-scale
// tiling directly (see TILE_WORLD_SIZE there), so the texture's own
// repeat -- meant for the flat placeholder ground's simple 0..1 plane UV
// -- would double-apply here and must be reset to identity.
terrainMaterial.map.repeat.set(1, 1);

// --------------------------------------------------------------------
// Real ground textures (RegionHandshake's 4 TerrainDetail assets, blended
// per-fragment by elevation). Until this arrives -- an older/nonstandard
// sim, or simply before the handshake's terrain block has been read -- every
// patch keeps the flat procedural green placeholder above.
//
// Ported from LLVLComposition::generateHeights() (indra/newview/
// llvlcomposition.cpp): each of the 4 corners (SW/SE/NW/NE) carries its own
// start-height/range, bilinearly interpolated across the region to a local
// value, which turns world height into a continuous 0..3 texture index.
// The corner interpolation is intentionally the engine's actual (odd -- SE
// and NW are transposed from what "bilinear over compass corners" would
// suggest) formula, not the geometrically tidy version: real regions were
// authored against this exact math, not the sensible-looking one.
// Perlin-noised transition boundaries are approximated with one octave of
// cheap hash value noise (see terrainNoise below): a hard height cutoff
// would look worse than the real viewer, and a clean smooth blend bands
// visibly along contour lines -- the wobble breaks those into natural
// patches, which is most of what the engine's own twiddle term buys.
// Implemented via onBeforeCompile so MeshStandardMaterial's own PBR
// lighting/shadow code is untouched -- only #include <map_fragment> (which
// diffuseColor normally samples .map through) is replaced.
const ZERO_TEXTURE_ID = '00000000-0000-0000-0000-000000000000';

function buildTerrainBlendMaterial(terrain) {
  // A region only has to configure some of its 4 detail slots -- leaving the
  // rest at the zero/unset UUID is normal and common (many regions use just
  // one ground texture everywhere). loadTexture() correctly refuses to fetch
  // that UUID and returns null, but null went straight into a sampler2D
  // uniform below: texture2D() on an unbound sampler reads as black, so any
  // unset slot silently painted large stretches of the elevation blend black
  // instead of falling back to a real texture -- read as a "washed out" or
  // near-monochrome ground rather than an obvious hole. The real engine
  // falls back to a default ground texture for an unset slot; the closest
  // equivalent here is the first slot the region actually did configure.
  const primaryId = terrain.textureIds.find((id) => id && id !== ZERO_TEXTURE_ID) || null;
  const [tex0, tex1, tex2, tex3] = terrain.textureIds.map((id) => {
    const useId = (id && id !== ZERO_TEXTURE_ID) ? id : primaryId;
    return useId ? loadTexture(useId, null, 1) : null;
  });
  const mat = new THREE.MeshStandardMaterial({ map: tex0 || makeGroundTexture(), roughness: 0.95, metalness: 0.0, side: THREE.FrontSide });
  const sh = terrain.startHeight, hr = terrain.heightRange; // each [SW, SE, NW, NE]
  mat.onBeforeCompile = (shader) => {
    mat.userData.shader = shader; // handle kept so watchTerrainTextureLoads can patch uniforms after compile
    shader.uniforms.tTerrain0 = { value: tex0 };
    shader.uniforms.tTerrain1 = { value: tex1 };
    shader.uniforms.tTerrain2 = { value: tex2 };
    shader.uniforms.tTerrain3 = { value: tex3 };
    shader.uniforms.uStartHeight = { value: new THREE.Vector4(sh[0], sh[1], sh[2], sh[3]) };
    shader.uniforms.uHeightRange = { value: new THREE.Vector4(hr[0], hr[1], hr[2], hr[3]) };
    shader.uniforms.uRegionSize = { value: new THREE.Vector2(regionSize[0], regionSize[1]) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;\nvarying vec2 vTerrainUv;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWorldPos = transformed;\nvTerrainUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vWorldPos;
varying vec2 vTerrainUv;
uniform sampler2D tTerrain0;
uniform sampler2D tTerrain1;
uniform sampler2D tTerrain2;
uniform sampler2D tTerrain3;
uniform vec4 uStartHeight; // SW, SE, NW, NE
uniform vec4 uHeightRange; // SW, SE, NW, NE
uniform vec2 uRegionSize;
float terrainBilinear(vec4 c, float x, float y) {
  // c = (SW, SE, NW, NE); matches the engine's actual corner pairing.
  return (1.0 - x) * (1.0 - y) * c.x + x * (1.0 - y) * c.z
       + (1.0 - x) * y * c.y + x * y * c.w;
}
float terrainHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
float terrainNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(terrainHash(i), terrainHash(i + vec2(1.0, 0.0)), u.x),
             mix(terrainHash(i + vec2(0.0, 1.0)), terrainHash(i + vec2(1.0, 1.0)), u.x), u.y);
}`)
      .replace('#include <map_fragment>', `{
  vec2 rUv = clamp(vec2(vWorldPos.x / uRegionSize.x, -vWorldPos.z / uRegionSize.y), 0.0, 1.0);
  float startH = terrainBilinear(uStartHeight, rUv.x, rUv.y);
  float heightRange = terrainBilinear(uHeightRange, rUv.x, rUv.y);
  // The engine adds a Perlin twiddle to the height before scaling
  // (generateHeights); one noise octave here wobbles the 0..3 index by
  // +/-0.35 instead, which breaks contour banding into patches without
  // moving transitions tens of metres off the authored heights.
  float twiddle = (terrainNoise(vWorldPos.xz * 0.08) - 0.5) * 0.7;
  float scaled = clamp((vWorldPos.y - startH) * 4.0 / max(heightRange, 0.001) + twiddle, 0.0, 3.0);
  vec4 g0 = texture2D(tTerrain0, vTerrainUv);
  vec4 g1 = texture2D(tTerrain1, vTerrainUv);
  vec4 g2 = texture2D(tTerrain2, vTerrainUv);
  vec4 g3 = texture2D(tTerrain3, vTerrainUv);
  // Macro layer: the same four details sampled ~7x larger (168m) with an
  // offset decorrelating it from the base grid, mixed in by broad
  // world-continuous noise patches. Both samplings tile seamlessly (the
  // bundled PNGs wrap exactly, and every term here is a function of world
  // position), so there are no tile borders anywhere -- just large random
  // patches over the fine grain, which is what kills the squares-grid read.
  vec2 mUv = vTerrainUv * (24.0 / 168.0) + vec2(0.37, 0.73);
  vec4 h0 = texture2D(tTerrain0, mUv);
  vec4 h1 = texture2D(tTerrain1, mUv);
  vec4 h2 = texture2D(tTerrain2, mUv);
  vec4 h3 = texture2D(tTerrain3, mUv);
  float patchMask = terrainNoise(vWorldPos.xz * 0.012);
  float w0 = clamp(1.0 - scaled, 0.0, 1.0);
  float w1 = clamp(1.0 - abs(scaled - 1.0), 0.0, 1.0);
  float w2 = clamp(1.0 - abs(scaled - 2.0), 0.0, 1.0);
  float w3 = clamp(scaled - 2.0, 0.0, 1.0);
  float wsum = max(w0 + w1 + w2 + w3, 0.0001);
  vec3 detail = (g0.rgb * w0 + g1.rgb * w1 + g2.rgb * w2 + g3.rgb * w3) / wsum;
  vec3 macro = (h0.rgb * w0 + h1.rgb * w1 + h2.rgb * w2 + h3.rgb * w3) / wsum;
  diffuseColor.rgb *= mix(detail, macro, 0.35 + 0.3 * patchMask);
}`);
  };
  // Declare the blend slots to the texture budget: three of the four live
  // only in shader uniforms, and evicting them turns the ground black (see
  // collectMaterialTexIds).
  mat.userData.extraTextures = [tex0, tex1, tex2, tex3];
  watchTerrainTextureLoads(mat, [tex0, tex1, tex2, tex3]);
  return mat;
}

// A texture that fails to fetch (network 404/400/504 -- see
// fetchTextureNetwork's `permanent` handling) never gets image data, and
// texture2D() on an never-uploaded sampler reads back as WebGL's opaque
// white, not black. diffuseColor.rgb *= that sample leaves the surface at
// its default white, so a failed slot doesn't just show a black hole (as a
// null uniform would) -- it makes wherever that slot's blend weight is
// nonzero flat white, easily read as "the whole terrain is white" if every
// slot fails together (the common case used to be unset slots resolving to
// Linden Lab's library UUIDs, which most OpenSim grids don't carry -- those
// now resolve to the bridge's bundled local PNGs instead, so all-fail today
// means a region with custom ground textures whose assets genuinely 404).
// Polls rather than hooking loadTexture's onReady because
// that callback only ever fires on success (see finishTextureDecode) --
// there is no existing failure notification to hook into.
function watchTerrainTextureLoads(mat, textures, attemptsLeft = 12) {
  const shader = mat.userData.shader;
  if (!shader) { setTimeout(() => watchTerrainTextureLoads(mat, textures, attemptsLeft), 250); return; }
  const standIn = mat.userData.standIn;
  let goodTex = null;
  let anyPending = false;
  for (const t of textures) {
    if (t && t.userData.ready) goodTex = goodTex || t;
    else if (t && !t.userData.failed) anyPending = true;
  }
  if (!standIn && anyPending && attemptsLeft > 0) {
    setTimeout(() => watchTerrainTextureLoads(mat, textures, attemptsLeft - 1), 250);
    return;
  }
  // Replaced by another region's ground while we were waiting: stop.
  if (terrainMaterial !== (standIn || mat)) return;
  if (!goodTex || anyPending) {
    // A slot is still loading (or every slot failed): use the plain
    // procedural ground instead of letting the blend paint flat white.
    if (!standIn) {
      const fallback = new THREE.MeshStandardMaterial({ map: makeGroundTexture(), roughness: 0.95, metalness: 0.0, side: THREE.FrontSide });
      // Keeps the texture budget from evicting the slots we are waiting for.
      fallback.userData.extraTextures = textures;
      mat.userData.standIn = fallback;
      terrainMaterial = fallback;
      for (const m of terrainMeshes.values()) { if (m.material === mat) m.material = fallback; }
    }
    // Slow is not failed: on a first visit the grid textures can take well over
    // 3s. Keep waiting, and re-request any the loader dropped meanwhile.
    if (anyPending) {
      for (const t of textures) {
        if (t && !t.userData.ready && !t.userData.failed) loadTexture(t.userData.texId, null, 1);
      }
      setTimeout(() => watchTerrainTextureLoads(mat, textures, 0), 1000);
    }
    return;
  }
  if (standIn) {
    mat.userData.standIn = null;
    terrainMaterial = mat;
    for (const m of terrainMeshes.values()) { if (m.material === standIn) m.material = mat; }
    standIn.map.dispose();
    standIn.dispose();
  }
  // At least one slot loaded: repoint any failed slot's sampler at it so a
  // missing texture borrows a real one's color instead of contributing white.
  for (let i = 0; i < textures.length; i++) {
    const t = textures[i];
    if (!t || t.userData.failed) shader.uniforms[`tTerrain${i}`].value = goodTex;
  }
}

function applyRealTerrainTextures(terrain) {
  if (!terrain || !Array.isArray(terrain.textureIds) || terrain.textureIds.length !== 4) return;
  const mat = buildTerrainBlendMaterial(terrain);
  terrainMaterial = mat;
  for (const mesh of terrainMeshes.values()) mesh.material = mat;
}

function getGridHeight(gx, gy, fallbackPatch) {
  const pi = Math.floor(gx / terrainPatchSize);
  const pj = Math.floor(gy / terrainPatchSize);
  const patch = terrainPatches.get(`${pi},${pj}`);
  if (patch) {
    const ix = Math.max(0, Math.min(patch.size - 1, gx - pi * terrainPatchSize));
    const iy = Math.max(0, Math.min(patch.size - 1, gy - pj * terrainPatchSize));
    return patch.heights[iy * patch.size + ix];
  }
  if (fallbackPatch) {
    const fpi = fallbackPatch.pi, fpj = fallbackPatch.pj;
    const localX = Math.max(0, Math.min(fallbackPatch.size - 1, gx - fpi * terrainPatchSize));
    const localY = Math.max(0, Math.min(fallbackPatch.size - 1, gy - fpj * terrainPatchSize));
    return fallbackPatch.heights[localY * fallbackPatch.size + localX];
  }
  return worldFloorY;
}

function buildTerrainPatchGeometry(pi, pj, size, heights) {
  // Second Life / OpenSim terrain patches provide `size × size` samples (typically 16×16,
  // 1m sample spacing covering local grid offsets 0..15m). A patch's full extent is
  // `size` meters wide (0..16m), which requires `(size + 1) × (size + 1)` vertices (17×17)
  // so that the East and North boundaries at offset `size` (16m) share the exact sample
  // heights of adjacent patches.
  const verts = size + 1;
  const thisPatch = { pi, pj, size, heights };
  const positions = new Float32Array(verts * verts * 3);
  const uvs = new Float32Array(verts * verts * 2);
  const norms = new Float32Array(verts * verts * 3);

  // TILE_WORLD_SIZE is the world size of one detail tile. The viewer uses
  // RenderTerrainScale (12m, lldrawpoolterrain.cpp), but a single 12m grid
  // repeated over a whole region reads as a mesh of squares -- the eye locks
  // onto the repetition faster than onto any single texel. 24m halves the
  // repeat count each way, and the macro layer in the blend shader below
  // breaks the remaining periodicity with ~170m non-repeating patches, so
  // no two nearby tiles ever look alike.
  const TILE_WORLD_SIZE = 24;

  for (let iy = 0; iy < verts; iy++) {
    for (let ix = 0; ix < verts; ix++) {
      const gx = pi * size + ix;
      const gy = pj * size + iy;
      const simX = gx;
      const simY = gy;
      const h = getGridHeight(gx, gy, thisPatch);
      const n = iy * verts + ix;

      positions[n * 3 + 0] = simX;
      positions[n * 3 + 1] = h;
      positions[n * 3 + 2] = -simY;

      uvs[n * 2 + 0] = simX / TILE_WORLD_SIZE;
      uvs[n * 2 + 1] = simY / TILE_WORLD_SIZE;

      // Analytic central difference gradient from continuous heightfield samples.
      // In Three.js world coordinates (Y up, +Z is decreasing simY):
      const hL = getGridHeight(gx - 1, gy, thisPatch);
      const hR = getGridHeight(gx + 1, gy, thisPatch);
      const hD = getGridHeight(gx, gy - 1, thisPatch); // decreasing simY -> +Z world
      const hU = getGridHeight(gx, gy + 1, thisPatch); // increasing simY -> -Z world
      const dhdx = (hR - hL) * 0.5;
      const dhdz = (hD - hU) * 0.5;
      const len = Math.hypot(dhdx, 1, dhdz) || 1;

      norms[n * 3 + 0] = -dhdx / len;
      norms[n * 3 + 1] = 1.0 / len;
      norms[n * 3 + 2] = -dhdz / len;
    }
  }

  const indices = [];
  for (let iy = 0; iy < size; iy++) {
    for (let ix = 0; ix < size; ix++) {
      const a = iy * verts + ix;
      const b = iy * verts + ix + 1;
      const c = (iy + 1) * verts + ix;
      const d = (iy + 1) * verts + ix + 1;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setAttribute('normal', new THREE.BufferAttribute(norms, 3));
  geo.setIndex(indices);
  return geo;
}

// Patches are drawn merged into TERRAIN_CHUNK x TERRAIN_CHUNK chunks (128m at
// the usual 16m patch), one mesh and one draw call each. One mesh per patch
// was 4096 meshes on a 1024m var-region, ~2900 draw calls after frustum
// culling -- more than every prim in view put together. terrainMeshes is
// keyed by chunk ("ci,cj"). A chunk is rebuilt from whatever patches it has
// whenever one of them, or a neighbour along its border, changes; rebuilds
// are coalesced and run from the per-frame deferred queue.
const TERRAIN_CHUNK = 8;
const dirtyTerrainChunks = new Set();

function markTerrainChunkDirty(ci, cj) {
  const key = `${ci},${cj}`;
  if (dirtyTerrainChunks.has(key)) return;
  dirtyTerrainChunks.add(key);
  deferFrameWork(() => { dirtyTerrainChunks.delete(key); rebuildTerrainChunk(ci, cj); });
}

function rebuildTerrainChunk(ci, cj) {
  const parts = [];
  let verts = 0, idx = 0;
  for (let dj = 0; dj < TERRAIN_CHUNK; dj++) {
    for (let di = 0; di < TERRAIN_CHUNK; di++) {
      const patch = terrainPatches.get(`${ci * TERRAIN_CHUNK + di},${cj * TERRAIN_CHUNK + dj}`);
      if (!patch) continue;
      const g = buildTerrainPatchGeometry(patch.pi, patch.pj, patch.size, patch.heights);
      parts.push(g);
      verts += g.attributes.position.count;
      idx += g.index.count;
    }
  }
  if (!parts.length) return;
  const pos = new Float32Array(verts * 3), uv = new Float32Array(verts * 2), nrm = new Float32Array(verts * 3);
  const index = new Uint32Array(idx);
  let vo = 0, io = 0;
  for (const g of parts) {
    pos.set(g.attributes.position.array, vo * 3);
    uv.set(g.attributes.uv.array, vo * 2);
    nrm.set(g.attributes.normal.array, vo * 3);
    const src = g.index.array;
    for (let i = 0; i < src.length; i++) index[io + i] = src[i] + vo;
    vo += g.attributes.position.count;
    io += src.length;
    g.dispose();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  const key = `${ci},${cj}`;
  let mesh = terrainMeshes.get(key);
  if (mesh) {
    mesh.geometry.dispose();
    mesh.geometry = geo;
  } else {
    mesh = new THREE.Mesh(geo, terrainMaterial);
    mesh.receiveShadow = true;
    terrainMeshes.set(key, mesh);
    terrainGroup.add(mesh);
  }
}

function applyTerrainPatch(msg) {
  const key = `${msg.pi},${msg.pj}`;
  terrainPatchSize = msg.size;
  terrainPatches.set(key, { pi: msg.pi, pj: msg.pj, size: msg.size, heights: msg.heights });
  regroundLindenGrassSoon();
  // Repaint this patch's texels in the water depth map (coalesces to one GPU
  // upload per frame via needsUpdate). The full repaint on sea-level change
  // lives in repositionGroundWater below.
  if (waterHeightmapArmed) {
    for (let iy = 0; iy < msg.size; iy++) {
      for (let ix = 0; ix < msg.size; ix++) {
        paintWaterDepthTex(msg.pi * msg.size + ix, msg.pj * msg.size + iy,
          msg.heights[iy * msg.size + ix]);
      }
    }
    waterDepthTex.needsUpdate = true;
  }

  const patchMinY = Math.min(...msg.heights);
  minTerrainHeight = minTerrainHeight === null ? patchMinY : Math.min(minTerrainHeight, patchMinY);
  repositionGroundWater();

  // Rebuild this patch's chunk, plus any chunk holding one of its neighbours
  // (their shared edge may have been extrapolated before this patch came).
  // Coalesced: a burst of 64 patches into one chunk rebuilds it once.
  const npi = msg.pi, npj = msg.pj;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if ((dx || dy) && !terrainPatches.has(`${npi + dx},${npj + dy}`)) continue;
      markTerrainChunkDirty(Math.floor((npi + dx) / TERRAIN_CHUNK), Math.floor((npj + dy) / TERRAIN_CHUNK));
    }
  }
}

// simX/simY are region-local sim coordinates (see simToThree). Bilinear interpolation
// across the continuous heightfield grid with fallback to worldFloorY.
function terrainHeightAt(simX, simY) {
  if (terrainPatches.size === 0) return worldFloorY;
  const gx0 = Math.floor(simX);
  const gy0 = Math.floor(simY);
  const tx = simX - gx0;
  const ty = simY - gy0;
  const h00 = getGridHeight(gx0, gy0, null);
  const h10 = getGridHeight(gx0 + 1, gy0, null);
  const h01 = getGridHeight(gx0, gy0 + 1, null);
  const h11 = getGridHeight(gx0 + 1, gy0 + 1, null);
  const h0 = h00 + (h10 - h00) * tx;
  const h1 = h01 + (h11 - h01) * tx;
  return h0 + (h1 - h0) * ty;
}


const playerPos = new THREE.Vector3(0, 20, 0);
// Region extent in metres, sim frame: [sizeX, sizeY]. Arrives in login_ok
// (default 256); the sim clamps avatars at these borders and the prediction
// must respect the same walls, or it walks off into the void while the
// server stays clamped behind -- the only correction then is the snap
// (SERVER_SNAP_DISTANCE).
let regionSize = [256, 256];
// Last position the sim reported for our own avatar. The sim is authoritative
// about what the avatar is standing on -- it knows about surfaces this client
// has no collision volume for -- so animate() uses this as a floor rather than
// letting local gravity pull us through them.
const serverPlayerPos = new THREE.Vector3();
let haveServerPos = false;
// Last terse server position, for the standing-still deadband below.
const lastTerseServerPos = new THREE.Vector3();
let haveLastTerse = false;
// True while the sim has us parented to a seat prim (see the isSelf branch
// of upsertObject): prediction and gravity stay off, the sim owns us.
let selfSitting = false;
// Seat-relative quaternions arrive like seat-relative positions (see the
// isSelf branch): compose them with the seat's world orientation. Temps +
// the last resolved sit orientation, which the frame loop renders while
// seated instead of the stale walk yaw (that stomp is the 90°-off sit).
const _seatWorldQ = new THREE.Quaternion();
const _sitRelQ = new THREE.Quaternion();
const _seatWorldP = new THREE.Vector3();

// A seated avatar's pos/rot arrive relative to its seat prim. Resolve them
// through the seat's world position and rotation only: an instanced seat is a
// unit-box proxy whose real size lives in mesh.scale, so localToWorld would
// stretch the sit offset by the prim's size. Writes into outPos / outQuat
// (outQuat skipped when null or no rot); outPos holds the raw sim pos in
// three.js axes on entry.
function resolveSeatRelative(seat, simRot, outPos, outQuat) {
  seat.updateWorldMatrix(true, false);
  seat.getWorldQuaternion(_seatWorldQ);
  seat.getWorldPosition(_seatWorldP);
  outPos.applyQuaternion(_seatWorldQ).add(_seatWorldP);
  if (outQuat && simRot) {
    _sitRelQ.set(simRot[0], simRot[2], -simRot[1], simRot[3]);
    outQuat.copy(_seatWorldQ).multiply(_sitRelQ);
    return true;
  }
  return false;
}
const selfSitQuat = new THREE.Quaternion();
// A sim avatar faces its local +X; our avatar mesh faces its local -Z (the
// body is turned 90 deg inside makeAvatarMesh to match the camera's yaw=0).
// The bridge already sends our yaw as sim yaw = yaw + 90 deg (send_agent_update);
// this is the same 90 deg the other way, for rotations coming FROM the sim.
// Without it every other avatar faced 90 deg left of where the sim has it.
const AVATAR_FACING_FIX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 2);
let haveSelfSitQuat = false;
// Only a gross desync (teleport, region cross) justifies yanking the camera.
// Anything smaller is absorbed by the floor rule below: hard-snapping on every
// update fought the gravity integration and produced a ~4Hz vertical sawtooth
// (fall toward our own lower idea of the ground, cross the threshold, get
// snapped back up, repeat -- at GRAVITY=20 a 0.5m fall takes only 0.22s).
// Lowered from 5m: near solid geometry the local collision slide and the
// sim's own physics can disagree well before 5m, e.g. a prim that only just
// gained real collision (a sculpt whose map used to 404), so the corrected
// pull-back was arriving too late to feel connected to the sim's truth.
const SERVER_SNAP_DISTANCE = 2;
// Drift above this is a teleport/region-cross no wall can explain: always
// snap, even mid-collision. Between the two, a recent collision block vetoes
// the snap (see the animate loop's lastCollisionBlockT write).
const SERVER_SNAP_TELEPORT_DISTANCE = 10;
// Timestamp of the last frame whose requested move died in the wall slide
// ( Nan default = never). Written by the animate loop, read here: the two run
// on different cadences (frame vs 10Hz terse ticks), so a timestamp, not a
// boolean, carries the state across.
let lastCollisionBlockT = 0;
// What stopped us and which way we were pushing (xz unit vector), for the
// walk-through check in maybeSnapToServer.
let lastBlockLid = null, lastBlockDirX = 0, lastBlockDirZ = 0;
// Enforces SERVER_SNAP_DISTANCE against whichever self-position message just
// arrived. Terse 'self_pos' updates (~10Hz, the common case while walking)
// used to only ever borrow the server's Y and left horizontal drift
// uncorrected forever -- only the much rarer full self ObjectUpdate ran this
// check, so in practice a client that desynced once (a bad start position, a
// region crossing) stayed desynced for the rest of the session with no way
// back short of a reload. Both paths call this now.
// Walking/running direction this frame (xz unit vector) and its speed; 0 when
// standing. Written by the animate loop.
let moveDirX = 0, moveDirZ = 0, moveSpeedNow = 0, lastMoveT = 0, lastFlyVertT = 0, flyVertSpeedNow = 0;
const serverStall = createServerStall();
let serverPosSeq = 0;   // one per self_pos report, for serverStall
// Objects the sim does not collide with (physics shape "None") must not stop us
// here either. Asked once per object, only for one that has just blocked us.
const physicsShapeAsked = new Map();   // fullId -> localId
function askPhysicsShape(lid) {
  const fullId = lid != null && objectState.get(lid)?.fullId;
  if (!fullId || physicsShapeAsked.has(fullId)) return;
  physicsShapeAsked.set(fullId, lid);
  send({ type: 'physics_shape', fullId });
}
// Every backwards jump of our own avatar, whatever corrected it, goes to the
// bridge log with what was in the way, so pushbacks can be traced to objects.
const pushbackLast = new THREE.Vector3();
let pushbackLogT = 0;
function logPushback(now) {
  const dx = playerPos.x - pushbackLast.x, dz = playerPos.z - pushbackLast.z;
  pushbackLast.copy(playerPos);
  const back = -(dx * moveDirX + dz * moveDirZ);
  if (!(moveSpeedNow > 0) || back < 0.15 || back > SERVER_SNAP_TELEPORT_DISTANCE || now - pushbackLogT < 500) return;
  pushbackLogT = now;
  const st = now - lastCollisionBlockT < 3000 ? objectState.get(lastBlockLid) : null;
  send({ type: 'diag', text: JSON.stringify({ pushback: {
    at: [+playerPos.x.toFixed(1), +(-playerPos.z).toFixed(1), +playerPos.y.toFixed(1)],
    back: +back.toFixed(2), drift: +playerPos.distanceTo(serverPlayerPos).toFixed(2),
    blocker: st ? (st.name || st.fullId) : null, frameMs: Math.round(now - pushbackFrameT) } }) });
}
let pushbackFrameT = 0;

function maybeSnapToServer(serverPos) {
  const dist = playerPos.distanceTo(serverPos);
  if (dist <= SERVER_SNAP_DISTANCE) return false;
  // While moving, the sim's position arrives ~0.5-1s old, so it trails the
  // local prediction along the direction of travel by speed x latency (2-4m
  // at walk/run). Pulling us back to it on every tick was the drag felt as
  // input lag. Tolerate that along-track lag; sideways drift still snaps.
  // ...and for a moment after stopping, while the sim's copy catches up.
  // Climbing or descending lags the same way, but moveSpeedNow only measures
  // the horizontal part, so a pure vertical flight rubber-banded at 10Hz.
  const vTol = SERVER_SNAP_DISTANCE + (performance.now() - lastFlyVertT < 1200 ? flyVertSpeedNow * 2.2 : 0);
  if (flying && vTol > SERVER_SNAP_DISTANCE && Math.hypot(serverPos.x - playerPos.x, serverPos.z - playerPos.z) <= SERVER_SNAP_DISTANCE &&
      Math.abs(serverPos.y - playerPos.y) <= vTol) return false;
  if (moveSpeedNow > 0 && performance.now() - lastMoveT < 1200) {
    const dx = serverPos.x - playerPos.x, dz = serverPos.z - playerPos.z;
    const along = dx * moveDirX + dz * moveDirZ;          // < 0: sim behind us
    const lateral = Math.abs(dx * moveDirZ - dz * moveDirX);
    // 1.2 s of lag was enough on CraftSim; a busy stock sim (SynthSim, 3000+
    // objects in view) delivers our own position ~1.5-2 s late, and every tick
    // past the window was a pull-back felt as a stutter.
    // On a slope the lagging copy is also lower or higher than us, by up to the lag
    // itself on a 45-degree climb: a fixed 2m vertical limit snapped every uphill walk.
    if (along < 0 && -along <= moveSpeedNow * 2.2 + 1 && lateral <= SERVER_SNAP_DISTANCE &&
        Math.abs(serverPos.y - playerPos.y) <= vTol - along) return false;
  }
  // Pushing into a wall: local collision stopped us but the sim kept its own
  // differently-slid copy -- snapping would yank the avatar back through the
  // approach every few ticks. Stay stopped instead; only a teleport-scale
  // disagreement (no wall explains 10m) overrides a fresh block.
  if (dist <= SERVER_SNAP_TELEPORT_DISTANCE && performance.now() - lastCollisionBlockT < 500) {
    // ...unless the sim carried us on through the very thing that stopped us
    // (it is ahead of us in the direction we were pushing): then the local
    // triangles are not that object's physics shape -- willow fronds,
    // alpha-cut leaves -- and refusing the snap froze the avatar for a second
    // or two while the sim walked on. Believe the sim and stop treating that
    // object as solid.
    const ahead = (serverPos.x - playerPos.x) * lastBlockDirX + (serverPos.z - playerPos.z) * lastBlockDirZ;
    if (lastBlockLid == null || ahead < 1.0) return false;
    markNonSolid(lastBlockLid);
    const st = objectState.get(lastBlockLid);
    send({ type: 'diag', text: JSON.stringify({ walkThrough: { lid: lastBlockLid, name: (st && st.name) || null, ahead: +ahead.toFixed(1) } }) });
    lastBlockLid = null;
    lastCollisionBlockT = 0;
  }
  send({ type: 'diag', text: JSON.stringify({
    serverSnap: { from: playerPos.toArray().map(n => +n.toFixed(1)),
                  to: serverPos.toArray().map(n => +n.toFixed(1)),
                  dist: +dist.toFixed(1) },
  }) });
  // Moderate disagreement (a few metres while walking: latency, a sim-side
  // obstacle the local collision does not have): pull halfway towards the sim
  // each tick instead of jumping, so it converges in a few ticks without the
  // jarring yank. Teleport-scale gaps still snap outright.
  if (dist < SERVER_SNAP_TELEPORT_DISTANCE) {
    // The sim ahead of us along our walk means we fell behind (slow frames
    // lose time): catch up gently instead of lurching 3-4 m forward per tick.
    let k = 0.5;
    if (moveSpeedNow > 0 && performance.now() - lastMoveT < 1200) {
      const ax = serverPos.x - playerPos.x, az = serverPos.z - playerPos.z;
      const ahead = ax * moveDirX + az * moveDirZ;
      if (ahead > 0 && Math.abs(ax * moveDirZ - az * moveDirX) <= SERVER_SNAP_DISTANCE) k = 0.2;
    }
    playerPos.x += (serverPos.x - playerPos.x) * k;
    playerPos.z += (serverPos.z - playerPos.z) * k;
    playerPos.y += (serverPos.y - playerPos.y) * 0.5;
  } else {
    playerPos.copy(serverPos);
  }
  verticalVel = 0;
  return true;
}
// How far we may drift horizontally from the sim's idea of us before its
// height stops being evidence about the ground under our feet -- otherwise
// running off a ledge would hover on the stale height until the sim caught up.
const SERVER_FLOOR_MAX_DRIFT = 2;
// ...and how far it may lift us. A small disagreement means a floor this client
// does not model, which is the case worth correcting. A large one means the
// sim's copy of the avatar is somewhere else entirely -- lagging behind a
// deliberate descent, mid-teleport -- and treating that as ground would pin us
// in mid-air, which is what made holding PgDn stop responding.
const SERVER_FLOOR_MAX_LIFT = 1000;
// Stands in for a collision result when collision is off or has faulted: the
// move is passed through untouched, with no floor or ceiling opinion. Reused
// rather than allocated per frame; `move` is filled in at the call site.
const UNCOLLIDED = { move: null, floorY: null, hitCeiling: false };
let collisionDisabled = false;

// --------------------------------------------------------------------
// Texture handling — per-face + baked avatars
// --------------------------------------------------------------------
const textureCache = new Map(); // textureId -> THREE.Texture (may still be loading)

// bridge.py answers /texture/<id> with 503 whenever the GetTexture CAPS
// negotiation (which races the AvatarAppearance/ObjectUpdate messages that
// trigger these fetches) hasn't finished yet -- a "not ready", not a real
// failure (see bridge.py's own "no CAPS yet -> 503" comment). THREE.TextureLoader
// has no retry, so that transient 503 used to permanently wedge the texture
// (and, since materials had already been given the broken/imageless texture
// as their .map, every load failure showed as a solid black mesh -- an
// unset map falls back to the material's base color instead). This loader
// retries with backoff and only hands the texture to a consumer once an
// image has actually decoded.
// Priority: 0 = self avatar, 1 = other avatars, 2+ = objects (by distance,
// see textureDistancePriority). Login drops ~100 ObjectUpdates in one burst,
// each firing its own texture request -- with no ordering, avatars (and
// anything nearby) queued behind a wall of far-away prim textures and could
// stay visibly untextured/naked for many seconds. Only MAX_CONCURRENT
// requests are ever in flight; everything else waits in a priority queue
// so avatar bakes and close-up prims always win the race.
const MAX_CONCURRENT_TEXTURE_FETCHES = 6;
// Pending-queue backstop: login bursts can queue thousands of far textures;
// beyond this the farthest waiting entries are dropped (they re-request if
// approached). Prevents unbounded queue growth + sort cost on huge regions.
const MAX_QUEUED_TEXTURE_FETCHES = 1500;
let activeTextureFetches = 0;
const textureFetchQueue = []; // {textureId, tex, attempt, priority}
// O(1) lookup for the priority-bump path below, instead of scanning the
// whole queue to find the entry for a texture that's already waiting.
const textureQueueIndex = new Map(); // tex -> queue entry
// Download pause (the toolbar ⏸ button): halts texture/mesh pressure without
// losing anything. In-flight texture fetches are aborted and parked back at
// the FRONT of the queue (same texture object, waiters intact), new fetches
// stop, and mesh-asset requests are remembered for retry on resume. Nothing
// is marked failed, so resume continues exactly where it stopped.
let downloadsPaused = false;
const activeTextureControllers = new Set(); // AbortControllers of in-flight texture fetches
const activeTextureTex = new Map(); // AbortController -> THREE.Texture (victim lookup for avatar preempt)
const TEXTURE_FETCH_TIMEOUT_MS = 30000; // a stalled response must never hold one of the 6 slots forever
const pausedMeshRetries = []; // {mesh, meshId, scale, textureIds} skipped while paused
function paintDownloadsButton(paused) {
  const btn = document.getElementById('dl-pause-btn');
  if (btn) {
    btn.textContent = paused ? '▶ Downloads' : '⏸ Downloads';
    // Instant health signal on the button itself: green = flowing, amber = held.
    btn.style.color = paused ? '#ffb020' : '#3ddc84';
    btn.style.borderColor = paused ? 'rgba(255,176,32,0.5)' : 'rgba(61,220,132,0.5)';
  }
  // Dedicated resume button: visible only while held, so recovery is one
  // obvious tap instead of re-reading a toggled label.
  const resume = document.getElementById('dl-resume-btn');
  if (resume) {
    resume.style.display = paused ? '' : 'none';
    if (paused) {
      resume.style.color = '#3ddc84';
      resume.style.borderColor = 'rgba(61,220,132,0.5)';
    }
  }
}

function setDownloadsPaused(v) {
  downloadsPaused = v;
  // Paint first, synchronously, so the click reads instantly even if the
  // abort/retry work below takes a moment.
  paintDownloadsButton(v);
  if (v) {
    // Abort in-flight texture fetches; each catch below re-queues its entry.
    for (const ctl of activeTextureControllers) { try { ctl.abort(); } catch {} }
  } else {
    pumpTextureFetchQueue();
    // Re-run meshes skipped while paused (aliveness-checked; distance rule
    // re-applied, so far ones simply go back to deferred placeholders).
    // Dedupe: refreshRiggedMesh can queue the same mesh more than once.
    const seen = new Set();
    const retry = pausedMeshRetries.splice(0);
    for (const r of retry) {
      if (!r.mesh || seen.has(r.mesh) || objectMeshes.get(r.mesh.userData._localId) !== r.mesh) continue;
      seen.add(r.mesh);
      applyMeshAssetToMesh(r.mesh, r.meshId, r.scale, r.textureIds, r.mesh.position, true);
    }
  }
  updateHudStats();
}
// Session-cumulative download accounting for the HUD's x/y (y = total seen).
let texIssued = 0, texSettled = 0, texBytes = 0, texIdbHits = 0;
// Requests served straight from a completed cache entry (no fetch at all).
let texCacheHits = 0;
// Byte-aware live-cache budgets (observable limits behind query params, e.g.
// ?texBudgetMiB=256&geoBudgetMiB=128). Counters are recorded in the HUD and
// diagnostics BEFORE tuning defaults; eviction only frees unused resources.
function queryBudgetMiB(name, def) {
  try {
    const v = parseFloat(new URLSearchParams(location.search).get(name));
    if (Number.isFinite(v) && v > 0) return v;
  } catch {}
  return def;
}
const TEX_BUDGET_BYTES = queryBudgetMiB('texBudgetMiB', 256) * 1048576;
const GEO_BUDGET_BYTES = queryBudgetMiB('geoBudgetMiB', 128) * 1048576;
// Live anisotropy target, driven by updateShedLevel (4x healthy, 1x shed).
// New textures are born at the target; existing ones migrate via the
// deferred queue so the transition never hitches.
let appliedAnisotropy = 4;
const cacheStats = { texBytes: 0, texHit: 0, texMiss: 0, texEvict: 0, texFailedEvict: 0,
                     geoBytes: 0, geoEvict: 0, geoFailedEvict: 0 };
function textureEstBytes(tex, edge) {
  try {
    const img = tex ? tex.image : null;
    const w = (img && img.width) || (edge || (tex && tex.userData && tex.userData.edge)) || 0;
    const h = (img && img.height) || (edge || (tex && tex.userData && tex.userData.edge)) || 0;
    if (w > 0 && h > 0) return Math.ceil(w * h * 4 * 1.33); // RGBA + mipmap estimate
  } catch {}
  return 0;
}
function geometryEstBytes(geo) {
  try {
    if (!geo || !geo.attributes) return 0;
    let n = 0;
    for (const k of Object.keys(geo.attributes)) {
      const a = geo.attributes[k];
      if (a && a.array) n += a.array.byteLength || a.array.length * 4;
    }
    if (geo.index && geo.index.array) n += geo.index.array.byteLength || 0;
    return n;
  } catch { return 0; }
}
// Persistent blob cache (IndexedDB, memory fallback): reloads become disk
// hits instead of hundreds of refetches + JPEG2000 decodes.
const textureBlobStore = createTextureBlobStore();
function textureWireFormat() {
  try {
    return detectWebPSupport() ? 'webp' : 'auto';
  } catch {
    return 'auto';
  }
}

// Object detail (LOD) factor: this viewer's RenderVolumeLODFactor. Every
// distance at which detail drops -- mesh high/low LOD, sculpt and prim
// tessellation, texture resolution, the small-object hide -- is multiplied
// by it (and, for geometry, by the object's size, as in the desktop viewer,
// so a building keeps its detail much farther out than a cup). HUD "Detail"
// select; ?lod=<n> overrides for one visit.
const LOD_FACTOR_KEY = 'craftstorm_lod_factor';
const LOD_FACTOR_CHOICES = [0.5, 1, 1.5, 2, 3, 4];
let lodFactor = (() => {
  const q = parseFloat(new URLSearchParams(location.search).get('lod'));
  if (Number.isFinite(q) && q > 0) return Math.min(8, q);
  try {
    const v = parseFloat(localStorage.getItem(LOD_FACTOR_KEY));
    if (Number.isFinite(v) && v > 0) return v;
  } catch {}
  return 2;
})();
// Size term: radius 2m (a chair) is the reference; bigger objects push their
// switch distances out proportionally, never in.
function lodSizeScale(radius) {
  return Math.max(1, (radius || 0) / 2);
}

// Wired once the HUD exists (module scripts run after the DOM is parsed).
{
  const sel = document.getElementById('lod-select');
  if (sel) {
    if (!LOD_FACTOR_CHOICES.includes(lodFactor)) {
      const o = document.createElement('option');
      o.value = String(lodFactor); o.textContent = `Custom (${lodFactor})`;
      sel.appendChild(o);
    }
    sel.value = String(lodFactor);
    sel.addEventListener('change', () => {
      const v = parseFloat(sel.value);
      if (!(v > 0)) return;
      lodFactor = v;
      try { localStorage.setItem(LOD_FACTOR_KEY, String(v)); } catch {}
      sel.blur();   // arrows go back to walking
      // Next cull pass re-decides every object's detail at the new factor.
      requestLodRefresh();
    });
  }
}

function textureDistancePriority(pos) {
  const dist = pos ? pos.distanceTo(playerPos) : Infinity;
  return 2 + Math.min(8, Math.floor(dist / (15 * lodFactor)));
}

const _prioWorldPos = new THREE.Vector3();
function meshTexturePriority(mesh) {
  if (!mesh) return 9;
  if (mesh.userData._animRig && mesh.userData._animRig.root) {
    // For animesh with a missing root prim, the Mesh object itself might be
    // stranded near the origin while the animation drives the bones to the
    // real world position. Use the bone's world position for LOD distance.
    const rootBone = mesh.userData._animRig.byName.get('mPelvis') || mesh.userData._animRig.root;
    rootBone.getWorldPosition(_prioWorldPos);
  } else {
    mesh.getWorldPosition(_prioWorldPos);
  }
  return textureDistancePriority(_prioWorldPos);
}

// Distance-graded texture resolution lives in assets/texture_lod.js so tests
// can import the pure mapping without booting the whole scene.

// The edge to ask for; the desktop mapping, changed in VR (see XR_STILL_MS).
function wantedTextureEdge(priority) {
  if (!xrMode?.active) return textureEdgeForPriority(priority);
  if (!xrTexStill) return Math.min(textureEdgeForPriority(priority), XR_MOVING_TEX_EDGE);
  if (priority <= 3) return Math.max(textureEdgeForPriority(priority), XR_STILL_TEX_EDGE);
  return textureEdgeForPriority(priority - 2);
}

// Called every VR frame with the avatar's feet. Movement (walking, flying, a teleport, a vehicle)
// restarts the wait; once it has lasted, a cull pass is asked for at once so the visible surfaces
// re-request their textures at the sharp edge instead of waiting for the next scheduled pass.
function updateXrTextureStill(feet) {
  const now = performance.now();
  const elapsed = (now - _xrLastFeetAt) / 1000;
  const moved = _xrLastFeetAt > 0 && elapsed > 0 && feet.distanceTo(_xrLastFeet) / elapsed > XR_STILL_SPEED;
  _xrLastFeet.copy(feet);
  _xrLastFeetAt = now;
  if (moved || !xrStillSince) { xrStillSince = now; xrTexStill = false; return; }
  if (!xrTexStill && now - xrStillSince >= XR_STILL_MS) {
    xrTexStill = true;
    requestLodRefresh();
  }
}

function loadTexture(textureId, onReady, priority = 9) {
  if (!textureId || textureId === '00000000-0000-0000-0000-000000000000') return null;
  const wantEdge = wantedTextureEdge(priority);
  let tex = textureCache.get(textureId);
  if (tex && tex.userData.ready) {
    texCacheHits++;
    try { cacheStats.texHit++; } catch {}
    // LRU refresh: recently used textures evict last.
    try { textureCache.delete(textureId); textureCache.set(textureId, tex); } catch {}
    // Progressive upgrade: this texture was fetched small while far away and
    // something close wants it sharp now. Refetch at the larger edge and swap
    // the image in place; materials already referencing the texture object
    // pick it up via needsUpdate with no rebind.
    if (wantEdge > (tex.userData.edge || 0) && !tex.userData.upgrading && !tex.userData.failed) {
      if (!downloadsPaused && activeTextureFetches < MAX_CONCURRENT_TEXTURE_FETCHES) {
        tex.userData.upgrading = true;
        activeTextureFetches++;
        texIssued++;
        fetchTextureImage(textureId, tex, 0, wantEdge, true);
      }
      // Else: all fetch slots busy -- skip for now. The next close-up
      // loadTexture for this id will retry the upgrade when a slot frees.
    }
  }
  if (!tex) {
    tex = new THREE.Texture();
    // '#lin' ids are PBR data maps (see texture_format.js): numbers, not colours.
    tex.colorSpace = textureId.endsWith('#lin') ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = appliedAnisotropy;
    // The image is an ImageBitmap, and WebGL ignores UNPACK_FLIP_Y for those
    // (three.js documents it: Texture.flipY has no effect on ImageBitmap).
    // Leaving the default `true` here meant the row order was decided by the
    // browser, and Chrome uploads the bitmap top-down -- so v=0 sampled the
    // *top* of the picture, while every UV set in this file (SL's own box
    // faces, mesh-asset UVs copied straight off the wire) has v=0 at the
    // bottom, as OpenGL and SL both do. Every textured prim face came out
    // upside down. The flip is done once at bitmap creation instead (see
    // fetchTextureImage), which every browser honours the same way.
    tex.flipY = false;
    if (typeof document !== 'undefined') {
      if (!THREE.Texture._fallbackImg) {
        const c = document.createElement('canvas');
        c.width = 1; c.height = 1;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 1, 1);
        THREE.Texture._fallbackImg = c;
      }
      tex.image = THREE.Texture._fallbackImg;
      tex.needsUpdate = true;
    }
    tex.userData = { ready: false, waiters: [], priority, edge: wantEdge, texId: textureId, reqState: 'queued', estBytes: 0 };
    textureCache.set(textureId, tex);
    texIssued++;
    try { cacheStats.texMiss++; } catch {}
    enqueueTextureFetch(textureId, tex, 0, priority, wantEdge);
  } else if (!tex.userData.ready && !tex.userData.failed) {
    if (priority < tex.userData.priority) tex.userData.priority = priority;
    // A closer request also wants more pixels: bump the queued edge up so the
    // in-flight fetch returns the sharp variant instead of a blurry one.
    if (wantEdge > (tex.userData.edge || 0)) tex.userData.edge = wantEdge;
    // Just relabel the entry -- no resort here. Six requests run at a time,
    // so most pushes land while every slot is already busy, and a queue of
    // hundreds/thousands (the norm right after widening draw distance)
    // used to get a full O(m log m) sort on *every single* push and every
    // single priority bump, i.e. O(m^2 log m) for a burst of m -- long
    // enough to hang the tab, and squarely in the way of mouse/keyboard
    // input and chat. Ordering only actually matters at the moment a slot
    // frees up and pumpTextureFetchQueue is about to pick the next item, so
    // that's the only place this sorts now.
    const queued = textureQueueIndex.get(tex);
    if (queued) { queued.priority = tex.userData.priority; queued.edge = tex.userData.edge; }
    else if (tex.userData.reqState === 'deferred' || tex.userData.reqState === 'failed-retryable') {
      // Evicted at the cap (or dropped while saturated): requeue, especially
      // when the new request is nearer. Waiters stay attached.
      tex.userData.reqState = 'queued';
      enqueueTextureFetch(textureId, tex, 0, tex.userData.priority, tex.userData.edge);
    } else if (tex.userData.reqState !== 'inFlight' && tex.userData.reqState !== 'queued') {
      // Belt-and-braces: not ready, not failed, but no queue entry and not
      // in flight (e.g. a saturated enqueue raced a settle). Requeue once.
      tex.userData.reqState = 'queued';
      enqueueTextureFetch(textureId, tex, 0, tex.userData.priority, tex.userData.edge);
    }
  }
  if (onReady) {
    if (tex.userData.ready) onReady(tex);
    else tex.userData.waiters.push(onReady);
  }
  // Avatar clothing at the very top: a bake (self 0, NPC/other 1) arriving
  // while all six slots are busy with object fetches takes one slot by force
  // instead of waiting out a full turnover behind the scenery.
  if (priority <= 1 && !tex.userData.ready && !tex.userData.failed && !downloadsPaused) {
    preemptTextureSlotFor(tex, priority);
  } else if (priority <= 3 && !tex.userData.ready && !tex.userData.failed && !downloadsPaused) {
    // Prims within ~45m of the avatar: take a slot from a fetch for something
    // at least 3 tiers (45m) farther away instead of waiting out its turnover.
    preemptTextureSlotFor(tex, priority, 3);
  }
  return tex;
}

// Abort the farthest in-flight OBJECT fetch to free a slot for an avatar
// bake. Only unready, lower-priority (numerically larger) fetches are
// eligible — upgrades (ready textures showing their old image meanwhile) and
// fellow avatar fetches are never victims. The victim parks at the front of
// the queue with its attempt intact, so nothing is lost or double-counted.
function preemptTextureSlotFor(tex, priority, margin = 1) {
  if (activeTextureFetches < MAX_CONCURRENT_TEXTURE_FETCHES) return;
  let victimCtl = null, victimTex = null, victimPrio = -Infinity;
  // Eligibility first: only preempt when a strictly worse fetch holds a slot.
  for (const [ctl, t] of activeTextureTex) {
    if (!t || t === tex) continue;
    try {
      if (t.userData.ready || t.userData.preempted) continue;
      const p = t.userData.priority ?? 9;
      if (p >= priority + margin && p > victimPrio) { victimPrio = p; victimCtl = ctl; victimTex = t; }
    } catch {}
  }
  // Re-scan guard: the map may hold a controller whose fetch already settled
  // (its catch/finally runs a microtask later). Abort is still safe — a
  // settled fetch's abort is a no-op — but skip flagging twice.
  if (!victimCtl || !victimTex || victimTex.userData.preempted) return;
  try {
    victimTex.userData.preempted = true;
    victimCtl.abort();
  } catch {
    try { victimTex.userData.preempted = false; } catch {}
  }
}

// Texture upgrade poke for the cull pass: re-asks a visible mesh's maps at
// the CURRENT distance. A texture grabbed small during the login burst (far
// away, or slots saturated so the one-shot upgrade was skipped) otherwise
// stays blurry forever -- nothing ever calls loadTexture for it again.
// loadTexture no-ops except when a bigger edge is both due and fetchable, so
// this is cheap and self-retrying every pass until sharp.
const NEAR_TEXTURE_POKE_DIST = 60;
function pokeMeshTextureUpgrades(mesh) {
  const mats = mesh.material ? (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) : null;
  if (!mats) return;
  const prio = meshTexturePriority(mesh);
  for (let i = 0; i < mats.length; i++) {
    const mt = mats[i];
    if (mt && mt.userData && mt.userData.pbr) {
      // An animated face owns a clone; the maps arrive on the shared original.
      const rec = mesh.userData._animFaces && mesh.userData._animFaces[i];
      applyPbrMaps(rec ? rec.sharedMat : mt, prio);
      continue;
    }
    const mp = mt && mt.map;
    const tid = mp && mp.userData && mp.userData.texId;
    if (tid) loadTexture(tid, null, prio);
  }
}

function enqueueTextureFetch(textureId, tex, attempt, priority, edge) {
  // Deduplicate queued work: only one queued entry per texture. In-flight
  // fetches are tracked by reqState and must not be double-enqueued.
  const existing = textureQueueIndex.get(tex);
  if (existing) {
    if (priority < existing.priority) existing.priority = priority;
    if ((edge ?? tex.userData?.edge ?? 512) > (existing.edge ?? 0)) existing.edge = edge ?? tex.userData?.edge;
    return;
  }
  if (tex.userData && tex.userData.reqState === 'inFlight') return;
  const entry = { textureId, tex, attempt, priority, edge: edge ?? tex.userData?.edge ?? 512 };
  textureFetchQueue.push(entry);
  textureQueueIndex.set(tex, entry);
  if (tex.userData) tex.userData.reqState = 'queued';
  // Backstop: drop the farthest waiting entry beyond the cap. Linear scan,
  // not a full sort: while saturated every enqueue would otherwise pay
  // O(m log m). The dropped texture is marked deferred (waiters stay
  // attached) so a later close-up loadTexture requeues it.
  if (textureFetchQueue.length > MAX_QUEUED_TEXTURE_FETCHES) {
    let worst = 0;
    for (let i = 1; i < textureFetchQueue.length; i++) {
      if (textureFetchQueue[i].priority > textureFetchQueue[worst].priority) worst = i;
    }
    const [dropped] = textureFetchQueue.splice(worst, 1);
    if (dropped) {
      textureQueueIndex.delete(dropped.tex);
      try {
        if (dropped.tex && dropped.tex.userData && !dropped.tex.userData.ready) {
          dropped.tex.userData.reqState = 'deferred';
        }
      } catch {}
    }
  }
  pumpTextureFetchQueue();
}

function pumpTextureFetchQueue() {
  if (downloadsPaused) return; // entries stay queued; resume pumps (see setDownloadsPaused)
  // Only sort when a slot can actually consume work: while saturated the
  // queue cannot move, so sorting on every enqueue/bump is pure CPU.
  if (activeTextureFetches >= MAX_CONCURRENT_TEXTURE_FETCHES) return;
  // Sort ONCE per pump, not once per slot: the loop below used to sort the
  // whole queue before every single dequeue, i.e. O(slots * m log m) per pump
  // with m up to 1500 -- a multi-ms main-thread block on every login burst.
  if (textureFetchQueue.length > 1) textureFetchQueue.sort((a, b) => a.priority - b.priority);
  while (activeTextureFetches < MAX_CONCURRENT_TEXTURE_FETCHES && textureFetchQueue.length) {
    // Sorted lazily, right before a slot actually consumes an entry -- see
    // the note in loadTexture above for why this moved out of push/bump.
    const item = textureFetchQueue.shift();
    textureQueueIndex.delete(item.tex);
    try { if (item.tex && item.tex.userData) item.tex.userData.reqState = 'inFlight'; } catch {}
    activeTextureFetches++;
    fetchTextureImage(item.textureId, item.tex, item.attempt, item.edge);
  }
}

// The bridge encodes a texture as JPEG when its alpha channel is unused and
// PNG when it is not, so Content-Type answers "does this need blending?" -- a
// question the pixels alone cannot answer once decoded. Everything used to be
// marked transparent, which costs early-z rejection and forces a back-to-front
// sort of every textured prim each frame.
// "image/png; alpha=mask" goes one step further: the alpha is only ever hole
// or solid (foliage, fences, manes), so the face is drawn as a cutout --
// alphaTest, no blending, no sort, no blended overdraw -- instead of as a
// translucency (see _alpha_is_mask in bridge.py).
function markTextureOpacity(tex, contentType) {
  tex.userData.opaque = !!contentType && contentType.indexOf('png') === -1;
  tex.userData.alphaMask = !tex.userData.opaque && /alpha=mask/i.test(contentType || '');
}

// Blending state for a material whose map just resolved. faceAlpha < 1 is a
// prim colour translucency, which needs blending whatever the texture is.
function applyTextureAlpha(mat, tex, faceAlpha) {
  const ud = tex.userData || {};
  const blend = !ud.opaque && !ud.alphaMask;
  mat.transparent = blend || faceAlpha < 1;
  mat.alphaTest = ud.alphaMask ? 0.5 : (blend ? 0.05 : 0);
}

function fetchTextureImage(textureId, tex, attempt = 0, edge = 512, isUpgrade = false, skipStore = false) {
  const format = textureWireFormat();
  const url = buildTextureUrl(textureId, edge, format);
  // Manual refresh (R key): the stored copy is what is being distrusted.
  if (skipStore) return fetchTextureNetwork(textureId, tex, attempt, edge, format, isUpgrade, url);
  // Persistent-cache first: reloads and revisited regions skip the network
  // entirely. Failures fall through to HTTP (IDB miss is the common case).
  textureBlobStore.get(textureId, edge, format).then((cached) => {
    // A PNG stored before the bridge named its alpha mode (bare "image/png")
    // would stay a blend forever: refetch it once, its JPEG peers are fine.
    // Keyed on the header, not on when it was stored, so a page that loads
    // this code before the bridge restarts keeps refetching until it does.
    const legacyPng = cached && /png/i.test(cached.contentType || '') && !/alpha=/i.test(cached.contentType || '');
    if (cached && cached.blob && !legacyPng) {
      texIdbHits++;
      markTextureOpacity(tex, cached.contentType);
      return decodeTextureBlob(cached.blob, tex, edge, isUpgrade);
    }
    return fetchTextureNetwork(textureId, tex, attempt, edge, format, isUpgrade, url);
  }).catch(() => fetchTextureNetwork(textureId, tex, attempt, edge, format, isUpgrade, url));
}

// Mesh bodies and outfits hide parts by putting a fully transparent texture
// on them (a "hide" or alpha-cut face), and alphaTest only discards their
// pixels after the GPU has skinned every vertex and shaded the fragments. A
// worn mesh body has dozens of these, each rigged and ~13k vertices. Flag
// them so their materials are switched off instead of drawn invisibly.
// Only small textures are checked, at full resolution: such hide textures are
// tiny (32x32), and a downscaled check of a big image could miss a small
// opaque detail and hide a real texture.
function isFullyTransparentBitmap(bitmap) {
  try {
    const w = bitmap.width, h = bitmap.height;
    if (!w || !h || w * h > 128 * 128) return false;
    const c = new OffscreenCanvas(w, h);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bitmap, 0, 0);
    const d = g.getImageData(0, 0, w, h).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 2) return false;
    return true;
  } catch { return false; }
}

function decodeTextureBlob(blob, tex, edge, isUpgrade) {
  texBytes += blob.size || 0;
  return createImageBitmap(blob, { imageOrientation: 'flipY' }).then((bitmap) => {
    if (!tex.userData.opaque) tex.userData.invisible = isFullyTransparentBitmap(bitmap);
    finishTextureDecode(tex, bitmap, edge);
  }).catch((err) => {
    // Corrupt blob (e.g. truncated IDB entry): retry once over HTTP unless
    // this was already the network path's own decode.
    activeTextureFetches--;
    if (isUpgrade) tex.userData.upgrading = false;
    if (!isUpgrade && (tex.userData.decodeRetries || 0) < 1) {
      tex.userData.decodeRetries = (tex.userData.decodeRetries || 0) + 1;
      try { tex.userData.reqState = 'queued'; } catch {}
      setTimeout(() => enqueueTextureFetch(tex.userData.texId, tex, 0, tex.userData.priority, edge), 500);
    } else if (!isUpgrade && !tex.userData.ready) {
      // Exhausted: leave waiters attached and mark deferred so a later
      // close-up loadTexture requeues instead of stranding the texture.
      try { tex.userData.reqState = 'deferred'; } catch {}
    }
    pumpTextureFetchQueue();
  });
}

// Two call sites clone a texture rather than referencing it directly
// (cloneWithTexXform for a per-face repeat/offset/rotation, and
// ensureTexAnimMaterials for an llSetTextureAnim face): each needs its own
// Texture instance because those properties are per-instance, not shared.
// In this three.js (r152+), Texture.image is a getter over a shared Source
// object, and .clone() -> .copy() points the clone at that *same* Source
// (`this.source = source.source`) rather than copying the image -- so a
// clone's pixels are automatically always correct, live, with no syncing
// needed. What is NOT shared is the GPU-side upload: three.js tracks that
// per Texture instance, and only the texture .dispose() is actually called
// on ever gets its stale-sized WebGL buffer freed and reallocated (the
// reason finishTextureDecode calls it below in the first place). A clone
// never has .dispose() called on itself, so when the shared image resolves
// bigger later -- an ordinary progressive upgrade -- the clone tries to
// upload the new size into its original, smaller GPU allocation and Chrome
// logs exactly the "glTexSubImage2DRobustANGLE: Offset overflows texture
// dimensions" warning seen in devtools, leaving that face blank (reads back
// as opaque white, independent of exposure/brightness -- there is no image
// data at all, so a white avatar/prim/terrain patch survives any exposure
// setting the same way). registerTextureClone/disposeRegisteredClones below
// close that gap by disposing every registered clone in step with its
// source.
//
// The list deliberately lives in a WeakMap and NOT in userData: a
// cloneWithTexXform clone points its own .userData at the shared texture's
// object so readiness/opacity flags stay common, so a list parked there
// would reference itself through the clones it holds. Texture.copy()
// deep-copies userData with JSON.parse(JSON.stringify(...)), which throws
// "Converting circular structure to JSON" on that cycle -- and it would
// throw for every face after the first, i.e. exactly when the scene starts
// sharing textures. Keying off the texture instead keeps the list reachable
// without putting it inside the object being serialized, and lets a dropped
// texture take its clone list with it.
const textureClones = new WeakMap();
function registerTextureClone(sharedTex, clone) {
  let list = textureClones.get(sharedTex);
  if (!list) { list = []; textureClones.set(sharedTex, list); }
  list.push(clone);
}

// Clones are chainable: a static face may already be showing a transformed
// clone (makePrimMaterial), and ensureTexAnimMaterials then clones *that*
// for its own animated copy. Walk the chain so an upgrade reallocates every
// descendant's GPU buffer, not just the first generation.
function disposeRegisteredClones(sharedTex) {
  const stack = [sharedTex];
  const seen = new Set(stack);
  while (stack.length) {
    const list = textureClones.get(stack.pop());
    if (!list) continue;
    for (const c of list) {
      if (seen.has(c)) continue;   // paranoia: never revisit, never loop
      seen.add(c);
      c.dispose();
      c.needsUpdate = true;
      stack.push(c);
    }
  }
}

// Texture GPU-upload staging. Assigning tex.image + needsUpdate uploads to
// the GPU on the NEXT renderer.render -- dozens of decodes settling in one
// burst used to upload all at once inside a single render, a schema of stalls
// no CPU budget can see (three uploads synchronously mid-draw). Decodes stage
// here instead and animate() promotes a few per frame, so uploads spread over
// frames like everything else. Overflow (cap hit) uploads immediately, the
// old behavior -- never lose an image to save a spike.
const pendingTextureUploads = [];
const pendingTextureUploadByTexture = new Map(); // tex -> index, only at/after drain head
const TEXTURE_UPLOAD_QUEUE_MAX = 96;
const TEXTURE_UPLOADS_PER_FRAME = 8;
let drainTextureUploadHead = 0;
function stageTextureUpload(tex, bitmap, edge) {
  const known = pendingTextureUploadByTexture.get(tex);
  if (known !== undefined && known >= drainTextureUploadHead && pendingTextureUploads[known] && pendingTextureUploads[known].tex === tex) {
    // Newer decode for the same texture wins; free the superseded bitmap
    // (it never reached the GPU).
    const old = pendingTextureUploads[known];
    if (old.bitmap && old.bitmap.close) { try { old.bitmap.close(); } catch {} }
    pendingTextureUploads[known] = { tex, bitmap, edge };
    return;
  }
  if (pendingTextureUploads.length >= TEXTURE_UPLOAD_QUEUE_MAX) {
    applyTextureUpload(tex, bitmap, edge); // overflow: upload now, don't lose it
    return;
  }
  pendingTextureUploadByTexture.set(tex, pendingTextureUploads.length);
  pendingTextureUploads.push({ tex, bitmap, edge });
}
function applyTextureUpload(tex, bitmap, edge) {
  const oldImage = tex.image;
  tex.image = bitmap;
  tex.dispose(); // force reallocation of WebGL buffers if dimensions changed
  tex.needsUpdate = true;
  tex.userData.ready = true;
  tex.userData.reqState = 'ready';
  tex.userData.edge = edge;
  tex.userData.upgrading = false;
  // Old image is superseded only now that the replacement is applied; clones
  // share the Source so they already see the new pixels (see block comment).
  if (oldImage && oldImage !== bitmap && oldImage.close) { try { oldImage.close(); } catch {} }
  // Every clone shares this same (now-updated) image already -- see the
  // block comment above -- so only their own stale GPU allocation needs
  // clearing, same as tex's own dispose() two lines up.
  disposeRegisteredClones(tex);
  texSettled++;
  for (const cb of tex.userData.waiters) cb(tex);
  tex.userData.waiters.length = 0;
  try {
    const nw = textureEstBytes(tex, edge);
    const old = tex.userData.estBytes || 0;
    tex.userData.estBytes = nw;
    cacheStats.texBytes += nw - old;
  } catch {}
  try { enforceTextureBudget(); } catch {}
  pumpTextureFetchQueue();
}

// Evict only UNUSED textures: still loading, awaited, upgrading, or referenced
// by a live material never lose their pixels. IndexedDB stays the reload
// cache; this bounds live GPU/CPU only. LRU via textureCache insertion order.
// Time-boxed with exact resume (see the 50ms rule below): over budget with
// thousands of entries the scan itself must not become the hitch.
let textureBudgetCursor = null;
// Every material slot that can hold a streamed texture.
const PBR_SLOTS = ['map', 'normalMap', 'roughnessMap', 'emissiveMap'];
// Walks the scene graph, not objectMeshes. Two whole categories of live
// surface are invisible from that map, and both were being evicted out from
// under themselves -- the flat purple/red slabs on a worn avatar:
//   * an avatar is a THREE.Group whose SkinnedMeshes hang off a child
//     bodyGroup, so `mesh.material` is undefined and the old loop skipped it
//     outright, taking the baked head/upper/lower and every attachment with it
//   * an instanced prim's objectMeshes entry is a proxy carrying
//     _proxyMaterial; the real material lives in userData._realMaterial and on
//     the InstancedMesh
// Losing a texture that something is still drawing does not merely blank it:
// eviction closes the ImageBitmap, so the material samples white and the
// TextureEntry tint (see makePrimMaterial) is all that is left on screen.
// textureStateDiag already had this traversal -- the fix never came back here.
//   * a material built with onBeforeCompile can bind textures straight to
//     SHADER UNIFORMS, where `.map` cannot see them: the terrain blend
//     material samples four ground textures (tTerrain0..3) but only slot 0
//     doubles as mat.map, so slots 1-3 were invisible here and evicted out
//     from under a shader still sampling them every frame. A disposed
//     texture is worse than an unloaded one -- there is no image left to
//     upload, so the sampler reads black rather than white, and
//     diffuseColor.rgb *= detail turns the ground BLACK across every
//     elevation band above the lowest. It needs enough textures to stream in
//     to blow the budget first, which is why the ground goes black partway
//     into a session rather than at login, and why the region's own terrain
//     never comes back: watchTerrainTextureLoads has long since stopped
//     polling.
function collectMaterialTexIds(m, used) {
  if (!m) return;
  if (Array.isArray(m)) { for (const one of m) collectMaterialTexIds(one, used); return; }
  for (const slot of PBR_SLOTS) {
    const mp = m[slot];
    if (mp && mp.userData && mp.userData.texId) used.add(mp.userData.texId);
  }
  const ud = m.userData;
  if (!ud) return;
  // Slots the material declared for itself. Recorded at build time, so this
  // holds even before onBeforeCompile has run (a material that has not been
  // rendered yet has no .shader, and its textures can already be ready).
  const extra = ud.extraTextures;
  if (Array.isArray(extra)) {
    for (const t of extra) if (t && t.userData && t.userData.texId) used.add(t.userData.texId);
  }
  // Generic backstop: any texture-valued uniform on a compiled custom shader,
  // so the next onBeforeCompile material does not have to remember the line
  // above to keep its pixels.
  // A plain ShaderMaterial (particles) holds its textures in its own .uniforms, not in
  // .map or an onBeforeCompile shader: missing them got a particle sprite evicted to the
  // 1x1 white pixel while still marked ready, so every particle drew a white square.
  for (const uniforms of [ud.shader && ud.shader.uniforms, m.uniforms]) {
    if (!uniforms) continue;
    for (const name of Object.keys(uniforms)) {
      const v = uniforms[name] && uniforms[name].value;
      if (v && v.isTexture && v.userData && v.userData.texId) used.add(v.userData.texId);
    }
  }
}

function collectObjectTexIds(o, used) {
  collectMaterialTexIds(o.material, used);
  const ud = o.userData;
  if (!ud) return;
  // Instanced proxy: the pixels come from the material stashed here.
  collectMaterialTexIds(ud._realMaterial, used);
  // Animated faces park the shared material in _animFaces[].sharedMat.
  const recs = ud._animFaces;
  if (recs) for (const k of Object.keys(recs)) {
    const rec = recs[k];
    if (rec) collectMaterialTexIds(rec.sharedMat, used);
  }
}

function liveTextureIds() {
  const used = new Set();
  try {
    scene.traverse((o) => collectObjectTexIds(o, used));
    // Entries detached from the graph but still owned (an attachment being
    // re-parented, a mesh mid-rebuild) keep their pixels too.
    for (const [, mesh] of objectMeshes) if (mesh && !mesh.parent) collectObjectTexIds(mesh, used);
  } catch {}
  return used;
}

let _evictedPixel = null;
function evictedPixel() {
  if (!_evictedPixel) {
    _evictedPixel = document.createElement('canvas');
    _evictedPixel.width = _evictedPixel.height = 1;
    const g = _evictedPixel.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, 1, 1);
  }
  return _evictedPixel;
}
function enforceTextureBudget(budgetMs = 4) {
  if (cacheStats.texBytes <= TEX_BUDGET_BYTES) { textureBudgetCursor = null; return; }
  const t0 = performance.now();
  // Snapshot the key order once per pass: deletions during eviction are safe
  // under iteration, but the cursor resume needs a stable list so no entry
  // is skipped or evicted twice after a yield.
  if (!textureBudgetCursor) textureBudgetCursor = { keys: Array.from(textureCache.keys()), i: 0 };
  const cursor = textureBudgetCursor;
  // The live set now costs a scene traversal, so it is carried across the
  // resumed passes of one sweep rather than rebuilt every frame -- but not
  // indefinitely, or a texture that goes live mid-sweep gets evicted anyway.
  if (!cursor.used || t0 - cursor.usedAt > 250) { cursor.used = liveTextureIds(); cursor.usedAt = t0; }
  const used = cursor.used;
  for (; cursor.i < cursor.keys.length; cursor.i++) {
    if (cacheStats.texBytes <= TEX_BUDGET_BYTES) { textureBudgetCursor = null; break; }
    const tid = cursor.keys[cursor.i];
    const tex = textureCache.get(tid);
    if (!tex) continue;
    try {
      if (!tex.userData || !tex.userData.ready) continue;
      if ((tex.userData.waiters && tex.userData.waiters.length) || tex.userData.upgrading) continue;
      if (used.has(tid)) continue;
      // Free clones first, then the texture, then the source bitmap.
      // Texture.dispose() alone does not close an ImageBitmap.
      try { disposeRegisteredClones(tex); } catch {}
      const img = tex.image;
      try { tex.dispose(); } catch {}
      if (img && img.close) { try { img.close(); } catch {} }
      // A closed ImageBitmap reports 0x0; anything still holding this texture
      // would re-upload it every frame (glTexStorage2D / texSubImage2D errors).
      try { tex.image = evictedPixel(); } catch {}
      cacheStats.texBytes -= (tex.userData.estBytes || 0);
      textureCache.delete(tid);
      // The material cache is keyed partly on this id, so leaving its entries
      // behind hands the next prim that asks a material whose map is the
      // texture just disposed here -- white pixels under a tint, the same
      // failure by another route. Dropping the entries makes the next
      // makePrimMaterial build fresh and re-request the texture.
      try { dropPrimMaterialsForTexture(tid); } catch {}
      cacheStats.texEvict++;
    } catch {}
    if (performance.now() - t0 > budgetMs) {
      // Yield: resume at the next key on a later frame, never from scratch.
      cursor.i++;
      try { deferFrameWork(() => enforceTextureBudget(budgetMs)); } catch {}
      return;
    }
  }
  if (cursor.i >= cursor.keys.length) textureBudgetCursor = null;
  if (cacheStats.texBytes > TEX_BUDGET_BYTES) {
    cacheStats.texFailedEvict++;
    try { downgradeFarTextures(); } catch {}
  }
}

// Eviction only frees textures nothing uses, and with a wide draw distance nearly
// everything is in use -- while upgrades only ever sharpen: every surface walked
// past stayed at the 512 edge for good, and the cache grew to GBs against a 256MiB
// budget. Over budget, in-use textures that are sharper than their nearest user now
// wants are scaled down in place (no refetch; the next close-up upgrades them
// again), the most bytes saved first. At most once per DOWNGRADE_INTERVAL_MS.
const DOWNGRADE_INTERVAL_MS = 2000;
const DOWNGRADE_MAX_INFLIGHT = 32;
let downgradeLastAt = 0, downgradesInFlight = 0;
const texDowngrades = { done: 0, savedBytes: 0 };
function downgradeFarTextures() {
  const now = performance.now();
  if (now - downgradeLastAt < DOWNGRADE_INTERVAL_MS || downgradesInFlight) return;
  downgradeLastAt = now;
  if (typeof createImageBitmap !== 'function') return;
  // Nearest (lowest) priority per texture over every prim using it; a texture
  // with no known prim user (avatars, terrain, HUD) is left alone.
  const prioById = new Map();
  const ids = new Set();
  for (const [, mesh] of objectMeshes) {
    if (!mesh) continue;
    ids.clear();
    try { mesh.traverse((o) => collectObjectTexIds(o, ids)); } catch { continue; }
    if (!ids.size) continue;
    const prio = meshTexturePriority(mesh);
    for (const id of ids) {
      const cur = prioById.get(id);
      if (cur === undefined || prio < cur) prioById.set(id, prio);
    }
  }
  const cands = [];
  for (const [id, prio] of prioById) {
    const tex = textureCache.get(id);
    const ud = tex && tex.userData;
    if (!ud || !ud.ready || ud.upgrading || ud.failed) continue;
    const img = tex.image;
    if (!img || typeof ImageBitmap === 'undefined' || !(img instanceof ImageBitmap)) continue;
    const want = wantedTextureEdge(prio);
    const big = Math.max(img.width, img.height);
    if (!(big > want)) continue;
    const k = want / big;
    const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
    cands.push({ tex, want, w, h, saved: (img.width * img.height - w * h) * 4 * 1.33 });
  }
  cands.sort((a, b) => b.saved - a.saved);
  let excess = cacheStats.texBytes - TEX_BUDGET_BYTES;
  for (const c of cands) {
    if (excess <= 0 || downgradesInFlight >= DOWNGRADE_MAX_INFLIGHT) break;
    excess -= c.saved;
    const { tex, want } = c;
    const src = tex.image;
    // upgrading blocks a concurrent sharpen or eviction from racing this swap;
    // whichever finishes, the texture never loses its pixels.
    tex.userData.upgrading = true;
    downgradesInFlight++;
    // The source is already flipped for WebGL: resize only, no second flip.
    createImageBitmap(src, { resizeWidth: c.w, resizeHeight: c.h, resizeQuality: 'medium' }).then((bm) => {
      downgradesInFlight--;
      if (textureCache.get(tex.userData.texId) !== tex || tex.image !== src) {
        tex.userData.upgrading = false;
        try { bm.close(); } catch {}
        return;
      }
      texDowngrades.done++;
      texDowngrades.savedBytes += c.saved;
      // applyTextureUpload counts a settle; count the matching issue so the
      // HUD's settled/issued stays paired.
      texIssued++;
      stageTextureUpload(tex, bm, want);
    }).catch(() => {
      downgradesInFlight--;
      tex.userData.upgrading = false;
    });
  }
}

// Sculpt geometry budget: same LRU shape, keyed on estimated attribute bytes.
// Only geometry no live mesh references is evicted. Same time-boxed exact
// resume as the texture budget above.
let sculptBudgetCursor = null;
function enforceSculptBudget(budgetMs = 4) {
  if (cacheStats.geoBytes <= GEO_BUDGET_BYTES) { sculptBudgetCursor = null; return; }
  const t0 = performance.now();
  let live = null;
  try {
    live = new Set();
    for (const [, mesh] of objectMeshes) if (mesh && mesh.geometry) live.add(mesh.geometry);
  } catch {}
  if (!sculptBudgetCursor) sculptBudgetCursor = { keys: Array.from(sculptGeoCache.keys()), i: 0 };
  const cursor = sculptBudgetCursor;
  for (; cursor.i < cursor.keys.length; cursor.i++) {
    if (cacheStats.geoBytes <= GEO_BUDGET_BYTES) { sculptBudgetCursor = null; break; }
    const key = cursor.keys[cursor.i];
    const geo = sculptGeoCache.get(key);
    if (!geo) continue;
    try {
      if (live && live.has(geo)) continue;
      // Cloned copies keep rendering; only the cached template is dropped.
      // A re-request rebuilds from IndexedDB/worker (never a wrong render).
      const eb = geometryEstBytes(geo);
      try { geo.dispose(); } catch {}
      sculptGeoCache.delete(key);
      cacheStats.geoBytes -= eb;
      cacheStats.geoEvict++;
    } catch {}
    if (performance.now() - t0 > budgetMs) {
      cursor.i++;
      try { deferFrameWork(() => enforceSculptBudget(budgetMs)); } catch {}
      return;
    }
  }
  if (cursor.i >= cursor.keys.length) sculptBudgetCursor = null;
  if (cacheStats.geoBytes > GEO_BUDGET_BYTES) cacheStats.geoFailedEvict++;
}
function drainTextureUploads() {
  // Head-cursor dequeue like the other queues (shift() is O(n) per call).
  let n = 0;
  while (n < TEXTURE_UPLOADS_PER_FRAME && drainTextureUploadHead < pendingTextureUploads.length) {
    const idx = drainTextureUploadHead++;
    const { tex, bitmap, edge } = pendingTextureUploads[idx];
    n++;
    // Remove from the live index BEFORE applying/skipping: consumed entries
    // must never be found by a later stageTextureUpload.
    try {
      if (pendingTextureUploadByTexture.get(tex) === idx) pendingTextureUploadByTexture.delete(tex);
    } catch {}
    // The texture may have been evicted/replaced while staged; uploading to a
    // dead object still costs the GPU stall, so skip unless still cached.
    if (textureCache.get(tex.userData.texId) !== tex) {
      if (bitmap && bitmap.close) { try { bitmap.close(); } catch {} }
      continue;
    }
    applyTextureUpload(tex, bitmap, edge);
  }
  // Compact without reindexing on every item (same pattern as deferred work).
  if (drainTextureUploadHead >= pendingTextureUploads.length) {
    pendingTextureUploads.length = 0;
    drainTextureUploadHead = 0;
    pendingTextureUploadByTexture.clear();
  } else if (drainTextureUploadHead >= 128) {
    pendingTextureUploads.splice(0, drainTextureUploadHead);
    drainTextureUploadHead = 0;
    // Rebuild live indices after compaction.
    pendingTextureUploadByTexture.clear();
    for (let i = 0; i < pendingTextureUploads.length; i++) {
      const e = pendingTextureUploads[i];
      if (e && e.tex && !pendingTextureUploadByTexture.has(e.tex)) pendingTextureUploadByTexture.set(e.tex, i);
    }
  }
}

function finishTextureDecode(tex, bitmap, edge) {
  // 'flipY' hands WebGL the rows bottom-up, so texcoord v=0 is the bottom
  // of the picture -- the convention the geometry assumes (see loadTexture).
  activeTextureFetches--;
  try { if (tex && tex.userData && !tex.userData.ready) tex.userData.reqState = 'staged'; } catch {}
  stageTextureUpload(tex, bitmap, edge);
  pumpTextureFetchQueue();
}

function fetchTextureNetwork(textureId, tex, attempt, edge, format, isUpgrade, url) {
  const ctl = new AbortController();
  activeTextureControllers.add(ctl);
  activeTextureTex.set(ctl, tex);
  const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, TEXTURE_FETCH_TIMEOUT_MS);
  fetch(url, { signal: ctl.signal }).then((resp) => {
    if (resp.status === 204) throw new Error('404');   // the bridge's quiet "no such texture"
    if (!resp.ok) throw new Error(String(resp.status));
    const contentType = resp.headers.get('content-type');
    markTextureOpacity(tex, contentType);
    return resp.blob().then((blob) => ({ blob, contentType }));
  }).then(({ blob, contentType }) => {
    // Fetch done: release the timeout + controller (decode runs async after).
    clearTimeout(timer);
    activeTextureControllers.delete(ctl);
    activeTextureTex.delete(ctl);
    // Persist for reloads; fire-and-forget (quota errors resolve, not reject,
    // per the store contract).
    textureBlobStore.put(textureId, edge, format, { blob, contentType });
    return decodeTextureBlob(blob, tex, edge, isUpgrade);
  }).catch((err) => {
    clearTimeout(timer);
    activeTextureControllers.delete(ctl);
    activeTextureTex.delete(ctl);
    activeTextureFetches--;
    if (isUpgrade) tex.userData.upgrading = false;
    // Preempted for an avatar bake (see preemptTextureSlotFor): not a failure
    // and not a pause — park at the FRONT with the same attempt so it goes
    // next, waiters and priority intact.
    if (err && err.name === 'AbortError' && tex.userData.preempted) {
      tex.userData.preempted = false;
      const entry = { textureId, tex, attempt, priority: tex.userData.priority ?? 9, edge };
      textureFetchQueue.unshift(entry);
      textureQueueIndex.set(tex, entry);
      try { tex.userData.reqState = 'queued'; } catch {}
      pumpTextureFetchQueue();
      return;
    }
    // Pause-abort is not a failure: park the entry back at the FRONT of the
    // queue so resume continues with this texture first. Same texture object
    // and waiters, no retry counted, nothing marked failed.
    if (err && err.name === 'AbortError' && downloadsPaused) {
      const entry = { textureId, tex, attempt, priority: tex.userData.priority ?? 9, edge };
      textureFetchQueue.unshift(entry);
      textureQueueIndex.set(tex, entry);
      try { tex.userData.reqState = 'queued'; } catch {}
      pumpTextureFetchQueue(); // no-op while paused; keeps the invariant callers expect
      return;
    }
    // Only a 503 is worth retrying: that is the bridge saying the GetTexture
    // CAP is still being negotiated, which early requests are expected to race.
    // A 404 is the asset server reporting the texture does not exist, and a 504
    // is a fetch the bridge already gave up on ("not retried", in its own log)
    // -- re-asking ten times with backoff cannot change either answer, and each
    // attempt holds one of the six concurrent slots that the textures which
    // *do* exist are queued behind.
    const status = Number(err && err.message);
    const permanent = status === 404 || status === 400 || status === 504;
    if (permanent) {
      tex.userData.failed = true;
      try { tex.userData.reqState = 'failed'; } catch {}
      texSettled++;
      // Let a Bakes-on-Mesh face give up its blank placeholder (see makePrimMaterial).
      try { const cbs = tex.userData.failCbs; tex.userData.failCbs = null; if (cbs) for (const cb of cbs) cb(); } catch {}
    } else if (attempt < 10) {
      const delay = Math.min(500 * 1.6 ** attempt, 8000);
      try { if (!isUpgrade) tex.userData.reqState = 'queued'; } catch {}
      setTimeout(() => enqueueTextureFetch(textureId, tex, attempt + 1, tex.userData.priority, isUpgrade ? edge : tex.userData.edge), delay);
    } else if (!isUpgrade && !tex.userData.ready) {
      // Retries exhausted without success: mark deferred so a later
      // loadTexture can requeue (waiters stay attached, exactly-once on
      // eventual success via applyTextureUpload).
      try { tex.userData.reqState = 'deferred'; } catch {}
    }
    pumpTextureFetchQueue();
  });
}

// --------------------------------------------------------------------
// Skin detail texture — subtle procedural blotches + pore noise so
// skin reads as organic rather than flat-shaded plastic. Generated
// once and shared (tiled) across every avatar's skin materials.
// --------------------------------------------------------------------
let _skinDetailTex = null, _skinRoughTex = null;
function getSkinDetailTextures() {
  if (_skinDetailTex) return { map: _skinDetailTex, roughnessMap: _skinRoughTex };
  const size = 256;

  const c = document.createElement('canvas'); c.width = c.height = size;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 900; i++) {
    const x = Math.random() * size, y = Math.random() * size;
    const r = 1 + Math.random() * 2.5;
    ctx.fillStyle = `rgba(200,190,185,${0.04 + Math.random() * 0.07})`;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  const img = ctx.getImageData(0, 0, size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (Math.random() - 0.5) * 12;
    img.data[i] = Math.min(255, Math.max(0, img.data[i] + n));
    img.data[i + 1] = Math.min(255, Math.max(0, img.data[i + 1] + n));
    img.data[i + 2] = Math.min(255, Math.max(0, img.data[i + 2] + n));
  }
  ctx.putImageData(img, 0, 0);
  const map = new THREE.CanvasTexture(c);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3, 3);
  map.colorSpace = THREE.SRGBColorSpace;

  const c2 = document.createElement('canvas'); c2.width = c2.height = size;
  const ctx2 = c2.getContext('2d');
  ctx2.fillStyle = '#999999'; ctx2.fillRect(0, 0, size, size);
  for (let i = 0; i < 500; i++) {
    const x = Math.random() * size, y = Math.random() * size;
    const r = 3 + Math.random() * 10;
    const v = 130 + Math.random() * 90;
    ctx2.fillStyle = `rgba(${v},${v},${v},0.12)`;
    ctx2.beginPath(); ctx2.arc(x, y, r, 0, Math.PI * 2); ctx2.fill();
  }
  const rough = new THREE.CanvasTexture(c2);
  rough.wrapS = rough.wrapT = THREE.RepeatWrapping;
  rough.repeat.set(3, 3);

  _skinDetailTex = map; _skinRoughTex = rough;
  return { map, roughnessMap: rough };
}

// --------------------------------------------------------------------
// Avatar — the REAL official SL/OpenSim body meshes, extracted offline
// from character/avatar_{head,upper_body,lower_body}.llm (see
// tools note below) so baked skin/clothing textures from the server
// land on the exact UVs they were composited for, instead of a
// procedural approximation. Geometry is fetched once and shared across
// every avatar instance (see loadAvatarPartGeometry); only materials
// (skin tint / baked texture) are per-instance.
//
// Mesh vertex coordinates from the .llm files are already in absolute
// avatar bind-pose space (verified: the head mesh's own bounding box is
// centered right at the skeleton's mHead joint height), so the three
// parts just slot together with no extra per-part offset needed.
// Axis convention matches simToThree: sim Z-up (x,y,z) -> three (x,z,-y).
// --------------------------------------------------------------------
// A *rejected* promise must never stay in these caches. They were memoising
// the promise itself, so one transient failure -- the bridge restarting
// mid-fetch, a dropped connection -- was remembered forever: every avatar
// built afterwards, including the player's own, silently got no body at all
// and rendered as nothing but its attachments (a stray hair floating where a
// person should be). On failure the entry is dropped so the next avatar
// retries instead of inheriting the corpse of the first one's bad luck.
// A hung fetch is worse than a failed one: it never rejects, so nothing
// retries and every avatar in the session waits on it forever (observed live
// -- ready:false with no error recorded, for minutes). Everything the avatar
// body needs is a static local file, so anything past a few seconds is a lost
// request, not a slow one.
const AVATAR_FETCH_TIMEOUT_MS = 8000;
function fetchAvatarJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), AVATAR_FETCH_TIMEOUT_MS);
  return fetch(url, { signal: ctl.signal })
    .then((r) => {
      if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
      return r.json();
    })
    .finally(() => clearTimeout(timer));
}

const avatarPartCache = new Map(); // 'head'|'upper_body'|'lower_body' -> Promise<THREE.BufferGeometry>
function loadAvatarPartGeometry(part) {
  let p = avatarPartCache.get(part);
  if (p) return p;
  p = fetchAvatarJson(`/avatar_data/${part}.json`)
    .then((data) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(data.position), 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(data.normal), 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(data.uv), 2));
      geo.setIndex(data.index);
      // Real per-vertex skin data extracted from the .llm files (see
      // scripts/content_tools/extract_avatar_web.py) -- a genuine 2-bone
      // blend skin, same as the C++ viewer itself uses, not an approximation.
      if (data.skinIndex && data.skinWeight) {
        geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(data.skinIndex, 4));
        geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(data.skinWeight, 4));
        geo.userData.jointNames = data.jointNames;
      }
      geo.userData.shared = true; // dispose-guards below must never free this
      return geo;
    })
    .catch((err) => {
      avatarPartCache.delete(part);
      throw err;
    });
  avatarPartCache.set(part, p);
  return p;
}

// Avatar skeleton (from avatar_skeleton.xml -- see extract_avatar_web.py):
// { order: [jointName...] (parents before children), joints: { name: {parent, pos} } }.
// Fetched once and shared; each avatar instance builds its own THREE.Bone
// tree from it (poses are per-instance, geometry/skeleton topology isn't).
let skeletonDataPromise = null;
function loadSkeletonData() {
  if (!skeletonDataPromise) {
    skeletonDataPromise = fetchAvatarJson('/avatar_data/skeleton.json')
      .catch((err) => { skeletonDataPromise = null; throw err; });   // never memoise a failure
  }
  return skeletonDataPromise;
}

// skeleton.json carries two kinds of joint. The <bone> tree is rotation-free
// at rest and needs only a position (the extractor asserts that). The 26
// collision volumes -- PELVIS, CHEST, L_UPPER_ARM, LEFT_PEC and the rest --
// additionally carry their own rest rotation and per-volume scale, and both
// matter: they are the joints "fitted mesh" rigs to, so a garment that
// follows the wearer's shape hangs almost entirely off them. Positions in
// the file are already in three's frame; rotation and scale are still in
// SL's, and are converted here the same way every other SL transform in this
// file is.
function buildBoneHierarchy(skeletonData) {
  const byName = new Map();
  for (const name of skeletonData.order) {
    const bone = new THREE.Bone();
    bone.name = name;
    const j = skeletonData.joints[name];
    const [x, y, z] = j.pos;
    bone.position.set(x, y, z);
    if (j.rotDeg) {
      const q = slEulerToQuat(j.rotDeg[0], j.rotDeg[1], j.rotDeg[2]);
      bone.quaternion.set(q[0], q[2], -q[1], q[3]);
    }
    // Scale swaps axes with the frame but never changes sign: it is a size,
    // not a direction.
    if (j.scale) bone.scale.set(j.scale[0], j.scale[2], j.scale[1]);
    bone.userData.restPos = bone.position.clone();   // joint overrides revert to this
    byName.set(name, bone);
  }
  let root = null;
  for (const name of skeletonData.order) {
    const parent = skeletonData.joints[name].parent;
    if (parent) byName.get(parent).add(byName.get(name));
    else root = byName.get(name);
  }
  root.updateMatrixWorld(true);
  return { root, byName };
}

// --------------------------------------------------------------------
// Attachment points -- an "attachment" (a rigid prim/mesh worn on the body,
// as opposed to the baked clothing textures bakeAvatarTextureCanvas paints
// on) is not just a linkset child of the avatar. SL positions it relative to
// a *named point* on the skeleton -- Chest, Right Hand, Spine, ... -- each
// with its own fixed offset and rotation from that joint, and the object's
// own reported position/rotation is relative to that point, not to the
// avatar's root. Without this table, every attachment was childed straight
// onto the avatar's root Group and its small joint-relative offset was
// applied as if it were root-relative instead -- landing wherever the root
// happens to be (often nowhere near the body part it was meant for) rather
// than on the avatar, which is what "attachments floating at the wrong spot
// / still sitting on the box that rezzed them" actually was.
//
// id -> {joint, pos: [x,y,z] meters in SL's frame, rotDeg: [roll,pitch,yaw]
// degrees}, transcribed from every <attachment_point> in
// indra/newview/character/avatar_lad.xml -- the same table every standard
// SL viewer uses. IDs 31-38 (Center/Top/Bottom/Left/Right) are HUD points
// parented to the wearer's own screen, not the skeleton; they have no
// meaning on anyone but the local camera, so they're left out on purpose --
// callers fall back to the plain avatar-root parenting for those.
const ATTACHMENT_POINTS = {
  1:  { joint: 'mChest',          pos: [ 0.15,  0,      -0.1  ], rotDeg: [0,  90, 90] },
  2:  { joint: 'mHead',           pos: [ 0,     0,       0.15 ], rotDeg: [0,   0, 90] },
  3:  { joint: 'mCollarLeft',     pos: [ 0,     0,       0.08 ], rotDeg: [0,   0,  0] },
  4:  { joint: 'mCollarRight',    pos: [ 0,     0,       0.08 ], rotDeg: [0,   0,  0] },
  5:  { joint: 'mWristLeft',      pos: [ 0,     0.08,   -0.02 ], rotDeg: [0,   0,  0] },
  6:  { joint: 'mWristRight',     pos: [ 0,    -0.08,   -0.02 ], rotDeg: [0,   0,  0] },
  7:  { joint: 'mFootLeft',       pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  8:  { joint: 'mFootRight',      pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  9:  { joint: 'mChest',          pos: [-0.15,  0,      -0.1  ], rotDeg: [0, -90, 90] },
  10: { joint: 'mPelvis',         pos: [ 0,     0,      -0.15 ], rotDeg: [0,   0,  0] },
  11: { joint: 'mHead',           pos: [ 0.12,  0,       0.001], rotDeg: [0,   0,  0] },
  12: { joint: 'mHead',           pos: [ 0.12,  0,      -0.04 ], rotDeg: [0,   0,  0] },
  13: { joint: 'mHead',           pos: [ 0.015, 0.08,    0.017], rotDeg: [0,   0,  0] },
  14: { joint: 'mHead',           pos: [ 0.015,-0.08,    0.017], rotDeg: [0,   0,  0] },
  15: { joint: 'mEyeLeft',        pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  16: { joint: 'mEyeRight',       pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  17: { joint: 'mHead',           pos: [ 0.1,   0,       0.05 ], rotDeg: [0,   0,  0] },
  18: { joint: 'mShoulderRight',  pos: [ 0.01, -0.13,    0.01 ], rotDeg: [0,   0,  0] },
  19: { joint: 'mElbowRight',     pos: [ 0,    -0.12,    0    ], rotDeg: [0,   0,  0] },
  20: { joint: 'mShoulderLeft',   pos: [ 0.01,  0.15,   -0.01 ], rotDeg: [0,   0,  0] },
  21: { joint: 'mElbowLeft',      pos: [ 0,     0.113,   0    ], rotDeg: [0,   0,  0] },
  22: { joint: 'mHipRight',       pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  23: { joint: 'mHipRight',       pos: [-0.017, 0.041,  -0.310], rotDeg: [0,   0,  0] },
  24: { joint: 'mKneeRight',      pos: [-0.044,-0.007,  -0.262], rotDeg: [0,   0,  0] },
  25: { joint: 'mHipLeft',        pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  26: { joint: 'mHipLeft',        pos: [-0.019,-0.034,  -0.310], rotDeg: [0,   0,  0] },
  27: { joint: 'mKneeLeft',       pos: [-0.044,-0.007,  -0.261], rotDeg: [0,   0,  0] },
  28: { joint: 'mPelvis',         pos: [ 0.092, 0.0,     0.088], rotDeg: [0,   0,  0] },
  29: { joint: 'mTorso',          pos: [ 0.104, 0.082,   0.247], rotDeg: [0,   0,  0] },
  30: { joint: 'mTorso',          pos: [ 0.104,-0.082,   0.247], rotDeg: [0,   0,  0] },
  39: { joint: 'mNeck',           pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  40: { joint: 'mRoot',           pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  41: { joint: 'mHandRing1Left',  pos: [-0.006, 0.019,  -0.002], rotDeg: [0,   0,  0] },
  42: { joint: 'mHandRing1Right', pos: [-0.006,-0.019,  -0.002], rotDeg: [0,   0,  0] },
  43: { joint: 'mTail1',          pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  44: { joint: 'mTail6',          pos: [-0.025, 0,       0    ], rotDeg: [0,   0,  0] },
  45: { joint: 'mWing4Left',      pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  46: { joint: 'mWing4Right',     pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  47: { joint: 'mFaceJaw',        pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  48: { joint: 'mFaceEar1Left',   pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  49: { joint: 'mFaceEar1Right',  pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  50: { joint: 'mFaceEyeAltLeft', pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  51: { joint: 'mFaceEyeAltRight',pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  52: { joint: 'mFaceTongueTip',  pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  53: { joint: 'mGroin',          pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  54: { joint: 'mHindLimb4Left',  pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
  55: { joint: 'mHindLimb4Right', pos: [ 0,     0,       0    ], rotDeg: [0,   0,  0] },
};

// Reproduces LLQuaternion::setQuat(roll, pitch, yaw) (indra/llmath/llquaternion.cpp)
// exactly, rather than trusting THREE.Euler's own axis-order semantics to line
// up with SL's -- this is the composition avatar_lad.xml's rotation="r p y"
// attributes are defined against. Returns [x, y, z, w] in SL's own frame;
// callers still owe it the usual SL->three swap (y and z trade places, y
// negates) that every other rotation/position in this file goes through.
function slEulerToQuat(rollDeg, pitchDeg, yawDeg) {
  const roll = rollDeg * Math.PI / 180 * 0.5, pitch = pitchDeg * Math.PI / 180 * 0.5, yaw = yawDeg * Math.PI / 180 * 0.5;
  const sx = Math.sin(roll), cx = Math.cos(roll);
  const sy = Math.sin(pitch), cy = Math.cos(pitch);
  const sz = Math.sin(yaw), cz = Math.cos(yaw);
  return [
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz + sx * sy * cz,
    cx * cy * cz - sx * sy * sz,
  ]; // [x, y, z, w]
}

// One pivot Object3D per (avatar, attachment point) -- the standard viewer's
// LLViewerJointAttachment: a fixed offset hanging off the named joint, which
// the actual worn object(s) then sit under at *their own* reported local
// offset. Shared so two things worn on the same point don't each bake a
// separate copy of the point's own transform.
const attachPivots = new Map(); // "avatarLocalId:attachPointId" -> THREE.Object3D
function getAttachPivot(avatarLocalId, avatarMesh, attachPoint) {
  const key = `${avatarLocalId}:${attachPoint}`;
  const existing = attachPivots.get(key);
  if (existing) return existing;
  const info = ATTACHMENT_POINTS[attachPoint];
  const bone = info && avatarMesh.userData.bones && avatarMesh.userData.bones.get(info.joint);
  if (!bone) return null;   // unknown point (HUD, unmapped) or bones not built yet
  const pivot = new THREE.Object3D();
  pivot.position.copy(simToThree(info.pos));
  const q = slEulerToQuat(info.rotDeg[0], info.rotDeg[1], info.rotDeg[2]);
  pivot.quaternion.set(q[0], q[2], -q[1], q[3]);
  bone.add(pivot);
  attachPivots.set(key, pivot);
  return pivot;
}

// Called once an avatar's real skinned body (and so its bones) finishes
// building. Any attachment that arrived earlier -- the common case, since
// the body is fetched async while attachments can land in the very same
// burst -- was parked directly on the avatar's root as a stopgap; this moves
// each one onto its proper joint pivot now that one exists. The object's own
// local position/rotation don't change: they were always meant to be
// relative to the attachment point, not the root, so only the container
// was ever wrong.
function rehomeAttachments(avatarLocalId, avatarMesh) {
  for (const [lid, st] of objectState) {
    if (st.isAvatar || st.parentId !== avatarLocalId) continue;
    const child = objectMeshes.get(lid);
    if (child) attachToAvatar(lid, child, avatarLocalId, avatarMesh, st.attachPoint);
  }
  // Rigged meshes (outfits, mesh bodies, hair) can only be skinned once the
  // bones exist, so anything worn on this avatar -- including child prims of
  // a worn linkset, whose parent is the attachment's root prim rather than
  // the avatar itself -- was built as a static prim so far. Upgrade them.
  for (const [lid, st] of objectState) {
    if (st.isAvatar) continue;
    const m = objectMeshes.get(lid);
    if (m && m.userData._meshId && riggedHostFor(lid) === avatarMesh) refreshRiggedMesh(m);
  }
}

// HUD attachments (avatar_lad.xml points 31-38: Center 2, Top Right, ...,
// Bottom Left) are drawn on the wearer's own screen, never on the body. A
// sim normally withholds other people's HUDs, but anything that does arrive
// -- an NPC's, or the player's own once its attachments resolve -- must not
// be rendered as a prim glued to the avatar: that is exactly the "giant
// panel stuck to the NPC" look.
const HUD_ATTACH_MIN = 31, HUD_ATTACH_MAX = 38;
// Points that sit on the head: once real hair/hat/mask geometry is worn
// there, the stand-in hair blob makeAvatarMesh puts on mSkull only pokes
// through it.
const HEAD_JOINTS = new Set(['mHead', 'mSkull']);

// The player's own avatar never gets an objectMeshes entry (upsertObject
// bails out early for isSelf), yet its attachments still arrive with
// parentId set to that avatar's localId -- so they used to sit at their raw
// joint offset next to the region origin. Both lookups below make the self
// avatar answer as a parent like any other.
function isAvatarLocalId(id) {
  if (!id) return false;
  if (selfLocalId && id === selfLocalId) return true;
  return !!objectState.get(id)?.isAvatar;
}
function avatarMeshForLocalId(id) {
  if (!id) return null;
  if (selfLocalId && id === selfLocalId) return selfAvatarMesh;
  return objectMeshes.get(id) || null;
}

// Parent a worn object onto its avatar: the joint pivot for a known point
// when the bones exist, the avatar root otherwise (rehomeAttachments fixes
// that up later). Returns the container actually used.
function attachToAvatar(childId, childMesh, avatarLocalId, avatarMesh, attachPoint) {
  const pivot = attachPoint ? getAttachPivot(avatarLocalId, avatarMesh, attachPoint) : null;
  const target = pivot || avatarMesh;
  if (childMesh.parent !== target) target.add(childMesh);
  const info = ATTACHMENT_POINTS[attachPoint];
  if (info && HEAD_JOINTS.has(info.joint) && avatarMesh.userData.hairMesh) { logHair('attach head #' + childId, avatarLocalId, avatarMesh.userData.hairMesh, false); avatarMesh.userData.hairMesh.visible = false; }
  childMesh.userData._hud = attachPoint >= HUD_ATTACH_MIN && attachPoint <= HUD_ATTACH_MAX;
  if (childMesh.userData._hud) childMesh.visible = false;
  return target;
}

// The avatar a rigged mesh should be skinned to, or null when it isn't worn
// (rezzed in-world a rigged mesh renders as a plain static mesh, exactly as
// in SL) or the wearer's bones aren't built yet. Walks up the linkset: a
// child prim of a worn linkset is parented to the attachment's root prim,
// which in turn is parented to the avatar.
function riggedHostFor(localId) {
  let id = localId;
  for (let depth = 0; depth < 8; depth++) {
    const st = objectState.get(id);
    const parentId = st ? st.parentId : 0;
    if (!parentId) return null;
    if (isAvatarLocalId(parentId)) {
      const av = avatarMeshForLocalId(parentId);
      return av && av.userData.ready && av.userData.bones ? av : null;
    }
    id = parentId;
  }
  return null;
}

// Client-Side Avatar Texture Baker: bakes high quality clothing + skin onto HTML5 canvas
function bakeAvatarTextureCanvas(type, sex = 'U') {
  sex = (sex || 'U').toUpperCase();
  if (!['M', 'F', 'U'].includes(sex)) sex = 'U';
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');

  if (type === 'head') {
    // 1. Base skin
    ctx.fillStyle = '#ebc3af';
    ctx.fillRect(0, 0, 512, 512);

    // 2. Scalp / Hairline top & sides
    ctx.fillStyle = sex === 'F' ? '#5a3a1a' : (sex === 'M' ? '#3a2a1a' : '#4a3520');
    ctx.fillRect(0, 0, 512, 95);
    ctx.fillRect(0, 0, 75, 512);
    ctx.fillRect(437, 0, 75, 512);

    // 3. Face features (subtle shading, nose, lips, eyebrows, blush)
    // Cheeks / Blush
    ctx.fillStyle = 'rgba(235, 150, 140, 0.25)';
    ctx.beginPath(); ctx.arc(195, 260, 35, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(317, 260, 35, 0, Math.PI * 2); ctx.fill();

    // Eye sockets
    ctx.fillStyle = 'rgba(195, 150, 130, 0.35)';
    ctx.beginPath(); ctx.ellipse(220, 185, 20, 12, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(292, 185, 20, 12, 0, 0, Math.PI * 2); ctx.fill();

    // Eyebrows
    ctx.strokeStyle = '#422818';
    ctx.lineWidth = sex === 'F' ? 3 : 5;
    ctx.beginPath(); ctx.arc(220, 180, 24, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();
    ctx.beginPath(); ctx.arc(292, 180, 24, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();

    // Nose bridge & tip
    ctx.fillStyle = 'rgba(185, 140, 120, 0.4)';
    ctx.fillRect(253, 195, 6, 65);
    ctx.beginPath(); ctx.arc(256, 265, 8, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#8c5248';
    ctx.beginPath(); ctx.arc(247, 267, 2.5, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(265, 267, 2.5, 0, Math.PI * 2); ctx.fill();

    // Lips
    ctx.fillStyle = sex === 'F' ? '#c46268' : '#b87570';
    ctx.beginPath();
    ctx.moveTo(234, 305);
    ctx.quadraticCurveTo(256, 296, 278, 305);
    ctx.quadraticCurveTo(256, 318, 234, 305);
    ctx.fill();
    ctx.strokeStyle = '#8a4040';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(234, 305); ctx.lineTo(278, 305); ctx.stroke();

    // Neck shadow at bottom
    ctx.fillStyle = 'rgba(180, 135, 115, 0.35)';
    ctx.fillRect(100, 420, 312, 92);
  } else if (type === 'upper') {
    // Colors per sex
    const shirtColor = sex === 'M' ? '#23385d' : (sex === 'F' ? '#1d635c' : '#314454');
    const shirtDark = sex === 'M' ? '#16243d' : (sex === 'F' ? '#12413c' : '#202c37');
    const skinTone = '#ebc3af';
    const skinShadow = '#d2a38e';

    // 1. Fill base shirt
    ctx.fillStyle = shirtColor;
    ctx.fillRect(0, 0, 512, 512);

    // 2. Add subtle fabric weave texture
    ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
    for (let y = 0; y < 512; y += 4) ctx.fillRect(0, y, 512, 1);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.04)';
    for (let x = 0; x < 512; x += 4) ctx.fillRect(x, 0, 1, 512);

    // 3. Neck / Collar skin opening (top center)
    const neckDepth = sex === 'F' ? 105 : 75;
    ctx.fillStyle = skinTone;
    ctx.beginPath();
    ctx.moveTo(180, 0);
    ctx.lineTo(332, 0);
    ctx.quadraticCurveTo(256, neckDepth * 1.3, 180, 0);
    ctx.fill();

    // Neck shadow
    ctx.fillStyle = skinShadow;
    ctx.beginPath();
    ctx.moveTo(210, 0);
    ctx.lineTo(302, 0);
    ctx.quadraticCurveTo(256, 40, 210, 0);
    ctx.fill();

    // Collar trim
    ctx.strokeStyle = shirtDark;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(180, 0);
    ctx.quadraticCurveTo(256, neckDepth * 1.3, 332, 0);
    ctx.stroke();

    // 4. Style lines / seams
    if (sex === 'M') {
      // Placket & buttons
      ctx.strokeStyle = shirtDark;
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(256, 85); ctx.lineTo(256, 175); ctx.stroke();
      ctx.fillStyle = '#dddddd';
      for (const by of [105, 135, 165]) {
        ctx.beginPath(); ctx.arc(256, by, 3.5, 0, Math.PI * 2); ctx.fill();
      }
    } else if (sex === 'F') {
      // Princess seams / contour lines
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.18)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(175, 160, 70, Math.PI * 1.7, Math.PI * 0.4); ctx.stroke();
      ctx.beginPath(); ctx.arc(337, 160, 70, Math.PI * 0.6, Math.PI * 1.3); ctx.stroke();
    } else {
      // Sporty side seam accents
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.2)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(200, 75); ctx.lineTo(200, 480); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(312, 75); ctx.lineTo(312, 480); ctx.stroke();
    }

    // 5. Sleeve cuffs (arms: x: 100..412, y: 340..360)
    ctx.fillStyle = shirtDark;
    ctx.fillRect(100, 345, 140, 6);
    ctx.fillRect(272, 345, 140, 6);

    // 6. Hands area (x: 340..512, y: 310..512) - pure skin
    ctx.fillStyle = skinTone;
    ctx.fillRect(340, 310, 172, 202);
    // Wrist cuff border
    ctx.fillStyle = shirtDark;
    ctx.fillRect(340, 310, 172, 8);
    // Palm / finger creases
    ctx.strokeStyle = skinShadow;
    ctx.lineWidth = 2;
    for (let fy = 360; fy <= 480; fy += 25) {
      ctx.beginPath(); ctx.moveTo(360, fy); ctx.lineTo(490, fy); ctx.stroke();
    }
  } else if (type === 'lower') {
    // Jeans / Pants Colors
    const denimBase = sex === 'M' ? '#20375a' : (sex === 'F' ? '#1a273b' : '#27384c');
    const denimDark = sex === 'M' ? '#14233a' : (sex === 'F' ? '#101824' : '#182432');
    const stitchColor = '#c89a4e';

    // 1. Base Pants
    ctx.fillStyle = denimBase;
    ctx.fillRect(0, 0, 512, 512);

    // 2. Denim texture lines
    ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
    for (let y = 0; y < 512; y += 3) ctx.fillRect(0, y, 390, 1);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.04)';
    for (let x = 0; x < 390; x += 3) ctx.fillRect(x, 0, 1, 512);

    // 3. Leather Belt at Waistband (y: 0..28, x: 0..390)
    ctx.fillStyle = '#241912';
    ctx.fillRect(0, 0, 390, 28);
    ctx.fillStyle = '#0f0a07';
    ctx.fillRect(0, 26, 390, 3);
    // Belt loops
    ctx.fillStyle = '#3a271c';
    for (const lx of [40, 110, 180, 250, 320]) {
      ctx.fillRect(lx, 0, 8, 28);
      ctx.fillStyle = stitchColor;
      ctx.fillRect(lx, 0, 1, 28);
      ctx.fillRect(lx + 7, 0, 1, 28);
      ctx.fillStyle = '#3a271c';
    }
    // Belt Buckle at center
    ctx.fillStyle = '#d4af37';
    ctx.fillRect(180, 4, 30, 20);
    ctx.fillStyle = '#241912';
    ctx.fillRect(185, 8, 20, 12);
    ctx.fillStyle = '#b89025';
    ctx.fillRect(194, 4, 2, 20);

    // 4. Pockets & Seams
    ctx.strokeStyle = stitchColor;
    ctx.lineWidth = 2;
    // Front curve pockets
    ctx.beginPath(); ctx.arc(30, 28, 65, 0, Math.PI * 0.5); ctx.stroke();
    ctx.beginPath(); ctx.arc(360, 28, 65, Math.PI * 0.5, Math.PI); ctx.stroke();
    // Fly seam
    ctx.beginPath(); ctx.moveTo(195, 28); ctx.lineTo(195, 120); ctx.stroke();
    // Inseams & Outseams
    ctx.strokeStyle = denimDark;
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(195, 120); ctx.lineTo(195, 512); ctx.stroke();
    ctx.strokeStyle = stitchColor;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(10, 30); ctx.lineTo(10, 512); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(380, 30); ctx.lineTo(380, 512); ctx.stroke();

    // 5. Knee fade highlights (y: 220..280)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.beginPath(); ctx.ellipse(100, 250, 38, 28, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(290, 250, 38, 28, 0, 0, Math.PI * 2); ctx.fill();

    // 6. Shoes / Boots area (x: 390..512, y: 0..385)
    ctx.fillStyle = '#181818';
    ctx.fillRect(390, 0, 122, 385);
    // Rubber sole border
    ctx.fillStyle = '#e2e2e8';
    ctx.fillRect(390, 365, 122, 20);
    ctx.fillRect(498, 0, 14, 385);
    // Shoe laces
    ctx.strokeStyle = '#c0c0c8';
    ctx.lineWidth = 2.5;
    for (let sy = 45; sy <= 320; sy += 35) {
      ctx.beginPath(); ctx.moveTo(420, sy); ctx.lineTo(480, sy + 15); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(480, sy); ctx.lineTo(420, sy + 15); ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  tex.userData = { shared: true, isBaked: true };
  return tex;
}

// Shared cache for baked clothing and appearance textures so the avatar
// is immediately and decently clothed on frame 0 (before login / CAPS bakes arrive).
const defaultAvatarTextures = new Map();
function getDefaultAvatarTexture(type, sex = 'U') {
  sex = (sex || 'U').toUpperCase();
  if (!['M', 'F', 'U'].includes(sex)) sex = 'U';
  const key = `${type}_${sex}`;
  if (defaultAvatarTextures.has(key)) return defaultAvatarTextures.get(key);

  const tex = bakeAvatarTextureCanvas(type, sex);
  defaultAvatarTextures.set(key, tex);
  return tex;
}

// Avatars read far darker than the sunlit world around them: they sit in their
// own shadow and mostly face away from the sun. Add a fraction of the albedo
// as emission (a flat fill, following the map) to every avatar body and
// worn-rig material.
// ?avfill=N (0-3) overrides it. 2.2 glowed: avatars came out washed out.
const AVATAR_FILL = (() => {
  const v = parseFloat(new URLSearchParams(location.search).get('avfill'));
  return Number.isFinite(v) && v >= 0 && v <= 3 ? v : 0.9;
})();
function liftAvatarMaterial(m) {
  if (!m || m.userData._avatarLift) return m;
  m.userData._avatarLift = true;
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (shader, r) => {
    if (prev) prev(shader, r);
    shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>',
      '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * ' + AVATAR_FILL.toFixed(2) + ';');
  };
  const prevKey = m.customProgramCacheKey ? m.customProgramCacheKey.bind(m) : () => '';
  m.customProgramCacheKey = () => prevKey() + '|avfill';
  m.needsUpdate = true;
  return m;
}

// Worn attachments are ordinary prim materials (cached, shared) attached after the
// avatar is built, so no single construction path sees them all. Sweep every
// avatar's subtree a couple of times a second instead.
let avatarDrawOrderCounter = 0;
function liftAvatarTrees() {
  const lift = (root) => { if (!root) return; root.traverse((o) => {
    if (!o.material) return;
    // three sorts see-through surfaces by distance from the camera to each object's
    // origin. Every worn layer has nearly the same origin, so walking keeps swapping
    // their draw order and straps flash on and off the body. A fixed order per mesh stops
    // that. Negative: before the world's own see-through surfaces, so a window in front
    // of an avatar still draws over it instead of hiding it.
    if (o.userData._avatarDrawOrder === undefined) {
      o.userData._avatarDrawOrder = ++avatarDrawOrderCounter;
      o.renderOrder = -80 + o.userData._avatarDrawOrder * 0.0001;   // after the sky (-100) and sun (-90)
    }
    // Worn prims, sculpts and mesh nodes take no shadow, like the skinned body (see
    // makeSkinned): the shadow map is redrawn every SHADOW_UPDATE_EVERY frames, so a
    // moving attachment was shaded by its own shadow from a frame ago and hair, head
    // and shoulders flashed dark -- worse when flying, the lag covers more distance.
    if (o.isMesh) o.receiveShadow = false;
    for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
      if (m && m.isMeshStandardMaterial) liftAvatarMaterial(m);
    }
  }); };
  try { lift(selfAvatarMesh); } catch {}
  try { for (const m of avatarMeshByFullId.values()) lift(m); } catch {}
}

function makeAvatarMesh(skinColor, sex = 'U', onBodyReady) {
  const group = new THREE.Group();
  sex = (sex || 'U').toUpperCase();
  if (!['M','F','U'].includes(sex)) sex = 'U';

  const headTex = getDefaultAvatarTexture('head', sex);
  const upperTex = getDefaultAvatarTexture('upper', sex);
  const lowerTex = getDefaultAvatarTexture('lower', sex);

  // alphaTest: a server bake carries the wearer's alpha layers -- the parts
  // of the system body hidden under a mesh body or mesh clothing are baked
  // fully transparent. Ignoring that alpha drew the system skin straight
  // through the outfit, so a mesh-body avatar showed a bare classic body
  // overlapping its real one.
  const headMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: headTex,
    roughness: 0.6,
    metalness: 0.0,
    side: THREE.DoubleSide,
    alphaTest: 0.5,
  });
  const upperMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: upperTex,
    roughness: 0.65,
    metalness: 0.0,
    side: THREE.DoubleSide,
    alphaTest: 0.5,
  });
  const lowerMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: lowerTex,
    roughness: 0.75,
    metalness: 0.0,
    side: THREE.DoubleSide,
    alphaTest: 0.5,
  });
  liftAvatarMaterial(headMat); liftAvatarMaterial(upperMat); liftAvatarMaterial(lowerMat);
  const hairMat = new THREE.MeshStandardMaterial({ color: sex==='F' ? 0x5a3a1a : sex==='M' ? 0x3a2a1a : 0x4a3520, roughness: 0.8 });
  const eyeWhiteMat = new THREE.MeshStandardMaterial({ color: 0xfafafa, roughness: 0.3 });
  const irisMat = new THREE.MeshStandardMaterial({ color: 0x4a7a96, roughness: 0.3 });
  const pupilMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.2 });

  // The real mesh's "forward" (face direction) lands on the remapped local
  // +X axis (confirmed from avatar_skeleton.xml: the nose/face sit at
  // increasing sim-X), but this app's movement/camera code treats -Z as
  // forward at yaw=0. Rotate the body 90 deg here, once, so the avatar
  // faces the same way the camera/movement direction does.
  const bodyGroup = new THREE.Group();
  bodyGroup.rotation.y = Math.PI / 2;
  group.add(bodyGroup);

  const ud = { isRealAvatar: true, headMat, upperMat, lowerMat, hairMat, eyeMats: [eyeWhiteMat, irisMat, pupilMat], sex, bones: null, ready: false };
  group.userData = ud;

  function buildAvatarBody() {
  return Promise.all([
    loadSkeletonData(),
    loadAvatarPartGeometry('head'),
    loadAvatarPartGeometry('upper_body'),
    loadAvatarPartGeometry('lower_body'),
  ]).then(([skelData, headGeo, upperGeo, lowerGeo]) => {
    if (ud.ready) return;   // a retry raced the original; only build once
    const { root, byName } = buildBoneHierarchy(skelData);
    bodyGroup.add(root);

    function makeSkinned(geo, mat) {
      const bones = geo.userData.jointNames.map((n) => byName.get(n));
      const mesh = new THREE.SkinnedMesh(geo, mat);
      // Casts onto the ground but takes no shadow itself: the shadow map is redrawn
      // every SHADOW_UPDATE_EVERY frames, so while moving the body was shaded by its
      // own shadow from a frame ago and the head and shoulders flashed dark.
      mesh.castShadow = true; mesh.receiveShadow = false;
      // three.js freezes a skinned mesh's culling sphere from the bind pose,
      // so once the bones move away from it (walk, fly, sit, scaled shape) the
      // body gets frustum-culled while it is plainly on screen -- the avatar
      // blinking out. The per-avatar cull in the frame loop already gates it.
      mesh.frustumCulled = false;
      mesh.bind(new THREE.Skeleton(bones));
      return mesh;
    }
    const headSkin = makeSkinned(headGeo, headMat);
    bodyGroup.add(headSkin);
    bodyGroup.add(makeSkinned(upperGeo, upperMat));
    bodyGroup.add(makeSkinned(lowerGeo, lowerMat));

    // Sex-specific bone scaling for silhouette distinction
    if (sex === 'F') {
      if (byName.get('mShoulderLeft')) byName.get('mShoulderLeft').scale.set(0.92, 0.95, 0.92);
      if (byName.get('mShoulderRight')) byName.get('mShoulderRight').scale.set(0.92, 0.95, 0.92);
      if (byName.get('mChest')) byName.get('mChest').scale.set(1.04, 0.96, 1.0);
      if (byName.get('mPelvis')) byName.get('mPelvis').scale.set(1.05, 1.0, 1.05);
    } else if (sex === 'M') {
      if (byName.get('mShoulderLeft')) byName.get('mShoulderLeft').scale.set(1.08, 1.02, 1.08);
      if (byName.get('mShoulderRight')) byName.get('mShoulderRight').scale.set(1.08, 1.02, 1.08);
      if (byName.get('mChest')) byName.get('mChest').scale.set(1.06, 1.02, 1.02);
      if (byName.get('mPelvis')) byName.get('mPelvis').scale.set(0.96, 1.0, 0.96);
    }

    // Hair/eyes hang off the real mSkull/mEyeLeft/mEyeRight joints
        const hairRadius = sex === 'F' ? 0.114 : (sex === 'M' ? 0.103 : 0.106);
    const hairPhi = sex === 'F' ? Math.PI * 0.68 : (sex === 'M' ? Math.PI * 0.56 : Math.PI * 0.60);
    const hairGeo = new THREE.SphereGeometry(hairRadius, 20, 14, 0, Math.PI * 2, 0, hairPhi);
    const hair = new THREE.Mesh(hairGeo, hairMat);
    hair.position.set(0.005, sex === 'F' ? 0.024 : 0.028, 0);
    hair.castShadow = true;
    byName.get('mSkull').add(hair);
    ud.hairMesh = hair;
    // The scalp is skinned across mNeck/mHead/mSkull, but a rigid child of mSkull
    // follows only mSkull, so the cap slid over the forehead on every walk head-bob
    // (the bald flicker). Skin the cap with the weights of the nearest scalp vertex
    // so both deform together; keep the rigid cap if the spaces do not line up.
    try {
      bodyGroup.updateMatrixWorld(true);
      const toBody = new THREE.Matrix4().copy(bodyGroup.matrixWorld).invert().multiply(byName.get('mSkull').matrixWorld);
      const hg = hairGeo.clone();
      hg.translate(hair.position.x, hair.position.y, hair.position.z);
      hg.applyMatrix4(toBody);
      const hp = hg.attributes.position, pp = headGeo.attributes.position;
      const si = headGeo.attributes.skinIndex, sw = headGeo.attributes.skinWeight;
      const idx = new Uint16Array(hp.count * 4), wt = new Float32Array(hp.count * 4);
      let far = 0;
      for (let i = 0; i < hp.count; i++) {
        let best = 0, bd = Infinity;
        for (let j = 0; j < pp.count; j++) {
          const dx = hp.getX(i) - pp.getX(j), dy = hp.getY(i) - pp.getY(j), dz = hp.getZ(i) - pp.getZ(j);
          const d = dx * dx + dy * dy + dz * dz;
          if (d < bd) { bd = d; best = j; }
        }
        far = Math.max(far, Math.sqrt(bd));
        idx[i * 4] = si.getX(best); idx[i * 4 + 1] = si.getY(best); idx[i * 4 + 2] = si.getZ(best); idx[i * 4 + 3] = si.getW(best);
        wt[i * 4] = sw.getX(best); wt[i * 4 + 1] = sw.getY(best); wt[i * 4 + 2] = sw.getZ(best); wt[i * 4 + 3] = sw.getW(best);
      }
      if (far > 0.15) throw new Error('hair/head space mismatch ' + far.toFixed(3));
      hg.setAttribute('skinIndex', new THREE.BufferAttribute(idx, 4));
      hg.setAttribute('skinWeight', new THREE.BufferAttribute(wt, 4));
      const skinHair = new THREE.SkinnedMesh(hg, hairMat);
      skinHair.castShadow = true; skinHair.receiveShadow = false; skinHair.frustumCulled = false;
      skinHair.bind(headSkin.skeleton, headSkin.bindMatrix);
      hair.parent.remove(hair);
      hairGeo.dispose();
      bodyGroup.add(skinHair);
      ud.hairMesh = skinHair;
      console.log('[hair] skinned to scalp weights, max gap', far.toFixed(3));
    } catch (e) {
      console.warn('[hair] rigid cap kept:', e.message);
    }

    const eyeWhiteGeo = new THREE.SphereGeometry(0.014, 10, 8);
    const irisGeo = new THREE.SphereGeometry(0.007, 8, 6);
    const pupilGeo = new THREE.SphereGeometry(0.0035, 6, 4);
    function makeEye(jointName) {
      const bone = byName.get(jointName);
      const white = new THREE.Mesh(eyeWhiteGeo, eyeWhiteMat); white.castShadow = true; bone.add(white);
      const iris = new THREE.Mesh(irisGeo, irisMat); iris.position.x = 0.010; bone.add(iris);
      const pupil = new THREE.Mesh(pupilGeo, pupilMat); pupil.position.x = 0.013; bone.add(pupil);
    }
    makeEye('mEyeLeft');
    makeEye('mEyeRight');

    ud.bones = byName;
    ud.rootBone = root;
    ud.bodyError = null;
    ud.ready = true;
    // Bones didn't exist until this line, so anything this avatar wears that
    // arrived before now (very likely -- see rehomeAttachments) is still
    // sitting on the plain root fallback. Move it onto its real joint pivot.
    if (onBodyReady) onBodyReady();
  }).catch((err) => {
    // Retry a couple of times before giving up: the assets are static and
    // local, so a failure here is a blip, not a verdict, and an avatar that
    // gives up on the first one stays bodiless for the whole session.
    ud.bodyError = String(err && err.message || err);
    console.error('[avatar] failed to load real skinned body mesh', err);
    const attempt = (ud.bodyAttempts = (ud.bodyAttempts || 0) + 1);
    setTimeout(buildAvatarBody, Math.min(400 * attempt, 5000));
  });
  }
  buildAvatarBody();

  return group;
}

// --------------------------------------------------------------------
// Procedural pose -- real bone rotations now that the mesh is genuinely
// skinned (see makeAvatarMesh), not the old rigid torso-bob illusion.
// Bind pose is the SL T-pose. Per skeleton.json (avatar_skeleton.xml),
// the shoulder->elbow local offset is (0,0,-0.248) on the left but
// (0,0,+0.248) on the right -- the rig is built mirror-image, not with
// identical local axes on both sides -- so the local-X rotation that
// swings the arm from "out to the side" down to "hanging down" has to be
// -90 degrees on the left and +90 on the right; using the same sign on
// both (an early version of this code did) sent one arm down and flung
// the other one straight up. The relative L/R phase offsets added on top
// for the walk swing don't need mirroring themselves -- verified visually
// (see conversation) that a positive delta on both sides already moves
// them in opposite real-world directions, which is what a natural
// opposite-arm swing needs. Hip/knee (leg) offsets are NOT mirrored this
// way (both legs hang along local -Y), so they need no such correction.
// --------------------------------------------------------------------
const SHOULDER_DOWN_L = -Math.PI / 2;
const SHOULDER_DOWN_R = Math.PI / 2;

function poseAvatar(bones, phase, mode) {
  const shoulderL = bones.get('mShoulderLeft'), shoulderR = bones.get('mShoulderRight');
  const elbowL = bones.get('mElbowLeft'), elbowR = bones.get('mElbowRight');
  const hipL = bones.get('mHipLeft'), hipR = bones.get('mHipRight');
  const kneeL = bones.get('mKneeLeft'), kneeR = bones.get('mKneeRight');
  const chest = bones.get('mChest');
  if (!shoulderL || !shoulderR) return;

  if (mode === 'walk') {
    const swing = Math.sin(phase);
    // Swinging a limb fore/aft has to happen on local Z, not local X: the
    // bodyGroup's 90-degree yaw correction (see makeAvatarMesh) means local
    // X now lines up with world Z (forward/back for a yaw=0 avatar) only
    // after that correction, but a raw hip/knee/elbow bone still has its
    // OWN local X/Z from the unrotated skeleton data, and rotating those
    // about local X moves the limb in the world X/Y (lateral/vertical)
    // plane -- sideways, not forward -- while local Z moves it in world
    // Y/Z (vertical/fore-aft), which is the walk swing we actually want.
    // Verified by measuring world-space bone displacement per axis rather
    // than guessing from the geometry (see conversation). The shoulder's
    // base "hang down" offset is a separate, one-time transition from the
    // T-pose's sideways-extended arm and genuinely does belong on local X
    // (confirmed the same way); once hanging, the fore/aft swing on top of
    // it has to go on local Y instead, by the same axis-remapping logic.
    hipL.rotation.z = -swing * 0.55;
    hipR.rotation.z = swing * 0.55;
    kneeL.rotation.z = Math.max(0, swing) * 0.8;
    kneeR.rotation.z = Math.max(0, -swing) * 0.8;
    // arms swing opposite the same-side leg, elbows bend a bit on the
    // forward swing so the arc doesn't look like a stiff pendulum
    shoulderL.rotation.x = SHOULDER_DOWN_L;
    shoulderR.rotation.x = SHOULDER_DOWN_R;
    shoulderL.rotation.y = -swing * 0.5;
    shoulderR.rotation.y = swing * 0.5;
    elbowL.rotation.y = 0.15 + Math.max(0, -swing) * 0.35;
    elbowR.rotation.y = -(0.15 + Math.max(0, swing) * 0.35);
    if (chest) chest.rotation.x = Math.abs(swing) * 0.04;
  } else if (mode === 'run') {
    // Same axes as the walk: wider stride, knees driven up and back, arms
    // bent and pumping, torso leaning into it -- readable as a run at a glance.
    const swing = Math.sin(phase);
    hipL.rotation.z = -swing * 0.95;
    hipR.rotation.z = swing * 0.95;
    kneeL.rotation.z = 0.25 + Math.max(0, swing) * 1.5;
    kneeR.rotation.z = 0.25 + Math.max(0, -swing) * 1.5;
    shoulderL.rotation.x = SHOULDER_DOWN_L;
    shoulderR.rotation.x = SHOULDER_DOWN_R;
    shoulderL.rotation.y = -swing * 0.9;
    shoulderR.rotation.y = swing * 0.9;
    elbowL.rotation.y = 1.0 + Math.max(0, -swing) * 0.4;
    elbowR.rotation.y = -(1.0 + Math.max(0, swing) * 0.4);
    if (chest) chest.rotation.x = 0.2 + Math.abs(swing) * 0.05;
  } else if (mode === 'fly') {
    shoulderL.rotation.x = SHOULDER_DOWN_L * 0.35;
    shoulderR.rotation.x = SHOULDER_DOWN_R * 0.35;
    elbowL.rotation.x = 0.3;
    elbowR.rotation.x = -0.3;
    hipL.rotation.x = hipR.rotation.x = -0.2;
    kneeL.rotation.x = kneeR.rotation.x = 0.15;
    if (chest) chest.rotation.x = 0.35;
  } else {
    // idle: relaxed hang, gentle breathing sway
    const breathe = Math.sin(phase * 0.35) * 0.01;
    shoulderL.rotation.x = SHOULDER_DOWN_L + breathe;
    shoulderR.rotation.x = SHOULDER_DOWN_R + breathe;
    elbowL.rotation.x = 0.1;
    elbowR.rotation.x = -0.1;
    hipL.rotation.x = hipR.rotation.x = 0;
    kneeL.rotation.x = kneeR.rotation.x = 0;
    if (chest) chest.rotation.x = breathe * 0.5;
  }
}

function applyBakedTextures(mesh, tex) {
  if (!mesh.userData.isRealAvatar) return;
  const { headMat, upperMat, lowerMat } = mesh.userData;
  const priority = mesh === selfAvatarMesh ? 0 : 1;
  const isValid = (id) => id && id !== '00000000-0000-0000-0000-000000000000';
  if (isValid(tex.head)) loadTexture(tex.head, (t) => { headMat.map = t; headMat.color.set(0xffffff); headMat.needsUpdate = true; }, priority);
  if (isValid(tex.upper)) loadTexture(tex.upper, (t) => { upperMat.map = t; upperMat.color.set(0xffffff); upperMat.needsUpdate = true; }, priority);
  if (isValid(tex.lower)) loadTexture(tex.lower, (t) => { lowerMat.map = t; lowerMat.color.set(0xffffff); lowerMat.needsUpdate = true; }, priority);
}

const avatarMeshByFullId = new Map();
const avatarNameSprites = new Map(); // localId -> { sprite, name }
// agent uuid -> display name, resolved by the bridge through the
// GetDisplayNames capability (LLUDP only ever carries the legacy name).
const displayNames = new Map();
const avatarTexByFullId = new Map();
window.avatarTexByFullId = avatarTexByFullId; // console debugging: copy(JSON.stringify([...avatarTexByFullId]))
// A linkset's child prims report a position relative to their root, and the
// sim doesn't guarantee the root prim's own update arrives first -- when a
// child's parent hasn't rezzed yet we park it here (still visible, sitting
// at its raw offset near scene origin) and re-parent it for real once the
// root mesh actually gets created. Without this a linkset whose child
// happens to arrive first (e.g. a door frame before the door itself) stays
// misplaced at the wrong spot forever, since nothing else ever revisits it.
const pendingChildren = new Map(); // parentLocalId -> Set(childLocalId)
// An instanced prim is only a proxy: its geometry is the shared unit box and
// its real size lives in mesh.scale. Three.js multiplies a child's transform
// by its parent's, so anything parented to that proxy -- a linkset child, an
// attachment, an avatar seated on it -- inherits the prim's size on top of its
// own and comes out giant (a seated NPC on a wide platform rendered as a
// building-sized body wrapped around the prim). Handing the parent its own
// baked-to-scale geometry back puts its scale at 1, which is what every
// child's own transform already assumes.
function prepareParentForChildren(parentLocalId, parentMesh) {
  if (parentMesh && parentMesh.userData._instanceKey) unInstance(parentLocalId, parentMesh);
}

// World placement for a prim or avatar from its sim pos/rot. `seat` is the
// seat mesh for a seated avatar (pos/rot seat-relative), else null.
function placeAvatarOrPrim(mesh, isAvatar, simPos, simRot, seat) {
  const pos = simToThree(simPos);
  let rotDone = false;
  if (seat) rotDone = resolveSeatRelative(seat, simRot, pos, mesh.quaternion);
  // No height offset: the sim's agent position is what selfAvatarMesh is
  // drawn at too (playerPos = server pos, see the self branch of animate),
  // and both use the same body. The old `pos.y -= 0.8` here put every other
  // avatar -- NPCs included -- 0.8m lower than the same position drawn for
  // ourselves, i.e. sunk into the floor.
  mesh.position.copy(pos);
  if (simRot && !rotDone) mesh.quaternion.set(simRot[0], simRot[2], -simRot[1], simRot[3]);
  if (isAvatar && simRot) mesh.quaternion.multiply(AVATAR_FACING_FIX);
}

function reconcileChildren(parentLocalId) {
  const kids = pendingChildren.get(parentLocalId);
  if (!kids) return;
  const parentMesh = avatarMeshForLocalId(parentLocalId);
  if (!parentMesh) return;
  const parentIsAvatar = isAvatarLocalId(parentLocalId);
  for (const childId of kids) {
    const childMesh = objectMeshes.get(childId);
    if (!childMesh) continue;
    const childSt = objectState.get(childId);
    if (childSt && childSt.isAvatar) {
      // Avatar that sat down before its seat streamed in: it was placed at
      // the raw seat-relative offset; resolve it now that the seat exists.
      if (childSt.parentId === parentLocalId && childSt.pos) {
        placeAvatarOrPrim(childMesh, true, childSt.pos, childSt.rot, parentMesh);
      }
      continue;
    }
    prepareParentForChildren(parentLocalId, parentMesh);
    if (parentIsAvatar) attachToAvatar(childId, childMesh, parentLocalId, parentMesh, objectState.get(childId)?.attachPoint || 0);
    else if (childMesh.parent !== parentMesh) parentMesh.add(childMesh);
  }
  pendingChildren.delete(parentLocalId);
}

// sex selection persisted — chooser in login form
function getSelectedSex() {
  const el = document.getElementById('sex');
  const v = el ? el.value : localStorage.getItem('craftstorm_sex');
  return (v && ['M','F','U'].includes(v)) ? v : 'U';
}
let selectedSex = localStorage.getItem('craftstorm_sex') || 'U';
const sexEl = document.getElementById('sex');
// Opt-in: keep this viewer's own male/female clothes on your avatar instead of
// the outfit the sim bakes. Local only -- other viewers still see the grid one.
const webClothesEl = document.getElementById('web-clothes');
if (webClothesEl) {
  webClothesEl.checked = localStorage.getItem('craftstorm_web_clothes') === '1';
  webClothesEl.addEventListener('change', () => {
    localStorage.setItem('craftstorm_web_clothes', webClothesEl.checked ? '1' : '0');
    rebuildSelfAvatar(selectedSex, true);
  });
}
// The sim's localId for the player's own avatar, learned from its first
// ObjectUpdate (see upsertObject); 0 until then. Attachments name their
// wearer by this id.
let selfLocalId = 0;
function onSelfBodyReady() { if (selfLocalId) rehomeAttachments(selfLocalId, selfAvatarMesh); }
let selfAvatarMesh = makeAvatarMesh(0x4a90d9, selectedSex, onSelfBodyReady);
scene.add(selfAvatarMesh);
window.selfAvatarMesh = selfAvatarMesh; // expose for console
window.scene = scene;
window.camera = camera;

// Swaps selfAvatarMesh for a freshly-built one of the given sex, preserving
// position/rotation, any already-received baked textures, and the current
// cosmetic hat (see cycleCosmeticLook below). Shared by the login-form sex
// dropdown and the touch-a-box cosmetic cycle so both paths stay consistent.
function rebuildSelfAvatar(sex, preserveServerBake = false) {
  const pos = selfAvatarMesh.position.clone();
  const rot = selfAvatarMesh.rotation.clone();
  // Worn objects live inside the old mesh tree; lift them out before the
  // disposal sweep below frees their geometry, and forget the old bones'
  // pivots so they get rebuilt on the new skeleton.
  const worn = [];
  if (selfLocalId) {
    for (const [lid, st] of objectState) {
      if (st.isAvatar || st.parentId !== selfLocalId) continue;
      const m = objectMeshes.get(lid);
      if (m) { worn.push([lid, m, st.attachPoint || 0]); scene.add(m); }
    }
    for (const key of attachPivots.keys()) if (key.startsWith(`${selfLocalId}:`)) attachPivots.delete(key);
  }
  scene.remove(selfAvatarMesh);
  // body-part geometries are shared across all avatar instances (see
  // loadAvatarPartGeometry) -- only dispose per-instance geometry/materials
  selfAvatarMesh.traverse(n => {
    if (n.geometry && !n.geometry.userData.shared) n.geometry.dispose();
    if (n.material) {
      disposePrimMaterial(n.material);
    }
  });
  selfAvatarMesh = makeAvatarMesh(0x4a90d9, sex, onSelfBodyReady);
  selfAvatarMesh.position.copy(pos);
  selfAvatarMesh.rotation.y = rot.y;
  scene.add(selfAvatarMesh);
  window.selfAvatarMesh = selfAvatarMesh;
  for (const [lid, m, ap] of worn) {
    attachToAvatar(lid, m, selfLocalId, selfAvatarMesh, ap);
    refreshRiggedMesh(m);   // its skeleton pointed at the bones just thrown away
  }
  // re-apply baked textures if we had them (self avatar) ONLY if explicitly requested
  if (preserveServerBake && !webClothesEl?.checked) {
    const cached = avatarTexByFullId.get('self');
    if (cached) applyBakedTextures(selfAvatarMesh, cached);
  }
  applySelfHat();
  hideSystemPartsForBom();   // the rebuilt body has fresh, visible materials
  updateHudStats();
}

if (sexEl) {
  sexEl.value = selectedSex;
  sexEl.addEventListener('change', () => {
    selectedSex = sexEl.value;
    localStorage.setItem('craftstorm_sex', selectedSex);
    rebuildSelfAvatar(selectedSex, false);
  });
}

// --------------------------------------------------------------------
// Cosmetic-only "changing room" flow: touching any non-avatar prim cycles
// your own look (sex, floating name tag, a worn accessory). Purely local --
// nothing here is sent to the sim, so other viewers never see it.
// --------------------------------------------------------------------
// Floating text -- avatar name tags and in-world object text (llSetText) --
// used to be drawn into a canvas of fixed width (256/512 base px) whatever the
// string was, while the sprite's world size grew with that canvas. A short
// name therefore filled a quarter of its sprite and came out a quarter of the
// size it should have been, and the mostly-empty 2048px texture had mipmaps
// off, so anything past a few metres shimmered and smeared into a grey bar --
// on top of the 0.5 default render scale. Size the canvas to the text
// instead, keep a fixed world size per glyph, and let the GPU mipmap it.
const LABEL_PX_PER_UNIT = 150;  // base-resolution canvas px per world unit
const LABEL_SUPERSAMPLE = 4;    // drawn this much larger, mipmapped back down
// Ceiling on the supersampled canvas. The canvas is now sized to the text
// rather than padded out to a fixed 2048px strip, so 4096 here still costs
// far less memory per label than the old fixed-width texture did.
const LABEL_MAX_TEX = Math.min(4096, renderer.capabilities.maxTextureSize || 2048);
const LABEL_WRAP_PX = 460;      // wrap long object text instead of one wide strip
// Beyond this distance the tag is grown with range so it holds a constant
// apparent size (SL does the same), up to LABEL_MAX_GROWTH -- half-resolution
// rendering leaves nothing legible otherwise.
const LABEL_REF_DIST = 9;
const LABEL_MAX_GROWTH = 4;
// Object (llSetText) labels: less growth than name tags, and a fade from
// OBJECT_LABEL_FADE_START metres down to OBJECT_LABEL_MIN_OPACITY at the draw
// distance. Avatar name tags keep full size/opacity.
const OBJECT_LABEL_MAX_GROWTH = 2;
const OBJECT_LABEL_FADE_START = 12;
const OBJECT_LABEL_MIN_OPACITY = 0.25;

const _labelMeasureCtx = document.createElement('canvas').getContext('2d');

function wrapLabelLines(ctx, text, maxPx) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line) { out.push(''); continue; }
    if (ctx.measureText(line).width <= maxPx) { out.push(line); continue; }
    let cur = '';
    for (const word of line.split(/\s+/)) {
      const next = cur ? `${cur} ${word}` : word;
      if (cur && ctx.measureText(next).width > maxPx) { out.push(cur); cur = word; }
      else cur = next;
    }
    if (cur) out.push(cur);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out.length ? out.slice(0, 8) : [''];
}

function makeLabelSprite(text, opts = {}) {
  const fontPx = opts.fontPx || 26;
  const font = `bold ${fontPx}px ${opts.family || 'system-ui, sans-serif'}`;
  const padX = opts.padX != null ? opts.padX : Math.round(fontPx * 0.6);
  const padY = opts.padY != null ? opts.padY : Math.round(fontPx * 0.32);
  const lineH = Math.round(fontPx * 1.25);

  _labelMeasureCtx.font = font;
  // opts.head: extra lines drawn above the text in opts.headColor (an avatar's
  // group title over its name, as Firestorm's name tags do).
  const headLines = opts.head ? wrapLabelLines(_labelMeasureCtx, opts.head, opts.wrapPx || LABEL_WRAP_PX) : [];
  const lines = headLines.concat(wrapLabelLines(_labelMeasureCtx, text, opts.wrapPx || LABEL_WRAP_PX));
  let textW = 0;
  for (const l of lines) textW = Math.max(textW, _labelMeasureCtx.measureText(l).width);

  const baseW = Math.ceil(textW + padX * 2);
  const baseH = Math.ceil(lines.length * lineH + padY * 2);
  // Supersample for close-up sharpness, backing off if that would push the
  // canvas past the texture budget (a long line of object text can).
  const want = opts.supersample || LABEL_SUPERSAMPLE;
  const sc = Math.max(1, Math.min(want, LABEL_MAX_TEX / baseW, LABEL_MAX_TEX / baseH));

  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(baseW * sc);
  canvas.height = Math.ceil(baseH * sc);
  const ctx = canvas.getContext('2d');
  ctx.scale(sc, sc);
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const radius = opts.radius != null ? opts.radius : Math.min(baseH * 0.3, 14);
  ctx.fillStyle = opts.bg || 'rgba(0,0,0,0.55)';
  ctx.beginPath();
  ctx.roundRect(0.5, 0.5, baseW - 1, baseH - 1, radius);
  ctx.fill();
  if (opts.border) {
    ctx.strokeStyle = opts.border;
    ctx.lineWidth = opts.borderWidth || 2;
    ctx.stroke();
  }

  // The plate is translucent and the tag draws through geometry, so the
  // glyphs land on whatever the world is behind them: a dark outline is what
  // keeps white text readable over snow, sky or a bright prim.
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.lineWidth = Math.max(2, fontPx * 0.17);
  ctx.strokeStyle = 'rgba(0,0,0,0.85)';
  let y = padY + lineH / 2;
  for (let li = 0; li < lines.length; li++) {
    const l = lines[li];
    if (l) {
      ctx.strokeText(l, baseW / 2, y);
      ctx.fillStyle = li < headLines.length ? (opts.headColor || '#ffd27f') : (opts.color || '#ffffff');
      ctx.fillText(l, baseW / 2, y);
    }
    y += lineH;
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  const w = baseW / LABEL_PX_PER_UNIT, h = baseH / LABEL_PX_PER_UNIT;
  sprite.scale.set(w, h, 1);
  sprite.userData.text = text;
  sprite.userData.baseScale = { x: w, y: h };
  sprite.renderOrder = 999;
  return sprite;
}

// Labels keep one size on screen at every distance, the way Firestorm draws
// name tags and hover text: close up they no longer swell to fill the view,
// far away they stay readable. A label's canvas is drawn at fontPx (26) and
// shown at LABEL_SCREEN_SCALE of that, i.e. ~13 px glyphs like the viewer's
// small sans-serif tag font. Also undoes the parent's scale: a sprite parented
// to a prim inherits that prim's (often wildly non-uniform) scale, which is
// what stretched object text into an unreadable smear.
const LABEL_SCREEN_SCALE = 0.5;
const _labelParentScale = new THREE.Vector3();
function updateLabelScale(sprite, dist /*, maxGrowth: unused, kept for callers */) {
  const base = sprite.userData.baseScale;
  if (!base) return;
  const viewH = renderer.domElement.clientHeight || window.innerHeight || 1080;
  const fov = (camera.isPerspectiveCamera ? camera.fov : 60) * Math.PI / 180;
  // World metres covered by one CSS pixel at this distance.
  const mPerPx = 2 * Math.max(dist, 0.3) * Math.tan(fov / 2) / viewH;
  // window.craftUiFs: the global text size (+/- keys, A-/A+ in the dock,
  // ui/windows.js) also scales name tags and llSetText.
  const k = LABEL_PX_PER_UNIT * LABEL_SCREEN_SCALE * (window.craftUiFs || 1) * mPerPx;
  let px = 1, py = 1;
  if (sprite.parent && sprite.parent.isObject3D && sprite.parent !== scene) {
    sprite.parent.getWorldScale(_labelParentScale);
    px = Math.abs(_labelParentScale.x) || 1;
    py = Math.abs(_labelParentScale.y) || 1;
  }
  sprite.scale.set(base.x * k / px, base.y * k / py, 1);
}

// Avatar tags sit on their bottom edge (center y 0) just above the head, so a
// second line (the group title) grows upwards instead of into the face.
const NAME_TAG_LIFT = 0.28;          // metres above the head joint
// The sim position of an avatar is its centre (about the pelvis), not its
// feet, so the tag goes on the mHead joint when the rig has one, else ~1 m up.
const _nameTagHead = new THREE.Vector3();
function nameTagY(mesh, fallbackY) {
  const head = mesh && mesh.userData && mesh.userData.bones && mesh.userData.bones.get('mHead');
  if (head && mesh.visible !== false) {
    head.getWorldPosition(_nameTagHead);
    if (Number.isFinite(_nameTagHead.y) && Math.abs(_nameTagHead.y - fallbackY) < 3) return _nameTagHead.y + NAME_TAG_LIFT;
  }
  return fallbackY + 0.75 + NAME_TAG_LIFT;
}
const GROUP_TITLE_COLOR = '#ffd27f';
function makeNameSprite(text, title = '') {
  const s = makeLabelSprite(text, { fontPx: 26, wrapPx: 360, head: title || '', headColor: GROUP_TITLE_COLOR });
  s.center.set(0.5, 0);
  return s;
}
// The grid hands pooled guests an auto-generated identity ("Guest User7",
// display name "Guest User") and reports is_display_name_default = false for
// it, so the flag cannot be trusted -- match the name instead. Showing that
// number over your own head reads like it means something; the rename hint is
// more useful, and is the only thing that makes the N key discoverable.
const GUEST_NAME_RE = /^guest\s*user\s*\d*$/i;
const RENAME_HINT = 'N per rinomina';

function isDefaultGuestName(name) {
  return !name || GUEST_NAME_RE.test(name.trim());
}

function selfTagLabel(name) {
  return isDefaultGuestName(name) ? RENAME_HINT : name;
}

let selfNameSprite = makeNameSprite(RENAME_HINT);
scene.add(selfNameSprite);
let selfTagName = RENAME_HINT, selfTagTitle = '';
function setSelfName(name, title = selfTagTitle) {
  const label = selfTagLabel(name);
  if (label === selfTagName && (title || '') === selfTagTitle && selfNameSprite) return;
  selfTagName = label; selfTagTitle = title || '';
  scene.remove(selfNameSprite);
  selfNameSprite.material.map.dispose();
  selfNameSprite.material.dispose();
  selfNameSprite = makeNameSprite(label, selfTagTitle);
  scene.add(selfNameSprite);
}

let selfHat = null, selfHatColor = null;
function applySelfHat() {
  if (selfHat) {
    selfAvatarMesh.remove(selfHat);
    selfHat.geometry.dispose(); selfHat.material.dispose();
    selfHat = null;
  }
  if (selfHatColor == null) return;
  selfHat = new THREE.Mesh(
    new THREE.ConeGeometry(0.12, 0.22, 12),
    new THREE.MeshStandardMaterial({ color: selfHatColor, roughness: 0.5, metalness: 0.15 })
  );
  selfHat.position.set(0, 1.78, 0); // approx head-top, avatar-local space
  selfHat.castShadow = true;
  selfAvatarMesh.add(selfHat);
}

const COSMETIC_LOOKS = [
  { sex: 'U', name: 'Guest User', hatColor: null },
  { sex: 'M', name: 'Max Power', hatColor: 0xd94a4a },
  { sex: 'F', name: 'Fiona Frost', hatColor: 0x4ad98f },
  { sex: 'U', name: 'Robo Unit', hatColor: 0xd9c94a },
];
let cosmeticIndex = 0;
function cycleCosmeticLook() {
  cosmeticIndex = (cosmeticIndex + 1) % COSMETIC_LOOKS.length;
  const look = COSMETIC_LOOKS[cosmeticIndex];
  selectedSex = look.sex;
  localStorage.setItem('craftstorm_sex', selectedSex);
  if (sexEl) sexEl.value = selectedSex;
  selfHatColor = look.hatColor;
  rebuildSelfAvatar(selectedSex);
  setSelfName(look.name);
  addChatLine('System', `You are now ${look.name}.`);
}

// Confirm popup shown after touching a non-avatar prim, since we have no real
// way to know whether it actually contains a skin/shape/clothes (this bridge
// doesn't implement inventory) -- ask instead of guessing or always-wearing.
// Centralizes every touch trigger (T/E, double-click, right-click, Touch
// button, mouse-pick) so every input path sends the same thing. Touching a
// prim used to also raise a "touch or wear?" popup on the guess that it might
// hold a skin/shape/clothes; it interrupted every single touch to ask, so the
// cosmetic cycle now lives only on its own key (X).
function touchObject(localId) {
  if (localId == null) return;
  send({ type: 'touch', localId });
  reportTouchedObject(localId);
}

// The click menu. It waits a moment so that a double click (touch / teleport)
// never opens it.
const OBJECT_MENU_DELAY_MS = 250;
let objectMenu = null, objectMenuTimer = null;
function hideObjectMenu() {
  if (objectMenuTimer) { clearTimeout(objectMenuTimer); objectMenuTimer = null; }
  if (objectMenu) { objectMenu.remove(); objectMenu = null; }
}
function offerObjectMenu(e) {
  hideObjectMenu();
  const locked = mouseDownWasLocked;
  const r = renderer.domElement.getBoundingClientRect();
  if (!r.width || !r.height) return;
  raycaster.setFromCamera(locked ? mouseUV
    : { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: -((e.clientY - r.top) / r.height) * 2 + 1 }, camera);
  raycaster.far = 60;
  const x = locked ? r.left + r.width / 2 : e.clientX;
  const y = locked ? r.top + r.height / 2 : e.clientY;
  // Land and sea only offer TP. Terrain or water in front of the first object hit wins.
  let groundDist = Infinity, groundName = 'Ground', groundPoint = null;
  const gt = raycaster.intersectObjects(terrainGroup.children, false)[0];
  if (gt) { groundDist = gt.distance; groundPoint = gt.point.clone(); }
  const gw = raycaster.intersectObject(water, false)[0];
  if (gw && gw.distance < groundDist) { groundDist = gw.distance; groundName = 'Water'; groundPoint = gw.point.clone(); }
  for (const hit of raycaster.intersectObjects(pickRoots, true)) {
    if (hit.distance > groundDist) break;
    let root = hit.object;
    while (root && !pickLocalId.has(root)) root = root.parent;
    if (!root || root.visible === false || isGhostObject(root)) continue;
    const lid = pickLocalId.get(root);
    const st = objectState.get(lid);
    if (!st || st.isAvatar) return;
    const mats = hit.object.userData._realMaterial || hit.object.material;
    const mat = Array.isArray(mats) ? mats[hit.face ? hit.face.materialIndex : 0] : mats;
    const point = hit.point.clone();
    objectMenuTimer = setTimeout(() => showObjectMenu(lid, st.name, mat && mat.map, x, y, point), OBJECT_MENU_DELAY_MS);
    return;
  }
  if (groundPoint) {
    objectMenuTimer = setTimeout(() => showObjectMenu(null, groundName, null, x, y, groundPoint), OBJECT_MENU_DELAY_MS);
  }
}
function showObjectMenu(lid, name, map, x, y, point) {
  objectMenuTimer = null;
  if (document.pointerLockElement) document.exitPointerLock();
  const menu = document.createElement('div');
  menu.id = 'object-menu';
  menu.style.cssText = 'position:fixed;z-index:10000;min-width:150px;padding:6px;border-radius:8px;' +
    'background:rgba(20,30,45,.94);border:1px solid rgba(150,195,235,.3);color:#eee;font:13px system-ui,sans-serif';
  const title = document.createElement('div');
  title.textContent = name || 'Object';
  title.style.cssText = 'padding:2px 8px 6px;opacity:.7;max-width:220px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis';
  menu.appendChild(title);
  const item = (label, enabled, action) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.disabled = !enabled;
    b.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 8px;margin:0;border:0;border-radius:5px;' +
      'background:transparent;color:inherit;font:inherit;cursor:pointer;opacity:' + (enabled ? '1' : '.4');
    // An action returning false keeps the menu open (Delete asks to confirm).
    b.addEventListener('click', () => { if (action(b) === false) return; hideObjectMenu(); });
    menu.appendChild(b);
  };
  if (lid != null) {
    item('Touch', true, () => touchObject(lid));
    item('See texture', !!map, () => {
      if (!mediaLayer.viewTexture(map)) flashNotice('This texture is not loaded yet');
    });
  }
  item('TP here', !!point, () => {
    // Same landing as teleportToCursor: the sim moves us, with clearance so we stand on the surface.
    send({ type: 'teleport', x: point.x, y: -point.z, z: point.y + 0.5 });
    addChatLine('System', `Teleporting to (${point.x.toFixed(1)}, ${(-point.z).toFixed(1)}, ${point.y.toFixed(1)}) ${lid != null ? ' on an object' : ''}`);
    worldAudio.uiSound('send');
  });
  if (lid != null) {
    item('Edit', true, () => window.craftEditor?.open(lid));
    item('Delete', true, (b) => {
      if (!b.dataset.armed) {   // first click arms, second deletes
        b.dataset.armed = '1';
        b.textContent = 'Delete: click again to confirm';
        b.style.color = '#ff8a80';
        return false;
      }
      send({ type: 'delete_object', localId: lid });
      flashNotice(`Deleting ${name || 'object'} (it goes to your Trash if you may delete it)`);
    });
  }
  item('Cancel', true, () => {});
  document.body.appendChild(menu);
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4)) + 'px';
  objectMenu = menu;
}
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideObjectMenu(); });

// Temporary companion to sendSceneDiag: touching a prim also reports what the
// browser thinks that prim *is*. "The poster is rotated 180 degrees" can mean
// a box face's UVs, a mesh asset's own UVs, or a TextureEntry rotation the
// bridge never parses -- and those have nothing in common to fix. This says
// which one is on screen.
function reportTouchedObject(localId) {
  const st = objectState.get(localId);
  const m = objectMeshes.get(localId);
  if (!st && !m) return;
  send({ type: 'diag', text: JSON.stringify({ touched: localId,
    name: st?.name || null, shape: st?.shape || null, pcode: st?.pcode,
    sculptId: st?.sculptId || null, sculptType: st?.sculptType ?? null,
    isMeshAsset: m ? !!m.userData._isMeshAsset : null,
    instanced: m ? !!m.userData._instanceKey : null,
    volume: m ? !!m.userData._volume : null,
    geo: m && m.geometry ? m.geometry.type : null,
    scale: st?.scale || m?.userData?._scale || null,
    faces: (st?.textureIds || []).filter(Boolean).length,
    textureIds: (st?.textureIds || []).slice(0, 8),
    texXforms: (st?.faceTexTransforms || []).slice(0, 8),
  }) });
}

// Real, everybody-sees display name change via the sim's SetDisplayName
// capability (see bridge.py Session.set_display_name) -- unlike the sex/hat
// cosmetic cycle above, this is not local-only. Falls back to a chat message
// (via display_name_result) if the grid doesn't offer the capability.
const namePromptEl = document.getElementById('name-prompt');
const namePromptInput = document.getElementById('name-prompt-input');
const namePromptCancelBtn = document.getElementById('name-prompt-cancel');
const namePromptConfirmBtn = document.getElementById('name-prompt-confirm');
function hideNamePrompt() {
  namePromptEl.style.display = 'none';
}
function showNamePrompt() {
  if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
  namePromptEl.style.display = 'block';
  namePromptInput.value = '';
  namePromptInput.focus();
}
function submitNamePrompt() {
  const name = namePromptInput.value.trim();
  hideNamePrompt();
  if (name) send({ type: 'set_display_name', name });
}
namePromptCancelBtn.addEventListener('click', hideNamePrompt);
namePromptConfirmBtn.addEventListener('click', submitNamePrompt);
namePromptInput.addEventListener('keydown', (e) => {
  if (e.code === 'Enter') submitNamePrompt();
  else if (e.code === 'Escape') hideNamePrompt();
  e.stopPropagation(); // don't let Enter/Escape also reach the game's own keydown handler
});

// Quick same-sim teleport modal (Alt+T): accepts "X Y [Z]" (spaces, commas or
// slashes) or a landmark / NPC / avatar name in the current region.
const tpPromptEl = document.getElementById('tp-prompt');
const tpPromptTitle = document.getElementById('tp-prompt-title');
const tpPromptInput = document.getElementById('tp-prompt-input');
const tpPromptCancelBtn = document.getElementById('tp-prompt-cancel');
const tpPromptConfirmBtn = document.getElementById('tp-prompt-confirm');
function hideTpPrompt() {
  if (tpPromptEl) tpPromptEl.style.display = 'none';
}
function showTpPrompt() {
  if (!loggedIn || !tpPromptEl || !tpPromptInput) return;
  if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
  if (tpPromptTitle) tpPromptTitle.textContent = `Teleport in ${currentRegionName} (X Y [Z] or place/name):`;
  const rx = Math.round(playerPos.x), ry = Math.round(-playerPos.z), rz = Math.round(playerPos.y);
  tpPromptInput.placeholder = `e.g. ${rx} ${ry} ${rz} or syra`;
  tpPromptEl.style.display = 'block';
  tpPromptInput.value = '';
  tpPromptInput.focus();
}
function submitTpPrompt() {
  if (!tpPromptInput) return;
  const raw = tpPromptInput.value.trim();
  hideTpPrompt();
  if (!raw || !loggedIn) return;
  const parts = raw.split(/[\s,/]+/).filter(Boolean);
  const nums = parts.map(Number);
  if (parts.length >= 2 && parts.length <= 3 && nums.every(Number.isFinite)) {
    const tx = Math.min(regionSize[0] - 0.5, Math.max(0.5, nums[0]));
    const ty = Math.min(regionSize[1] - 0.5, Math.max(0.5, nums[1]));
    const tz = parts.length === 3 ? nums[2] : (terrainHeightAt(tx, ty) + 1.5);
    send({ type: 'teleport', x: tx, y: ty, z: tz });
    const msg = `Teleporting to (${tx.toFixed(1)}, ${ty.toFixed(1)}, ${tz.toFixed(1)})`;
    addChatLine('System', msg);
    flashNotice(msg);
    return;
  }
  const hit = resolveTpName(raw.toLowerCase());
  if (hit) {
    const hx = Math.min(regionSize[0] - 0.5, Math.max(0.5, hit.pos[0]));
    const hy = Math.min(regionSize[1] - 0.5, Math.max(0.5, hit.pos[1]));
    send({ type: 'teleport', x: hx, y: hy, z: hit.pos[2] });
    const msg = `Teleporting to ${hit.label} (${hx.toFixed(1)}, ${hy.toFixed(1)}, ${hit.pos[2].toFixed(1)})`;
    addChatLine('System', msg);
    flashNotice(msg);
  } else {
    const msg = `Unknown place or person '${raw}'. Enter X Y [Z] or a landmark/avatar name.`;
    addChatLine('System', msg);
    flashNotice(msg);
  }
}
if (tpPromptCancelBtn) tpPromptCancelBtn.addEventListener('click', hideTpPrompt);
if (tpPromptConfirmBtn) tpPromptConfirmBtn.addEventListener('click', submitTpPrompt);
if (tpPromptInput) {
  tpPromptInput.addEventListener('keydown', (e) => {
    if (e.code === 'Enter') { e.preventDefault(); submitTpPrompt(); }
    else if (e.code === 'Escape') { e.preventDefault(); hideTpPrompt(); }
    e.stopPropagation();
  });
}

const SEX_ORDER = ['U', 'M', 'F'];
const SEX_LABEL = { U: 'Androgynous', M: 'Male', F: 'Female' };
function cycleSex() {
  selectedSex = SEX_ORDER[(SEX_ORDER.indexOf(selectedSex) + 1) % SEX_ORDER.length];
  localStorage.setItem('craftstorm_sex', selectedSex);
  if (sexEl) sexEl.value = selectedSex;
  rebuildSelfAvatar(selectedSex, false);
  updateHudStats();
  addChatLine('System', `Appearance: ${SEX_LABEL[selectedSex]}.`);
}

// --------------------------------------------------------------------
// Object / prim rendering — box/sphere/cylinder + per-face textures + particles
// --------------------------------------------------------------------
const registry = createObjectRegistry();
const objectMeshes = registry.meshes; // localId -> THREE.Object3D
const objectState = registry.state;   // localId -> {fullId, pcode, isAvatar, textureId, textureIds, particle, shape}
// Picking used to materialize these maps and a Set on every animation frame.
// Keep the stable roots/index current as objects arrive or leave instead.
const pickRoots = [];
const pickRootIndex = new Map(); // localId -> index in pickRoots
const pickLocalId = new WeakMap();
function registerPickRoot(localId, mesh) {
  pickLocalId.set(mesh, localId);
  if (pickRootIndex.has(localId)) return;
  pickRootIndex.set(localId, pickRoots.length);
  pickRoots.push(mesh);
}
function unregisterPickRoot(localId) {
  const index = pickRootIndex.get(localId);
  if (index === undefined) return;
  const last = pickRoots.pop();
  if (index < pickRoots.length) {
    pickRoots[index] = last;
    pickRootIndex.set(pickLocalId.get(last), index);
  }
  pickRootIndex.delete(localId);
}
const { updateSpatialHash, removeFromSpatialHash, checkCollision, markNonSolid } =
  createCollisionSystem({ objectMeshes, objectState, isAvatarId: isAvatarLocalId });
// llTargetOmega: localIds with a nonzero sim angular velocity. A Set (not a
// per-frame scan of all objects) because spinning objects are rare and the
// check must run every animation frame.
const spinSet = new Set();
// llSetTextureAnim: localIds with an active texture animation. Same
// membership pattern as spinSet -- animated faces are rare, scanning the whole
// scene per frame for them would be pure overhead.
const texAnimSet = new Set();
// Flexible prims: same membership pattern. The animate loop used to scan all
// 11k+ meshes every frame just to find the handful with _flexible -- O(n) per
// frame that grows with region size for no reason.
const flexSet = new Set();
const _flexSwayQ = new THREE.Quaternion();
const _flexParentQ = new THREE.Quaternion();
const _flexUp = new THREE.Vector3();
const _flexPivot = new THREE.Vector3();
const _flexAxis = new THREE.Vector3();
// Rotation axis for a steady breeze blowing roughly along world +X: up x wind.
const _flexWindAxis = new THREE.Vector3(0, 1, 0).cross(new THREE.Vector3(1, 0, 0.35).normalize()).normalize();
// Avatar lids: the per-frame avatar pose loop used to scan the whole
// objectMeshes map (11k entries) every frame to find 1-2 avatars. Tracked
// here instead: O(avatars) per frame, not O(objects).
const avatarLids = new Set();
const particleSystems = registry.particles; // localId -> ParticleSystem
const pendingTextures = registry.pendingTextures;
window.objectMeshes = objectMeshes; window.objectState = objectState; window.particleSystems = particleSystems;
// navigator.clipboard only exists in secure contexts (https or localhost), so
// over plain http://<lan-ip>:8088 it is undefined/refused. Fall back to a
// hidden textarea + execCommand('copy'). Resolves true on success.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

// Console helper: craftMovers() -- the objects that received the most
// position updates (birds, vehicles, swinging doors), with what each is made
// of, so a moving thing can be inspected without having to hover it.
window.craftMovers = (n = 8) => {
  const rows = [...objectState.entries()]
    .filter(([, st]) => !st.isAvatar && st.moveCount)
    .sort((a, b) => b[1].moveCount - a[1].moveCount)
    .slice(0, n)
    .map(([lid, st]) => {
      const m = objectMeshes.get(lid);
      const kids = [...objectState.values()].filter(c => c.parentId === lid).length;
      return { localId: lid, name: st.name, updates: st.moveCount, shape: st.shape, parentId: st.parentId,
               children: kids, sculptType: st.sculptType, animated: st.animated, omega: st.omega || null,
               texAnim: !!st.texAnim, flexible: !!st.flexible,
               quat: m ? m.quaternion.toArray().map(v => +v.toFixed(3)) : null,
               textures: [...new Set(st.textureIds || [st.textureId])].slice(0, 4) };
    });
  const json = JSON.stringify(rows);
  copyText(json);
  return json;
};

// Console helper: await craftPerf() -- times the scene for a few seconds with
// different groups hidden, so we can see what the frame time is spent on
// (avatar attachments vs nearby vs distant objects vs the bare world).
// Restores everything afterwards and copies the table to the clipboard.
// Console: walk, then `await craftJitter(5)`. Measures what actually moves or
// changes frame to frame on the self avatar, so "trembling" and "blinking" can be
// told apart: position against the camera, pelvis and head against the avatar
// root, parts switching visibility, textures being swapped or re-uploaded.
// Jitter = RMS of the second difference, in mm (smooth motion is near 0).
// `craftBodies()` lists every skinned surface on the self avatar with its posed bounds, so a
// second body shows up as a second entry: the baked system body still visible under a mesh
// body, a part bound to another skeleton, or the same asset worn twice.
window.craftBodies = () => {
  const av = selfAvatarMesh, ud = av.userData;
  const ownBones = new Set(ud.bones ? ud.bones.values() : []);
  const bodyMats = new Set([ud.headMat, ud.upperMat, ud.lowerMat]);
  const opaqueShare = (m) => {
    const img = m && m.map && m.map.image;
    if (!img || !img.width) return null;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, 64, 64);
      const d = g.getImageData(0, 0, 64, 64).data;
      let solid = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] >= 128) solid++;
      return +(solid / (64 * 64)).toFixed(2);
    } catch { return null; }
  };
  const v = new THREE.Vector3(), rows = [];
  av.updateMatrixWorld(true);
  av.traverse((o) => {
    if (!o.isSkinnedMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const pos = o.geometry.attributes.position;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const step = Math.max(1, Math.floor(pos.count / 400));
    for (let i = 0; i < pos.count; i += step) {
      o.getVertexPosition(i, v);
      o.localToWorld(v);
      av.worldToLocal(v);
      const a = v.toArray();
      for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], a[k]); max[k] = Math.max(max[k], a[k]); }
    }
    let lid = null;
    for (let p = o; p && lid == null; p = p.parent) lid = p.userData ? p.userData._localId ?? null : null;
    const st = lid != null ? objectState.get(lid) : null;
    rows.push({ kind: mats.some((m) => bodyMats.has(m)) ? 'SYSTEM-BODY' : 'worn', visible: o.visible, lid,
      meshId: st && st.meshId ? String(st.meshId).slice(0, 8) : (o.parent?.userData?._meshId ? String(o.parent.userData._meshId).slice(0, 8) : null),
      verts: pos.count, ownSkeleton: o.skeleton.bones.every((b) => ownBones.has(b)),
      centerM: min.map((n, k) => +((n + max[k]) / 2).toFixed(2)), sizeM: min.map((n, k) => +(max[k] - n).toFixed(2)),
      solidShare: mats.map(opaqueShare), transparent: mats.map((m) => !!m.transparent), alphaTest: mats.map((m) => m.alphaTest) });
  });
  rows.sort((a, b) => b.verts - a.verts);
  // Anything else skinned near me: a stale copy of my avatar would be a second body.
  const near = [];
  const me = av.position;
  scene.traverse((o) => {
    if (!o.isSkinnedMesh) return;
    for (let p = o; p; p = p.parent) if (p === av) return;
    const b = o.skeleton && o.skeleton.bones[0];
    if (b) b.getWorldPosition(v); else o.getWorldPosition(v);
    const d = v.distanceTo(me);
    if (d < 10) near.push({ distM: +d.toFixed(2), visible: o.visible, verts: o.geometry.attributes.position.count });
  });
  let avatarObjects = 0;
  for (const st of objectState.values()) if (st && st.isAvatar) avatarObjects++;
  // What I am wearing, and whether rigged assets really got skinned. A rigged asset drawn
  // as a static prim stands still in its bind pose while the body animates through it.
  const onSelf = (lid) => {
    for (let id = lid, depth = 0; id && depth < 8; depth++) {
      if (id === selfLocalId) return true;
      id = objectState.get(id)?.parentId || 0;
    }
    return false;
  };
  const worn = [];
  for (const [lid, st] of objectState) {
    if (!st || st.isAvatar || !onSelf(lid)) continue;
    const m = objectMeshes.get(lid);
    if (!m) { worn.push({ lid, name: st.name || null, noMesh: true }); continue; }
    const meshId = m.userData._meshId || null, md = meshId ? meshAssetCache.get(meshId) : null;
    const mats = Array.isArray(m.material) ? m.material : (m.material ? [m.material] : []);
    worn.push({ lid, ap: st.attachPoint || 0, name: st.name || null, shape: st.shape || null,
      mesh: meshId ? meshId.slice(0, 8) : null, rigged: md ? !!md.skin : null, skinned: !!m.userData._riggedMesh,
      host: !!riggedHostFor(lid), vis: m.visible, inSelf: (() => { for (let p = m; p; p = p.parent) if (p === av) return true; return false; })(),
      scale: (st.scale || m.userData._scale || []).map((n) => +(+n).toFixed(2)), blend: mats.filter((x) => x && x.transparent).length, faces: mats.length });
  }
  const wornSummary = { total: worn.length, mesh: worn.filter((w) => w.mesh).length, rigged: worn.filter((w) => w.rigged).length,
    skinned: worn.filter((w) => w.skinned).length, riggedNotSkinned: worn.filter((w) => w.rigged && !w.skinned).length,
    notUnderAvatar: worn.filter((w) => w.inSelf === false).length, withBlend: worn.filter((w) => w.blend).length };
  const result = { avatarObjects, nearSkinned: near, wornSummary, worn: worn.slice(0, 80), self: selfLocalId, bakedTex: (() => { const t = avatarTexByFullId.get(selfAgentId) || avatarTexByFullId.get('self'); return t ? { head: String(t.head).slice(0, 8), upper: String(t.upper).slice(0, 8), lower: String(t.lower).slice(0, 8) } : null; })(), count: rows.length, rows };
  console.log('[craftBodies]', JSON.stringify(result));
  return result;
};
// `craftBodyToggle()` hides or shows the baked system body, to see whether it is the second body.
window.craftBodyToggle = () => {
  const ud = selfAvatarMesh.userData, mats = new Set([ud.headMat, ud.upperMat, ud.lowerMat]);
  let state = null;
  selfAvatarMesh.traverse((o) => {
    if (!o.isSkinnedMesh) return;
    if ((Array.isArray(o.material) ? o.material : [o.material]).some((m) => mats.has(m))) { o.visible = !o.visible; state = o.visible; }
  });
  return state === null ? 'no system body found' : (state ? 'system body shown' : 'system body hidden');
};
const frameStampNow = () => performance.now();
window.craftJitter = (secs = 5) => new Promise((resolve) => {
  const series = { relY: [], relXZ: [], pelvisY: [], headY: [], yaw: [], t: [] };
  const dts = [];
  const flips = new Map(), maps = new Map();
  let visFlips = 0, mapSwaps = 0, reuploads = 0, last = null, lastT = 0, frames = 0;
  const seenVis = new Map(), seenMat = new Map();
  // Per-joint, in the avatar's own frame: does the skeleton itself shake?
  const boneTrack = new Map();       // name -> [x, y, z, ...] per frame
  const boneScale = new Map(), boneScaleChanges = new Map();
  const topContributor = new Map(), contributorFlips = new Map();
  let lastBodyMatrix = null, bodyMoves = 0;
  // Worn prims are rigid: nothing should rewrite their local transform or swap their shape.
  const seenGeo = new Map(), seenLocal = new Map();
  const geoSwapBy = new Map(), localMoveBy = new Map(), frameHist = new Map();
  let geoSwaps = 0, localMoves = 0;
  const _bw = new THREE.Vector3();
  const v = new THREE.Vector3(), w = new THREE.Vector3();
  const label = (o) => (o.userData && o.userData._localId != null) ? String(o.userData._localId) : (o.type + ':' + o.id);
  // The console has the keyboard while the command is typed, so nobody can be
  // walking when it starts: wait for the walk, then measure only while it lasts.
  const tWait = performance.now();
  let t0 = 0, walking = false;
  console.log('[craftJitter] click the viewer and hold W; measuring starts when you move');
  const step = (t) => {
    if (!walking) {
      if (!isMoving) {
        if (t - tWait > 60000) { console.log('[craftJitter] gave up: no movement in 60 s'); resolve(null); return; }
        requestAnimationFrame(step);
        return;
      }
      walking = true; t0 = t;
    }
    const av = selfAvatarMesh, bones = av.userData.bones;
    if (bones && isMoving) {
      av.updateMatrixWorld(true);
      camera.updateMatrixWorld();
      const rel = v.copy(av.position).sub(camera.position);
      if (last) {
        series.t.push(t);
        series.relY.push(rel.y);
        series.relXZ.push(Math.hypot(rel.x, rel.z));
        series.yaw.push(av.rotation.y);
        dts.push(t - lastT);
        const bucket = Math.round(t - lastT);
        frameHist.set(bucket, (frameHist.get(bucket) || 0) + 1);
      }
      for (const [key, name] of [['pelvisY', 'mPelvis'], ['headY', 'mHead']]) {
        const b = bones.get(name);
        if (b && last) { b.getWorldPosition(w); series[key].push(w.y - av.position.y); }
      }
      if (last) {
        for (const [name, b] of bones) {
          if (!/^m[A-Z]/.test(name)) continue;
          _bw.setFromMatrixPosition(b.matrixWorld);
          av.worldToLocal(_bw);
          let a = boneTrack.get(name);
          if (!a) boneTrack.set(name, a = []);
          a.push(_bw.x, _bw.y, _bw.z);
          const sc = b.scale.x + ',' + b.scale.y + ',' + b.scale.z, was = boneScale.get(name);
          if (was !== undefined && was !== sc) boneScaleChanges.set(name, (boneScaleChanges.get(name) || 0) + 1);
          boneScale.set(name, sc);
        }
        const body = bones.get('mPelvis')?.parent;
        if (body) {
          const k = body.matrix.elements.join(',');
          if (lastBodyMatrix !== null && lastBodyMatrix !== k) bodyMoves++;
          lastBodyMatrix = k;
        }
        const st = objectState.get(selfLocalId);
        const target = findAnimTargetForLid(selfLocalId, st && st.fullId);
        if (target) {
          for (const joint of target.union || []) {
            const top = jointContributors(target, joint, frameStampNow())[0];
            const id = top ? top.id : null, prev = topContributor.get(joint);
            if (prev !== undefined && prev !== id) contributorFlips.set(joint, (contributorFlips.get(joint) || 0) + 1);
            topContributor.set(joint, id);
          }
        }
      }
      last = true; lastT = t;
      av.traverse((o) => {
        const was = seenVis.get(o);
        if (was !== undefined && was !== o.visible) { visFlips++; flips.set(label(o), (flips.get(label(o)) || 0) + 1); }
        seenVis.set(o, o.visible);
        if (o.userData && o.userData._localId != null) {
          const k = o.position.x + ',' + o.position.y + ',' + o.position.z + ',' + o.quaternion.x + ',' + o.quaternion.y + ',' + o.quaternion.z + ',' + o.scale.x;
          const was2 = seenLocal.get(o);
          if (was2 !== undefined && was2 !== k) { localMoves++; localMoveBy.set(label(o), (localMoveBy.get(label(o)) || 0) + 1); }
          seenLocal.set(o, k);
        }
        if (o.geometry) {
          const was3 = seenGeo.get(o);
          if (was3 !== undefined && was3 !== o.geometry) { geoSwaps++; geoSwapBy.set(label(o), (geoSwapBy.get(label(o)) || 0) + 1); }
          seenGeo.set(o, o.geometry);
        }
        if (!o.material) return;
        for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
          if (!m) continue;
          const tex = m.map || null, ver = tex ? tex.version : 0, prev = seenMat.get(m);
          if (prev && prev.tex !== tex) { mapSwaps++; maps.set(label(o), (maps.get(label(o)) || 0) + 1); }
          else if (prev && prev.ver !== ver) { reuploads++; maps.set(label(o), (maps.get(label(o)) || 0) + 1); }
          seenMat.set(m, { tex, ver });
        }
      });
      frames++;
    }
    if (isMoving && t - t0 < secs * 1000) { requestAnimationFrame(step); return; }
    const jitter = (a) => {
      if (a.length < 3) return null;
      let sum = 0, max = 0, rev = 0, prevD = 0;
      for (let i = 2; i < a.length; i++) {
        const d = a[i] - 2 * a[i - 1] + a[i - 2];
        sum += d * d; max = Math.max(max, Math.abs(d));
        if (i > 2 && d * prevD < 0) rev++;
        prevD = d;
      }
      // Distance of each sample from the line through its neighbours, at its real time.
      // Near 0 means smooth motion seen through uneven frames; large means real shaking.
      let tsum = 0, tmax = 0, n = 0;
      for (let i = 1; i < a.length - 1 && i + 1 < series.t.length; i++) {
        const span = series.t[i + 1] - series.t[i - 1];
        if (!(span > 0)) continue;
        const u = (series.t[i] - series.t[i - 1]) / span;
        const e = a[i] - (a[i - 1] + (a[i + 1] - a[i - 1]) * u);
        tsum += e * e; tmax = Math.max(tmax, Math.abs(e)); n++;
      }
      return { rmsMm: +(Math.sqrt(sum / (a.length - 2)) * 1000).toFixed(2), maxMm: +(max * 1000).toFixed(2), reversals: +(rev / (a.length - 3)).toFixed(2),
        timedRmsMm: n ? +(Math.sqrt(tsum / n) * 1000).toFixed(2) : null, timedMaxMm: +(tmax * 1000).toFixed(2) };
    };
    const sorted = [...dts].sort((x, y) => x - y);
    const top = (m) => [...m.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8);
    // Residual of each joint from the line through its neighbours at real times. Smooth
    // motion, however curved, keeps the residual pointing the same way from frame to frame;
    // shaking flips it. altFrac is the share of frames where it flips (shaking is near 0.5+).
    const boneRows = [];
    for (const [name, a] of boneTrack) {
      let sum = 0, max = 0, n = 0, flips = 0, pair = 0, px = 0, py = 0, pz = 0, have = false;
      const frames3 = a.length / 3;
      for (let i = 1; i < frames3 - 1 && i + 1 < series.t.length; i++) {
        const span = series.t[i + 1] - series.t[i - 1];
        if (!(span > 0)) continue;
        const u = (series.t[i] - series.t[i - 1]) / span;
        const ex = a[i * 3] - (a[i * 3 - 3] + (a[i * 3 + 3] - a[i * 3 - 3]) * u);
        const ey = a[i * 3 + 1] - (a[i * 3 - 2] + (a[i * 3 + 4] - a[i * 3 - 2]) * u);
        const ez = a[i * 3 + 2] - (a[i * 3 - 1] + (a[i * 3 + 5] - a[i * 3 - 1]) * u);
        const m = Math.hypot(ex, ey, ez);
        sum += m * m; max = Math.max(max, m); n++;
        if (have) { pair++; if (ex * px + ey * py + ez * pz < 0) flips++; }
        px = ex; py = ey; pz = ez; have = true;
      }
      if (n) boneRows.push({ name, rmsMm: +(Math.sqrt(sum / n) * 1000).toFixed(2), maxMm: +(max * 1000).toFixed(1), altFrac: pair ? +(flips / pair).toFixed(2) : 0 });
    }
    const shakiest = [...boneRows].sort((x, y) => (y.rmsMm * y.altFrac) - (x.rmsMm * x.altFrac)).slice(0, 10);
    const stNow = objectState.get(selfLocalId);
    const targetNow = findAnimTargetForLid(selfLocalId, stNow && stNow.fullId);
    const tracks = targetNow ? [...targetNow.tracks.entries()].map(([id, tr]) => ({ id: String(id).slice(0, 8),
      pr: tr.clip ? tr.clip.priority : null, dur: tr.clip ? +(+tr.clip.duration).toFixed(2) : null, loop: tr.clip ? !!tr.clip.loop : null,
      joints: tr.clip && tr.clip.joints ? Object.keys(tr.clip.joints).length : 0 })) : [];
    const result = { geoSwaps, topGeoSwaps: top(geoSwapBy), localMoves, topLocalMoves: top(localMoveBy),
      frameMsHistogram: [...frameHist.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8), shakiest, boneScaleChanges: top(boneScaleChanges), contributorFlips: top(contributorFlips), bodyMoves, tracks, frames, walkedSecs: +((t - t0) / 1000).toFixed(1), mode: selfRunning ? 'run' : 'walk', fps: +(dts.length / (dts.reduce((s, d) => s + d, 0) / 1000 || 1)).toFixed(1),
      frameMs: { p50: +(sorted[sorted.length >> 1] || 0).toFixed(1), p99: +(sorted[Math.floor(sorted.length * 0.99)] || 0).toFixed(1) },
      avatarVsCameraY: jitter(series.relY), avatarVsCameraXZ: jitter(series.relXZ), pelvisVsRootY: jitter(series.pelvisY), headVsRootY: jitter(series.headY),
      yawMilliRad: jitter(series.yaw), visFlips, mapSwaps, reuploads, topVisFlips: top(flips), topTextureChanges: top(maps), anims: animTargets.size };
    console.log('[craftJitter]', JSON.stringify(result));
    resolve(result);
  };
  requestAnimationFrame(step);
});
window.craftPerf = async (secs = 3) => {
  // Wall-clock bounded: a background tab gets no animation frames at all,
  // and a rAF-only loop would then never finish.
  const measure = () => new Promise((resolve) => {
    let frames = 0, done = false, draws = 0, tris = 0;
    const t0 = performance.now();
    const step = () => {
      if (done) return;
      frames++; draws = renderer.info.render.calls; tris = renderer.info.render.triangles;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    setTimeout(() => {
      done = true;
      resolve({ fps: +(frames * 1000 / (performance.now() - t0)).toFixed(1), draws, ktris: Math.round(tris / 1000) });
    }, secs * 1000);
  });
  const camPos = camera.position;
  const groups = { attachments: [], near: [], far: [] };
  for (const [lid, m] of objectMeshes) {
    const st = objectState.get(lid);
    if (!st || st.isAvatar) continue;
    if ((st.attachPoint || 0) > 0 || isAvatarLocalId(st.parentId)) { groups.attachments.push(m); continue; }
    const d = m.getWorldPosition(new THREE.Vector3()).distanceTo(camPos);
    (d < 30 ? groups.near : groups.far).push(m);
  }
  // Render layers, not .visible: the culling pass rewrites .visible every
  // tick and would quietly undo the hide in the middle of a measurement.
  // Layers are tested per object, so the whole subtree is moved.
  const hide = (list) => { for (const m of list) m.traverse((o) => { if (o.userData.__perfMask == null) o.userData.__perfMask = o.layers.mask; o.layers.set(31); }); };
  const show = (list) => { for (const m of list) m.traverse((o) => { if (o.userData.__perfMask != null) { o.layers.mask = o.userData.__perfMask; delete o.userData.__perfMask; } }); };
  let gpuName = '';
  try { const gl = renderer.getContext(); const ext = gl.getExtension('WEBGL_debug_renderer_info'); gpuName = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : ''; } catch {}
  const out = { gpu: gpuName, pixelRatio: renderPixelRatio, counts: { attachments: groups.attachments.length, near: groups.near.length, far: groups.far.length } };
  out.baseline = await measure();
  hide(groups.attachments); out.noAttachments = await measure(); show(groups.attachments);
  hide(groups.far); out.noFar30m = await measure(); show(groups.far);
  hide(groups.near); hide(groups.far); hide(groups.attachments); out.terrainAndAvatarsOnly = await measure();
  show(groups.near); show(groups.far); show(groups.attachments);
  const json = JSON.stringify(out);
  await copyText(json);
  return json;
};

// Console helper: hover/click an object, then run craftInspect() -- it copies
// what the renderer knows about it (state, prim shape parameters, scale,
// rotation, geometry and its real size) to the clipboard for a bug report.
window.copyHintReport = () => copyHintReport();
// For ui/inventory.js: talk to the bridge, and where to drop a rezzed object
// (two metres in front of the avatar, in sim coordinates).
window.craftSend = (obj) => send(obj);
// For ui/map.js: region hop (same path as the /t chat command).
window.craftRegionTeleport = (region, x, y, z) => handleRegionTeleport({ region, x, y, z });
// In-session teleport by grid position (from a map search); no relogin, works across grids.
window.craftTeleportRegion = (name, gx, gy, x, y, z) => {
  send({ type: 'teleport_region', gx, gy, x: x ?? 128, y: y ?? 128, z: z ?? 30 });
  addChatLine('System', `Teleporting to ${name} (${x ?? 128}, ${y ?? 128}, ${z ?? 30})…`);
  worldAudio.uiSound('send');
};
window.craftHoveredId = () => selectedLocalId;
// For ui/editor.js: an object's editable state in sim terms. Children of a
// linkset report position/rotation relative to their root, as the sim does.
window.craftObjectInfo = (lid) => {
  const st = objectState.get(lid);
  const m = objectMeshes.get(lid);
  if (!st || !m || st.isAvatar) return null;
  const q = m.userData._flexBase || m.quaternion;   // flexible prims: the rest pose, not the sway
  const props = st.fullId ? objectPropertiesCache.get(st.fullId) : null;
  const isChild = !!(st.parentId && !isAvatarLocalId(st.parentId));
  return {
    localId: lid, fullId: st.fullId, name: st.name || props?.name || '', desc: st.desc || props?.desc || '',
    pos: (st.pos || threeToSim(m.position)).map(v => +(+v).toFixed(3)),
    rot: [q.x, -q.z, q.y, q.w],                     // three -> sim (inverse of the set() in upserts)
    scale: (m.userData._scale || [1, 1, 1]).map(v => +(+v).toFixed(3)),
    isChild, attached: (st.attachPoint || 0) > 0 || isAvatarLocalId(st.parentId),
    physical: !!st.isPhysical, temporary: !!st.isTemporary, phantom: !!st.isPhantom,
    flexible: st.flexible || null, light: st.light || null,
  };
};
window.craftRezPoint = () => {
  const dir = camera.getWorldDirection(new THREE.Vector3()); dir.y = 0;
  if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
  dir.normalize().multiplyScalar(2);
  return threeToSim(playerPos.clone().add(dir)).map(v => +v.toFixed(2));
};
// Diagnostic: per-face material state of everything an avatar wears, one line
// per face (copied to the clipboard). craftFaces('syra').
window.craftFaces = (who = '') => {
  const q = String(who).toLowerCase();
  let avLid = null;
  for (const [lid, rec] of avatarNameSprites) {
    if ((rec.name || '').toLowerCase().includes(q)) { avLid = lid; break; }
  }
  if (avLid == null) return `no avatar named like "${who}"`;
  const wornBy = (lid) => {
    for (let id = lid, d = 0; d < 8 && id; d++) {
      const st = objectState.get(id);
      if (!st) return false;
      if (st.parentId === avLid) return true;
      id = st.parentId;
    }
    return false;
  };
  const lines = [];
  for (const [lid, m] of objectMeshes) {
    if (!wornBy(lid)) continue;
    const st = objectState.get(lid);
    const props = st.fullId ? objectPropertiesCache.get(st.fullId) : null;
    const name = st.name || props?.name || '';
    const sm = m.userData._riggedMesh;
    const draw = sm || m;
    const mats = Array.isArray(draw.material) ? draw.material : [draw.material];
    const cols = m.userData._faceColors || [];
    const tids = st.textureIds || [st.textureId];
    mats.forEach((mt, i) => {
      if (!mt) return;
      const t = mt.map && mt.map.userData ? mt.map.userData : {};
      lines.push([lid, name, sm ? 'rig' : 'static', `f${i}`,
        (tids[i] || tids[0] || '-').slice(0, 8),
        `col=${(cols[i] || [1, 1, 1, 1]).join(',')}`,
        `vis=${mt.visible ? 1 : 0}`, `tr=${mt.transparent ? 1 : 0}`, `op=${mt.opacity}`,
        `at=${mt.alphaTest}`, `dw=${mt.depthWrite ? 1 : 0}`,
        `tex=${t.ready ? (t.opaque ? 'jpg' : t.alphaMask ? 'mask' : 'png') : 'none'}${t.invisible ? ',inv' : ''}`,
      ].join(' '));
    });
  }
  const out = lines.join('\n');
  copyText(out);
  return `${lines.length} faces (copied to clipboard)\n` + out;
};

window.craftInspect = (id) => {
  const lid = id ?? selectedLocalId;
  const st = objectState.get(lid);
  const m = objectMeshes.get(lid);
  if (!st || !m) return JSON.stringify({ error: `no object ${lid} (hover or click one first)` });
  const ud = {};
  for (const [k, v] of Object.entries(m.userData)) {
    if (v == null || ['string', 'number', 'boolean'].includes(typeof v)) ud[k] = v;
    else if (Array.isArray(v) && v.length <= 8) ud[k] = v;
    else if (k === '_vp') ud[k] = v;
  }
  const geo = m.geometry;
  if (geo && !geo.boundingBox) geo.computeBoundingBox();
  const bb = geo && geo.boundingBox;
  const world = new THREE.Box3().setFromObject(m).getSize(new THREE.Vector3());
  const out = {
    localId: lid, name: st.name, shape: st.shape, pcode: st.pcode, parentId: st.parentId,
    sculptType: st.sculptType, sculptId: st.sculptId, flexible: !!st.flexible,
    textures: [...new Set(st.textureIds || [st.textureId])],
    // Per face, in LL face order (0 = top for boxes/cylinders): which texture
    // sits where, for "the picture is on the wrong side" reports.
    faceTextures: (st.textureIds || [st.textureId]).map(t => (t ? t.slice(0, 8) : null)),
    scale: m.scale.toArray().map(v => +v.toFixed(3)),
    quat: m.quaternion.toArray().map(v => +v.toFixed(3)),
    geometry: geo ? geo.type : m.type,
    geoBox: bb ? [bb.min.toArray(), bb.max.toArray()].map(a => a.map(v => +v.toFixed(3))) : null,
    worldSize: world.toArray().map(v => +v.toFixed(3)),
    instanced: !!m.userData._instanceKey,
    userData: ud,
  };
  const json = JSON.stringify(out);
  copyText(json);
  return json;
};

let currentRegionName = 'SynthSim';
let _objCount = 0, _avatarCount = 0;
// Called from several hot per-message paths (an object arriving, a texture
// finishing) as well as one-off UI actions. During a burst of hundreds of
// object updates -- exactly what widening draw distance triggers -- that
// meant hundreds of synchronous innerHTML rewrites in the same stretch of
// script that's already busy building meshes, all before the browser gets a
// chance to paint or handle mouse/keyboard/chat input. Coalesce any number
// of calls within a frame into the one DOM write that frame actually needs.
let _hudUpdateScheduled = false;
// Worker thread readout for the HUD: each slot reports jobs completed and %
// of the HUD window it spent computing (self-reported by the worker, so queue
// wait is excluded -- 100% means the thread never idled). EMA-smoothed so the
// number doesn't flicker; accumulators reset every paint.
let lastWorkerHudT = 0;
function workerHud() {
  const now = performance.now();
  const dt = lastWorkerHudT ? Math.max(1, now - lastWorkerHudT) : 1000;
  lastWorkerHudT = now;
  const pct = (st) => {
    const inst = Math.max(0, Math.min(100, st.busy / dt * 100));
    st.pct += (inst - st.pct) * 0.25;
    const out = { pct: Math.round(st.pct), jobs: st.jobs };
    st.busy = 0; st.jobs = 0;
    return out;
  };
  const parts = [];
  if (meshBuildWorker) {
    const m = pct(meshWorkerStat);
    parts.push(`<span title="static-mesh worker: ${m.jobs} jobs this tick">mesh ${m.pct}%</span>`);
  }
  if (geoWorkers.length) {
    const gs = geoWorkers.map((w) => pct(w._stat));
    const jobs = gs.reduce((s, g) => s + g.jobs, 0);
    parts.push(`<span title="sculpt/volume workers (${geoWorkers.length} threads): ${jobs} jobs this tick, round-robin">geo ${gs.map((g) => g.pct).join('/')}%</span>`);
  }
  const queued = sculptWorkerPending.size + volumeWorkerPending.size + meshWorkerPending.size;
  if (queued > 0) {
    let oldestMs = 0;
    try {
      const now2 = performance.now();
      for (const m of [sculptWorkerPending, volumeWorkerPending, meshWorkerPending]) {
        for (const [, job] of m) {
          if (job && typeof job.enqueuedAt === 'number') {
            const age = now2 - job.enqueuedAt;
            if (age > oldestMs) oldestMs = age;
          }
        }
      }
    } catch {}
    const ageTxt = oldestMs > 0 ? `, oldest ${(oldestMs / 1000).toFixed(1)}s` : '';
    parts.push(`<span style="color:#ffb020;" title="geometry jobs waiting for a worker thread${ageTxt}">WQ:${queued}</span>`);
  }
  if (!parts.length) return '';
  // Bare parts: the HUD's NOTE row labels and places them (see updateHudStats).
  return parts.join(' · ');
}
// Current worker %s without consuming the accumulators (for the hitch diag).
function workerPctSnapshot() {
  const out = {};
  if (meshBuildWorker) out.mesh = Math.round(meshWorkerStat.pct);
  if (geoWorkers.length) out.geo = geoWorkers.map((w) => Math.round(w._stat.pct));
  return out;
}
// One HUD row: text into its own .val span, tooltip onto the row. Never
// innerHTML on #hud-stats itself -- that would rebuild the labels (and, when
// the clock canvas lived inside, its 2D context) ten times a second.
function setHudRow(id, html, title) {
  const val = document.getElementById(id);
  if (!val) return;
  val.innerHTML = html;
  const row = val.parentElement;
  if (row && title) row.title = title;
}

const hudHelpEl = document.getElementById('hud-help');
const hudHelpBtn = document.getElementById('hud-help-btn');
const hudTutBtn = document.getElementById('hud-tut-btn');
const hudMoreEl = document.getElementById('hud-more');
const hudMoreBtn = document.getElementById('hud-more-btn');
function toggleHudHelp() {
  if (!hudHelpEl) return;
  hudHelpEl.hidden = !hudHelpEl.hidden;
  if (hudHelpBtn) hudHelpBtn.classList.toggle('on', !hudHelpEl.hidden);
}
function toggleHudMore() {
  if (!hudMoreEl) return;
  hudMoreEl.hidden = !hudMoreEl.hidden;
  if (hudMoreBtn) hudMoreBtn.classList.toggle('on', !hudMoreEl.hidden);
  if (!hudMoreEl.hidden) updateHudStats();
}
if (hudHelpBtn) hudHelpBtn.addEventListener('click', toggleHudHelp);
if (hudMoreBtn) hudMoreBtn.addEventListener('click', toggleHudMore);
if (hudTutBtn) hudTutBtn.addEventListener('click', () => {
  if (!loggedIn) return;
  send({ type: 'chat', message: '/tut', channel: 0 });
  flashNotice('Sent /tut');
});

function updateHudStats() {
  if (_hudUpdateScheduled) return;
  _hudUpdateScheduled = true;
  requestAnimationFrame(() => {
    _hudUpdateScheduled = false;
    const simX = playerPos.x.toFixed(1);
    const simY = (-playerPos.z).toFixed(1);
    const simZ = playerPos.y.toFixed(1);
    // Load light: green = idle/smooth, yellow = working, orange = heavy,
    // red = main thread starved (single stall >= 400ms or sustained >= 120ms
    // average). Peak is per HUD tick; average is an EMA over frames.
    const avgMs = loadAvgMs, peakMs = loadPeakMs;
    loadPeakMs = 0;
    let loadColor = '#3ddc84', loadWord = 'idle';
    if (peakMs >= 400 || avgMs >= 120) { loadColor = '#ff5252'; loadWord = 'unresponsive'; }
    else if (peakMs >= 150 || avgMs >= 60) { loadColor = '#ff9f1c'; loadWord = 'heavy'; }
    else if (peakMs >= 60 || avgMs >= 30) { loadColor = '#ffd166'; loadWord = 'busy'; }
    if (loadColor === '#ff5252') {
      // Red frame: report the scene so the cause can be found and fixed --
      // the light must stay out of the red, not get used to it.
      // Worst single occurrence of each phase since the last tick, plus the
      // frame time no phase accounted for. Averages alone could not say
      // where a multi-second frame went; these can.
      const phases = { other: +perfPeakOther.toFixed(0), offFrame: takeOffFrameMs() };
      for (const k in perfPeak) if (perfPeak[k] >= 1) phases[k] = +perfPeak[k].toFixed(0);
      let mem = null;
      try { mem = renderer && renderer.info ? renderer.info.memory : null; } catch {}
      send({ type: 'diag', text: JSON.stringify({
        hitch: { peak: +peakMs.toFixed(0), avg: +avgMs.toFixed(1), shed: shedLevel,
                 q: msgQueue.length, objs: objectMeshes.size, w: workerPctSnapshot(),
                 texBytes: Math.round(cacheStats.texBytes), texEvict: cacheStats.texEvict,
                 texFailedEvict: cacheStats.texFailedEvict, texDown: texDowngrades.done, texDownMB: Math.round(texDowngrades.savedBytes / 1048576), geoBytes: Math.round(cacheStats.geoBytes),
                 geoEvict: cacheStats.geoEvict, mem,
                 draws: renderer.info.render.calls, tris: renderer.info.render.triangles,
                 pixelRatio: +renderPixelRatio.toFixed(2),
                 gpu: gpuDiagSnapshot(),
                 phases },
      }) });
    }
    resetPerfPeaks();
    // Keep worker EMA accumulators ticking even while Advanced is collapsed,
    // so hitch diagnostics report fresh worker %.
    const workers = workerHud();

    const sep = ' <span class="sep">·</span> ';
    const simClock = formatSimClock();
    const rx = Math.round(playerPos.x), ry = Math.round(-playerPos.z), rz = Math.round(playerPos.y);
    const fullHdg = compassHeading();
    setHudRow('hs-where',
      `<b style="color:#7fe0a8;">${escapeHtml(currentRegionName)}</b>${sep}` +
      `<span style="color:#ffd166;">${rx}, ${ry}, ${rz}</span>${sep}` +
      `<span style="color:#cde;">${compassCardinal()}</span>` +
      (simClock ? `${sep}<span style="color:#ffe08a;">${simClock}</span>` : ''),
      `${currentRegionName} · ${simX}, ${simY}, ${simZ} · ${fullHdg} · ${_avatarCount} av`);

    const statusEl = document.getElementById('hs-status');
    if (statusEl) {
      const alerts = [];
      if (downloadsPaused) alerts.push('⏸ Downloads paused');
      if (shadowsShed) alerts.push('Shadows off (low FPS)');
      statusEl.hidden = alerts.length === 0;
      if (alerts.length) statusEl.textContent = alerts.join(' · ');
    }

    if (hudMoreEl && !hudMoreEl.hidden) {
      const pendingMeshes = pendingMeshFetches.size + pendingSculptFetches.size;
      const loadDot = `<span title="frame ${avgMs.toFixed(0)}ms avg, ${peakMs.toFixed(0)}ms peak (${loadWord}, shed ${shedLevel})" style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${loadColor};margin-right:4px;vertical-align:baseline;"></span>`;
      const fps = avgMs > 0 ? Math.round(1000 / avgMs) : 0;
      let topPhase = null;
      try {
        let topMs = -1;
        for (const k of ['message', 'collision', 'pick', 'spin', 'texanim', 'anim', 'render', 'cull']) {
          const v = perfStats[k];
          if (typeof v === 'number' && v > topMs) { topMs = v; topPhase = { name: k, ms: v }; }
        }
      } catch {}
      const topHint = topPhase && topPhase.ms >= 1
        ? ` <span style="color:#ffd166;" title="hottest frame phase: msg ${perfStats.message.toFixed(1)} / col ${perfStats.collision.toFixed(1)} / pick ${perfStats.pick.toFixed(1)} / spin ${perfStats.spin.toFixed(1)} / tx ${perfStats.texanim.toFixed(1)} / anim ${perfStats.anim.toFixed(1)} / draw ${perfStats.render.toFixed(1)}ms">top:${topPhase.name} ${topPhase.ms.toFixed(1)}ms</span>`
        : '';
      const offPct = renderManaged > 0 ? Math.round((1 - renderVisible / renderManaged) * 100) : 0;
      const texReq = texCacheHits + texIssued;
      const cachePct = texReq > 0 ? Math.round(texCacheHits / texReq * 100) : 100;
      const renderInfo = { offPct, cachePct };
      const gpu = renderer.info.render;
      const gpuDiag = gpuDiagSnapshot();
      let gpuPart = '';
      try {
        if (gpuDiag.exact) {
          gpuPart = ` <span style="color:#8fb;" title="GPU wall-time (disjoint timer, async); CPU submit time is the draw figure in the Load line">gpu ${gpuDiag.ms.toFixed(1)}ms</span>`;
        } else {
          gpuPart = ` <span style="color:#ffd166;" title="No disjoint-timer extension on this context: frame gap minus measured CPU (present-wait + GC + uninstrumented). Honest estimate, not a measurement.">gpu~ ${gpuDiag.boundMs.toFixed(0)}ms</span>`;
        }
      } catch {}
      const cpu = `msg ${perfStats.message.toFixed(1)} / col ${perfStats.collision.toFixed(1)} / ` +
        `pick ${perfStats.pick.toFixed(1)} / spin ${perfStats.spin.toFixed(1)} / tx ${perfStats.texanim.toFixed(1)} / anim ${perfStats.anim.toFixed(1)} / draw ${perfStats.render.toFixed(1)}ms`;

      const animeshCount = animRigMeshes.size;
      setHudRow('hs-world',
        `<b>${_objCount}</b> obj${sep}<b>${_avatarCount}</b> av` +
        (animeshCount ? `${sep}<b style="color:#c9a0ff;">${animeshCount}</b> animesh` : '') +
        (particleSystems.size ? `${sep}<b>${particleSystems.size}</b> fx` : '') +
        `${sep}<span style="color:#7fe0a8;" title="roots drawn / managed: ${renderVisible}/${renderManaged}${tinyCulledLastTick ? `, tiny-culled ${tinyCulledLastTick}` : ''}. Churn this tick +${lastTickIn}/-${lastTickOut}, since login +${renderEntered}/-${renderExited}.">${renderVisible} drawn (${offPct}% off)</span>`,
        'what is in the scene right now');

      setHudRow('hs-frame',
        `${loadDot}<b>${avgMs.toFixed(0)}ms</b> <span style="color:#8fb;">${fps}fps</span>${sep}` +
        `<span title="${cpu}">${gpu.calls} draws${sep}${(gpu.triangles / 1000).toFixed(0)}k tris</span>` +
        `${gpuPart ? sep + gpuPart.trim() : ''}${topHint ? sep + topHint.trim() : ''}`,
        `frame ${avgMs.toFixed(0)}ms avg / ${peakMs.toFixed(0)}ms peak — ${loadWord} (shed ${shedLevel}, ${renderPixelRatio.toFixed(2)}x pixel ratio)`);

      setHudRow('hs-stream',
        `<span title="textures settled/issued, wire bytes${texIdbHits ? `, ${texIdbHits} from IndexedDB` : ''}">tex <b>${texSettled}</b>/${texIssued} (${(texBytes / 1048576).toFixed(1)}MB)</span>${sep}` +
        `<span title="meshes settled/issued${pendingMeshes > 0 ? `, ${pendingMeshes} decoding` : ''}">mesh <b>${meshSettled}</b>/${meshIssued}${pendingMeshes > 0 ? '…' : ''}</span>${sep}` +
        `<span title="share of texture requests served from cache">cache <b>${renderInfo.cachePct}%</b></span>` +
        (cacheStats.texBytes > 0 || cacheStats.geoBytes > 0
          ? `${sep}<span style="color:#8fb;" title="live texture ${(cacheStats.texBytes / 1048576).toFixed(1)}MiB of ${(TEX_BUDGET_BYTES / 1048576).toFixed(0)}MiB (hit ${cacheStats.texHit}/miss ${cacheStats.texMiss}, evicted ${cacheStats.texEvict}, failed ${cacheStats.texFailedEvict}); sculpt geometry ${(cacheStats.geoBytes / 1048576).toFixed(1)}MiB of ${(GEO_BUDGET_BYTES / 1048576).toFixed(0)}MiB (evicted ${cacheStats.geoEvict}, failed ${cacheStats.geoFailedEvict})">held ${((cacheStats.texBytes + cacheStats.geoBytes) / 1048576).toFixed(0)}MB</span>`
          : ''),
        'asset streaming and what the caches are holding');

      const notes = [];
      if (downloadsPaused) notes.push(`<span style="color:#ffb020;" title="press Downloads to resume">⏸ downloads paused</span>`);
      if (shadowsShed) notes.push(`<span style="color:#ffb020;" title="severe auto-rescue: shadow pass off${SAFE_MODE ? ' (safe mode)' : ''}; recovers after 10s of healthy frames">shadows off</span>`);
      if (textureFetchQueue.length) notes.push(`<span title="textures waiting for a fetch slot">texQ ${textureFetchQueue.length}</span>`);
      if (msgQueue.length) notes.push(`<span style="color:#ffb020;" title="bridge messages waiting for a frame budget">msgQ ${msgQueue.length}</span>`);
      if (deferredFrameWork.length) notes.push(`<span title="dress/refresh jobs spread over frames so input stays live">defer ${deferredFrameWork.length}</span>`);
      if (workers) notes.push(workers);
      const notesRow = document.getElementById('hs-notes-row');
      if (notesRow) notesRow.hidden = notes.length === 0;
      setHudRow('hs-notes', notes.join(sep), 'conditions worth knowing about');
    }

    refreshImPanel();
    maybeRefreshNearbyAvatars();
  });
}

// Bearing clockwise from north, matching the sim frame the bridge derives
// from this same yaw (cam_at = [sin yaw, cos yaw], +Y = north, +X = east).
const COMPASS_POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
                        'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
function compassCardinal() {
  const deg = ((yawEuler * 180 / Math.PI) % 360 + 360) % 360;
  return COMPASS_POINTS[Math.round(deg / 22.5) % 16];
}
function compassHeading() {
  const deg = ((yawEuler * 180 / Math.PI) % 360 + 360) % 360;
  const point = COMPASS_POINTS[Math.round(deg / 22.5) % 16];
  return `${String(Math.round(deg)).padStart(3, '0')}°${point}`;
}

function mergeBufferGeometries(geometries) {
  let vertexCount = 0;
  let indexCount = 0;
  for (const g of geometries) {
    vertexCount += g.attributes.position.count;
    if (g.index) indexCount += g.index.count;
    else indexCount += g.attributes.position.count;
  }
  const posArr = new Float32Array(vertexCount * 3);
  const normArr = new Float32Array(vertexCount * 3);
  const uvArr = new Float32Array(vertexCount * 2);
  const indexArr = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);

  let vOffset = 0;
  let iOffset = 0;
  for (const g of geometries) {
    const p = g.attributes.position.array;
    const n = g.attributes.normal ? g.attributes.normal.array : null;
    const u = g.attributes.uv ? g.attributes.uv.array : null;
    const count = g.attributes.position.count;

    posArr.set(p, vOffset * 3);
    if (n) normArr.set(n, vOffset * 3);
    if (u) uvArr.set(u, vOffset * 2);

    if (g.index) {
      const idx = g.index.array;
      for (let j = 0; j < idx.length; j++) {
        indexArr[iOffset + j] = idx[j] + vOffset;
      }
      iOffset += idx.length;
    } else {
      for (let j = 0; j < count; j++) {
        indexArr[iOffset + j] = j + vOffset;
      }
      iOffset += count;
    }
    vOffset += count;
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  merged.setIndex(new THREE.BufferAttribute(indexArr, 1));
  return merged;
}

// Linden trees and plants (pcode 255/111) take their size from the species
// (the object's State byte), not from the prim scale, which for trees is
// "very broken" (llvotree.cpp). Branching parameters per species id, from
// indra/newview/app_settings/trees.xml: [droop, twist, branches, depth,
// scale_step, trunk_depth, branch_length, trunk_length, leaf_scale,
// trunk_aspect, branch_aspect, taper]; unknown ids fall back to the first
// entry, as LLVOTree does.
const LINDEN_TREE_PARAMS = [
  [60, 5, 5, 1, 0.7, 6, 8, 11.5, 22, 0.1, 0.05, 0.8], // 0 Pine 1,
  [35, 3, 4, 3, 0.7, 0, 3, 3.8, 7, 0.15, 0.07, 0.3], // 1 Oak,
  [10, 0, 6, 1, 0.5, 1, 0.5, 0.15, 7.5, 1, 0.08, 0.2], // 2 Tropical Bush 1,
  [0, 0, 3, 1, 0.5, 0, 0.7, 9, 10, 0.035, 0.03, 0.7], // 3 Palm 1,
  [30, 0, 3, 2, 0.7, 1, 2.75, 4, 5.5, 0.06, 0.05, 0.8], // 4 Dogwood,
  [10, 0, 3, 1, 0.5, 1, 0.5, 0.15, 6, 1, 0.08, 0.2], // 5 Tropical Bush 2,
  [0, 0, 3, 1, 0.5, 0, 0.7, 10, 7.5, 0.035, 0.03, 0.6], // 6 Palm 2,
  [30, 0, 3, 4, 0.5, 0, 10, 10, 70, 0.05, 0.03, 0.5], // 7 Cypress 1,
  [30, 0, 3, 4, 0.6, 3, 7.5, 10, 35, 0.05, 0.04, 0.5], // 8 Cypress 2,
  [50, 7.5, 4, 2, 0.7, 6, 6, 10, 15.5, 0.1, 0.08, 0.7], // 9 Pine 2,
  [8, 7, 3, 2, 0.6, 0, 3, 0.1, 20, 0.1, 0.075, 0.85], // 10 Plumeria,
  [90, 2.5, 6, 1, 0.66, 8, 0, 4, 6.75, 0.1, 0.05, 0.85], // 11 Winter Pine 1,
  [85, 3, 5, 1, 0.6, 8, 3, 4.5, 8, 0.06, 0.05, 0.8], // 12 Winter Aspen,
  [140, 5, 6, 1, 0.6, 7, 0, 3, 5, 0.1, 0.05, 0.5], // 13 Winter Pine 2,
  [20, 5, 3.6, 4, 0.6, 0, 12, 8, 33, 0.15, 0.08, 0.675], // 14 Eucalyptus,
  [12, 0, 7, 1, 0.5, 0.1, 0.01, 0, 4, 1, 0.08, 0.2], // 15 Fern,
  [0, 0, 5, 1, 0.5, 1, 0.5, 0.15, 5, 1, 0.08, 0.2], // 16 Eelgrass,
  [0, 0, 6, 1, 0.7, 1, 0, 0, 2, 1, 1, 0], // 17 Sea Sword,
  [-15, 0, 1, 1, 1, 3, 2.5, 0.75, 1.85, 0.04, 0.05, 0.8], // 18 Kelp 1,
  [0, 0, 4, 1, 0.7, 1, 0, 0, 4, 1, 1, 0], // 19 Beach Grass 1,
  [-15, 0, 1, 1, 1, 3, 2.5, 1.35, 2, 0.025, 0.05, 0.8], // 20 Kelp 2
];

// Species texture of each Linden tree/plant (trees.xml texture_id). It is an
// atlas: the leaf picture sits at u 0.52-0.98, v 0.52-1.0 (LEAF_* in
// llvotree.cpp), the bark in the left half.
const LINDEN_TREE_TEXTURES = [
  '0187babf-6c0d-5891-ebed-4ecab1426683',
  '8a515889-eac9-fb55-8eba-d2dc09eb32c8',
  '5bc11cd6-2f40-071e-a8da-0903394204f9',
  'ca4e8c27-473c-eb1c-2f5d-50ee3f07d85c',
  '64367bd1-697e-b3e6-0b65-3f862a577366',
  'cdd9a9fc-6d0b-f90d-8416-c72b6019bca8',
  '2d784476-d0db-9979-0cff-9408745a7cf3',
  'fb2ae204-3fd1-df33-594f-c9f882830e66',
  '30047cec-269d-408e-0c30-b2603b887268',
  'd691a01c-13b7-578d-57c0-5caef0b4e7e1',
  '6de37e4e-7029-61f5-54b8-f5e63f983f58',
  '10d2a01a-0818-84b9-4b96-c2eb63256519',
  '7c0cf89b-44b1-1ce2-dd74-07102a98ac2a',
  '67931331-0c02-4876-1255-28770896c6a2',
  'a6162133-724b-54df-a12f-51cd070ad6f3',
  '8872f2b8-31db-42d8-580a-b3e4a91262de',
  '96b4de31-f4fa-337d-ec78-451e3609769e',
  '5894e2e7-ab8d-edfa-e61c-18cf16854ba3',
  '2caf1179-7861-6ff3-4b7d-46e17780bdfa',
  '18fb888b-e8f1-dce7-7da7-321d651ea6b0',
  '2a4880b6-b7a3-690a-2049-bfbe38eafb9f'
];
const LINDEN_LEAF_UV = [0.52, 0.52, 0.98, 1.0];

function lindenTreeTexture(species) {
  return LINDEN_TREE_TEXTURES[species] || LINDEN_TREE_TEXTURES[0];
}

// Row-vector 4x4 matrices (p' = p * M), the LLMatrix4 convention, so the
// branch recursion below reads line by line like genBranchPipeline.
function _lmMul(a, b) {
  const r = new Array(16);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
    r[i * 4 + j] = a[i * 4] * b[j] + a[i * 4 + 1] * b[4 + j] + a[i * 4 + 2] * b[8 + j] + a[i * 4 + 3] * b[12 + j];
  }
  return r;
}
function _lmScale(x, y, z) { return [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1]; }
function _lmTrans(x, y, z) { return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]; }
function _lmRot(axis, deg) {
  const c = Math.cos(deg * Math.PI / 180), s = Math.sin(deg * Math.PI / 180);
  const m = _lmScale(1, 1, 1);
  const [i, j] = axis === 'x' ? [1, 2] : axis === 'y' ? [2, 0] : [0, 1];
  m[i * 5] = c; m[i * 4 + j] = s; m[j * 4 + i] = -s; m[j * 5] = c;
  return m;
}
function _lmPoint(x, y, z, m) {
  return [x * m[0] + y * m[4] + z * m[8] + m[12],
          x * m[1] + y * m[5] + z * m[9] + m[13],
          x * m[2] + y * m[6] + z * m[10] + m[14]];
}

// A Linden tree as Firestorm builds it up close (LLVOTree::updateMesh /
// genBranchPipeline): the trunk and branches are tapered cylinders, each
// branch tip carries two crossed leaf quads, all scaled by
// radius = |scale| * 0.05 -- the prim scale itself is "very broken" for trees.
// Trunk wind bend and the bark noise are left out. Z-up (SL) points are
// turned into three's Y-up (x, z, -y) as they are written.
function makeLindenTreeGeometry(species, scale) {
  const t = LINDEN_TREE_PARAMS[species] || LINDEN_TREE_PARAMS[0];
  const [droop0, twist, branches, depth, step, trunkDepth, branchLen, trunkLen,
         leafScale, trunkAsp, branchAsp, taper] = t;
  const radius = Math.max(Math.hypot(scale[0], scale[1], scale[2]) * 0.05, 0.01);
  const droop = droop0 + 25;              // + 25 * (1 - |trunk bend|), no wind
  const pos = [], uv = [], idx = [];
  const put = (p, u, v) => { pos.push(p[0], p[2], -p[1]); uv.push(u, v); };
  const SLICES = 6;
  const cylinder = (m) => {
    const b = pos.length / 3;
    for (let k = 0; k <= 1; k++) {
      const r = 0.65 * (k ? taper : 1);
      for (let j = 0; j <= SLICES; j++) {
        const a = (j / SLICES) * Math.PI * 2;
        put(_lmPoint(Math.cos(a) * r, Math.sin(a) * r, k, m), (j / SLICES) * 0.49, 1 - k / 2);
      }
    }
    for (let j = 0; j < SLICES; j++) {
      const a = b + j, c = b + j + SLICES + 1;
      idx.push(a, a + 1, c + 1, a, c + 1, c);
    }
  };
  const [u0, v0, u1, v1] = LINDEN_LEAF_UV;
  const leaves = (m) => {
    for (const [dx, dy] of [[0.5, 0], [0, 0.5]]) {
      const b = pos.length / 3;
      put(_lmPoint(-dx, -dy, 0, m), u0, v0);
      put(_lmPoint(dx, dy, 0, m), u1, v0);
      put(_lmPoint(dx, dy, 1, m), u1, v1);
      put(_lmPoint(-dx, -dy, 1, m), u0, v1);
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
  };
  const gen = (m, d, td, sc) => {
    const trunk = td > 0 || sc === 1;
    const len = trunk ? trunkLen : branchLen;
    const asp = trunk ? trunkAsp : branchAsp;
    if (d > 0) {
      const w = sc * len * asp;
      if (w > 0 && len > 0) cylinder(_lmMul(_lmScale(w, w, sc * len), m));
      const ct = 360 / branches;
      for (let i = 0; i < Math.floor(branches); i++) {
        const tm = _lmMul(_lmTrans(0, 0, sc * len), m);
        const tw = i % 2 === 0 ? twist : -twist;
        const rot = _lmMul(_lmMul(_lmRot('z', 20), _lmRot('y', droop)), _lmRot('z', (ct + tw) * i));
        gen(_lmMul(rot, tm), d - 1, 0, sc * step);
      }
      if (td > 0) {
        gen(_lmMul(_lmRot('z', 70.5), _lmMul(_lmTrans(0, 0, sc * len), m)), d, td - 1, sc * step);
      }
    } else {
      const s = sc * leafScale;
      leaves(_lmMul(_lmScale(s, s, s), m));
    }
  };
  gen(_lmMul(_lmScale(radius, radius, radius), _lmMul(_lmRot('z', 90), _lmTrans(0, 0, -0.1))),
      depth, trunkDepth, 1);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

// Linden grass (pcode 95), grass.xml: [texture_id, blade_size_x, blade_size_y].
// The State byte is the species here too.
const LINDEN_GRASS_SPECIES = [
  ['6c4727b8-ac79-ba44-3b81-f9aa887b47eb', 1.35, 1.35],
  ['79504bf5-c3ec-0763-6563-d843de66d0a1', 1, 0.66],
  ['6c4727b8-ac79-ba44-3b81-f9aa887b47eb', 1.8, 1.8],
  ['99bd60a2-3250-efc9-2e39-2fbcadefbecc', 1, 1],
  ['7a2b3a4a-53c2-53ac-5716-aac7d743c020', 2.25, 2.25],
  ['8f458549-173b-23ff-d4ff-bfaa5ea2371b', 2, 2]
];

function lindenGrassTexture(species) {
  return (LINDEN_GRASS_SPECIES[species] || LINDEN_GRASS_SPECIES[0])[0];
}

// LLVOGrass: 32 blades scattered around the object with a normal
// distribution (sd 0.15 x scale), each a quad 0.25*blade_size_x wide at the
// base and 0.5*blade_size_y tall, randomly turned and sized by 0.5-1.5.
// The prim scale only spreads the clump; it never makes a blade bigger.
// Firestorm puts every blade's foot on the land under it (resolveHeightRegion)
// and ignores the prim's height and rotation, so grass rezzed in a skybox
// still grows on the ground below. The geometry keeps its as-built blades in
// userData._grassBase and this moves each vertex down/up to the terrain.
const lindenGrassMeshes = new Set();
let _grassRegroundTimer = 0;

function groundLindenGrass(mesh) {
  const geo = mesh.geometry;
  if (!geo || !geo.userData || !geo.userData._grassBase) return;
  if (mesh.parent !== scene) return;          // linked grass: leave it to the linkset
  mesh.quaternion.set(0, 0, 0, 1);
  lindenGrassMeshes.add(mesh);
  const base = geo.userData._grassBase;
  const attr = geo.getAttribute('position');
  const arr = attr.array;
  const sx = mesh.position.x, sy = -mesh.position.z, sz = mesh.position.y;
  // Blade vertices (makeLindenGrassGeometry): 0 and 1 the feet, 2 the top
  // above foot 1, 3 the top above foot 0. Three frame: sim x = x, sim y = -z.
  const FOOT = [0, 1, 1, 0];
  for (let i = 0; i < base.length; i += 12) {
    const g = [0, 1].map((f) => terrainHeightAt(sx + base[i + f * 3], sy - base[i + f * 3 + 2]) - sz);
    for (let v = 0; v < 4; v++) {
      const o = i + v * 3;
      arr[o] = base[o]; arr[o + 1] = base[o + 1] + g[FOOT[v]]; arr[o + 2] = base[o + 2];
    }
  }
  attr.needsUpdate = true;
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
}

function regroundLindenGrassSoon() {
  if (_grassRegroundTimer || lindenGrassMeshes.size === 0) return;
  _grassRegroundTimer = setTimeout(() => {
    _grassRegroundTimer = 0;
    for (const m of lindenGrassMeshes) {
      if (!m.parent) { lindenGrassMeshes.delete(m); continue; }
      groundLindenGrass(m);
    }
  }, 250);
}

function makeLindenGrassGeometry(species, scale) {
  const [, bx, by] = LINDEN_GRASS_SPECIES[species] || LINDEN_GRASS_SPECIES[0];
  let seed = 0x2f6b;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const pos = [], uv = [], idx = [];
  const put = (x, y, z, u, v) => { pos.push(x, z, -y); uv.push(u, v); };
  for (let i = 0; i < 32; i++) {
    const r = Math.sqrt(-2 * Math.log(Math.max(rnd(), 1e-6)));
    const a = 2 * Math.PI * rnd();
    const x = r * Math.sin(a) * 0.15 * scale[0];
    const y = r * Math.cos(a) * 0.15 * scale[1];
    const rot = rnd() * Math.PI;
    const wmod = 0.5 + rnd();
    const xf = Math.sin(rot) * 0.25 * bx * wmod, yf = Math.cos(rot) * 0.25 * bx * wmod;
    const dzx = rnd() * 0.0625, dzy = rnd() * 0.0625;
    const h = 0.5 * by * wmod;
    const b = pos.length / 3;
    put(x + xf, y + yf, 0, 0, 0);
    put(x - xf, y - yf, 0, 1, 0);
    put(x - xf + dzx, y - yf + dzy, h, 1, 0.98);
    put(x + xf + dzx, y + yf + dzy, h, 0, 0.98);
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  geo.userData._grassBase = Float32Array.from(pos);
  return geo;
}

function makeTreeGeometry(sx, sy, sz, lod) {
  const segs = lod ? 6 : 10;
  const trunkH = sy * 0.45;
  const trunkR = Math.max(0.12 * Math.min(sx, sz), 0.08);
  const trunkGeo = new THREE.CylinderGeometry(trunkR * 0.75, trunkR * 1.1, trunkH, segs);
  trunkGeo.translate(0, -sy * 0.5 + trunkH * 0.5, 0);

  const c1H = sy * 0.45;
  const c1R = Math.max(0.65 * Math.max(sx, sz), 0.35);
  const c1Geo = new THREE.ConeGeometry(c1R, c1H, segs);
  c1Geo.translate(0, -sy * 0.5 + sy * 0.45, 0);

  const c2H = sy * 0.4;
  const c2R = Math.max(0.52 * Math.max(sx, sz), 0.28);
  const c2Geo = new THREE.ConeGeometry(c2R, c2H, segs);
  c2Geo.translate(0, -sy * 0.5 + sy * 0.65, 0);

  const c3H = sy * 0.35;
  const c3R = Math.max(0.38 * Math.max(sx, sz), 0.2);
  const c3Geo = new THREE.ConeGeometry(c3R, c3H, segs);
  c3Geo.translate(0, -sy * 0.5 + sy * 0.82, 0);

  const geos = [trunkGeo, c1Geo, c2Geo, c3Geo];
  const merged = mergeBufferGeometries(geos);
  geos.forEach(g => g.dispose());
  return merged;
}

function makeGrassGeometry(sx, sy, sz) {
  const g1 = new THREE.PlaneGeometry(sx, sy);
  const g2 = new THREE.PlaneGeometry(sx, sy);
  g2.rotateY(Math.PI / 2);
  const g3 = new THREE.PlaneGeometry(sx, sy);
  g3.rotateY(Math.PI / 4);
  const geos = [g1, g2, g3];
  const merged = mergeBufferGeometries(geos);
  geos.forEach(g => g.dispose());
  return merged;
}

function makeRockGeometry(sx, sy, sz, lod) {
  const geo = new THREE.DodecahedronGeometry(0.5, lod ? 0 : 1);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const noise = 1.0 + Math.sin(x * 6.0 + y * 4.0) * 0.14 + Math.cos(z * 5.0) * 0.09;
    pos.setXYZ(i, x * noise, y * noise, z * noise);
  }
  geo.computeVertexNormals();
  geo.scale(sx, sy, sz);
  return geo;
}

// --------------------------------------------------------------------
// Sculpted prim geometry generator (Second Life / OpenSim RGB mesh maps)
// --------------------------------------------------------------------
const sculptGeoCache = new Map();
const pendingSculptFetches = new Map();
// Coalesced IndexedDB sculpt reads: meshes asking for the same cacheKey
// share one geoDbGet promise and EACH attaches its own clone on resolve.
// Without this the second waiter saw the filled cache and returned without
// ever dressing its own mesh.
const pendingSculptGeometryByKey = new Map(); // cacheKey -> Set<Mesh>

function buildSculptGeometry(imgData, width, height, sculptType, sculptFlags, scale, lod) {
  // Preserve the source map's aspect ratio. A fixed 32x32 grid badly
  // undersamples one axis of legacy 64x256 sculpt maps (the nearby boat is
  // one), turning the intended hull into an oval.
  const { sizeS, sizeT } = sculptGridResolution(width, height, lod);
  // Displacement + normals live in assets/sculpt_build.js so the worker
  // (geo_worker.js) and the small-grid sync fallback below share one
  // implementation instead of drifting apart.
  const { pos, uv, idx } = sculptGridPositions(
    imgData, width, height, sizeS, sizeT, sculptType, sculptFlags, scale);
  const norm = computeIndexedNormals(pos, idx);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geom.setIndex(new THREE.BufferAttribute(idx, 1));
  geom.computeBoundingSphere();
  return geom;
}

// --------------------------------------------------------------------
// Persistent geometry cache (IndexedDB).
//
// Sculpt geometry is built in the browser by walking every pixel of the
// sculpt map, so it is the one expensive step the bridge's disk caches cannot
// remove -- they persist the *texture*, but each reload still re-runs the
// displacement. sculptGeoCache is per-page, so a refresh rebuilt all 274
// sculpts from scratch. Vertex buffers are typed arrays and therefore
// structured-cloneable, so they can go straight into IndexedDB.
//
// Eviction matches the bridge: 7 days since last *use*, with the stamp
// refreshed on every hit, so geometry you keep looking at never ages out.
// --------------------------------------------------------------------
const GEO_DB_NAME = 'craftstorm-geo';
const GEO_STORE = 'sculpts';
const GEO_VERSION = 6;          // v6: sculpt maps fetched lossless, alpha stripped (v5: image-resolution grid)
const GEO_MAX_AGE_MS = 7 * 86400 * 1000;
let geoDbPromise = null;

function geoDb() {
  if (geoDbPromise) return geoDbPromise;
  geoDbPromise = new Promise((resolve) => {
    let req;
    try { req = indexedDB.open(GEO_DB_NAME, GEO_VERSION); } catch { return resolve(null); }
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      if (ev.oldVersion > 0 && ev.oldVersion < GEO_VERSION && db.objectStoreNames.contains(GEO_STORE)) {
        db.deleteObjectStore(GEO_STORE);
      }
      if (!db.objectStoreNames.contains(GEO_STORE)) db.createObjectStore(GEO_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    // Private-browsing and disabled-storage modes both reject here; the cache
    // is an optimisation, so degrade to rebuilding rather than failing.
    req.onerror = () => resolve(null);
  });
  return geoDbPromise;
}

async function geoDbGet(key) {
  const db = await geoDb();
  if (!db) return null;
  return new Promise((resolve) => {
    let req;
    try { req = db.transaction(GEO_STORE, 'readonly').objectStore(GEO_STORE).get(key); }
    catch { return resolve(null); }
    req.onsuccess = () => {
      const rec = req.result;
      if (!rec || rec.v !== GEO_VERSION) return resolve(null);
      resolve(rec);
    };
    req.onerror = () => resolve(null);
  });
}

function geoDbPut(key, rec) {
  geoDb().then((db) => {
    if (!db) return;
    try { db.transaction(GEO_STORE, 'readwrite').objectStore(GEO_STORE).put(rec, key); }
    catch { /* quota or storage disabled -- rebuilding still works */ }
  });
}

async function geoDbSweep() {
  const db = await geoDb();
  if (!db) return;
  const cutoff = Date.now() - GEO_MAX_AGE_MS;
  try {
    const store = db.transaction(GEO_STORE, 'readwrite').objectStore(GEO_STORE);
    const req = store.openCursor();
    let removed = 0;
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) {
        if (removed) dbg(`[craftstorm] geo cache: evicted ${removed} entries unused for 7 days`);
        return;
      }
      const rec = cur.value;
      if (!rec || rec.v !== GEO_VERSION || !rec.used || rec.used < cutoff) { cur.delete(); removed++; }
      cur.continue();
    };
  } catch { /* nothing to sweep */ }
}

function geometryToRecord(geo) {
  const a = geo.attributes;
  return {
    v: GEO_VERSION,
    used: Date.now(),
    pos: a.position ? a.position.array : null,
    norm: a.normal ? a.normal.array : null,
    uv: a.uv ? a.uv.array : null,
    idx: geo.index ? geo.index.array : null,
  };
}

function recordToGeometry(rec) {
  if (!rec || !rec.pos) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(rec.pos, 3));
  if (rec.norm) geo.setAttribute('normal', new THREE.BufferAttribute(rec.norm, 3));
  if (rec.uv) geo.setAttribute('uv', new THREE.BufferAttribute(rec.uv, 2));
  if (rec.idx) geo.setIndex(new THREE.BufferAttribute(rec.idx, 1));
  if (!rec.norm) geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

geoDbSweep();

function applySculptToMesh(mesh, sculptId, sculptType, sculptFlags, scale, lod = false) {
  if (!sculptId || sculptId === '00000000-0000-0000-0000-000000000000') return;
  const detailKey = lod ? 'low' : 'high';
  const cacheKey = `${sculptId}:${sculptType}:${sculptFlags}:${scale[0].toFixed(2)},${scale[1].toFixed(2)},${scale[2].toFixed(2)}:${detailKey}`;
  if (sculptGeoCache.has(cacheKey)) {
    const cached = sculptGeoCache.get(cacheKey);
    // LRU refresh.
    try { sculptGeoCache.delete(cacheKey); sculptGeoCache.set(cacheKey, cached); } catch {}
    disposeGeometry(mesh.geometry);
    mesh.geometry = cached.clone();
    updateSpatialHash(mesh.userData._localId);
    return;
  }

  // Try the persistent cache before paying for the sculpt-map walk again.
  // A miss falls through to the original image path on the next tick.
  // Coalesced: concurrent callers for one key share a single read and each
  // dresses its own (aliveness-checked) mesh from the shared result.
  const coWaiters = pendingSculptGeometryByKey.get(cacheKey);
  if (coWaiters) { coWaiters.add(mesh); return; }
  {
    const waiters = new Set([mesh]);
    pendingSculptGeometryByKey.set(cacheKey, waiters);
    geoDbGet(cacheKey).then((rec) => {
      const live = Array.from(pendingSculptGeometryByKey.get(cacheKey) || waiters);
      pendingSculptGeometryByKey.delete(cacheKey);
      if (sculptGeoCache.has(cacheKey)) {
        // Built while we were waiting (image path won the race): dress
        // every waiter from the cache instead of dropping all but one.
        const hit = sculptGeoCache.get(cacheKey);
        for (const m of live) {
          try {
            if (!m || !m.parent) continue;
            const lid = m.userData ? m.userData._localId : null;
            if (lid == null || objectMeshes.get(lid) !== m) continue;
            disposeGeometry(m.geometry);
            m.geometry = hit.clone();
            updateSpatialHash(lid);
          } catch {}
        }
        return;
      }
      const geo = recordToGeometry(rec);
      if (geo) {
        try {
          const eb = geometryEstBytes(geo);
          sculptGeoCache.set(cacheKey, geo.clone());
          cacheStats.geoBytes += eb;
          enforceSculptBudget();
        } catch {
          try { sculptGeoCache.set(cacheKey, geo.clone()); } catch {}
        }
        geoDbPut(cacheKey, { ...rec, used: Date.now() });  // refresh last-use stamp
        for (const m of live) {
          try {
            if (!m || !m.parent) continue;
            const lid = m.userData ? m.userData._localId : null;
            if (lid == null || objectMeshes.get(lid) !== m) continue;
            disposeGeometry(m.geometry);
            m.geometry = (m === mesh) ? geo : geo.clone();
            updateSpatialHash(lid);
          } catch {}
        }
        return;
      }
      for (const m of live) {
        try {
          if (!m || objectMeshes.get(m.userData ? m.userData._localId : -1) !== m) continue;
          startSculptBuild(m, sculptId, sculptType, sculptFlags, scale);
        } catch {}
      }
    });
    return;
  }
}

function startSculptBuild(mesh, sculptId, sculptType, sculptFlags, scale) {
  if (!pendingSculptFetches.has(sculptId)) {
    pendingSculptFetches.set(sculptId, new Set());
    meshIssued++;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width || 64;
      canvas.height = img.height || 64;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const waiting = pendingSculptFetches.get(sculptId) || [];
      pendingSculptFetches.delete(sculptId); meshSettled++; updateHudStats();

      // Same fan-out guard as /mesh/ above: one sculpt map shared by dozens
      // of trees. Builds run in geo_worker.js (large grids) or synchronously
      // (small grids, sub-ms), so nothing here blocks the onload: each job is
      // posted through the deferred queue and attaches on resolve, near-first
      // so surroundings complete before background.
      const nearestFirst = [...waiting].sort((a, b) => {
        const da = a && a.position ? a.position.distanceToSquared(playerPos) : Infinity;
        const db = b && b.position ? b.position.distanceToSquared(playerPos) : Infinity;
        return da - db;
      });
      const dressSculpt = (targetMesh) => {
        if (!targetMesh || !targetMesh.parent) return;
        const lid = targetMesh.userData._localId;
        if (lid == null || objectMeshes.get(lid) !== targetMesh) return;
        const targetScale = targetMesh.userData._scale || scale;
        const targetLod = targetMesh.userData._detail === 'low';
        requestSculptGeometry(imgData, canvas.width, canvas.height, sculptType, sculptFlags, targetScale, targetLod).then((geo) => {
          // Died, reborn under a new mesh, or reparented mid-build: never
          // attach stale geometry to the wrong object.
          if (objectMeshes.get(lid) !== targetMesh || !targetMesh.parent) return;
          const k = `${sculptId}:${sculptType}:${sculptFlags}:${targetScale[0].toFixed(2)},${targetScale[1].toFixed(2)},${targetScale[2].toFixed(2)}:${targetLod ? 'low' : 'high'}`;
          try {
            const eb2 = geometryEstBytes(geo);
            // Only count the template once per key.
            if (!sculptGeoCache.has(k)) cacheStats.geoBytes += eb2;
            sculptGeoCache.set(k, geo.clone());
            enforceSculptBudget();
          } catch {
            try { sculptGeoCache.set(k, geo.clone()); } catch {}
          }
          geoDbPut(k, geometryToRecord(geo));  // survives the next reload
          disposeGeometry(targetMesh.geometry);
          targetMesh.geometry = geo;
          // Queue the BVH at attach (idle slices), so the first collision or
          // pick never pays a 200ms+ synchronous build on the render path.
          try { queueGeometryBVH(geo); } catch {}
          // The initial placeholder's AABB was cached during upsert. Refresh it
          // now so a newly arrived sculpt path can actually become a floor.
          updateSpatialHash(targetMesh.userData._localId);
        });
      };
      for (const targetMesh of nearestFirst) {
        const tm = targetMesh; deferFrameWork(() => dressSculpt(tm));
      }
    };
    // format=sculpt: lossless PNG with alpha stripped. Through the default
    // path an opaque map came back as lossy JPEG and a zero-alpha map (common
    // in uploaded sculpts) read back as all-black through the canvas below.
    img.src = `/texture/${sculptId}?format=sculpt&cb=${Date.now()}`;
    img.onerror = () => {
      if (pendingSculptFetches.delete(sculptId)) { meshSettled++; updateHudStats(); }
    };
  }
  pendingSculptFetches.get(sculptId).add(mesh); updateHudStats();
}

// --------------------------------------------------------------------
// Second Life / OpenSim 3D Mesh asset loader & geometry builder
// --------------------------------------------------------------------
const meshAssetCache = new Map();
const pendingMeshFetches = new Map();

// Mesh LOD, the way Firestorm does it: SL mesh assets ship four detail levels
// (high, medium, low, lowest) and the viewer draws the one that fits the
// object's size on screen (assets/screen_lod.js meshLodLevel, same formula
// and thresholds as LLVOVolume). Drawing high at every distance up to 70 m
// put 5M+ triangles in a frame. A level the asset lacks, or that saves
// little, keeps the next better one. Rigged meshes stay full detail.
const MESH_LOD_MAX_INFLIGHT = 6;
const meshLodCache = new Map();     // `${meshId}|${lod}` -> mesh data
const meshLodFetches = new Map();   // `${meshId}|${lod}` -> Promise<data|null>
const meshLodUseless = new Set();   // `${meshId}|${lod}`: missing, rigged, mismatched or not cheaper
const meshLodStats = { low: 0, swaps: 0 };   // low = objects below high detail
function meshDataTris(data) {
  let n = 0;
  for (const f of (data && data.faces) || []) n += f.indices ? f.indices.length / 3 : (f.positions?.length || 0) / 9;
  return n;
}
function fetchMeshLod(meshId, lod) {
  const key = `${meshId}|${lod}`;
  let p = meshLodFetches.get(key);
  if (p) return p;
  p = fetch(`/mesh/${meshId}?fmt=${MESH_FORMAT}&lod=${lod}`)
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null)
    .then((data) => {
      meshLodFetches.delete(key);
      const high = meshAssetCache.get(meshId);
      if (!data || !data.faces || data.skin ||
          (high && (data.faces.length !== high.faces.length || meshDataTris(data) > meshDataTris(high) * 0.85))) {
        meshLodUseless.add(key);
        return null;
      }
      meshLodCache.set(key, data);
      return data;
    });
  meshLodFetches.set(key, p);
  return p;
}
function swapMeshLodGeometry(mesh, data, lod) {
  const ud = mesh.userData;
  const matCount = Array.isArray(mesh.material) ? mesh.material.length : 1;
  if (data.faces.length !== matCount) { meshLodUseless.add(`${ud._meshId}|${lod}`); return; }
  const token = Symbol('mesh-lod');
  ud._meshLodToken = token;
  ud._meshLodPending = true;
  requestStaticMeshGeometry(data, ud._scale || [1, 1, 1]).then((geo) => {
    if (ud._meshLodToken === token) ud._meshLodPending = false;
    if (!geo) return;
    if (ud._meshLodToken !== token || objectMeshes.get(ud._localId) !== mesh ||
        ud._riggedMesh || ud._animRig || ud._animRigPending) {
      disposeGeometry(geo);
      return;
    }
    const old = mesh.geometry;
    mesh.geometry = geo;
    // The radius belongs to the object, not to this level's triangles.
    if (ud._lodRadiusGeo === old) ud._lodRadiusGeo = geo;
    disposeGeometry(old);
    const wasLow = (ud._meshLod || 'high') !== 'high';
    if (wasLow && lod === 'high') meshLodStats.low--;
    if (!wasLow && lod !== 'high') meshLodStats.low++;
    ud._meshLod = lod;
    meshLodStats.swaps++;
    if (lod === 'high') { try { queueGeometryBVH(geo); } catch {} }
    updateSpatialHash(ud._localId);
  }).catch(() => { if (ud._meshLodToken === token) ud._meshLodPending = false; });
}
function meshLodRadius(mesh) {
  const ud = mesh.userData;
  if (ud._lodRadiusGeo === mesh.geometry && ud._lodRadius > 0) return ud._lodRadius;
  const geo = mesh.geometry;
  if (!geo.boundingSphere) { try { geo.computeBoundingSphere(); } catch {} }
  let radius = geo.boundingSphere ? geo.boundingSphere.radius : 0;
  const sc = ud._scale;
  if (radius > 0 && Array.isArray(sc)) {
    radius *= Math.max(Math.abs(sc[0]) || 0, Math.abs(sc[1]) || 0, Math.abs(sc[2]) || 0, 0.001);
  }
  if (radius > 0) { ud._lodRadius = radius; ud._lodRadiusGeo = geo; }
  return radius;
}
function updateMeshAssetLod(mesh, dist) {
  const ud = mesh.userData;
  const meshId = ud._meshId;
  if (!meshId || ud._meshLodPending || ud._riggedHost || ud._riggedMesh || ud._animRig || ud._animRigPending) return;
  // Still on its placeholder or mid-build (empty geometry): nothing to swap yet.
  if (ud._deferredMeshAsset || !(mesh.geometry?.attributes?.position?.count > 0)) return;
  const cur = ud._meshLod || 'high';
  const radius = meshLodRadius(mesh);
  let level = meshLodLevel(radius, dist, lodFactor, camera.fov, MESH_LOD_NAMES.indexOf(cur));
  // A level the asset cannot give us: use the next better one.
  while (level < 3 && meshLodUseless.has(`${meshId}|${MESH_LOD_NAMES[level]}`)) level++;
  const want = MESH_LOD_NAMES[level];
  if (want === cur) return;
  if (want === 'high') {
    const high = meshAssetCache.get(meshId);
    if (high) swapMeshLodGeometry(mesh, high, 'high');
    return;
  }
  const data = meshLodCache.get(`${meshId}|${want}`);
  if (data) { swapMeshLodGeometry(mesh, data, want); return; }
  if (!meshLodFetches.has(`${meshId}|${want}`) && meshLodFetches.size >= MESH_LOD_MAX_INFLIGHT) return;
  // Next cull pass picks the cached data up; no callback fan-out here.
  fetchMeshLod(meshId, want);
}
// Session-cumulative asset download accounting (mesh + sculpt share a counter).
let meshIssued = 0, meshSettled = 0;
const MESH_ASSET_LOAD_DISTANCE = 96;
const MESH_WORKER_MIN_VERTICES = 2048;
let meshWorkerRequestId = 0;
const meshWorkerPending = new Map();
// Worker utilization for the HUD: jobs completed + compute ms reported back
// by the worker, folded into a % of the HUD window below (see workerHud).
const meshWorkerStat = { jobs: 0, busy: 0, pct: 0 };
let meshBuildWorker = null;
if (typeof Worker !== 'undefined') {
  try {
    meshBuildWorker = new Worker('./assets/mesh_worker.js', { type: 'module' });
    meshBuildWorker.onmessage = (ev) => offFrame('meshWorker', () => onMeshWorkerMessage(ev));
    const onMeshWorkerMessage = ({ data }) => {
      const job = meshWorkerPending.get(data.id);
      if (!job) return;
      meshWorkerPending.delete(data.id);
      meshWorkerStat.jobs++;
      meshWorkerStat.busy += data.ms || 0;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(data.pos), 3));
      if (data.hasNormals) geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(data.norm), 3));
      else geo.computeVertexNormals();
      geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(data.uv), 2));
      const IndexType = data.index32 ? Uint32Array : Uint16Array;
      geo.setIndex(new THREE.BufferAttribute(new IndexType(data.idx), 1));
      for (const [start, count, materialIndex] of data.groups) geo.addGroup(start, count, materialIndex);
      // Bounding sphere arrives with the buffers (computed in-worker); the
      // fallback covers a stale worker from a mixed-version deploy.
      if (data.sphere) {
        geo.boundingSphere = new THREE.Sphere(
          new THREE.Vector3(data.sphere.center[0], data.sphere.center[1], data.sphere.center[2]), data.sphere.radius);
      } else {
        geo.computeBoundingSphere();
      }
      try { job.resolve(geo); } catch {}
    };
    const failMeshWorkerJobs = () => {
      // Never leave promises pending: settle every outstanding job with the
      // synchronous fallback so placeholders resolve and references drop.
      const pending = Array.from(meshWorkerPending.entries());
      meshWorkerPending.clear();
      for (const [, job] of pending) {
        try {
          const fb = buildMeshAssetGeometry({ faces: job.payload.faces }, job.payload.scale, false);
          job.resolve(fb);
        } catch {
          try { job.resolve(null); } catch {}
        }
      }
      updateHudStats();
    };
    meshBuildWorker.onerror = () => {
      // Pending callers fall back synchronously; future requests use
      // the synchronous path rather than letting a worker crash break the scene.
      try { failMeshWorkerJobs(); } catch {}
      meshBuildWorker?.terminate();
      meshBuildWorker = null;
    };
    // A worker that dies without firing onerror (or answers with an error
    // payload) must still settle its jobs; onmessage error payloads fall
    // through to the same fallback.
    meshBuildWorker._failPending = failMeshWorkerJobs;
  } catch { meshBuildWorker = null; }
}

function requestStaticMeshGeometry(meshData, scale) {
  const vertices = meshData.faces.reduce((sum, face) => sum + Math.floor((face.positions?.length || 0) / 3), 0);
  if (!meshBuildWorker || vertices < MESH_WORKER_MIN_VERTICES) {
    return Promise.resolve(buildMeshAssetGeometry(meshData, scale, false));
  }
  // Same bind-pose bake as the main-thread path (see riggedBindBake):
  // precomputed here (needs THREE) and shipped as plain arrays.
  const bake = riggedBindBake(meshData);
  return new Promise((resolve, reject) => {
    const id = ++meshWorkerRequestId;
    meshWorkerPending.set(id, { resolve, reject, payload: { faces: meshData.faces, scale }, enqueuedAt: performance.now() });
    try {
      meshBuildWorker.postMessage({ id, faces: meshData.faces, scale,
        bind: bake ? Array.from(bake.m.elements) : null,
        bindN: bake ? Array.from(bake.n.elements) : null });
    } catch (e) {
      meshWorkerPending.delete(id);
      // Post failed (worker dead): synchronous fallback immediately.
      try { resolve(buildMeshAssetGeometry(meshData, scale, false)); }
      catch { resolve(null); }
    }
  });
}

// Sculpt builds off the UI thread (see assets/geo_worker.js). Same pattern as
// the static-mesh worker above: small grids stay synchronous (sub-ms, not
// worth a round trip), large ones go to the worker and resolve with a ready
// THREE geometry. On worker failure the pending meshes keep their placeholder
// and future requests use the sync path -- the scene never breaks.
const SCULPT_WORKER_MIN_VERTICES = 2048;
let sculptWorkerRequestId = 0;
const sculptWorkerPending = new Map();
// Two geo workers round-robin: sculpt/volume jobs queue FIFO per worker, so
// one worker means one 16k-vert build blocks every job behind it. Two buys
// ~2x build throughput on 4+ core machines (the common case); on dual-core
// the OS time-slices and the main thread still wins every budget race, so
// this degrades to sequential with no correctness change. A dead worker is
// removed and the survivor(s) take the full load; the last one dying drops
// back to the sync path.
const GEO_WORKER_COUNT = 2;
const geoWorkers = [];
let geoWorkerNext = 0;
function geoWorkerAvail() { return geoWorkers.length > 0; }
function postGeoJob(msg) {
  const w = geoWorkers[geoWorkerNext++ % geoWorkers.length];
  try { w.postMessage(msg); } catch {}
  return w;
}
function geoWorkerOldestAgeMs() {
  let oldest = 0;
  const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const scan = (m) => {
    for (const [, job] of m) {
      const t = job && job.enqueuedAt;
      if (typeof t === 'number') {
        const age = now - t;
        if (age > oldest) oldest = age;
      }
    }
  };
  try { scan(sculptWorkerPending); scan(volumeWorkerPending); } catch {}
  return oldest;
}
if (typeof Worker !== 'undefined') {
  for (let i = 0; i < GEO_WORKER_COUNT; i++) {
    let w = null;
    try {
      w = new Worker('./assets/geo_worker.js', { type: 'module' });
    } catch { w = null; }
    if (!w) continue;
    w._stat = { jobs: 0, busy: 0, pct: 0 };
    w.onmessage = (ev) => offFrame('sculptWorker', () => onGeoWorkerMessage(ev));
    const onGeoWorkerMessage = ({ data }) => {
      const sjob = sculptWorkerPending.get(data.id);
      if (sjob) {
        sculptWorkerPending.delete(data.id);
        w._stat.jobs++;
        w._stat.busy += data.ms || 0;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(data.pos), 3));
        geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(data.norm), 3));
        geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(data.uv), 2));
        const IndexType = data.index32 ? Uint32Array : Uint16Array;
        geo.setIndex(new THREE.BufferAttribute(new IndexType(data.idx), 1));
        if (data.sphere) {
          geo.boundingSphere = new THREE.Sphere(
            new THREE.Vector3(data.sphere.center[0], data.sphere.center[1], data.sphere.center[2]), data.sphere.radius);
        } else {
          geo.computeBoundingSphere();
        }
        try { sjob.resolve(geo); } catch {}
        return;
      }
      const vjob = volumeWorkerPending.get(data.id);
      if (vjob) {
        volumeWorkerPending.delete(data.id);
        w._stat.jobs++;
        w._stat.busy += data.ms || 0;
        if (data.error) {
          if (data.error === 'short-profile') volStats.nullShortProfile++;
          else if (data.error === 'ring-mismatch') volStats.nullRingMismatch++;
          else volStats.nullNoTris++;
          try { vjob.resolve(null); } catch {}
          return;
        }
        volStats.ok++;
        try {
          const vgeo = wrapVolumeResult(new Float32Array(data.pos), new Float32Array(data.norm), data.sphere,
                                        data.uv ? new Float32Array(data.uv) : null, data.groups || null);
          try {
            const ck = vjob.payload && vjob.payload.key;
            if (ck && vgeo) volumeCachePut(ck, vgeo.clone());
          } catch {}
          vjob.resolve(vgeo);
        } catch (e) { try { vjob.resolve(null); } catch {} }
      }
    };
    w.onerror = () => {
      // Settle jobs assigned to the dead worker with the synchronous
      // fallback; survivors keep their jobs. Never leave promises pending.
      try {
        for (const [id, job] of Array.from(sculptWorkerPending.entries())) {
          if (job && job.worker === w) {
            sculptWorkerPending.delete(id);
            try {
              const p = job.payload || {};
              job.resolve(buildSculptGeometry(p.imgData, p.width, p.height, p.sculptType, p.sculptFlags, p.scale, p.lod));
            } catch {
              try { job.resolve(null); } catch {}
            }
          }
        }
        for (const [id, job] of Array.from(volumeWorkerPending.entries())) {
          if (job && job.worker === w) {
            volumeWorkerPending.delete(id);
            try { job.resolve(null); } catch {}
          }
        }
      } catch {}
      try { w.terminate(); } catch {}
      const at = geoWorkers.indexOf(w);
      if (at >= 0) geoWorkers.splice(at, 1);
      try { updateHudStats(); } catch {}
    };
    geoWorkers.push(w);
  }
}

function requestSculptGeometry(imgData, width, height, sculptType, sculptFlags, scale, lod) {
  const { sizeS, sizeT } = sculptGridResolution(width, height, lod);
  if (!geoWorkerAvail() || sizeS * sizeT < SCULPT_WORKER_MIN_VERTICES) {
    return Promise.resolve(buildSculptGeometry(imgData, width, height, sculptType, sculptFlags, scale, lod));
  }
  return new Promise((resolve, reject) => {
    const id = ++sculptWorkerRequestId;
    const payload = { imgData, width, height, sculptType, sculptFlags, scale, lod };
    // Structured clone copies the pixels (one sculpt map is 65-260KB, sub-ms);
    // the worker transfers the result buffers back zero-copy.
    const worker = geoWorkerAvail() ? postGeoJob({ kind: 'sculpt', id, pixels: imgData,
      width, height, sizeS, sizeT, sculptType, sculptFlags, scale }) : null;
    if (!worker) {
      try { resolve(buildSculptGeometry(imgData, width, height, sculptType, sculptFlags, scale, lod)); }
      catch (e) { reject(e); }
      return;
    }
    sculptWorkerPending.set(id, { resolve, reject, payload, worker, enqueuedAt: performance.now() });
  });
}

// SL is Z-up, three.js Y-up: simToThree's (x, y, z) -> (x, z, -y) as a
// matrix, so an affine transform expressed in SL's frame can be carried over
// as C * M * C^-1 (C is a pure axis permutation, so its inverse is its
// transpose).
const SL_TO_THREE_M = new THREE.Matrix4().set(
  1, 0, 0, 0,
  0, 0, 1, 0,
  0, -1, 0, 0,
  0, 0, 0, 1);
const THREE_TO_SL_M = SL_TO_THREE_M.clone().transpose();
// LLMatrix4 serialises row-major, [i*4+j] = mMatrix[i][j], with the
// translation in row 3 (elements 12..14) -- the row-vector convention
// (v' = v * M). Read column-major that same layout is exactly the
// column-vector matrix three.js wants (M^T, translation in column 3), so a
// plain fromArray is the whole conversion between matrix conventions. Only
// the axis frame is left, and where that conversion belongs differs between
// the asset's two matrices, because they meet our skeleton at different
// points:
//
//   bind shape  maps the asset's own model space into SL bind space, and
//               its input is the decoder's already-swapped vertices, so the
//               swap is undone on the way in.
//   inverse bind maps SL bind space into a JOINT's local space, and its
//               output feeds a THREE.Bone whose local axes are three's, not
//               SL's (buildBoneHierarchy gives every bone an identity
//               rotation), so the swap is applied on the way out.
//
// Conjugating both -- the obvious-looking C*M*C^-1 for each -- composes to
// the same total transform, which is why a self-consistent synthetic test
// cannot tell the two apart. Against a real worn asset it is not the same:
// it leaves every joint rotated by exactly the frame swap at rest, and the
// garment lands on the avatar turned a quarter turn. Verified by measuring
// bone.matrixWorld * inverseBind against identity across all 52 joints of a
// real fitted-mesh attachment.
function slBindShapeToThree(arr16) {
  return new THREE.Matrix4().multiplyMatrices(
    new THREE.Matrix4().fromArray(arr16), THREE_TO_SL_M);
}
function slInverseBindToThree(arr16) {
  return new THREE.Matrix4().multiplyMatrices(
    SL_TO_THREE_M, new THREE.Matrix4().fromArray(arr16));
}

// Bind-pose bake for the STATIC fallback of a rigged asset (below). A rigged
// asset's raw verts live in its own normalized space -- only bind_shape_matrix
// carries the real proportions (a tavern cat's is 0.51 x 0.12 x 0.44, so the
// raw geometry is a cube-ish blob). Returns three-frame Matrix4 + normal
// matrix, or null when there is nothing to bake.
//
// Frame care: slBindShapeToThree is M*C^-1 (SL-frame result) -- the skinned
// path gets away with it because its boneInverse (C*M_inv) supplies the
// missing halves, which cancel in the middle (see the conjugation comment at
// slBindShapeToThree). The static bake has no such partner, so without the
// leading C the geometry lands with SL axes mislabeled as three's: the cat
// came out 12cm tall and 44cm deep (lying flat) instead of 44cm tall. Left-
// multiply by C here so the fallback stands up like the skinned bind pose.
function riggedBindBake(meshData) {
  const b = meshData && meshData.skin && meshData.skin.bindShapeMatrix;
  if (!Array.isArray(b) || b.length !== 16) return null;
  const m = new THREE.Matrix4().multiplyMatrices(SL_TO_THREE_M, slBindShapeToThree(b));
  return { m, n: new THREE.Matrix3().getNormalMatrix(m) };
}
// A mesh asset stores its vertices normalised into a unit cube; for a static
// mesh the prim's scale sizes it back up (the uploader set that scale to the
// model's real extents). A rigged one is different: the skin block's
// bind_shape_matrix already carries the un-normalisation and maps the unit
// cube straight into the skeleton's bind space in metres, and the prim's
// scale, position and rotation are never applied at all
// (LLDrawPoolAvatar::renderRigged / LLSkinningUtil). Applying the prim scale
// on top -- what happened when every mesh was treated as static -- is what
// blew worn mesh up to the wrong size and dropped it at the attachment
// offset instead of around the body.
function buildMeshAssetGeometry(meshData, scale, rigged = false) {
  const sx = !rigged && scale ? Math.max(scale[0], 0.001) : 1;
  const sy = !rigged && scale ? Math.max(scale[2], 0.001) : 1;
  const sz = !rigged && scale ? Math.max(scale[1], 0.001) : 1;
  // Static fallback of a rigged asset (idle animesh, pre-host worn mesh):
  // bake the bind pose, otherwise proportions come out of the raw
  // normalized space. Prim scale applies on top: object scale for animesh,
  // interim size for worn (the full skinned path takes over when hosted).
  const bake = !rigged ? riggedBindBake(meshData) : null;
  const bakeE = bake ? bake.m.elements : null;
  const bakeN = bake ? bake.n.elements : null;

  let totalVerts = 0;
  let totalIndices = 0;
  for (const f of meshData.faces) {
    totalVerts += Math.floor((f.positions?.length || 0) / 3);
    totalIndices += (f.indices?.length || 0);
  }

  const posArr = new Float32Array(totalVerts * 3);
  const normArr = new Float32Array(totalVerts * 3);
  const uvArr = new Float32Array(totalVerts * 2);
  const indexArr = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);
  const skinIdxArr = rigged ? new Uint16Array(totalVerts * 4) : null;
  const skinWArr = rigged ? new Float32Array(totalVerts * 4) : null;

  let vOffset = 0;
  let iOffset = 0;
  const geo = new THREE.BufferGeometry();
  let hasNormals = false;

  for (let faceIdx = 0; faceIdx < meshData.faces.length; faceIdx++) {
    const f = meshData.faces[faceIdx];
    const vertCount = Math.floor((f.positions?.length || 0) / 3);
    const indexCount = f.indices?.length || 0;

    for (let i = 0; i < vertCount; i++) {
      let px = f.positions[i * 3 + 0], py = f.positions[i * 3 + 1], pz = f.positions[i * 3 + 2];
      if (bakeE) {
        const x = px, y = py, z = pz; // Matrix4.elements is column-major
        px = bakeE[0] * x + bakeE[4] * y + bakeE[8] * z + bakeE[12];
        py = bakeE[1] * x + bakeE[5] * y + bakeE[9] * z + bakeE[13];
        pz = bakeE[2] * x + bakeE[6] * y + bakeE[10] * z + bakeE[14];
      }
      posArr[(vOffset + i) * 3 + 0] = px * sx;
      posArr[(vOffset + i) * 3 + 1] = py * sy;
      posArr[(vOffset + i) * 3 + 2] = pz * sz;

      if (f.normals && f.normals.length >= (i + 1) * 3) {
        let nx = f.normals[i * 3 + 0], ny = f.normals[i * 3 + 1], nz = f.normals[i * 3 + 2];
        if (bakeN) {
          const x = nx, y = ny, z = nz; // Matrix3.elements is column-major
          nx = bakeN[0] * x + bakeN[3] * y + bakeN[6] * z;
          ny = bakeN[1] * x + bakeN[4] * y + bakeN[7] * z;
          nz = bakeN[2] * x + bakeN[5] * y + bakeN[8] * z;
          const il = 1 / (Math.hypot(nx, ny, nz) || 1);
          nx *= il; ny *= il; nz *= il;
        }
        normArr[(vOffset + i) * 3 + 0] = nx;
        normArr[(vOffset + i) * 3 + 1] = ny;
        normArr[(vOffset + i) * 3 + 2] = nz;
        hasNormals = true;
      }
      if (f.uvs && f.uvs.length >= (i + 1) * 2) {
        uvArr[(vOffset + i) * 2 + 0] = f.uvs[i * 2 + 0];
        uvArr[(vOffset + i) * 2 + 1] = f.uvs[i * 2 + 1];
      }
      if (rigged) {
        const o = (vOffset + i) * 4;
        if (f.skinIndex && f.skinWeight && f.skinIndex.length >= (i + 1) * 4) {
          for (let k = 0; k < 4; k++) {
            skinIdxArr[o + k] = f.skinIndex[i * 4 + k];
            skinWArr[o + k] = f.skinWeight[i * 4 + k];
          }
        } else {
          // A face without weights in an otherwise rigged asset: pin it to
          // joint 0 rather than leaving zero weights, which would collapse
          // the vertex to the origin.
          skinIdxArr[o] = 0; skinWArr[o] = 1;
        }
      }
    }

    for (let j = 0; j < indexCount; j++) {
      indexArr[iOffset + j] = f.indices[j] + vOffset;
    }

    geo.addGroup(iOffset, indexCount, faceIdx);
    vOffset += vertCount;
    iOffset += indexCount;
  }

  geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  if (hasNormals) {
    geo.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
  } else {
    geo.computeVertexNormals();
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  geo.setIndex(new THREE.BufferAttribute(indexArr, 1));
  if (rigged) {
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIdxArr, 4));
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWArr, 4));
    // Bake bind_shape_matrix in once; positions and normals both.
    geo.applyMatrix4(slBindShapeToThree(meshData.skin.bindShapeMatrix));
    geo.userData.rigged = true;
  }
  return geo;
}

// A rigged mesh worn by `avatarMesh`: skinned to that avatar's live bones.
// three.js's skinning is bone.matrixWorld * boneInverse * bindMatrix * v, so
// with the bind-shape transform already baked into the geometry, bindMatrix
// = identity and boneInverse = the asset's inverse_bind_matrix per joint,
// the result is SL's own formula. The default 'attached' bind mode cancels
// the SkinnedMesh's own world transform out again, so it can hang under the
// placeholder prim (wherever the attachment offset puts that) and still land
// exactly on the skeleton. A joint the asset names that this skeleton lacks
// falls back to the root with an identity inverse: the vertex then stays at
// its bind-pose spot relative to the avatar, which is the least-wrong
// answer available.
function buildRiggedSkinnedMesh(geo, mats, meshData, avatarMesh) {
  const bones = avatarMesh.userData.bones;
  const rootBone = avatarMesh.userData.rootBone;
  const skin = meshData.skin;
  const boneList = [], inverses = [];
  skin.jointNames.forEach((name, i) => {
    const b = bones.get(name);
    if (b) { boneList.push(b); inverses.push(slInverseBindToThree(skin.inverseBindMatrix[i])); }
    else { boneList.push(rootBone); inverses.push(new THREE.Matrix4()); }
  });
  (Array.isArray(mats) ? mats : [mats]).forEach(liftAvatarMaterial);
  const sm = new THREE.SkinnedMesh(geo, mats);
  sm.bind(new THREE.Skeleton(boneList, inverses), new THREE.Matrix4());
  sm.frustumCulled = false;   // its bounds live wherever the bones are, not at the placeholder
  sm.castShadow = true;
  sm.receiveShadow = false;   // see makeSkinned: self-shadow lags the pose and flashes
  // THREE.SkinnedMesh computes a bounding sphere from the *current* pose and
  // then caches it forever, so on a walking avatar it goes stale within a
  // frame and the raycaster starts rejecting the mesh before it ever runs
  // the exact per-triangle test -- worn mesh would stop being clickable as
  // soon as its wearer moved. Both bind mode and the placeholder prim's
  // transform are rigid here (no scaling anywhere on the path), so local
  // distances are true metres: a sphere at the placeholder's origin wide
  // enough to hold any avatar-sized rig is always conservative. Missing it
  // costs nothing -- Mesh's own triangle test is bone-aware (getVertexPosition
  // applies the skin), so accuracy comes from there, not from this.
  sm.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 6);
  sm.boundingBox = null;
  sm.userData.jointOverrides = jointOverridesFor(skin, bones);
  return sm;
}

// Joint position overrides (LLVOAvatar::addAttachmentOverridesForObject). A
// mesh uploaded with "include joint positions" carries the skeleton it was
// built on in alt_inverse_bind_matrix, and indra moves the wearer's joints to
// those positions (the matrix translation, parent-local, SL frame) while it is
// worn. Mesh heads and hands rely on it for the Bento face and finger bones:
// left on the stock rest positions, lips, teeth, tongue and fingernails land
// centimetres off -- the mouth's inner faces show through the chin and nails
// float loose around the hand. mPelvis is left alone: avatar height and
// hover are placed elsewhere and an override there would lift the whole body.
function jointOverridesFor(skin, bones) {
  const alt = skin.altInverseBindMatrix;
  if (!Array.isArray(alt) || alt.length !== skin.jointNames.length) return null;
  const out = [];
  skin.jointNames.forEach((name, i) => {
    const b = bones.get(name);
    const m = alt[i];
    if (!b || name === 'mPelvis' || !m || m.length !== 16 || !b.userData.restPos) return;
    const pos = new THREE.Vector3(m[12], m[14], -m[13]);   // SL -> three axes
    if (!pos.toArray().every(Number.isFinite)) return;
    out.push({ bone: b, pos });
  });
  return out.length ? out : null;
}

// Every avatar wearing at least one overriding mesh. Re-evaluated when a
// rigged mesh is built and on the periodic outfit check, so a detached head
// or hands hands the joints back to the stock skeleton.
const jointOverrideAvatars = new Set();

function inScene(obj) {
  for (let o = obj; o; o = o.parent) if (o === scene) return true;
  return false;
}

// Registered until its prim is removed or its rigged mesh rebuilt, not merely
// while it happens to be in the scene.
function overrideMeshAlive(sm) {
  const owner = sm.parent;
  return !!owner && !!sm.userData.jointOverrides && owner.userData._riggedMesh === sm
    && objectMeshes.get(owner.userData._localId) === owner;
}

function applyJointOverrides(avatarMesh) {
  const ud = avatarMesh.userData;
  if (!ud.bones) return;
  const touched = ud._overriddenBones || new Set();
  for (const b of touched) b.position.copy(b.userData.restPos);
  touched.clear();
  const live = new Set();
  for (const sm of ud._overrideMeshes || []) {
    if (!jointOverridesOn) { live.add(sm); continue; }
    if (!overrideMeshAlive(sm)) continue;
    live.add(sm);
    // Kept but not applied while out of the scene: a head or hands decode before
    // their linkset reaches the avatar, and dropping them here (as the first
    // version did) lost the overrides for good -- mouth through the face, nails loose.
    if (!inScene(sm)) continue;
    // Later-built meshes win a shared joint (indra: most recent attachment).
    for (const { bone, pos } of sm.userData.jointOverrides) {
      if (ud.bones.get(bone.name) !== bone) continue;   // rig rebuilt since
      bone.position.copy(pos);
      touched.add(bone);
    }
  }
  ud._overrideMeshes = live;
  ud._overriddenBones = touched;
  reportJointOverrides(avatarMesh, live);
  if (live.size) jointOverrideAvatars.add(avatarMesh);
  else jointOverrideAvatars.delete(avatarMesh);
}

// Diagnostic: craftOverrides(false) puts every joint back on the stock
// skeleton, craftOverrides(true) re-applies. Either way the override meshes on
// your own avatar are listed (and sent to the bridge log as a diag).
let jointOverridesOn = true;
const _lastOverrideReport = new WeakMap();   // avatar mesh -> last report sent
function overrideReport(live) {
  const out = [];
  for (const sm of live) {
    const owner = sm.parent;
    const lid = owner && owner.userData._localId;
    const st = lid != null ? objectState.get(lid) : null;
    const ov = sm.userData.jointOverrides || [];
    const r3 = (v) => v.toArray().map((x) => +x.toFixed(3));
    out.push({ lid, mesh: st && st.sculptId ? String(st.sculptId).slice(0, 8) : null, name: (st && st.name) || null,
      ap: st ? st.attachPoint || 0 : null, parent: st ? st.parentId : null, inScene: inScene(sm), joints: ov.length,
      animated: (() => { for (let id = lid, d = 0; id && d < 8; d++) { const x = objectState.get(id); if (!x || x.isAvatar) return false; if (x.animated) return true; id = x.parentId; } return false; })(),
      far: ov.filter(({ bone, pos }) => pos.distanceTo(bone.userData.restPos) > 0.1).length,
      sample: ov.filter(({ bone }) => /^(mHipLeft|mKneeLeft|mAnkleLeft|mHead|mFaceJaw|mFaceLipLowerCenter|mHandIndex1Left|mWristLeft|mTorso|mChest)$/.test(bone.name))
        .map(({ bone, pos }) => [bone.name, r3(pos), r3(bone.userData.restPos)]) });
  }
  return out;
}
function avatarLabel(avatarMesh) {
  if (avatarMesh === selfAvatarMesh) return 'self';
  for (const [fullId, av] of avatarMeshByFullId) {
    if (av !== avatarMesh) continue;
    for (const st of objectState.values()) {
      if (st && st.isAvatar && st.fullId === fullId) return displayNames.get(fullId) || `${st.firstName || ''} ${st.lastName || ''}`.trim() || fullId;
    }
    return fullId;
  }
  return '?';
}
function reportJointOverrides(avatarMesh, live) {
  const rep = overrideReport(live);
  const key = JSON.stringify(rep);
  if (key === _lastOverrideReport.get(avatarMesh)) return;
  _lastOverrideReport.set(avatarMesh, key);
  try { send({ type: 'diag', text: JSON.stringify({ jointOverrides: rep, avatar: avatarLabel(avatarMesh), on: jointOverridesOn }) }); } catch {}
}
window.craftOverrides = (on) => {
  if (typeof on === 'boolean') jointOverridesOn = on;
  if (selfAvatarMesh) applyJointOverrides(selfAvatarMesh);
  for (const av of avatarMeshByFullId.values()) if (av) applyJointOverrides(av);
  const rows = [];
  for (const av of [selfAvatarMesh, ...avatarMeshByFullId.values()]) {
    if (!av) continue;
    for (const r of overrideReport(av.userData._overrideMeshes || [])) rows.push({ avatar: avatarLabel(av), ...r, sample: undefined });
  }
  console.table(rows);
  return `joint overrides ${jointOverridesOn ? 'ON' : 'OFF'}, ${rows.length} mesh(es) on all avatars`;
};

function registerJointOverrides(avatarMesh, sm) {
  if (!sm.userData.jointOverrides) return;
  const ud = avatarMesh.userData;
  if (!ud._overrideMeshes) ud._overrideMeshes = new Set();
  ud._overrideMeshes.add(sm);
  applyJointOverrides(avatarMesh);
}

function syncJointOverrides() {
  for (const av of jointOverrideAvatars) {
    if (!inScene(av)) { jointOverrideAvatars.delete(av); continue; }
    applyJointOverrides(av);
  }
}

// Zero-vertex stand-in for the object mesh itself while a skinned child does
// the drawing: keeps every code path that reads mesh.geometry happy and
// draws (and raycasts) nothing.
function emptyGeometry() {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
  return g;
}

function applyMeshDataToMesh(targetMesh, meshData, scale, textureIds, priority) {
  const host = meshData.skin ? riggedHostFor(targetMesh.userData._localId) : null;
  // Mesh faces honour the TextureEntry tint/transform like prim faces do --
  // without this every worn mesh attachment rendered untinted (wrong colours).
  const faceColors = targetMesh.userData._faceColors || [];
  const faceXf = targetMesh.userData._faceTexTransforms || [];
  // Bridge trims trailing plain opaque white [1,1,1,1] from faceColors and
  // trailing identity [1,1,0,0,0] from faceTexTransforms; an omitted index
  // means that default, never face 0 (whose alpha=0 on hidden nail faces
  // otherwise hid the Bento hand/finger skin on face 5).
  const mats = meshData.faces.map((f, faceIdx) => {
    const tid = textureIds[faceIdx] || textureIds[0];
    return makePrimMaterial(tid, null, priority, 'mesh',
                            faceColors[faceIdx] || null,
                            faceXf[faceIdx] || null, targetMesh.userData._localId, undefined,
                            (targetMesh.userData._pbrFaces || [])[faceIdx]);
  });
  const old = targetMesh.userData._riggedMesh;
  if (old) {
    targetMesh.remove(old);
    disposeGeometry(old.geometry);
    if (old.skeleton) old.skeleton.dispose();
    targetMesh.userData._riggedMesh = null;
  }
  // An animesh part re-dressed through here (new asset, relink) leaves its
  // silhouette behind otherwise, drawing a rig-shaped shell around geometry
  // that has just been disposed. remountAnimRig builds a fresh one.
  const oldShell = targetMesh.userData._animSilhouette;
  if (oldShell) {
    targetMesh.remove(oldShell);
    try { oldShell.material.dispose(); } catch {}
    targetMesh.userData._animSilhouette = null;
  }
  disposeGeometry(targetMesh.geometry);
  disposePrimMaterial(targetMesh.material);
  if (host) {
    // Cancel any static bake still in flight from an earlier unrigged pass
    // (the part arrived before its wearer's bones were ready). Left alone it
    // lands after this and puts the bind-pose geometry back on targetMesh,
    // drawing a second, unskinned copy at the attach point next to the
    // skinned body -- the "floating second pair of pants".
    targetMesh.userData._meshBuildToken = null;
    const sm = buildRiggedSkinnedMesh(buildMeshAssetGeometry(meshData, scale, true), mats, meshData, host);
    targetMesh.geometry = emptyGeometry();
    // Same material objects on both, so a later per-face texture update on
    // the object reaches the skinned body too.
    targetMesh.material = mats;
    targetMesh.add(sm);
    targetMesh.userData._riggedMesh = sm;
    registerJointOverrides(host, sm);
  } else {
    targetMesh.material = mats.length === 1 ? mats[0] : mats;
    const buildToken = Symbol('mesh-build');
    targetMesh.userData._meshBuildToken = buildToken;
    targetMesh.geometry = emptyGeometry();
    // Large static mesh buffer assembly runs in a worker; small meshes take
    // the synchronous path through the same promise and land next microtask.
    requestStaticMeshGeometry(meshData, scale).then((geometry) => {
      if (targetMesh.userData._meshBuildToken !== buildToken || !targetMesh.parent ||
          targetMesh.userData._riggedMesh) {
        disposeGeometry(geometry);
        return;
      }
      // An animesh rig mounted here owns the rendering (skinned child); a
      // plain static rebuild would double-draw underneath it, so re-mount on
      // the fresh bake instead. No rig, no behaviour change.
      if (targetMesh.userData._animRig) {
        disposeGeometry(geometry);
        remountAnimRig(targetMesh, meshData);
        return;
      }
      disposeGeometry(targetMesh.geometry);
      targetMesh.geometry = geometry;
      try { queueGeometryBVH(geometry); } catch {}
      updateSpatialHash(targetMesh.userData._localId);
      // An animated object renders through its rig even when nothing plays
      // (indra's control avatar exists idle too): mount at bind rest with the
      // root bind rotation now, rather than leaving the static bake -- which
      // sits in bind space at prim scale, i.e. a cow on its side -- until an
      // ObjectAnimation happens to arrive. stepAnimeshTargets drives it later.
      if (meshData.skin && !targetMesh.userData._animRig && !targetMesh.userData._animRigPending &&
          meshHasSkinnedAsset(targetMesh) && animeshFlagged(targetMesh)) {
        ensureAnimRig(targetMesh);
      }
    });
  }
  targetMesh.userData._riggedHost = host;
  targetMesh.userData._isMeshAsset = true;
  // A full re-dress builds from the high-LOD data: forget any LOD swap.
  if ((targetMesh.userData._meshLod || 'high') !== 'high') meshLodStats.low--;
  targetMesh.userData._meshLod = 'high';
  targetMesh.userData._meshLodToken = null;
  targetMesh.userData._meshLodPending = false;
}

// Re-skin (or un-skin) a mesh object when what it is attached to changes:
// its wearer's bones just finished building, it arrived before its wearer
// did, the wearer was rebuilt, or it was detached. No-op unless the answer
// to "which skeleton should drive this" actually changed.
function refreshRiggedMesh(mesh) {
  const meshId = mesh.userData._meshId;
  if (!meshId) return;
  const data = meshAssetCache.get(meshId);
  if (!data || !data.skin) return;
  const host = riggedHostFor(mesh.userData._localId);
  if ((host || null) === (mesh.userData._riggedHost || null)) return;
  applyMeshDataToMesh(mesh, data, mesh.userData._scale || [1, 1, 1],
                      mesh.userData._textureIds || [], meshTexturePriority(mesh));
}

function applyMeshAssetToMesh(mesh, meshId, scale, textureIds = [], sourcePos = mesh.position, allowDefer = true) {
  if (!meshId || meshId === '00000000-0000-0000-0000-000000000000') return;
  if (allowDefer && sourcePos.distanceTo(playerPos) > MESH_ASSET_LOAD_DISTANCE) {
    // Keep the inexpensive prim placeholder until the mesh has enough screen
    // presence to justify downloading and constructing its full buffers.
    mesh.userData._deferredMeshAsset = { meshId, scale, textureIds };
    return;
  }
  delete mesh.userData._deferredMeshAsset;
  const priority = meshTexturePriority(mesh);

  if (meshAssetCache.has(meshId)) {
    applyMeshDataToMesh(mesh, meshAssetCache.get(meshId), scale, textureIds, priority);
    return;
  }

  if (downloadsPaused && !pendingMeshFetches.has(meshId)) {
    // Remember for retry on resume (liveness-checked there); the prim
    // placeholder stays until then. Meshes already riding an in-flight fetch
    // fall through to the waiting set below and dress normally on arrival:
    // in-flight mesh fetches are NOT aborted, since their catch would orphan
    // those dresses with nothing to re-trigger them.
    pausedMeshRetries.push({ mesh, meshId, scale, textureIds });
    updateHudStats();
    return;
  }

  if (!pendingMeshFetches.has(meshId)) {
    pendingMeshFetches.set(meshId, new Set());
    meshIssued++;
    fetch(`/mesh/${meshId}?fmt=${MESH_FORMAT}`)
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then(meshData => offFrame('meshDress', () => {
        meshAssetCache.set(meshId, meshData);
        const waiting = pendingMeshFetches.get(meshId) || [];
        pendingMeshFetches.delete(meshId); meshSettled++; updateHudStats();
        // Near-first: one popular asset can dress hundreds of instances, so
        // dress the closest ones inline and defer the rest -- the avatar's
        // surroundings complete first, distant/batch work never blocks input.
        // (Same ordering the texture queue already uses; see pumpTextureFetchQueue.)
        const nearestFirst = [...waiting].sort((a, b) => {
          const da = a && a.position ? a.position.distanceToSquared(playerPos) : Infinity;
          const db = b && b.position ? b.position.distanceToSquared(playerPos) : Infinity;
          return da - db;
        });
        // Fan-out guard: one popular asset can dress hundreds of instances.
        // This callback runs outside the message budget, so dress a few inline
        // and defer the rest to the per-frame queue (see deferFrameWork).
        let dressedInline = 0;
        for (const targetMesh of nearestFirst) {
          if (!targetMesh) continue;
          // Killed while the fetch was in flight: nothing to dress any more.
          if (objectMeshes.get(targetMesh.userData._localId) !== targetMesh) continue;
          if (dressedInline < 4) {
            dressedInline++;
            applyMeshDataToMesh(targetMesh, meshData,
                                targetMesh.userData._scale || scale,
                                targetMesh.userData._textureIds || textureIds, priority);
          } else {
            const tm = targetMesh;
            deferFrameWork(() => {
              if (objectMeshes.get(tm.userData._localId) !== tm) return;
              applyMeshDataToMesh(tm, meshData,
                                  tm.userData._scale || scale,
                                  tm.userData._textureIds || textureIds,
                                  meshTexturePriority(tm));
            });
          }
        }
      }))
      .catch(err => {
        pendingMeshFetches.delete(meshId); meshSettled++; updateHudStats();
      });
  }
  pendingMeshFetches.get(meshId).add(mesh); updateHudStats();
}

// Prim lights share a fixed pool of PRIM_LIGHT_SLOTS PointLights instead of
// one each. three.js shades every lit pixel against every light in the scene,
// so N light prims cost N light evaluations on every wall, floor and avatar
// pixel -- and every time N changed, every material's program was rebuilt
// (a hitch per light streaming in or out of range). The pool keeps the light
// count constant; updatePrimLights hands the slots to the lights nearest the
// camera and parks the rest at intensity 0 (still counted, so no recompile).
// ?lights=<n> overrides the slot count (0 disables prim lights).
const PRIM_LIGHT_SLOTS = (() => {
  const v = parseInt(new URLSearchParams(location.search).get('lights'), 10);
  return Number.isFinite(v) && v >= 0 ? Math.min(v, 16) : (WEAK_GPU ? 4 : 8);
})();
const primLightMeshes = new Set();
const primLightPool = [];
for (let i = 0; i < PRIM_LIGHT_SLOTS; i++) {
  const pl = new THREE.PointLight(0xffffff, 0, 1, 2);
  pl.castShadow = false;
  scene.add(pl);
  primLightPool.push({ light: pl, mesh: null });
}
const _primLightPos = new THREE.Vector3();
let primLightPickT = 0;

function applyLightToMesh(mesh, lightData) {
  if (!lightData) {
    if (mesh.userData._light) { mesh.userData._light = null; primLightMeshes.delete(mesh); }
    return;
  }
  const rad = Math.max(lightData.radius || 8, 1);
  const intensity = Math.min(Math.max((lightData.falloff || 1) * 2.2, 0.6), 6.0);
  const l = mesh.userData._light || (mesh.userData._light = { color: new THREE.Color(), radius: 1, intensity: 0 });
  l.color.setRGB(lightData.color[0], lightData.color[1], lightData.color[2]);
  l.radius = rad;
  l.intensity = intensity;
  primLightMeshes.add(mesh);
}

// Reassign the pool to the lights whose reach comes closest to the camera
// (4x/s), and keep assigned lights glued to their prims every frame so a
// moving lamp doesn't trail. A light on a culled or detached prim is skipped,
// matching what three did when the PointLight was the prim's child.
function updatePrimLights(dt) {
  if (!PRIM_LIGHT_SLOTS) return;
  primLightPickT -= dt;
  if (primLightPickT <= 0) {
    primLightPickT = 0.25;
    const best = [];
    for (const mesh of primLightMeshes) {
      if (!mesh.parent) { primLightMeshes.delete(mesh); continue; }
      if (!mesh.visible) continue;
      mesh.getWorldPosition(_primLightPos);
      const reach = _primLightPos.distanceTo(camera.position) - mesh.userData._light.radius;
      if (reach > DRAW_DISTANCE) continue;
      if (best.length < PRIM_LIGHT_SLOTS) best.push({ mesh, reach });
      else {
        let worst = 0;
        for (let i = 1; i < best.length; i++) if (best[i].reach > best[worst].reach) worst = i;
        if (reach < best[worst].reach) best[worst] = { mesh, reach };
      }
    }
    // Keep a light in the slot it already has, so nothing jumps between slots.
    const chosen = new Set(best.map((b) => b.mesh));
    const free = [];
    for (const slot of primLightPool) {
      if (slot.mesh && chosen.has(slot.mesh)) chosen.delete(slot.mesh);
      else { slot.mesh = null; free.push(slot); }
    }
    for (const mesh of chosen) free.shift().mesh = mesh;
  }
  for (const slot of primLightPool) {
    const pl = slot.light;
    const l = slot.mesh && slot.mesh.userData._light;
    if (!l || !slot.mesh.parent) { slot.mesh = null; pl.intensity = 0; continue; }
    slot.mesh.getWorldPosition(pl.position);
    pl.color.copy(l.color);
    pl.distance = l.radius;
    pl.intensity = l.intensity;
  }
}

// Hover text as Firestorm draws it: no plate, the text in the llSetText
// colour and alpha, with a dark outline so it reads on any background.
function textColorCss(color) {
  if (!Array.isArray(color) || color.length < 3) return '#ffffff';
  const [r, g, b] = color;
  const a = color.length > 3 && Number.isFinite(color[3]) ? Math.max(0, Math.min(1, color[3])) : 1;
  return `rgba(${r | 0}, ${g | 0}, ${b | 0}, ${a})`;
}
function makeTextSprite(text, color) {
  const sprite = makeLabelSprite(text, {
    fontPx: 26,
    supersample: 6,
    bg: 'rgba(0, 0, 0, 0)',
    color: textColorCss(color),
  });
  // Object text is occluded by walls like the object itself (name tags keep
  // depthTest off and stay on top): otherwise every sign behind a wall or
  // column draws through it.
  sprite.material.depthTest = true;
  sprite.material.depthWrite = false;
  return sprite;
}

// Objects carrying floating text, so the per-frame pass that keeps their
// labels upright and legible costs O(labels) rather than O(scene).
const textSpriteMeshes = new Set();

function disposeTextSprite(mesh) {
  const sprite = mesh.userData._textSprite;
  if (!sprite) return;
  mesh.remove(sprite);
  if (sprite.material.map) sprite.material.map.dispose();
  sprite.material.dispose();
  mesh.userData._textSprite = null;
  mesh.userData._lastText = null;
  textSpriteMeshes.delete(mesh);
}

function applyTextToMesh(mesh, text, scale, color) {
  // Alpha 0 is how scripts hide their text while keeping it set.
  if (!text || (Array.isArray(color) && color[3] === 0)) { disposeTextSprite(mesh); return; }
  const key = text + '\u0000' + (Array.isArray(color) ? color.join(',') : '');
  let sprite = mesh.userData._textSprite;
  if (!sprite || mesh.userData._lastText !== key) {
    if (sprite) {
      mesh.remove(sprite);
      if (sprite.material.map) sprite.material.map.dispose();
      sprite.material.dispose();
    }
    sprite = makeTextSprite(text, color);
    mesh.add(sprite);
    mesh.userData._textSprite = sprite;
    mesh.userData._lastText = key;
  }
  textSpriteMeshes.add(mesh);
  positionTextSprite(mesh, sprite);
}

// The offset is in the prim's local space, which the prim's own scale then
// multiplies -- so the old `sy * 0.5 + 0.45` (sy being the prim's own z scale)
// counted that scale twice and left the text floating metres above a tall
// prim, and buried inside a flat one. The top of the prim comes from its
// geometry, since an instanced proxy carries a unit box sized by mesh.scale
// while an un-instanced one carries baked-to-scale geometry at scale 1.
function positionTextSprite(mesh, sprite) {
  const sy = Math.abs(mesh.scale.y) || 1;
  const geo = mesh.geometry;
  if (geo && !geo.boundingBox) { try { geo.computeBoundingBox(); } catch {} }
  const bb = geo && geo.boundingBox;
  const top = bb && Number.isFinite(bb.max.y) ? bb.max.y : 0.5;
  // Clear the prim by half the label plus a margin, in world units.
  const gap = sprite.userData.baseScale ? sprite.userData.baseScale.y * 0.6 + 0.2 : 0.45;
  sprite.position.set(0, top + gap / sy, 0);
}

// Keeps object text sized for the eye: undo the prim's scale, grow with
// distance, and drop labels that are past the draw distance entirely.
const _labelWorldPos = new THREE.Vector3();
const _labelNdc = new THREE.Vector3();
const _labelWS = new THREE.Vector3();
// Screen-space declutter: labels that land on top of each other are resolved
// nearest-first, and one mostly hidden behind a nearer label is not drawn.
const LABEL_OVERLAP_HIDE = 0.35;   // fraction of the farther label's area
function declutterObjectLabels(entries) {
  entries.sort((a, b) => a.dist - b.dist);
  const kept = [];
  const vh = renderer.domElement.clientHeight || window.innerHeight;
  const vw = renderer.domElement.clientWidth || window.innerWidth;
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  for (const e of entries) {
    _labelNdc.copy(e.pos).project(camera);
    if (_labelNdc.z > 1) { kept.push(null); continue; }   // behind the camera
    e.sprite.getWorldScale(_labelWS);
    const pxPerUnit = vh / (2 * Math.max(e.camDist, 0.1) * tanHalf);
    const w = _labelWS.x * pxPerUnit, h = _labelWS.y * pxPerUnit;
    const cx = (_labelNdc.x + 1) / 2 * vw, cy = (1 - _labelNdc.y) / 2 * vh;
    const r = { x0: cx - w / 2, x1: cx + w / 2, y0: cy - h / 2, y1: cy + h / 2, area: Math.max(w * h, 1) };
    let hidden = false;
    for (const k of kept) {
      if (!k) continue;
      const ox = Math.min(r.x1, k.x1) - Math.max(r.x0, k.x0);
      const oy = Math.min(r.y1, k.y1) - Math.max(r.y0, k.y0);
      if (ox > 0 && oy > 0 && (ox * oy) / r.area > LABEL_OVERLAP_HIDE) { hidden = true; break; }
    }
    if (hidden) e.sprite.visible = false;
    else kept.push(r);
  }
}
function updateObjectTextSprites() {
  const entries = [];
  for (const mesh of textSpriteMeshes) {
    const sprite = mesh.userData._textSprite;
    // The mesh left the scene with its object; this is the cleanup for it.
    if (!sprite || !mesh.parent) { textSpriteMeshes.delete(mesh); continue; }
    mesh.getWorldPosition(_labelWorldPos);
    const d = _labelWorldPos.distanceTo(playerPos);
    sprite.visible = d <= DRAW_DISTANCE;
    if (!sprite.visible) continue;
    positionTextSprite(mesh, sprite);
    // A plaza full of llSetText signs piles into an unreadable wall when every
    // label holds full size and opacity at any range. Object text grows less
    // than name tags with distance and fades out towards the draw distance,
    // so near labels read clearly and far ones recede instead of stacking.
    updateLabelScale(sprite, _labelWorldPos.distanceTo(camera.position), OBJECT_LABEL_MAX_GROWTH);
    const far = Math.max(DRAW_DISTANCE, OBJECT_LABEL_FADE_START + 1);
    const t = Math.min(Math.max((d - OBJECT_LABEL_FADE_START) / (far - OBJECT_LABEL_FADE_START), 0), 1);
    sprite.material.opacity = 1 - t * (1 - OBJECT_LABEL_MIN_OPACITY);
    sprite.material.transparent = true;
    sprite.getWorldPosition(_labelWS);
    entries.push({ sprite, pos: _labelWS.clone(), dist: d, camDist: _labelWS.distanceTo(camera.position) });
  }
  declutterObjectLabels(entries);
}

function isTreeObject(st) {
  if (!st) return false;
  // A mesh or sculpt has its own real shape: never let its name ("... TREE
  // ...") swap it for the procedural tree. That swap also kept the object's
  // rotation, which a lying-down-authored mesh needs to stand up, so the
  // stand-in tree came out lying on its side.
  if (st.sculptId && st.sculptId !== '00000000-0000-0000-0000-000000000000') return false;
  if (st.shape === 'tree') return true;
  if (st.pcode === 0xFF || st.pcode === 0x6F || st.pcode === 255 || st.pcode === 111) return true;
  const str = `${st.name || ''} ${st.title || ''} ${st.text || ''}`.toLowerCase();
  if (/\b(tree|pine|oak|palm|birch|alder|spruce|cypress|willow|cedar|fir|foliage|animesh)\b/.test(str)) {
    return true;
  }
  return false;
}

function resolveObjectShape(st) {
  if (isTreeObject(st)) return 'tree';
  if (st?.pcode === 0x5F || st?.pcode === 95 || st?.shape === 'grass') return 'grass';
  if (st?.pcode === 0x9F || st?.pcode === 159 || st?.shape === 'rock') return 'rock';
  return st?.shape || 'box';
}

// Materials were allocated fresh per object *and* per box face -- ~2000 distinct
// MeshStandardMaterials for ~1350 prims, each its own shader binding and state
// change, even when several hundred of them resolved to the identical texture.
// Textures were already shared via textureCache; this shares the material that
// wraps them. It is also what makes instancing possible at all: InstancedMesh
// requires every instance to use one material.
//
// Sharing is only safe because nothing mutates a prim material per object --
// there is no hover/select tint. The two things that do vary (the untextured
// tree/grass/rock colours, and a texture arriving later) are both folded into
// the cache key, so a change swaps the material rather than mutating a shared one.
const primMaterialCache = new Map();
// texture id -> the primMaterialCache keys built on it, so an evicted texture
// can drop exactly those entries without scanning the whole cache.
const primMaterialKeysByTex = new Map();

function dropPrimMaterialsForTexture(tid) {
  const keys = primMaterialKeysByTex.get(tid);
  if (!keys) return;
  // The materials themselves are shared and may still be on live meshes, so
  // they are never disposed here (see disposePrimMaterial) -- only unpublished.
  for (const k of keys) primMaterialCache.delete(k);
  primMaterialKeysByTex.delete(tid);
}

// Mirrors the existing geometry.userData.shared convention: a cached material
// outlives any single prim, so killing one object must not dispose it out from
// under the hundreds still drawing with it.
function disposePrimMaterial(m) {
  if (!m) return;
  if (Array.isArray(m)) { m.forEach(disposePrimMaterial); return; }
  if (m.userData && m.userData.shared) return;
  m.dispose();
}

function untexturedPrimColor(shape) {
  if (shape === 'tree' || shape === 'grass') return 0x3e7a44;
  if (shape === 'rock') return 0x7e7873;
  return 0xcccccc;
}

// SL gives every face its own texture repeat, offset and rotation. Three.js
// keeps that transform on the Texture, not the material, and this viewer
// shares one Texture per asset id across the whole scene -- so a face with a
// non-identity transform gets its own clone (cheap: same image, its own
// sampler state) rather than rotating the shared copy under everyone else.
const TEX_XFORM_IDENTITY = [1, 1, 0, 0, 0];
function texXformKey(xf) {
  if (!xf || xf.length !== 5) return '';
  if (xf.every((v, i) => v === TEX_XFORM_IDENTITY[i])) return '';
  return `|x${xf.map(v => v.toFixed(4)).join(',')}`;
}
function cloneWithTexXform(sharedTex, xf) {
  const t = sharedTex.clone();
  t.needsUpdate = true;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  // Rotation and repeat are about the face's middle in SL, not its corner.
  t.center.set(0.5, 0.5);
  t.repeat.set(xf[0], xf[1]);
  t.offset.set(xf[2], xf[3]);
  // Negated: SL states how the *image* is turned, three.js turns the UVs,
  // which moves the image the other way.
  t.rotation = -xf[4];
  t.userData = sharedTex.userData;   // opacity/readiness flags stay shared
  registerTextureClone(sharedTex, t); // see finishTextureDecode's block comment
  return t;
}

// Bakes on Mesh. Mesh bodies, heads and clothing mark the faces that should
// show the wearer's own skin/outfit bake with a placeholder texture id instead
// of a real asset (IMG_USE_BAKED_* in indra_constants.cpp). No such asset
// exists, so those faces used to render with a leftover colour -- blue hands,
// bare shoulders -- while the desktop viewer swaps the avatar's baked texture
// in. Done here by substituting the bake id when the face's material is made,
// and re-pointing already-made materials when the bake arrives.
// BoM materials are keyed per wearer (bomWearerOf), so an NPC's mesh head
// shows the NPC's own bake -- with one shared material every avatar's head
// showed *our* face, which is why Syra's mouth was a patchwork of colours.
const BOM_PLACEHOLDERS = new Map([
  ['5a9f4a74-30f2-821c-b88d-70499d3e7183', 'head'],
  ['ae2de45c-d252-50b8-5c6e-19f39ce79317', 'upper'],
  ['24daea5f-0539-cfcf-047f-fbc40b2786ba', 'lower'],
  ['52cc6bb6-2ee5-e632-d3ad-50197b1dcb8a', 'eyes'],
  ['43529ce8-7faa-ad92-165a-bc4078371687', 'skirt'],
  ['09aac1fb-6bce-0bee-7d44-caac6dbb6c63', 'hair'],
]);
function selfBakeId(slot) {
  return bakeIdFor('self', slot);
}
// wearer: 'self' or an avatar's full UUID (see bomWearerOf).
function bakeIdFor(wearer, slot) {
  const m = avatarTexByFullId.get(wearer);
  const id = m && m[slot];
  return id && id !== '00000000-0000-0000-0000-000000000000' ? id : null;
}
// Who wears the prim localId (worn directly, or a linked child of a worn
// root): 'self', another avatar's full UUID, or 'self' when unknown -- the
// old behaviour, so nothing regresses for prims whose wearer we can't see.
// parentId is passed for a prim that is not in objectState yet.
function bomWearerOf(localId, parentId) {
  let p = parentId ?? objectState.get(localId)?.parentId;
  if (p && !isAvatarLocalId(p)) p = objectState.get(p)?.parentId;
  if (!p || !isAvatarLocalId(p) || p === selfLocalId) return 'self';
  return objectState.get(p)?.fullId || 'self';
}
// A mesh body hides the system body under it with an alpha layer. The
// desktop viewer composites that alpha itself for its own avatar, but the
// server bake this client gets is opaque skin, so the system body was drawn
// whole under the mesh outfit and poked through it (skin patches at the
// jacket's shoulders). Do what the alpha layer does: once any mesh face uses
// the Bakes-on-Mesh placeholder for head/upper/lower, hide that system part.
const BOM_SYSTEM_PART = { head: 'headMat', upper: 'upperMat', lower: 'lowerMat' };
// Which Bakes-on-Mesh placeholders each avatar wears (on an attachment or a
// linked child of one): avatar localId -> Set of placeholder ids.
// primMaterialKeysByTex cannot answer that: it lists every material ever built
// on the texture, for any prim in the region and including prims long since
// gone, so one far-off BOM outfit used to hide our own body for good.
function wornBomPlaceholders() {
  const wearerOfRoot = new Map();
  for (const [lid, st] of objectState) if (!st.isAvatar && isAvatarLocalId(st.parentId)) wearerOfRoot.set(lid, st.parentId);
  const worn = new Map();
  for (const st of objectState.values()) {
    if (st.isAvatar) continue;
    const wearer = isAvatarLocalId(st.parentId) ? st.parentId : wearerOfRoot.get(st.parentId);
    if (!wearer) continue;
    for (const id of [st.textureId, ...(st.textureIds || [])]) {
      if (!BOM_PLACEHOLDERS.has(id)) continue;
      if (!worn.has(wearer)) worn.set(wearer, new Set());
      worn.get(wearer).add(id);
    }
  }
  return worn;
}
function selfWearsPlaceholder(placeholder) {
  return !!selfLocalId && !!wornBomPlaceholders().get(selfLocalId)?.has(placeholder);
}
let _bomCheckAt = 0;
function logHair(why, avatarLid, hair, to) {
  if (!hair || hair.visible === to) return;
  console.log('[hair]', why, 'avatar', avatarLid, hair.visible, '->', to, 'flying', typeof flying !== 'undefined' && flying, 't', Math.round(performance.now()));
}
function hideSystemPartsForBom() {
  _bomCheckAt = performance.now();
  const worn = wornBomPlaceholders();
  hideAvatarSystemParts(selfAvatarMesh, worn.get(selfLocalId));
  // Everyone else too (NPCs included), or their system body is drawn under their mesh body.
  for (const [lid, st] of objectState) {
    if (st.isAvatar && lid !== selfLocalId) hideAvatarSystemParts(avatarMeshForLocalId(lid), worn.get(lid));
  }
}
function hideAvatarSystemParts(avatarMesh, worn) {
  const ud = avatarMesh && avatarMesh.userData;
  if (!ud || !ud.isRealAvatar) return;
  for (const [placeholder, slot] of BOM_PLACEHOLDERS) {
    const matName = BOM_SYSTEM_PART[slot];
    if (!matName || !ud[matName]) continue;
    const show = !worn?.has(placeholder);
    if (ud[matName].visible !== show) { ud[matName].visible = show; ud[matName].needsUpdate = true; }
  }
  // The stand-in hair and eyes belong to the system head: follow it, but only
  // undo what this function did (a worn head attachment hides the hair too).
  if (ud.headMat) {
    if (!ud.headMat.visible) {
      if (ud.hairMesh && ud.hairMesh.visible) { logHair('bom head hidden', '?', ud.hairMesh, false); ud.hairMesh.visible = false; ud._bomHidHair = true; }
      for (const m of ud.eyeMats || []) m.visible = false;
    } else if (ud._bomHidHair) {
      ud._bomHidHair = false;
      if (ud.hairMesh) { logHair('bom head shown', '?', ud.hairMesh, true); ud.hairMesh.visible = true; }
      for (const m of ud.eyeMats || []) m.visible = true;
    }
  }
}

// Hair hidden because a head attachment was worn comes back once the last one is gone.
function restoreHairIfNoHeadWear(avatarLid) {
  const hair = avatarMeshForLocalId(avatarLid)?.userData?.hairMesh;
  if (!hair || hair.visible) return;
  for (const o of objectState.values()) {
    if (o.parentId !== avatarLid) continue;
    const info = ATTACHMENT_POINTS[o.attachPoint];
    if (info && HEAD_JOINTS.has(info.joint)) return;
  }
  logHair('restore after detach', avatarLid, hair, true);
  hair.visible = true;
  hideSystemPartsForBom();
}

function refreshBomMaterials() {
  hideSystemPartsForBom();
  for (const [placeholder, slot] of BOM_PLACEHOLDERS) {
    const keys = primMaterialKeysByTex.get(placeholder);
    if (!keys) continue;
    for (const key of keys) {
      const mat = primMaterialCache.get(key);
      if (!mat) continue;
      const bakeId = bakeIdFor(mat.userData.bomWearer || 'self', slot);
      if (!bakeId || mat.map?.userData?.texId === bakeId) continue;
      loadTexture(bakeId, (ready) => {
        applyTextureAlpha(mat, ready, mat.opacity);
        mat.map = ready;
        if (mat.userData.bomFallback) { mat.color.set(0xffffff); mat.userData.bomFallback = false; }
        mat.needsUpdate = true;
      }, 1);
    }
  }
}

// --------------------------------------------------------------------
// PBR (glTF) materials
//
// A face with a material id ignores its TextureEntry altogether, as in the
// desktop viewer: the material's own textures, factors and transforms decide.
// The TextureEntry is only the fallback when the material cannot be loaded.
// Materials are shared and cached like the ordinary ones.
//
// Up to four textures per face instead of one, so the normal and
// occlusion/roughness/metallic maps are only fetched close by and never in VR;
// without the latter a face is drawn plain, because its metallic factor (1 by
// default) means nothing without the map that modulates it.
// ?nopbr draws the TextureEntry instead, as before.
// --------------------------------------------------------------------
const PBR_ENABLED = !/[?&]nopbr\b/.test(location.search);
const PBR_DETAIL_PRIORITY = 4;   // see textureDistancePriority
const pbrAssets = new Map();     // material id -> Promise<asset | null>

function loadPbrAsset(id) {
  let p = pbrAssets.get(id);
  if (p) return p;
  const attempt = (n) => fetch(`/material/${id}`).then((resp) => {
    if (resp.ok) return resp.json();
    if (resp.status === 404) return null;
    throw new Error(`HTTP ${resp.status}`);
  }).catch((err) => {
    // 503: the bridge has no capabilities yet, normal right after login.
    if (n >= 6) { pbrAssets.delete(id); dbg('[pbr] material', id, 'failed:', err.message); return null; }
    return new Promise((r) => setTimeout(r, 1000 * 2 ** n)).then(() => attempt(n + 1));
  });
  p = attempt(0);
  pbrAssets.set(id, p);
  return p;
}

function makePbrMaterial(pbr, tid, priority, shape, faceColor, texXform) {
  const key = `p:${pbr.key}|${tid || ''}|${faceColor ? faceColor.join(',') : ''}${texXformKey(texXform)}`;
  const cached = primMaterialCache.get(key);
  if (cached) { applyPbrMaps(cached, priority); return cached; }
  const mat = new THREE.MeshStandardMaterial({ color: 0xb8b8b8, roughness: 0.85, metalness: 0, side: THREE.DoubleSide });
  mat.envMap = pbrEnvironment();
  mat.envMapIntensity = PBR_ENV_INTENSITY;
  mat.userData.shared = true;
  mat.userData.pbr = { id: pbr.id, spec: null, slots: {}, priority };
  primMaterialCache.set(key, mat);
  mat.userData.pbrKey = key;
  loadPbrAsset(pbr.id).then((asset) => {
    if (!asset) { dressWithTextureEntry(mat, key, tid, priority, shape, faceColor, texXform); return; }
    const ud = mat.userData.pbr;
    ud.spec = resolvePbr(asset, pbr.ov);
    applyPbrFactors(mat);
    applyPbrMaps(mat, ud.priority);
  });
  return mat;
}

function dressWithTextureEntry(mat, key, tid, priority, shape, faceColor, texXform) {
  const alpha = faceColor ? faceColor[3] : 1;
  mat.color.set(tid ? 0xffffff : untexturedPrimColor(shape));
  if (faceColor) mat.color.setRGB(faceColor[0], faceColor[1], faceColor[2]);
  mat.opacity = alpha;
  mat.transparent = alpha < 1;
  mat.depthWrite = alpha >= 1;
  mat.envMap = null;
  mat.needsUpdate = true;
  if (!tid || BOM_PLACEHOLDERS.has(tid)) return;
  linkMaterialToTexture(key, tid);
  loadTexture(tid, (ready) => {
    applyTextureAlpha(mat, ready, alpha);
    mat.map = texXformKey(texXform) ? cloneWithTexXform(ready, texXform) : ready;
    mat.needsUpdate = true;
  }, priority);
}

function linkMaterialToTexture(key, tid) {
  let keys = primMaterialKeysByTex.get(tid);
  if (!keys) primMaterialKeysByTex.set(tid, keys = new Set());
  keys.add(key);
}

// Factors depend on which maps have arrived: see the header.
function applyPbrFactors(mat) {
  const { spec } = mat.userData.pbr;
  const orm = !spec.tex[TEX_ORM] || !!mat.roughnessMap;
  const glow = !spec.tex[TEX_EMISSIVE] || !!mat.emissiveMap;
  mat.color.setRGB(spec.bc[0], spec.bc[1], spec.bc[2]);
  mat.metalness = orm ? spec.mf : 0;
  mat.roughness = orm ? spec.rf : 0.8;
  if (glow) mat.emissive.setRGB(spec.ec[0], spec.ec[1], spec.ec[2]);
  else mat.emissive.setRGB(0, 0, 0);
  const blend = spec.am === ALPHA_BLEND;
  mat.transparent = blend;
  mat.depthWrite = !blend;
  mat.opacity = spec.am === ALPHA_OPAQUE ? 1 : spec.bc[3];
  mat.alphaTest = spec.am === ALPHA_MASK ? Math.max(spec.ac, 1e-4) : 0;
  mat.visible = !(blend && spec.bc[3] <= 0);
  mat.needsUpdate = true;
}

// Requests the maps wanted at this distance and installs each as it arrives.
// Called again on every cull pass, which both sharpens what is there and adds
// the detail maps once someone walks up.
function applyPbrMaps(mat, priority) {
  const ud = mat.userData.pbr;
  if (!ud) return;
  if (!ud.spec) { ud.priority = Math.min(ud.priority, priority); return; }
  const { spec, slots } = ud;
  const want = (slot, index, suffix, install) => {
    if (!spec.tex[index]) return;
    const id = spec.tex[index] + suffix;
    if (slots[slot]) { loadTexture(id, null, priority); return; }
    slots[slot] = true;
    linkMaterialToTexture(mat.userData.pbrKey, id);
    loadTexture(id, (ready) => {
      install(isIdentityTransform(spec.ti[index]) ? ready : cloneWithUvMatrix(ready, khrUvMatrix(spec.ti[index])));
      applyPbrFactors(mat);
    }, priority);
  };
  // An opaque material ignores its base colour's alpha, so it takes the copy without one.
  want('base', TEX_BASE, spec.am === ALPHA_OPAQUE ? '#rgb' : '', (t) => { mat.map = t; });
  want('emissive', TEX_EMISSIVE, '#rgb', (t) => { mat.emissiveMap = t; });
  if (priority > PBR_DETAIL_PRIORITY || (xrMode?.active && !XR_FULL)) return;
  want('normal', TEX_NORMAL, '#lin', (t) => { mat.normalMap = t; });
  want('orm', TEX_ORM, '#lin', (t) => { mat.aoMap = mat.roughnessMap = mat.metalnessMap = t; });
}

function cloneWithUvMatrix(sharedTex, m) {
  const t = sharedTex.clone();
  t.matrixAutoUpdate = false;
  t.matrix.set(...m);
  t.userData = sharedTex.userData;
  t.needsUpdate = true;
  registerTextureClone(sharedTex, t);
  return t;
}

// What PBR surfaces reflect: a small sky in the scene's current colours. Set
// on those materials only -- as scene.environment it would brighten every
// ordinary prim too. Always rendered into the same target, so the materials
// holding its texture never need touching.
const PBR_ENV_INTENSITY = 0.6;
const PBR_ENV_W = 256, PBR_ENV_H = 128;
function pbrEnvironment() {
  if (!pbrEnv) {
    const tex = new THREE.DataTexture(new Uint16Array(PBR_ENV_W * PBR_ENV_H * 4), PBR_ENV_W, PBR_ENV_H,
                                      THREE.RGBAFormat, THREE.HalfFloatType, THREE.EquirectangularReflectionMapping);
    tex.magFilter = tex.minFilter = THREE.LinearFilter;
    pbrEnv = { tex, floats: new Float32Array(PBR_ENV_W * PBR_ENV_H * 4), target: null, drawnDir: null,
               pmrem: new THREE.PMREMGenerator(renderer) };
    refreshPbrEnvironment();
  }
  return pbrEnv.target.texture;
}
function refreshPbrEnvironment() {
  if (!pbrEnv) return;   // nothing in this region is PBR
  const sunDir = sunDirThree || sun.position.clone().normalize();   // no sun message yet, or ever
  if (pbrEnv.drawnDir && (renderer.xr.isPresenting || pbrEnv.drawnDir.angleTo(sunDir) < 0.03)) return;
  pbrEnv.drawnDir = sunDir.clone();
  const sky = scene.background, haze = scene.fog.color, floor = hemiLight.groundColor;
  fillSkyEquirect(pbrEnv.floats, PBR_ENV_W, PBR_ENV_H, {
    zenith: [sky.r, sky.g, sky.b], horizon: [haze.r, haze.g, haze.b],
    ground: [floor.r, floor.g, floor.b].map((v) => v * hemiLight.intensity),
    glow: [sun.color.r, sun.color.g, sun.color.b].map((v) => v * sun.intensity * 0.8),
    sunDir: sunDir.toArray(),
  });
  const half = pbrEnv.tex.image.data;
  for (let i = 0; i < half.length; i++) half[i] = THREE.DataUtils.toHalfFloat(pbrEnv.floats[i]);
  pbrEnv.tex.needsUpdate = true;
  pbrEnv.target = pbrEnv.pmrem.fromEquirectangular(pbrEnv.tex, pbrEnv.target);
}

function makePrimMaterial(faceTextureId, defaultTextureId, priority, shape, faceColor, texXform,
                          ownerLid, ownerParentId, pbr = null) {
  const tid = faceTextureId || defaultTextureId;
  if (pbr && PBR_ENABLED) return makePbrMaterial(pbr, tid, priority, shape, faceColor, texXform);
  // The texture actually fetched: the wearer's bake for a Bakes-on-Mesh face.
  const bomSlot = tid ? BOM_PLACEHOLDERS.get(tid) : null;
  const bomWearer = bomSlot ? bomWearerOf(ownerLid, ownerParentId) : null;
  const loadId = bomSlot ? bakeIdFor(bomWearer, bomSlot) : tid;
  if (bomSlot) queueMicrotask(hideSystemPartsForBom);   // after the key is registered below
  // A prim's own RGBA from the TextureEntry. Alpha here is where object-level
  // transparency lives -- a veil is usually an opaque texture on a face whose
  // colour alpha is below 1 -- and the tint multiplies the texture. It has to
  // be part of the cache key: two prims sharing a texture but not a colour
  // must not share a material.
  const col = faceColor && faceColor.length === 4 ? faceColor : null;
  const colKey = col ? `|${col.map(v => v.toFixed(3)).join(',')}` : '';
  const xf = (texXform && texXform.length === 5 && texXformKey(texXform)) ? texXform : null;
  const key = (tid ? `t:${tid}` : `c:${untexturedPrimColor(shape).toString(16)}`)
              + colKey + texXformKey(texXform)
              + (bomWearer && bomWearer !== 'self' ? `|w:${bomWearer}` : '');
  const cached = primMaterialCache.get(key);
  if (cached) {
    // Re-assert priority so a shared material still gets its texture bumped up
    // the fetch queue when a closer object asks for it.
    if (loadId) loadTexture(loadId, null, priority);
    return cached;
  }
  const alpha = col ? col[3] : 1;
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0.02, side: THREE.DoubleSide });
  if (loadId) {
    // Blending is decided when the texture resolves: an opaque one stays
    // transparent:false so it keeps early-z and skips the per-frame sort.
    // The callback settles the final map, because a transformed face needs the
    // image in hand before it can be cloned. The assignment below only fills
    // in the still-blank shared texture while the fetch is in flight -- and
    // must not clobber a clone the callback already installed synchronously
    // for an asset that was cached and ready.
    const t = loadTexture(loadId, (ready) => {
      if (ready.userData.invisible) mat.visible = false;   // see isFullyTransparentBitmap
      applyTextureAlpha(mat, ready, alpha);
      mat.map = xf ? cloneWithTexXform(ready, xf) : ready;
      mat.needsUpdate = true;
    }, priority);
    if (t && !mat.map) { mat.map = t; mat.needsUpdate = true; }
    // An NPC's bake can be missing on the grid (404): the blank placeholder
    // would stay on screen as a white body. Fall back to skin tone instead.
    if (bomSlot && t && !t.userData.ready) {
      const skinFallback = () => {
        if (mat.map !== t) return;
        mat.map = null; mat.color.set(0xdfbfa6); mat.userData.bomFallback = true; mat.needsUpdate = true;
        dbg(`[craftstorm] BoM bake ${loadId.slice(0, 8)} missing on grid, using skin tone`);
      };
      if (t.userData.failed) queueMicrotask(skinFallback);
      else (t.userData.failCbs ||= []).push(skinFallback);
    }
  } else if (bomSlot) {
    // Bake not known yet: skin tone until refreshBomMaterials() swaps it in.
    mat.color.set(0xdfbfa6);
    mat.userData.bomFallback = true;
  } else {
    mat.color.set(untexturedPrimColor(shape));
  }
  if (col) {
    mat.color.setRGB(col[0], col[1], col[2]);   // tint multiplies the map
  }
  if (alpha < 1) {
    mat.opacity = alpha;
    mat.transparent = true;
    mat.depthWrite = false;   // translucent surfaces must not occlude each other
  }
  mat.userData.shared = true;  // dispose-guards must never free this
  if (bomWearer) mat.userData.bomWearer = bomWearer;
  primMaterialCache.set(key, mat);
  if (tid) {
    let keys = primMaterialKeysByTex.get(tid);
    if (!keys) primMaterialKeysByTex.set(tid, keys = new Set());
    keys.add(key);
  }
  return mat;
}

// Signature of a TextureEntry colour block, so colour-only updates (llSetColor)
// are recognised without touching shared materials when nothing changed.
// Fully transparent prims (every face alpha 0) are scripters' invisible
// blockers, phantom shells and trigger volumes. Nobody can see them, so they
// must not swallow hover/I/touch or a double-click teleport aimed at what is
// visibly behind them.
function isGhostObject(o) {
  const key = o && o.userData ? o.userData._colorKey : '';
  if (o && o.userData && (o.userData._pbrSig || o.userData._pbrFaces?.length)) return false;   // ignores that colour
  if (!key) return false;
  const faces = key.split(';').filter(Boolean);
  return faces.length > 0 && faces.every(f => Number(f.split(',')[3]) === 0);
}

function faceColorKey(faceColors) {
  if (!faceColors || !faceColors.length) return '';
  return faceColors.map(c => c ? c.join(',') : '').join(';');
}

// Applies arrived face colours to an already-built prim by swapping in the
// (shared, cached) material for the new colour -- never by mutating: creation
// hands out shared makePrimMaterial instances, so a direct .color.set would
// retint every unrelated prim with the same texture. Mesh/sculpt assets keep
// their own materials (skinned children share the objects), so they are out
// of scope here.
function refreshFaceColors(mesh, msg, shape, priority) {
  const faceColors = msg.faceColors;
  if (!faceColors || !faceColors.length) return false;
  // Instanced proxies keep the shared proxy material; their colour moves via
  // assignInstance in the caller (instance key includes the colour).
  if (mesh.userData._instanceKey) return false;
  const sig = faceColorKey(faceColors);
  if (mesh.userData._colorKey === sig) return false;
  if (mesh.userData._meshId || mesh.userData._sculptId) return false;
  mesh.userData._colorKey = sig;
  const ids = msg.textureIds && msg.textureIds.length ? msg.textureIds
            : (msg.textureId ? [msg.textureId] : []);
  const faceXf = msg.faceTexTransforms || [];
  const pbr = pbrFaces(msg);
  if (!Array.isArray(mesh.material)) {
    mesh.material = makePrimMaterial(ids[0] || msg.textureId, null, priority, shape,
                                     faceColors[0], faceXf[0], msg.localId, msg.parentId, pbr[0]);
  } else {
    mesh.material.forEach((m, i) => {
      mesh.material[i] = makePrimMaterial(ids[i] || ids[0], null, priority, shape,
                                          faceColors[i] || null,
                                          faceXf[i] || null, msg.localId, msg.parentId, pbr[i]);
    });
  }
  return true;
}

// --------------------------------------------------------------------
// Instanced prims
//
// Measured on Nexus at 256m: 1354 visible objects collapse to 270 distinct
// (shape, texture) pairs, so ~80% of draw calls are redundant. InstancedMesh
// needs every instance to share one geometry and one material -- the material
// cache above gives the second half, and unit geometry plus a per-instance
// matrix gives the first, which is exact for every shape makePrimGeometry
// builds at unit size and then geo.scale()s. torus/ring/tube derive their
// radius from min(sx,sz) so they are not a separable scale, and
// tree/grass/rock/mesh use bespoke generators -- all excluded.
//
// Each instanced prim keeps a lightweight proxy Mesh in objectMeshes so every
// existing code path (linkset parenting, terse-update movement, raycast
// picking, kill) keeps working untouched; the proxy carries the *shared* unit
// geometry and is sized by its own .scale, so it costs no extra geometry.
// The proxy is parked on PROXY_LAYER instead of visible=false: the renderer's
// projectObject returns early on an invisible object and would take its
// children -- non-instanced mesh/sculpt child prims -- down with it, whereas a
// layer miss skips only the proxy itself and still recurses into children.
// --------------------------------------------------------------------
const PROXY_LAYER = 1;
const INSTANCEABLE_SHAPES = new Set([
  'box', 'cylinder', 'sphere', 'sphere_hemi', 'cone', 'cone_hemi',
  'cylinder_hemi', 'prism', 'pyramid', 'tetrahedron',
]);
const unitGeometryCache = new Map();
const instanceGroups = new Map();   // key -> group
const instanceOf = new Map();       // localId -> { group, index }
const dirtyInstanceIds = new Set();
const dirtyInstanceGroups = new Set();
// A material/shape group spanning a whole region defeats frustum and shadow
// culling: one visible lamp keeps hundreds of distant lamps in the draw. Cell
// ownership gives each InstancedMesh a tight bound, like a viewer octree leaf.
const INSTANCE_CELL_SIZE = 64;
const _proxyMaterial = new THREE.MeshBasicMaterial({ visible: false });

// Static batching (assets/static_batch.js): whatever instancing cannot fold
// -- mesh assets, sculpts, cut prims, multi-face objects -- is merged per
// (material, 64m cell) into BatchedMeshes when it holds still, using the
// same proxy-layer trick as instancing above. Kept in step by the cull pass
// (syncStaticBatch); ?nobatch restores one draw per face.
const STATIC_BATCHING_ENABLED = !/[?&]nobatch\b/.test(location.search);
const staticBatcher = createStaticBatcher({ THREE, scene, proxyLayer: PROXY_LAYER });
// Web pages on prim faces (bridge `object_media`): live iframes laid over the
// canvas, nearest few only, hidden when something is in front (ui/media.js).
const mediaLayer = createMediaLayer({ THREE, camera, renderer, container: wrap, objectMeshes, objectState,
  pickRoots, pickLocalId, intersect: intersectObjectsAccelerated, proxyLayer: PROXY_LAYER, scene });
window.craftMedia = mediaLayer;   // console: craftMedia.stats

// Anything that moves on its own, or rides on something that does, is drawn
// as a normal mesh: a batch instance only follows its source once per cull
// pass. Selected objects too, so the editor sees edits live.
function staticBatchEligible(lid, mesh, st) {
  if (!STATIC_BATCHING_ENABLED || !mesh || !st) return false;
  if (!mesh.isMesh || mesh.isSkinnedMesh || mesh.isInstancedMesh) return false;
  const ud = mesh.userData;
  if (ud._instanceKey || ud._hud || ud._light || ud._text || ud._particle || ud._flexible) return false;
  if (st.isAvatar || st.animated || (st.attachPoint || 0) > 0 || isAvatarLocalId(st.parentId)) return false;
  if (st.moveCount || spinSet.has(lid) || isSpinning(st.omega) || texAnimSet.has(lid) || flexSet.has(lid)) return false;
  if (selectedLocalId === lid) return false;
  if (st.parentId) {
    const rootId = _linksetRootOf(lid);
    const rs = rootId !== lid ? objectState.get(rootId) : null;
    if (rs && (rs.isAvatar || rs.animated || rs.moveCount || (rs.attachPoint || 0) > 0
               || spinSet.has(rootId) || isSpinning(rs.omega) || isAvatarLocalId(rs.parentId))) return false;
  }
  return true;
}

function syncStaticBatch(lid, mesh) {
  try {
    staticBatcher.sync(lid, mesh, staticBatchEligible(lid, mesh, objectState.get(lid)));
  } catch {}
}

function unitPrimGeometry(shape) {
  let geo = unitGeometryCache.get(shape);
  if (geo) return geo;
  // Same primitives makePrimGeometry uses, left at unit size.
  const segs = 16, rings = 12;
  switch (shape) {
    case 'cylinder': geo = new THREE.CylinderGeometry(0.5, 0.5, 1, segs); break;
    case 'sphere': geo = new THREE.SphereGeometry(0.5, segs, rings); break;
    case 'sphere_hemi': geo = new THREE.SphereGeometry(0.5, segs, rings, 0, Math.PI * 2, 0, Math.PI / 2); break;
    case 'prism': geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 3); break;
    case 'pyramid': geo = new THREE.CylinderGeometry(0, 0.7071, 1, 4); break;
    case 'tetrahedron': geo = new THREE.CylinderGeometry(0, 0.577, 1, 3); break;
    case 'cone': geo = new THREE.ConeGeometry(0.5, 1, segs); break;
    case 'cone_hemi': geo = new THREE.ConeGeometry(0.5, 1, segs, 1, false, 0, Math.PI); break;
    case 'cylinder_hemi': geo = new THREE.CylinderGeometry(0.5, 0.5, 1, segs, 1, false, 0, Math.PI); break;
    default: geo = makeSLBoxGeometry(1, 1, 1); break;
  }
  geo.userData.shared = true;  // dispose-guards must never free this
  unitGeometryCache.set(shape, geo);
  return geo;
}

// Escape hatch: load with ?noinstancing to fall back to one mesh per prim.
const INSTANCING_ENABLED = !/[?&]noinstancing\b/.test(location.search);

function instanceKeyFor(msg, shape, material) {
  if (!INSTANCING_ENABLED) return null;
  if (hasVolumeFeatures(msg.volumeParams, shape)) return null;   // own swept geometry
  if (!INSTANCEABLE_SHAPES.has(shape)) return null;
  if (msg.sculptId || msg.isMesh) return null;            // own geometry, loaded async
  if (msg.light || msg.text || msg.flexible || msg.particle) return null;
  if (msg.textureAnim && isTexAnimActive(msg.textureAnim)) return null; // own UV scroll
  if (Array.isArray(material)) return null;               // per-face textures
  if (material.userData.pbr) return null;                 // its maps follow the distance of each prim
  const pos = msg.pos || [0, 0, 0];
  const cx = Math.floor(pos[0] / INSTANCE_CELL_SIZE);
  const cy = Math.floor(pos[1] / INSTANCE_CELL_SIZE);
  return `${shape}|${material.uuid}|${cx},${cy}`;
}

function growInstanceGroup(group, needed) {
  let cap = group.capacity || 0;
  while (cap < needed) cap = cap ? cap * 2 : 64;
  if (cap === group.capacity) return;
  const next = new THREE.InstancedMesh(group.geometry, group.material, cap);
  next.castShadow = true;
  next.receiveShadow = true;
  next.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const live = group.liveCount || 0;
  if (group.mesh) {
    // Copy only the dense live range; capacity is storage, not draw count.
    next.instanceMatrix.array.set(
      group.mesh.instanceMatrix.array.subarray(0, live * 16));
    scene.remove(group.mesh);
    // Frees the instance buffer only; shared geometry/material survive.
    group.mesh.dispose();
  }
  next.count = live;
  next.instanceMatrix.needsUpdate = true;
  group.mesh = next;
  group.capacity = cap;
  scene.add(next);
}

const _zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
const _swapMatrix = new THREE.Matrix4();

function assignInstance(localId, key, shape, material) {
  const existing = instanceOf.get(localId);
  if (existing && existing.group.key === key) {
    dirtyInstanceIds.add(localId);
    return existing;
  }
  if (existing) releaseInstance(localId);
  let group = instanceGroups.get(key);
  if (!group) {
    group = { key, geometry: unitPrimGeometry(shape), material, mesh: null,
              capacity: 0, liveCount: 0, idByIndex: [] };
    instanceGroups.set(key, group);
  }
  const index = group.liveCount++;
  growInstanceGroup(group, group.liveCount);
  group.idByIndex[index] = localId;
  const rec = { group, index };
  instanceOf.set(localId, rec);
  // Park the fresh slot collapsed until syncInstanceMatrices writes the
  // authoritative proxy matrix: a new InstancedMesh initializes to identity,
  // which would flash one frame at the origin at full unit size.
  try {
    if (group.mesh) {
      group.mesh.setMatrixAt(index, _zeroMatrix);
      group.mesh.instanceMatrix.needsUpdate = true;
    }
  } catch {}
  dirtyInstanceIds.add(localId);
  return rec;
}

function updateInstancedPlacement(localId, mesh, simPos) {
  if (!mesh.userData._instanceKey) return;
  const material = mesh.userData._realMaterial || mesh.material;
  const nextKey = instanceKeyFor({ pos: simPos }, mesh.userData._shape, material);
  if (nextKey && nextKey !== mesh.userData._instanceKey) {
    assignInstance(localId, nextKey, mesh.userData._shape, material);
    mesh.userData._instanceKey = nextKey;
  } else {
    dirtyInstanceIds.add(localId);
  }
}

// Shared unit geometry is handed to every proxy in a group, so the asset paths
// must not free it the way they free a prim's own geometry.
function disposeGeometry(geo) {
  try { if (geo) cancelGeometryBVH(geo); } catch {}
  if (geo && !(geo.userData && geo.userData.shared)) geo.dispose();
}

// An object that turns out to own its geometry -- a sculpt or a mesh asset --
// cannot stay instanced. Assets arrive in a later update than the prim itself,
// so a tail or any sculpted attachment is first created as a plain shape and
// only then learns it is a sculpt; without this it kept being drawn as the
// group's unit box while its (invisible) proxy quietly held the real geometry.
function unInstance(localId, mesh) {
  if (!mesh.userData._instanceKey) return;
  releaseInstance(localId);
  delete mesh.userData._instanceKey;
  mesh.layers.set(0);                       // back on the camera's layer
  if (mesh.userData._realMaterial) mesh.material = mesh.userData._realMaterial;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  // Two things have to be undone, and both were visible.
  //
  // The proxy carried the group's *unit box* and was sized by mesh.scale,
  // while every non-instanced prim bakes its scale into the geometry and keeps
  // scale at 1. Leaving the proxy's scale would apply it twice as soon as the
  // asset's real geometry arrived.
  //
  // And leaving the unit box means an asset that has not downloaded yet -- or
  // never does -- shows as a cuboid, where the shape's own placeholder (a
  // sphere for a sculpt) is what it used to be and what it should stay.
  const shape = mesh.userData._shape || 'box';
  const scale = mesh.userData._scale || [1, 1, 1];
  mesh.scale.set(1, 1, 1);
  disposeGeometry(mesh.geometry);
  mesh.geometry = makePrimGeometry(shape, scale, mesh.userData._detail || 'high', mesh.userData._treeSpecies);
}

function releaseInstance(localId) {
  const rec = instanceOf.get(localId);
  if (!rec) return;
  const group = rec.group;
  const index = rec.index;
  const last = (group.liveCount || 0) - 1;
  try {
    if (group.mesh && last >= 0) {
      if (index !== last) {
        // Dense pack: move the final live instance into the freed slot so
        // live instances always occupy [0, liveCount) with count=liveCount.
        // No zero-matrix holes: nothing draws at the origin and the group
        // sphere stays tight.
        group.mesh.getMatrixAt(last, _swapMatrix);
        group.mesh.setMatrixAt(index, _swapMatrix);
        const movedId = group.idByIndex[last];
        group.idByIndex[index] = movedId;
        const movedRec = instanceOf.get(movedId);
        if (movedRec) {
          movedRec.index = index;
          dirtyInstanceIds.add(movedId);
        }
      }
      group.liveCount = last;
      group.idByIndex.length = last;
      group.mesh.count = last;
      group.mesh.instanceMatrix.needsUpdate = true;
      if (last === 0) {
        // Empty groups leave the scene and the map; the instance buffer is
        // freed, shared geometry/material are not.
        scene.remove(group.mesh);
        group.mesh.dispose();
        group.mesh = null;
        group.capacity = 0;
        instanceGroups.delete(group.key);
      } else {
        dirtyInstanceGroups.add(group);
      }
    } else {
      group.liveCount = Math.max(0, last);
      group.idByIndex.length = Math.max(0, last);
    }
  } catch {
    try { group.liveCount = Math.max(0, (group.liveCount || 1) - 1); } catch {}
  }
  instanceOf.delete(localId);
}

// The proxy's world matrix is the single source of truth, so linkset parenting
// and terse-update movement need no special handling here.
function syncInstanceMatrices() {
  // Budgeted: after a login burst thousands of ids are dirty at once, and the
  // old flush-all loop (matrix update + group sphere each) ran hundreds of ms
  // inside a single cull pass. Process within 6ms and leave the rest dirty;
  // the next cull pass resumes (deleting during Set iteration is safe).
  const t0 = performance.now();
  let n = 0;
  for (const localId of dirtyInstanceIds) {
    const rec = instanceOf.get(localId);
    if (!rec) { dirtyInstanceIds.delete(localId); continue; }
    const proxy = objectMeshes.get(localId);
    if (!proxy || !rec.group.mesh) { dirtyInstanceIds.delete(localId); continue; }
    proxy.updateWorldMatrix(true, false);
    rec.group.mesh.setMatrixAt(rec.index, proxy.matrixWorld);
    dirtyInstanceGroups.add(rec.group);
    dirtyInstanceIds.delete(localId);
    if ((++n & 63) === 0 && performance.now() - t0 > 6) break;
  }
  for (const g of dirtyInstanceGroups) {
    try {
      if (!g.mesh) continue;
      // Keep draw count pinned to the dense live range.
      try { g.mesh.count = g.liveCount || 0; } catch {}
      g.mesh.instanceMatrix.needsUpdate = true;
      g.mesh.computeBoundingSphere();
    } catch {}
  }
  dirtyInstanceGroups.clear();
}

// Profiling hook: lets a headless run report how much of the scene actually
// instanced, instead of inferring it from draw-call totals.
const volStats = { calls: 0, ok: 0, nullShortProfile: 0, nullRingMismatch: 0, nullNoTris: 0 };
window.__craftstorm = { instanceOf, instanceGroups, objectMeshes, objectState,
                        primMaterialCache, INSTANCEABLE_SHAPES,
                        displayNames, isDefaultGuestName, selfTagLabel, volStats,
                        hasVolumeFeatures, buildVolumeGeometry,
                        get selfTagText() { return selfNameSprite?.userData?.text; } };

// --------------------------------------------------------------------
// Prim volumes: hollow, profile cut, path cut, taper and twist.
//
// The sweep math (profile/path placement, ring stitching) lives in
// assets/volume_build.js -- pure, no THREE -- shared by the sync path below
// and geo_worker.js. Small sweeps build here; large ones go to the worker
// (see requestVolumeGeometry). Identical prims share one cached geometry.
// --------------------------------------------------------------------
// (ngonProfile/profileFor moved to assets/volume_build.js -- imported above.)

// True when the prim actually differs from the plain solid shape; only then is
// the slower generic sweep worth building instead of a stock THREE primitive.
// Escape hatch: ?novolume falls back to the stock primitives.
const VOLUMES_ENABLED = !/[?&]novolume\b/.test(location.search);

// Cheap identity for the parameters the geometry actually depends on.
function volumeSignature(vp) {
  if (!vp) return '-';
  return [vp.pathCurve, vp.profileCurve, vp.profileBegin, vp.profileEnd, vp.profileHollow,
          vp.pathBegin, vp.pathEnd, vp.pathScaleX, vp.pathScaleY, vp.pathTwist,
          vp.pathTwistBegin, vp.shearX, vp.shearY, vp.taperX, vp.taperY,
          vp.radiusOffset, vp.skew, vp.revolutions].join(',');
}

function hasVolumeFeatures(vp, shape) {
  if (shape === 'mesh' || shape === 'sculpt') return false;
  if (!VOLUMES_ENABLED || !vp) return false;
  // A circular path always goes through the sweep: a torus, tube, ring or
  // sphere is defined by revolutions, radius offset and skew, none of which a
  // stock TorusGeometry can express.
  const curve = vp.pathCurve & 0xF0;
  if (curve === 0x20 || curve === 0x30) return true;
  return (vp.profileHollow || 0) > 0.01
      || (vp.profileBegin || 0) > 0.001 || (vp.profileEnd ?? 1) < 0.999
      || (vp.pathBegin || 0) > 0.001 || (vp.pathEnd ?? 1) < 0.999
      || Math.abs(vp.pathTwist || 0) > 0.01 || Math.abs(vp.pathTwistBegin || 0) > 0.01
      || Math.abs((vp.pathScaleX ?? 1) - 1) > 0.02
      || Math.abs((vp.pathScaleY ?? 1) - 1) > 0.02
      || Math.abs(vp.shearX || 0) > 0.01 || Math.abs(vp.shearY || 0) > 0.01
      || Math.abs(vp.taperX || 0) > 0.01 || Math.abs(vp.taperY || 0) > 0.01
      || Math.abs(vp.radiusOffset || 0) > 0.01 || Math.abs(vp.skew || 0) > 0.01
      || Math.abs((vp.revolutions ?? 1) - 1) > 0.01;
}

// A plain (feature-less) cylinder/prism/sphere/torus... is drawn with a stock
// three.js shape: one material, three's own face order (side, top, bottom
// instead of LL's top, side, bottom) and cap UVs at a different angle -- a
// picture on a medallion's face came out turned 90 degrees. When its faces
// actually differ, route it through the LL-faithful sweep instead (per-face
// groups + LLVolumeFace UVs). Uniform prims keep the cheap instanced path.
// Boxes have their own LL-correct six-face geometry (makeSLBoxGeometry).
const LL_FACE_SKIP_SHAPES = new Set(['box', 'tree', 'grass', 'rock', 'mesh', 'sculpt']);
function needsLLFaces(vp, shape, texIds, faceColors, pbr) {
  if (!VOLUMES_ENABLED || !vp || LL_FACE_SKIP_SHAPES.has(shape)) return false;
  const tex = new Set((texIds || []).filter(Boolean));
  const fc = faceColors || [];
  const col = new Set(fc.filter(Boolean).map(c => c.join(',')));
  if (fc.length > 0 && fc.length < 32) col.add('1,1,1,1');
  if (pbr && pbr.length) return true;   // PBR is per face, and needs LL's UVs
  return tex.size > 1 || col.size > 1;
}
function wantsVolume(vp, shape, texIds, faceColors, pbr) {
  return hasVolumeFeatures(vp, shape) || needsLLFaces(vp, shape, texIds, faceColors, pbr);
}

// (hollowProfileFor/buildPath moved to assets/volume_build.js -- imported above.)

// Session geometry cache for sweeps: estates repeat identical hollow boxes
// (windows, doors, fences) hundreds of times; one sweep serves them all.
// Capped so one-off sculptures can't grow it forever.
const volumeGeoCache = new Map();
const VOLUME_GEO_CACHE_MAX = 256;
function volumeCacheKey(vp, scale, detail) {
  return `${volumeSignature(vp)}:${scale[0].toFixed(3)},${scale[1].toFixed(3)},${scale[2].toFixed(3)}:${detail}`;
}
function volumeCachePut(key, geo) {
  volumeGeoCache.set(key, geo);
  while (volumeGeoCache.size > VOLUME_GEO_CACHE_MAX) {
    volumeGeoCache.delete(volumeGeoCache.keys().next().value);
  }
}

function wrapVolumeResult(pos, norm, sphere, uv = null, groups = null) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  // Per-face UVs and LL face groups (see buildVolumePositions): group N draws
  // with material N, i.e. the TextureEntry's face N.
  if (uv) geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  if (groups) for (const [start, count, face] of groups) geo.addGroup(start, count, face);
  geo.boundingSphere = new THREE.Sphere(
    new THREE.Vector3(sphere.center[0], sphere.center[1], sphere.center[2]), sphere.radius);
  return geo;
}

function buildVolumeGeometry(vp, scale, detail) {
  volStats.calls++;
  // Session cache: estates repeat identical hollow boxes (windows, doors)
  // hundreds of times; one sweep serves them all. Capped so one-off
  // sculptures can't grow it forever.
  const key = volumeCacheKey(vp, scale, detail);
  const hit = volumeGeoCache.get(key);
  if (hit) { volStats.ok++; return hit.clone(); }
  const built = buildVolumePositions(vp, detail);
  if (built.error) {
    if (built.error === 'short-profile') volStats.nullShortProfile++;
    else if (built.error === 'ring-mismatch') volStats.nullRingMismatch++;
    else volStats.nullNoTris++;
    return null;
  }
  volStats.ok++;
  const done = finishVolumePositions(built.pos, scale);
  const geo = wrapVolumeResult(done.pos, done.norm, done.sphere, built.uv, built.groups);
  volumeCachePut(key, geo.clone());
  return geo;
}

// Sweeps over ~4000 tris go to geo_worker.js; anything smaller builds
// synchronously above (sub-ms, not worth a round trip). Cache is consulted
// first either way, so a repeated hollow window never pays twice.
const VOLUME_WORKER_MIN_TRIS = 4000;
const volumeWorkerPending = new Map();
function requestVolumeGeometry(vp, scale, detail) {
  const key = volumeCacheKey(vp, scale, detail);
  const hit = volumeGeoCache.get(key);
  if (hit) return Promise.resolve(hit.clone());
  if (!geoWorkerAvail() || estimateVolumeTris(vp, detail) < VOLUME_WORKER_MIN_TRIS) {
    return Promise.resolve(buildVolumeGeometry(vp, scale, detail));
  }
  volStats.calls++;
  return new Promise((resolve, reject) => {
    const id = ++sculptWorkerRequestId;
    const worker = postGeoJob({ kind: 'volume', id, vp, scale, detail });
    volumeWorkerPending.set(id, { resolve, reject, payload: { vp, scale, detail, key }, worker, enqueuedAt: performance.now() });
  });
}

// Swept (hollow/cut/twisted...) prims carry one geometry group per LL face
// (see buildVolumePositions). Give them one material per face from the
// object's TextureEntry, or a single shared material when every face is the
// same -- three draws all groups with a non-array material.
function fitVolumeMaterials(mesh) {
  const info = mesh.userData._primTex;
  const groups = mesh.geometry && mesh.geometry.groups;
  if (!info || !groups || !groups.length || mesh.userData._instanceKey) return;
  // Texture-animated faces own dedicated material clones; leave them alone.
  if (mesh.userData._animFaces && Object.keys(mesh.userData._animFaces).length) return;
  let count = 0;
  for (const g of groups) count = Math.max(count, g.materialIndex + 1);
  const { texIds, faceColors, faceXf, priority, shape, pbr = [] } = info;
  const keyOf = (i) => {
    const c = faceColors[i] || null;
    return `${texIds[i] || texIds[0] || ''}|${c ? c.join(',') : ''}|${JSON.stringify(faceXf[i] || null)}|${pbr[i] ? pbr[i].key : ''}`;
  };
  const first = keyOf(0);
  let uniform = true;
  for (let i = 1; i < count; i++) if (keyOf(i) !== first) { uniform = false; break; }
  const make = (i) => makePrimMaterial(texIds[i] || texIds[0], null, priority, shape,
                                       faceColors[i] || null, faceXf[i] || null,
                                       mesh.userData._localId, undefined, pbr[i]);
  if (uniform) {
    if (Array.isArray(mesh.material)) mesh.material = make(0);
  } else {
    mesh.material = Array.from({ length: count }, (_, i) => make(i));
  }
}

// Placeholder-then-swap for big sweeps: the mesh paints immediately as a
// stock shape and the real sweep replaces it on resolve. Stale results (mesh
// died, reborn, or re-featured mid-build) never attach to the wrong object.
function swapVolumeAsync(localId, mesh, vp, scale, detail) {
  const wantKey = `${detail}:${volumeSignature(vp)}`;
  mesh.userData._volumePending = wantKey;
  requestVolumeGeometry(vp, scale, detail).then((geo) => {
    if (objectMeshes.get(localId) !== mesh || mesh.userData._volumePending !== wantKey) return;
    mesh.userData._volumePending = null;
    if (!geo) return; // error already counted in volStats; placeholder stays
    disposeGeometry(mesh.geometry);
    mesh.geometry = geo;
    mesh.userData._volume = true;
    fitVolumeMaterials(mesh);
    updateSpatialHash(localId);
  });
}

function makePrimGeometry(shape, scale, detail = 'high', species = null) {
  const sx = Math.max(scale[0], 0.05), sy = Math.max(scale[2], 0.05), sz = Math.max(scale[1], 0.05);
  const lod = detail === 'low';
  const segs = lod ? 8 : 16;
  const rings = lod ? 6 : 12;
  switch (shape) {
    case 'tree': {
      if (species != null) return makeLindenTreeGeometry(species, scale);
      return makeTreeGeometry(sx, sy, sz, lod);
    }
    case 'grass': {
      if (species != null) return makeLindenGrassGeometry(species, scale);
      return makeGrassGeometry(sx, sy, sz);
    }
    case 'rock': {
      return makeRockGeometry(sx, sy, sz, lod);
    }
    case 'torus': {
      const r = Math.max(0.35 * Math.min(sx, sz), 0.1);
      const tube = Math.max(0.12 * Math.min(sx, sz), 0.03);
      const geo = new THREE.TorusGeometry(r, tube, rings, segs);
      geo.scale(sx / (2 * r), sy, sz / (2 * r));
      return geo;
    }
    case 'tube': {
      const r = Math.max(0.35 * Math.min(sx, sz), 0.1);
      const tube = Math.max(0.12 * Math.min(sx, sz), 0.03);
      const geo = new THREE.TorusGeometry(r, tube, 4, segs);
      geo.scale(sx / (2 * r), sy, sz / (2 * r));
      return geo;
    }
    case 'ring': {
      const r = Math.max(0.35 * Math.min(sx, sz), 0.1);
      const tube = Math.max(0.12 * Math.min(sx, sz), 0.03);
      const geo = new THREE.TorusGeometry(r, tube, 3, segs);
      geo.scale(sx / (2 * r), sy, sz / (2 * r));
      return geo;
    }
    case 'cylinder': {
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, segs);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'sphere': {
      const geo = new THREE.SphereGeometry(0.5, segs, rings);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'prism': {
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 3);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'pyramid': {
      const geo = new THREE.CylinderGeometry(0, 0.7071, 1, 4);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'tetrahedron': {
      const geo = new THREE.CylinderGeometry(0, 0.577, 1, 3);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'cone': {
      const geo = new THREE.ConeGeometry(0.5, 1, segs);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'sphere_hemi': {
      const geo = new THREE.SphereGeometry(0.5, segs, rings, 0, Math.PI * 2, 0, Math.PI / 2);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'cylinder_hemi': {
      const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, segs, 1, false, 0, Math.PI);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'cone_hemi': {
      const geo = new THREE.ConeGeometry(0.5, 1, segs, 1, false, 0, Math.PI);
      geo.scale(sx, sy, sz);
      return geo;
    }
    case 'mesh': {
      if (sy > 1.8 * Math.max(sx, sz)) {
        const geo = new THREE.CylinderGeometry(0.4, 0.5, 1, segs);
        geo.scale(sx, sy, sz);
        return geo;
      }
      return makeSLBoxGeometry(sx, sz, sy);   // SL order: see default below
    }
    case 'sculpt': {
      const geo = new THREE.SphereGeometry(0.5, segs, rings);
      geo.scale(sx, sy, sz);
      return geo;
    }
    default: {
      // makeSLBoxGeometry takes SL's frame (x, y = depth, z = up) and converts
      // to three.js itself; sy/sz above are already three.js (up, depth).
      // Passing them straight through swapped height and depth, so a tall thin
      // board (1.6 x 0.05 x 3.2) was drawn lying flat -- a rod seen edge-on.
      return makeSLBoxGeometry(sx, sz, sy);
    }
  }
}

// Effective texture-anim state for an upsert: an explicit block wins (even a
// mode-0 stop); otherwise a mesh that already owns dedicated anim materials
// keeps animating (compressed updates carry no TA block).
function texAnimActiveFor(msg, mesh) {
  if (msg.textureAnim !== undefined) return isTexAnimActive(msg.textureAnim);
  return !!(mesh && mesh.userData._animFaces);
}

// Animated faces need dedicated material+texture clones: shared prim
// materials (and their shared textures) are used by every prim with the same
// texture, so scrolling one's UVs would scroll them all. The clone adopts the
// shared map's image and static transform on arrival, then scrolls on top.
function unregisterTextureClone(sharedTex, clone) {
  if (!sharedTex || !clone) return;
  const list = textureClones.get(sharedTex);
  if (!list) return;
  const at = list.indexOf(clone);
  if (at >= 0) list.splice(at, 1);
}

function disposeTexAnimRec(rec) {
  if (!rec) return;
  for (const m of rec.pbrMaps || []) {
    unregisterTextureClone(m.shared, m.tex);
    m.tex.dispose();
  }
  try {
    if (rec.sharedMat && rec.tex) unregisterTextureClone(rec.sharedMat.map || rec.sharedMat, rec.tex);
  } catch {}
  // rec.tex may itself be a registered parent for chained clones; dispose
  // descendants first via the registry walk, then itself.
  try { if (rec.tex) { disposeRegisteredClones(rec.tex); } } catch {}
  try { if (rec.tex && rec.tex.dispose) rec.tex.dispose(); } catch {}
  try { if (rec.mat && rec.mat.dispose) rec.mat.dispose(); } catch {}
}

// PBR face: every map scrolls together, and the animation applies before the
// material's own transform, so it goes in as a matrix product.
function pbrMapSignature(mat) {
  return PBR_SLOTS.map((s) => (mat[s] ? mat[s].uuid : '')).join();
}
function animatePbrMaterial(sharedMat) {
  const byShared = new Map();
  for (const slot of PBR_SLOTS) {
    const shared = sharedMat[slot];
    if (!shared || byShared.has(shared)) continue;
    const tex = shared.clone();
    tex.matrixAutoUpdate = false;
    tex.needsUpdate = true;
    registerTextureClone(shared, tex);
    byShared.set(shared, { shared, tex, base: shared.matrix.clone() });
  }
  if (!byShared.size) return null;
  const mat = sharedMat.clone();
  mat.userData.shared = false;
  mat.userData._texAnimOwn = true;
  for (const slot of [...PBR_SLOTS, 'metalnessMap', 'aoMap']) {
    if (mat[slot]) mat[slot] = byShared.get(sharedMat[slot]).tex;
  }
  return { mat, sharedMat, pbrMaps: [...byShared.values()], pbrSig: pbrMapSignature(sharedMat) };
}
const _texAnimScratch = new THREE.Texture();
_texAnimScratch.center.set(0.5, 0.5);
function stepPbrTextureAnim(rec, frame) {
  const a = _texAnimScratch;
  a.repeat.set(1, 1); a.offset.set(0, 0); a.rotation = 0;
  if (frame.kind === 'rotate') a.rotation = -frame.rot;
  else if (frame.kind === 'scale') a.repeat.set(frame.scale, frame.scale);
  else { a.repeat.set(frame.scaleS, frame.scaleT); a.offset.set(frame.offS, frame.offT); }
  a.updateMatrix();
  for (const m of rec.pbrMaps) m.tex.matrix.multiplyMatrices(m.base, a.matrix);
}

function ensureTexAnimMaterials(mesh, msg, anim) {
  if (!isTexAnimActive(anim)) {
    const recs = mesh.userData._animFaces;
    if (recs) {
      // Authoritative stop: restore each face to its static shared material
      // and dispose the owned animated material + texture clone.
      for (const k of Object.keys(recs)) {
        const rec = recs[k];
        const f = +k;
        try {
          const cur = Array.isArray(mesh.material) ? mesh.material[f] : (f === 0 ? mesh.material : null);
          if (cur === rec.mat && rec.sharedMat) {
            if (Array.isArray(mesh.material)) mesh.material[f] = rec.sharedMat;
            else mesh.material = rec.sharedMat;
          }
        } catch {}
        disposeTexAnimRec(rec);
      }
      delete mesh.userData._animFaces;
    }
    return;
  }
  if (mesh.userData._instanceKey) return; // caller un-instances first
  if (!mesh.material) return; // avatar roots and the like have no faces
  const faceCount = Array.isArray(mesh.material) ? mesh.material.length : 1;
  if (faceCount <= 0) return;
  const faces = texAnimFaceIndices(anim.face, faceCount);
  const recs = mesh.userData._animFaces || {};
  const texIds = msg.textureIds && msg.textureIds.length ? msg.textureIds
    : (msg.textureId ? [msg.textureId] : []);
  const priority = meshTexturePriority(mesh);
  const fresh = {};
  for (const f of faces) {
    const cur = Array.isArray(mesh.material) ? mesh.material[f] : mesh.material;
    const rec = recs[f];
    if (rec && rec.mat === cur) { fresh[f] = rec; continue; }
    // Face material was rebuilt underneath (or a stale rec survived): drop
    // the orphaned owned material/texture before cloning again.
    if (rec) disposeTexAnimRec(rec);
    if (cur && cur.userData.pbr && cur.userData.pbr.spec) {
      const anim = animatePbrMaterial(cur);
      if (!anim) continue;                  // no map in hand yet: retried next ensure
      if (Array.isArray(mesh.material)) mesh.material[f] = anim.mat;
      else mesh.material = anim.mat;
      if (isWireframe()) setWireframe(anim.mat, true);
      fresh[f] = anim;
      continue;
    }
    const tid = texIds[f] || texIds[0];
    const sharedMap = cur ? cur.map : null;
    if (!cur || !sharedMap) {
      // Texture not in hand yet (or face genuinely untextured): stay on the
      // shared material this frame; the next ensure retries once it loads.
      if (tid) loadTexture(tid, null, priority);
      continue;
    }
    const mat = cur.clone();
    // The clone owns its lifetime: it must NOT inherit the shared-cache
    // guard or killObject/disposePrimMaterial will leak it forever.
    mat.userData.shared = false;
    mat.userData._texAnimOwn = true;
    const tex = sharedMap.clone();
    tex.center.set(0.5, 0.5);
    tex.needsUpdate = true;
    registerTextureClone(sharedMap, tex); // see finishTextureDecode's block comment
    mat.map = tex;
    if (Array.isArray(mesh.material)) mesh.material[f] = mat;
    else mesh.material = mat;
    if (isWireframe()) setWireframe(mat, true);
    fresh[f] = {
      mat, tex, sharedMat: cur,
      base: { repeat: [tex.repeat.x, tex.repeat.y],
              offset: [tex.offset.x, tex.offset.y], rotation: tex.rotation },
    };
  }
  // Absent entry (not empty object) means "retry next ensure": covers textures
  // still downloading and mesh assets whose faces don't exist yet.
  // Dispose recs whose faces left the animated set (mask shrink / rebuild).
  for (const k of Object.keys(recs)) {
    if (!fresh[k]) disposeTexAnimRec(recs[k]);
  }
  if (Object.keys(fresh).length) mesh.userData._animFaces = fresh;
  else delete mesh.userData._animFaces;
}

// Per-frame UV step for all texture-animated objects. Membership-tracked, so
// the idle cost is one Set-size check; each entry is a handful of uniform
// writes plus an image-pointer comparison for late texture arrivals.
function stepTextureAnims(t) {
  for (const lid of texAnimSet) {
    const mesh = objectMeshes.get(lid);
    const st = objectState.get(lid);
    const anim = st && st.textureAnim;
    if (!mesh || !st || st.isAvatar || !isTexAnimActive(anim)) {
      if (mesh) ensureTexAnimMaterials(mesh, st || {}, null);
      texAnimSet.delete(lid);
      continue;
    }
    let recs = mesh.userData._animFaces;
    if (!recs) {
      ensureTexAnimMaterials(mesh, st, anim);
      recs = mesh.userData._animFaces;
      if (!recs) continue;
    }
    const frame = texAnimFrame(anim, t);
    for (const k of Object.keys(recs)) {
      const f = +k;
      const cur = Array.isArray(mesh.material) ? mesh.material[f] : (f === 0 ? mesh.material : null);
      const rec = recs[f];
      if (!rec || !cur || cur !== rec.mat) {
        // Materials were rebuilt underneath (colour/texture refresh, mesh
        // asset arrival): re-clone from whatever is current now.
        ensureTexAnimMaterials(mesh, st, anim);
        break;
      }
      if (rec.pbrMaps) {
        if (rec.pbrSig === pbrMapSignature(rec.sharedMat)) { stepPbrTextureAnim(rec, frame); continue; }
        // Another map arrived: hand the face back and clone afresh.
        ensureTexAnimMaterials(mesh, st, null);
        ensureTexAnimMaterials(mesh, st, anim);
        break;
      }
      // Late static transform / image arrival on the shared material.
      const sharedMap = rec.sharedMat.map;
      if (sharedMap && sharedMap !== rec.lastSharedMap) {
        rec.lastSharedMap = sharedMap;
        rec.base = { repeat: [sharedMap.repeat.x, sharedMap.repeat.y],
                     offset: [sharedMap.offset.x, sharedMap.offset.y],
                     rotation: sharedMap.rotation };
      }
      // Progressive upgrades are now handled where they happen: see
      // finishTextureDecode, which disposes every clone registered against
      // the texture it just upgraded (registerTextureClone, called where
      // rec.tex was created in ensureTexAnimMaterials). A same-tick
      // image-identity check used to live here, but Texture.image is a
      // getter over a shared Source object in this three.js -- rec.tex and
      // sharedMap always read the same live image, so that comparison could
      // never observe a difference and never actually ran its fix.
      if (rec.mat.transparent !== rec.sharedMat.transparent) {
        rec.mat.transparent = rec.sharedMat.transparent;
      }
      if (rec.mat.alphaTest !== rec.sharedMat.alphaTest) {
        rec.mat.alphaTest = rec.sharedMat.alphaTest;
        rec.mat.needsUpdate = true;
      }
      const b = rec.base, tex = rec.tex;
      if (frame.kind === 'rotate') {
        tex.repeat.fromArray(b.repeat);
        tex.offset.fromArray(b.offset);
        tex.rotation = b.rotation - frame.rot;
      } else if (frame.kind === 'scale') {
        tex.repeat.set(b.repeat[0] * frame.scale, b.repeat[1] * frame.scale);
        tex.offset.fromArray(b.offset);
        tex.rotation = b.rotation;
      } else {
        tex.repeat.set(b.repeat[0] * frame.scaleS, b.repeat[1] * frame.scaleT);
        tex.offset.set(b.offset[0] + frame.offS, b.offset[1] + frame.offT);
        tex.rotation = b.rotation;
      }
    }
  }
}

// A prim's material, or one per face for a box whose faces differ.
function primMaterialsFor(msg, shape, priority, pbr) {
  const species = msg.species ?? objectMeshes.get(msg.localId)?.userData._treeSpecies;
  if ((shape === 'tree' || shape === 'grass') && species != null) {
    return makePrimMaterial(shape === 'grass' ? lindenGrassTexture(species) : lindenTreeTexture(species), null, priority, shape,
                            null, null, msg.localId, msg.parentId, null);
  }
  const texIds = msg.textureIds && msg.textureIds.length ? msg.textureIds : (msg.textureId ? [msg.textureId] : []);
  // A box only needs the six-material array when its faces genuinely
  // differ. The sim sends a full per-face TextureEntry even when every
  // face carries the same id, and branching on length alone gave all 282
  // boxes here six materials -- which disqualified every one of them from
  // instancing for no reason.
  const faceColors = msg.faceColors || [];
  const faceXf = msg.faceTexTransforms || [];
  const distinctTex = new Set(texIds.filter(Boolean));
  // Faces can also differ by colour alone -- same texture, one face made
  // translucent -- so that splits a box into per-face materials too.
  const faces = [0, 1, 2, 3, 4, 5];
  const distinctCol = new Set(faces.map(i => (faceColors[i] || [1, 1, 1, 1]).join(',')));
  const distinctXf = new Set(faces.map(i => texXformKey(faceXf[i])));
  const distinctPbr = new Set(faces.map(i => (pbr[i] ? pbr[i].key : '')));
  const make = (i) => makePrimMaterial(texIds[i] || texIds[0] || msg.textureId, null, priority, shape,
                                       faceColors[i] || null, faceXf[i] || null,
                                       msg.localId, msg.parentId, pbr[i]);
  return shape === 'box' && (distinctTex.size > 1 || distinctCol.size > 1 || distinctXf.size > 1 || distinctPbr.size > 1)
    ? faces.map(make) : make(0);
}

function upsertObject(msg) {
  if (msg.isSelf) {
    let serverPos = simToThree(msg.pos);
    // Sitting: the sim reports our position relative to the seat prim
    // (ParentID set), so resolve it into the world through the scene graph
    // -- the linkset hierarchy there mirrors the sim's. Using the raw offset
    // as absolute snaps us (and the camera) to a near-origin point instead
    // of onto the chair. Seat mesh missing (not streamed yet): keep the raw
    // value; the next update after it arrives resolves.
    selfSitting = !!(msg.parentId && msg.parentId !== 0);
    if (selfSitting) {
      const seat = objectMeshes.get(msg.parentId);
      if (seat) {
        // Same frame problem as position had: the sit rotation is
        // seat-relative too. Compose it now; the frame loop renders it while
        // seated (see selfAvatarMesh facing below).
        if (resolveSeatRelative(seat, msg.rot, serverPos, selfSitQuat)) {
          selfSitQuat.multiply(AVATAR_FACING_FIX);
          haveSelfSitQuat = true;
        }
      } else {
        haveSelfSitQuat = false;
      }
    } else {
      haveSelfSitQuat = false;
    }
    if (!flying) {
      worldFloorY = serverPos.y - 0.8;
      repositionGroundWater();
    }
    sampleFlySpeed(serverPos);
    serverPlayerPos.copy(serverPos);
    haveServerPos = true;
    maybeSnapToServer(serverPos);
    if (selfLocalId !== msg.localId) {
      selfLocalId = msg.localId;
      // Attachments can land before the avatar they belong to; they were
      // parked in pendingChildren under this id.
      reconcileChildren(selfLocalId);
      rehomeAttachments(selfLocalId, selfAvatarMesh);
    }
    return;
  }
  const isAvatar = msg.pcode === 47 || !!msg.isAvatar;
  let mesh = objectMeshes.get(msg.localId);
  if (!mesh) {
    if (isAvatar) {
      mesh = makeAvatarMesh(0xe0a878, 'U', () => rehomeAttachments(msg.localId, mesh));
      avatarMeshByFullId.set(msg.fullId, mesh);
      const cachedTex = avatarTexByFullId.get(msg.fullId);
      if (cachedTex) applyBakedTextures(mesh, cachedTex);
    } else {
      const shape = resolveObjectShape(msg);
      const scale = msg.scale || [1,1,1];
      const texIds = msg.textureIds && msg.textureIds.length ? msg.textureIds : (msg.textureId ? [msg.textureId] : []);
      const priority = textureDistancePriority(simToThree(msg.pos));
      const faceColors = msg.faceColors || [];
      const faceXf = msg.faceTexTransforms || [];
      const pbr = pbrFaces(msg);
      const materials = primMaterialsFor(msg, shape, priority, pbr);
      const useVol = wantsVolume(msg.volumeParams, shape, texIds, faceColors, pbr);
      const volAsync = useVol
        && geoWorkerAvail() && estimateVolumeTris(msg.volumeParams, 'high') >= VOLUME_WORKER_MIN_TRIS;
      const volGeo = (!volAsync && useVol)
        ? buildVolumeGeometry(msg.volumeParams, scale, 'high') : null;
      // A big sweep paints as a stock placeholder first and swaps in from the
      // worker (see swapVolumeAsync); either way it is never instanced.
      const instKey = (volGeo || volAsync) ? null : instanceKeyFor(msg, shape, materials);
      if (instKey) {
        // Proxy: shared unit geometry sized by .scale, so it still raycasts as
        // the real shape but adds no geometry and no draw call of its own.
        mesh = new THREE.Mesh(unitPrimGeometry(shape), _proxyMaterial);
        mesh.scale.set(Math.max(scale[0], 0.05), Math.max(scale[2], 0.05), Math.max(scale[1], 0.05));
        mesh.layers.set(PROXY_LAYER);
        mesh.userData._instanceKey = instKey;
        mesh.userData._realMaterial = materials;
        assignInstance(msg.localId, instKey, shape, materials);
      } else {
        mesh = new THREE.Mesh(volGeo || makePrimGeometry(shape, scale, 'high', msg.species), materials);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        if (volGeo) mesh.userData._volume = true;
      }
      mesh.userData._shape = shape;
      mesh.userData._scale = scale;
      mesh.userData._treeSpecies = msg.species ?? null;
      mesh.userData._primTex = { texIds, faceColors, faceXf, priority, shape, pbr };
      mesh.userData._pbrSig = pbrSignature(pbr);
      if (volGeo) fitVolumeMaterials(mesh);
      mesh.userData._vp = msg.volumeParams || null;   // kept for craftInspect()
      mesh.userData._localId = msg.localId;
      mesh.userData._colorKey = faceColorKey(msg.faceColors);
      mesh.userData._detail = 'high';
      mesh.userData._scaleKey = `${shape}:${scale[0].toFixed(3)},${scale[1].toFixed(3)},${scale[2].toFixed(3)}:high`;
      // Big sweep pending: stock placeholder above, real geometry swaps in.
      if (volAsync) swapVolumeAsync(msg.localId, mesh, msg.volumeParams, scale, 'high');
    }
    objectMeshes.set(msg.localId, mesh);
    reconcileChildren(msg.localId);
  } else if (!isAvatar && msg.scale) {
    const shape = resolveObjectShape(msg);
    const detail = mesh.userData._detail || 'high';
    const prevScale = mesh.userData._scaleKey;
    // The volume signature belongs in the rebuild key: a prim is often created
    // from an update that carries no shape parameters, and the hollow/cut/taper
    // data arrives afterwards. Keying on scale alone meant that second message
    // never rebuilt the geometry, so most featured prims stayed plain blocks.
    const vsig = volumeSignature(msg.volumeParams);
    const newKey = `${shape}:${msg.scale[0].toFixed(3)},${msg.scale[1].toFixed(3)},${msg.scale[2].toFixed(3)}:${detail}:${vsig}`;
    const priority = meshTexturePriority(mesh);
    mesh.userData._shape = shape;
    mesh.userData._scale = msg.scale;
    if (msg.species != null) mesh.userData._treeSpecies = msg.species;
    mesh.userData._vp = msg.volumeParams || null;
    if (mesh.userData._instanceKey && hasVolumeFeatures(msg.volumeParams, shape)) {
      // It has just been revealed to need its own swept geometry.
      unInstance(msg.localId, mesh);
      if (geoWorkerAvail() && estimateVolumeTris(msg.volumeParams, detail) >= VOLUME_WORKER_MIN_TRIS) {
        swapVolumeAsync(msg.localId, mesh, msg.volumeParams, msg.scale, detail);
      } else {
        const g = buildVolumeGeometry(msg.volumeParams, msg.scale, detail);
        if (g) { disposeGeometry(mesh.geometry); mesh.geometry = g; mesh.userData._volume = true; fitVolumeMaterials(mesh); }
      }
      mesh.userData._scaleKey = newKey;
    } else if (mesh.userData._instanceKey && texAnimActiveFor(msg, mesh)) {
      // A texture-animated prim needs its own UV scroll: the shared
      // InstancedMesh material cannot scroll per instance.
      unInstance(msg.localId, mesh);
      mesh.userData._scaleKey = newKey;
    } else if (mesh.userData._instanceKey) {
      // Instanced: geometry is the shared unit mesh, so resizing is just the
      // proxy's own scale -- syncInstanceMatrices carries it to the instance.
      mesh.scale.set(Math.max(msg.scale[0], 0.05), Math.max(msg.scale[2], 0.05), Math.max(msg.scale[1], 0.05));
      mesh.userData._scaleKey = newKey;
    } else if (prevScale !== newKey) {
      if (mesh.userData._isMeshAsset && mesh.userData._meshId) {
        applyMeshAssetToMesh(mesh, mesh.userData._meshId, msg.scale, mesh.userData._textureIds);
      } else if (!mesh.userData._isMeshAsset) {
        const pt = mesh.userData._primTex || {};
        const wantVol = wantsVolume(msg.volumeParams, shape, pt.texIds, pt.faceColors, pbrFaces(msg));
        const volAsync = wantVol && geoWorkerAvail()
          && estimateVolumeTris(msg.volumeParams, detail) >= VOLUME_WORKER_MIN_TRIS;
        const rebuilt = (!volAsync && wantVol)
          ? buildVolumeGeometry(msg.volumeParams, msg.scale, detail) : null;
        const geom = rebuilt || makePrimGeometry(shape, msg.scale, detail, mesh.userData._treeSpecies);
        mesh.userData._volume = !!rebuilt;
        disposeGeometry(mesh.geometry);
        mesh.geometry = geom;
        if (rebuilt) fitVolumeMaterials(mesh);
        if (volAsync) swapVolumeAsync(msg.localId, mesh, msg.volumeParams, msg.scale, detail);
        if (!mesh.material.map && (shape === 'tree' || shape === 'grass')) {
          if (!Array.isArray(mesh.material)) mesh.material.color.set(0x3e7a44);
        } else if (!mesh.material.map && shape === 'rock') {
          if (!Array.isArray(mesh.material)) mesh.material.color.set(0x7e7873);
        }
      }
      mesh.userData._scaleKey = newKey;
    }
    if (msg.textureIds || msg.textureId || msg.faceColors) {
      const texIds = msg.textureIds && msg.textureIds.length ? msg.textureIds : (msg.textureId ? [msg.textureId] : []);
      const priority = textureDistancePriority(mesh.position);
      const prevTex = mesh.userData._primTex || {};
      const pbr = pbrFaces(msg);
      mesh.userData._primTex = {
        texIds: texIds.length ? texIds : (prevTex.texIds || []),
        faceColors: msg.faceColors || prevTex.faceColors || [],
        faceXf: msg.faceTexTransforms || prevTex.faceXf || [],
        priority, shape, pbr,
      };
      const pbrSig = pbrSignature(pbr);
      const pbrChanged = !mesh.userData._meshId && pbrSig !== (mesh.userData._pbrSig || '');
      if (pbrChanged) {
        // Material added, removed or adjusted: rebuild every face at once.
        mesh.userData._pbrSig = pbrSig;
        mesh.userData._colorKey = faceColorKey(msg.faceColors);
        unInstance(msg.localId, mesh);
        ensureTexAnimMaterials(mesh, msg, null);   // gives animated faces back first
        mesh.material = primMaterialsFor(msg, shape, priority, pbr);
      }
      // Colour-only updates (llSetColor) rebuild via the shared cache; the
      // legacy map refresh below is skipped then so it can't clobber the
      // coherent material (colour + transform) just installed.
      const colorChanged = pbrChanged || refreshFaceColors(mesh, msg, shape, priority);
      if (mesh.userData._instanceKey) {
        // Materials are shared and immutable now, so a texture change means
        // moving to the group that already owns that material.
        const mat = makePrimMaterial(texIds[0] || msg.textureId, null, priority, shape,
                                     (msg.faceColors || [])[0], (msg.faceTexTransforms || [])[0],
                                     msg.localId, msg.parentId, pbr[0]);
        const nextKey = instanceKeyFor(msg, shape, mat);
        if (nextKey && nextKey !== mesh.userData._instanceKey) {
          assignInstance(msg.localId, nextKey, shape, mat);
          mesh.userData._instanceKey = nextKey;
        }
      } else if (colorChanged) {
        // Material (map + colour + transform) already rebuilt coherently above.
      } else if (Array.isArray(mesh.material)) {
        // Cached materials are immutable: a new texture id means swapping to
        // the (shared) material for the new key, never mutating map/opacity
        // on the material other objects still draw with.
        const faceCols = msg.faceColors || [];
        const faceXf2 = msg.faceTexTransforms || [];
        let swapped = false;
        const nextMats = mesh.material.slice();
        mesh.material.forEach((m, i) => {
          // Animated faces own a dedicated texture clone: pointing them at
          // the shared texture would animate every user of that texture.
          if (mesh.userData._animFaces && mesh.userData._animFaces[i]) return;
          if (pbr[i]) return;   // the texture is the material's (see pbrChanged)
          const tid = texIds[i] || texIds[0];
          if (!tid) return;
          const curTid = m && m.map && m.map.userData ? m.map.userData.texId : null;
          if (curTid === tid) return;
          nextMats[i] = makePrimMaterial(tid, null, priority, shape,
                                         faceCols[i] || null, faceXf2[i] || null,
                                         msg.localId, msg.parentId);
          swapped = true;
        });
        if (swapped) mesh.material = nextMats;
      } else if (texIds[0]) {
        if (!(mesh.userData._animFaces && mesh.userData._animFaces[0]) && !pbr[0]) {
          const tid = texIds[0];
          const curTid = mesh.material && mesh.material.map && mesh.material.map.userData
            ? mesh.material.map.userData.texId : null;
          if (curTid !== tid) {
            mesh.material = makePrimMaterial(tid, null, priority, shape,
              (msg.faceColors || [])[0], (msg.faceTexTransforms || [])[0],
              msg.localId, msg.parentId);
          }
        }
      }
      // A plain prim whose faces have just become distinct (textures often
      // arrive after the shape): switch it to the LL-faced sweep.
      if (!mesh.userData._volume && !mesh.userData._isMeshAsset && !mesh.userData._sculptId
          && needsLLFaces(mesh.userData._vp, shape, mesh.userData._primTex.texIds, mesh.userData._primTex.faceColors, mesh.userData._primTex.pbr)) {
        const g = buildVolumeGeometry(mesh.userData._vp, mesh.userData._scale || [1, 1, 1], mesh.userData._detail || 'high');
        if (g) {
          if (mesh.userData._instanceKey) unInstance(msg.localId, mesh);
          disposeGeometry(mesh.geometry);
          mesh.geometry = g;
          mesh.userData._volume = true;
          updateSpatialHash(msg.localId);
        }
      }
      // Swept prims: per-face materials follow the LL face groups, which the
      // generic paths above (box-of-six / single) do not know about.
      if (mesh.userData._volume && !mesh.userData._isMeshAsset) fitVolumeMaterials(mesh);
    }
  }

  // 3D Mesh asset handling (sculptType == 5, GLTF == 6, or shape == 'mesh' with valid asset UUID)
  if (!isAvatar && msg.sculptId && (msg.sculptType === 5 || msg.sculptType === 6 || msg.shape === 'mesh' || msg.isMesh)) {
    unInstance(msg.localId, mesh);
    mesh.userData._volume = false;   // the asset owns the geometry from here
    mesh.userData._meshId = msg.sculptId;
    mesh.userData._textureIds = msg.textureIds || (msg.textureId ? [msg.textureId] : []);
    mesh.userData._faceColors = msg.faceColors || [];
    mesh.userData._faceTexTransforms = msg.faceTexTransforms || [];
    mesh.userData._pbrFaces = pbrFaces(msg);
    applyMeshAssetToMesh(mesh, msg.sculptId, msg.scale || [1,1,1], mesh.userData._textureIds,
                         simToThree(msg.pos), !msg.parentId);
  }

  // Sculpted mesh handling (procedural RGB displacement)
  if (!isAvatar && msg.sculptId && msg.sculptType && msg.sculptType !== 5 && msg.sculptType !== 6) {
    unInstance(msg.localId, mesh);
    mesh.userData._volume = false;   // the sculpt owns the geometry from here
    mesh.userData._sculptId = msg.sculptId;
    mesh.userData._sculptType = msg.sculptType;
    mesh.userData._sculptFlags = msg.sculptFlags || 0;
    applySculptToMesh(mesh, msg.sculptId, msg.sculptType, msg.sculptFlags || 0, msg.scale || [1,1,1]);
  }

  // Lights & Flexibles
  if (!isAvatar) {
    if (msg.light) applyLightToMesh(mesh, msg.light);
    if (msg.flexible) { mesh.userData._flexible = msg.flexible; mesh.userData._flexBase = null; flexSet.add(msg.localId); }
    if (msg.text) applyTextToMesh(mesh, msg.text, msg.scale, msg.textColor);
  }

  // Parenting for linked sets / attachments. A seated avatar is never put
  // under its seat in the scene graph: its placement below resolves the
  // seat-relative pos/rot to world, and nesting it as well applied the seat
  // transform twice (NPCs sitting near a chair rendered off somewhere else,
  // standing, with the name tag left floating over the empty seat).
  const parentMeshNow = msg.parentId ? avatarMeshForLocalId(msg.parentId) : null;
  if (parentMeshNow && !isAvatar) prepareParentForChildren(msg.parentId, parentMeshNow);

  // A prim built while wireframe is on has to be born wireframed; the
  // scene-wide traverse in toggleWireframe only ever saw what already existed.
  if (isWireframe()) setWireframe(mesh.material, true);

  // A worn object's parent is technically the avatar, but SL positions it
  // relative to a named attachment point on the skeleton (Chest, Right
  // Hand, ...), not the avatar's root -- see the ATTACHMENT_POINTS table.
  // Route it through that point's pivot instead of straight onto the root
  // whenever one is resolvable; getAttachPivot returns null (falling back
  // to the plain root, same as any other linked child) for an unmapped
  // point or when the avatar's bones haven't finished building yet, in
  // which case rehomeAttachments moves it once they do.
  if (parentMeshNow && !isAvatar && isAvatarLocalId(msg.parentId)) {
    attachToAvatar(msg.localId, mesh, msg.parentId, parentMeshNow, msg.attachPoint || 0);
    // A re-streamed worn body must hide the system body now, not at the next 1.5s sweep.
    if (performance.now() - _bomCheckAt > 100) hideSystemPartsForBom();
  } else {
    const desiredParent = (!isAvatar && parentMeshNow) || scene;
    if (mesh.parent !== desiredParent) desiredParent.add(mesh);
  }
  if (msg.parentId && !parentMeshNow) {
    if (!pendingChildren.has(msg.parentId)) pendingChildren.set(msg.parentId, new Set());
    pendingChildren.get(msg.parentId).add(msg.localId);
  }

  // Seated avatars arrive seat-relative (position AND rotation): resolve
  // both through the seat, mirroring the self branch in upsertObject. A raw
  // seat-relative quaternion applied as world facing is off by the seat's own
  // yaw — typically a chair turned 90° to its table.
  const seatedParent = (isAvatar && msg.parentId) ? objectMeshes.get(msg.parentId) : null;
  placeAvatarOrPrim(mesh, isAvatar, msg.pos, msg.rot, seatedParent);
  updateInstancedPlacement(msg.localId, mesh, msg.pos);
  if (!isAvatar && mesh.userData._shape === 'grass' && mesh.userData._treeSpecies != null) groundLindenGrass(mesh);

  // Particles attachment
  if (!isAvatar && msg.particle) {
    ensureParticleSystem(msg.localId, mesh, msg.particle);
  } else if (particleSystems.has(msg.localId) && !msg.particle) {
    // keep existing system briefly
  }

  // Floating name tag
  if (isAvatar && (msg.firstName || msg.lastName || displayNames.has(msg.fullId))) {
    // Prefer the display name: the legacy first/last pair is all LLUDP carries,
    // so without this the N key could set a name nobody ever saw.
    const legacy = `${msg.firstName || ''} ${msg.lastName || ''}`.trim();
    const name = displayNames.get(msg.fullId) || legacy;
    const existing = avatarNameSprites.get(msg.localId);
    const groupTitle = typeof msg.title === 'string' ? msg.title
      : (existing?.title ?? objectState.get(msg.localId)?.title ?? '');
    if (msg.isSelf) {
      setSelfName(name, groupTitle);
    } else if (!existing || existing.name !== name || existing.title !== groupTitle) {
      if (existing) { scene.remove(existing.sprite); existing.sprite.material.map.dispose(); existing.sprite.material.dispose(); }
      const sprite = makeNameSprite(name, groupTitle);
      scene.add(sprite);
      avatarNameSprites.set(msg.localId, { sprite, name, title: groupTitle });
    }
  }

  const prev = objectState.get(msg.localId);
  if (msg.fullId) lidByFullId.set(msg.fullId, msg.localId);
  // Looping object sound (llLoopSound) rides on full/compressed updates;
  // the key is absent on paths that don't carry it, which leave it alone.
  if (!isAvatar && msg.fullId && 'sound' in msg) worldAudio.objectSound(msg.fullId, msg.sound);
  const cachedProp = msg.fullId ? objectPropertiesCache.get(msg.fullId) : null;
  const name = msg.name || prev?.name || cachedProp?.name || null;
  const desc = msg.desc || prev?.desc || cachedProp?.desc || null;
  const text = msg.text || prev?.text || null;
  const title = (isAvatar && typeof msg.title === 'string') ? msg.title : (msg.title || prev?.title || null);
  const firstName = msg.firstName || prev?.firstName || null;
  const lastName = msg.lastName || prev?.lastName || null;
  objectState.set(msg.localId, {
    fullId: msg.fullId,
    pcode: msg.pcode,
    isAvatar,
    isSelf: msg.isSelf,
    isPhantom: msg.isPhantom !== undefined ? msg.isPhantom : (prev?.isPhantom || false),
    isPhysical: msg.isPhysical !== undefined ? msg.isPhysical : (prev?.isPhysical || false),
    isTemporary: msg.isTemporary !== undefined ? msg.isTemporary : (prev?.isTemporary || false),
    handleTouch: msg.handleTouch !== undefined ? !!msg.handleTouch : (prev?.handleTouch || false),
    isScripted: msg.isScripted !== undefined ? !!msg.isScripted : (prev?.isScripted || false),
    // Animated-object (animesh) flag, sent on the linkset root's extended
    // mesh params. See animeshFlagged.
    animated: msg.animated !== undefined ? !!msg.animated : (prev?.animated || false),
    // Both needed by rehomeAttachments to find, after the fact, everything
    // parented to a given avatar that's waiting on its joint pivot.
    parentId: msg.parentId || 0,
    attachPoint: typeof msg.attachPoint === 'number' ? msg.attachPoint : (prev?.attachPoint || 0),
    clickAction: msg.clickAction !== undefined ? msg.clickAction : (prev?.clickAction || 0),
    name,
    desc,
    text,
    title,
    firstName,
    lastName,
    textureId: msg.textureId,
    textureIds: msg.textureIds,
    faceTexTransforms: msg.faceTexTransforms || prev?.faceTexTransforms,
    pbr: msg.pbr,
    pbrOv: msg.pbrOv,
    shape: msg.shape,
    species: msg.species ?? prev?.species ?? null,
    particle: msg.particle,
    sculptId: msg.sculptId,
    sculptType: msg.sculptType,
    sculptFlags: msg.sculptFlags,
    light: msg.light,
    flexible: msg.flexible
    ,pos: msg.pos
    ,rot: msg.rot || prev?.rot
    // llTargetOmega angular velocity (rad/s, object-local). Absent key keeps
    // whatever the object had: terse/partial updates don't carry it.
    ,omega: msg.omega !== undefined ? msg.omega : prev?.omega
    // llSetTextureAnim block. Same absent-key-keeps rule: compressed updates
    // carry no TA block, so only an explicit block (even mode-0 stop) changes
    // anything. Avatar roots never join (their faces live on attachments).
    ,textureAnim: msg.textureAnim !== undefined ? msg.textureAnim : prev?.textureAnim
  });
  // Spin membership follows the key, not truthiness: an explicit zero omega
  // is the sim's authoritative "stopped" and must leave the set.
  if (msg.omega !== undefined) {
    if (isSpinning(msg.omega)) spinSet.add(msg.localId);
    else spinSet.delete(msg.localId);
  }
  if (!isAvatar) {
    const effAnim = msg.textureAnim !== undefined ? msg.textureAnim : prev?.textureAnim;
    ensureTexAnimMaterials(mesh, msg, effAnim);
    if (isTexAnimActive(effAnim)) texAnimSet.add(msg.localId);
    else texAnimSet.delete(msg.localId);
  }
  // Anim lists can arrive before the object does (null lid at the time):
  // backfill the local id now that the fullId is known.
  if (animTargets.size && msg.fullId) {
    for (const t of animTargets.values()) {
      if (t.lid == null && t.fullId === msg.fullId) t.lid = msg.localId;
    }
  }
  // A prim's category never changes across its own updates (pcode is fixed
  // for a given localId), so the running counts only need touching on the
  // very first sighting of an id, not recomputed from the whole map on every
  // single update. Rebuilding both counts by spreading+filtering the entire
  // objectState map here made each incoming "object" message O(n) in the
  // total object count -- fine at a small draw distance, but widening it
  // streams in every prim across the whole region, turning a burst of n
  // messages into O(n^2) work and hanging the tab for the whole burst.
  if (!prev) { if (isAvatar) _avatarCount++; else _objCount++; }
  if (isAvatar) avatarLids.add(msg.localId); else avatarLids.delete(msg.localId);
  // Parenting is known only now (objectState just got this update), and the
  // asset may already be cached: decide whether it should be skinned.
  if (!isAvatar && mesh.userData._meshId) refreshRiggedMesh(mesh);
  registerPickRoot(msg.localId, mesh);
  pickDirty = true;
  updateHudStats();
  updateSpatialHash(msg.localId);
  if (DEBUG_LOG) console.log('[obj] upsert', msg.localId, msg);
}

// Terse UDP updates arrive as transform-only browser messages. Applying them
// directly avoids material, geometry, texture, and hierarchy work on every
// moving avatar/physical-object tick.
function applyObjectTransform(msg) {
  const mesh = objectMeshes.get(msg.localId);
  const st = objectState.get(msg.localId);
  if (!mesh || !st || !msg.pos) return;
  if (st.isAvatar) {
    // Same seat resolution and facing fix as a full update; terse updates
    // keep the avatar's ParentID, so a seated avatar's are seat-relative too.
    const seat = st.parentId ? objectMeshes.get(st.parentId) : null;
    placeAvatarOrPrim(mesh, true, msg.pos, msg.rot, seat);
    if (msg.rot) st.rot = msg.rot;
  } else {
    mesh.position.copy(simToThree(msg.pos));
    if (msg.rot) mesh.quaternion.set(msg.rot[0], msg.rot[2], -msg.rot[1], msg.rot[3]);
  }
  if (mesh.userData._flexible) {   // the sim's transform is the new rest pose to sway around
    mesh.userData._flexBase = mesh.quaternion.clone();
    mesh.userData._flexBasePos = mesh.position.clone();
  }
  st.pos = msg.pos;
  st.moveCount = (st.moveCount || 0) + 1;   // see craftMovers()
  // It moves, so from now on it (and its linked children) draw as normal
  // meshes; moveCount keeps them out of the batches (staticBatchEligible).
  if (!st.isAvatar) staticBatcher.releaseTree(mesh, (o) => o.userData && o.userData._localId);
  updateInstancedPlacement(msg.localId, mesh, msg.pos);
  updateSpatialHash(msg.localId);
  pickDirty = true;
}

function applyAvatarTextures(msg) {
  avatarTexByFullId.set(msg.avatarId, msg);
  // rebuildSelfAvatar looks the cache up under the literal key 'self' (it has
  // no other way to know its own agent UUID client-side), so mirror it there too.
  if (msg.isSelf) avatarTexByFullId.set('self', msg);
  const mesh = msg.isSelf ? selfAvatarMesh : avatarMeshByFullId.get(msg.avatarId);
  // Their mesh head/body BoM faces wait on this bake (bomWearerOf).
  if (!msg.isSelf) refreshBomMaterials();
  if (!mesh) return;
  // A pooled guest has no outfit on the grid, so its server bake is bare skin.
  // Applying it replaced the clothing this client bakes locally, which is why
  // guests showed up half-undressed. Someone with a real outfit still gets
  // their own bake -- this only skips the default-guest case.
  if (isDefaultGuestAvatar(msg)) {
    dbg('[craftstorm] skipping bare-skin guest bake, keeping local clothing');
    if (msg.isSelf) refreshBomMaterials();
    return;
  }
  if (!(msg.isSelf && webClothesEl?.checked)) applyBakedTextures(mesh, msg);
  if (msg.isSelf) refreshBomMaterials();
}

// Uses the same rule as the name tag: an identity still on the pooled guest
// name has not chosen an appearance either.
function isDefaultGuestAvatar(msg) {
  if (msg.isSelf) return isDefaultGuestName(displayNames.get(msg.avatarId) || selfChatName);
  const known = displayNames.get(msg.avatarId);
  if (known) return isDefaultGuestName(known);
  for (const st of objectState.values()) {
    if (st.isAvatar && st.fullId === msg.avatarId) {
      return isDefaultGuestName(`${st.firstName || ''} ${st.lastName || ''}`.trim());
    }
  }
  return false;
}

function killObject(localId) {
  mediaLayer.remove(localId);
  const killedFullId = objectState.get(localId)?.fullId;
  if (killedFullId) { worldAudio.removeObject(killedFullId); lidByFullId.delete(killedFullId); }
  releaseInstance(localId);
  staticBatcher.release(localId);
  spinSet.delete(localId);
  texAnimSet.delete(localId);
  flexSet.delete(localId);
  avatarLids.delete(localId);
  for (const [key, t] of animTargets) {
    if (t.lid === localId) animTargets.delete(key);
  }
  const mesh = objectMeshes.get(localId);
  if (mesh) {
    // Owned texture-animation materials/textures are not in the shared
    // caches; free them explicitly (disposePrimMaterial skips shared only,
    // and never frees texture clones).
    try {
      const recs = mesh.userData ? mesh.userData._animFaces : null;
      if (recs) {
        for (const k of Object.keys(recs)) disposeTexAnimRec(recs[k]);
        delete mesh.userData._animFaces;
      }
    } catch {}
    // An animesh rig root hangs under the linkset root (see homeAnimRig),
    // not under this mesh: without an explicit detach it would linger as an
    // invisible leftover under the surviving linkset. (Bones carry no
    // geometry/material of their own, so there is nothing else to free here;
    // the skinned body stays parented under this mesh and is disposed by the
    // traverse below, including its skeleton.)
    const animRig = mesh.userData._animRig;
    if (animRig && animRig.root && animRig.root.parent) animRig.root.parent.remove(animRig.root);
    if (mesh.parent) mesh.parent.remove(mesh);
    // avatar body-part geometries are shared across instances -- never free them here
    mesh.traverse((n) => {
      if (n.userData && n.userData._light) primLightMeshes.delete(n);
      if (n.geometry && !n.geometry.userData.shared) n.geometry.dispose();
      if (n.material) disposePrimMaterial(n.material);
      if (n.isSkinnedMesh && n.skeleton) n.skeleton.dispose();
    });
    objectMeshes.delete(localId);
  }
  if (selectedLocalId === localId) {
    selectedLocalId = null;
    selectedFullId = null;
    clearClickableSilhouette();
  } else if (_currentSilhouettedMesh && _currentSilhouettedMesh.userData?._localId === localId) {
    clearClickableSilhouette();
  }
  const st = objectState.get(localId);
  if (st?.fullId) avatarMeshByFullId.delete(st.fullId);
  // The pivots themselves already left the scene with the rest of this
  // avatar's mesh tree (removed above); this just stops attachPivots from
  // holding onto them forever.
  if (st?.isAvatar) {
    for (const key of attachPivots.keys()) if (key.startsWith(`${localId}:`)) attachPivots.delete(key);
  }
  const ns = avatarNameSprites.get(localId);
  if (ns) { scene.remove(ns.sprite); ns.sprite.material.map.dispose(); ns.sprite.material.dispose(); avatarNameSprites.delete(localId); }
  if (st?.attachPoint && isAvatarLocalId(st.parentId)) console.log('[hair] kill worn #' + localId, 'point', st.attachPoint, 'avatar', st.parentId, 'flying', flying, 't', Math.round(performance.now()));
  objectState.delete(localId);
  if (st?.attachPoint && isAvatarLocalId(st.parentId)) restoreHairIfNoHeadWear(st.parentId);
  pendingChildren.delete(localId);
  for (const kids of pendingChildren.values()) kids.delete(localId);
  const ps = particleSystems.get(localId);
  if (ps) { ps.dispose(); particleSystems.delete(localId); }
  // Mirrors the incremental counting in upsertObject -- see the comment
  // there. `st` (read above, before the delete two lines up) is this
  // object's own last-known category.
  if (st) { if (st.isAvatar) _avatarCount--; else _objCount--; }
  unregisterPickRoot(localId);
  pickDirty = true;
  removeFromSpatialHash(localId);
  updateHudStats();
}

// --------------------------------------------------------------------
// Particles — per-particle points driven by the decoded PSBlock.
// Ported from the viewer's own emission/interpolation model
// (indra/newview/llviewerpartsource.cpp, llviewerpartsim.cpp:276-413):
// pattern-aware spawn (DROP/EXPLODE/ANGLE/ANGLE_CONE/ANGLE_CONE_EMPTY with
// inner/outer cone angles), per-age color/scale/alpha/glow interpolation,
// and a two-radius sprite: textured core + outer glow halo (the viewer's
// emissive second pass + bloom, llviewerpartsim.cpp:396,
// lldrawpoolalpha.cpp:823-849, pipeline.cpp:7979-8076).
// --------------------------------------------------------------------
let particleFallbackTexture = null;

// Emission pattern bits (indra/llmessage/llpartdata.h:212-217).
const PART_PATTERN_DROP = 0x01;
const PART_PATTERN_EXPLODE = 0x02;
const PART_PATTERN_ANGLE = 0x04;
const PART_PATTERN_CONE = 0x08;
const PART_PATTERN_CONE_EMPTY = 0x10;
// Per-particle interp/emissive bits (llpartdata.h:107-115).
const PART_INTERP_COLOR = 0x01;
const PART_INTERP_SCALE = 0x02;
const PART_EMISSIVE = 0x100;

// gl_PointSize is in device pixels: worldSize * uPixelScale / viewDepth,
// with uPixelScale = drawingBufferHeight / (2*tan(fov/2)).
function particlePixelScale() {
  const h = renderer.domElement.height || window.innerHeight;
  return h / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
}

// Second Life's implicit particle texture is a soft circular sprite. Three's
// untextured PointsMaterial is a hard square, so generate the equivalent
// radial alpha map once for scripts that omit PSYS_SRC_TEXTURE.
function getParticleFallbackTexture() {
  if (particleFallbackTexture) return particleFallbackTexture;
  const edge = 64, data = new Uint8Array(edge * edge * 4);
  for (let y = 0; y < edge; y++) {
    for (let x = 0; x < edge; x++) {
      const dx = (x + 0.5) / edge * 2 - 1;
      const dy = (y + 0.5) / edge * 2 - 1;
      const radius = Math.sqrt(dx * dx + dy * dy);
      // Bright centre, then a broad halo that disappears smoothly at its rim.
      const halo = Math.max(0, Math.min(1, (1 - radius) / 0.72));
      const alpha = Math.round(255 * halo * halo);
      const i = (y * edge + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 255;
      data[i + 3] = alpha;
    }
  }
  particleFallbackTexture = new THREE.DataTexture(data, edge, edge, THREE.RGBAFormat);
  particleFallbackTexture.needsUpdate = true;
  particleFallbackTexture.magFilter = THREE.LinearFilter;
  particleFallbackTexture.minFilter = THREE.LinearFilter;
  return particleFallbackTexture;
}

// Emission direction in SIM frame (z-up, matching llviewerpartsource.cpp:
// base (0,0,1), tilt around X by the cone angle, optional spin around Z).
// Returns [x,y,z] unit-ish vector, or [0,0,0] for DROP/unknown.
function particleEmissionDir(pattern, innerAngle, outerAngle) {
  if (pattern & PART_PATTERN_EXPLODE) {
    // Rejection-sampled unit vector (llviewerpartsource.cpp:356-366).
    for (let tries = 0; tries < 8; tries++) {
      const x = Math.random() * 2 - 1, y = Math.random() * 2 - 1, z = Math.random() * 2 - 1;
      const mvs = x * x + y * y + z * z;
      if (mvs <= 1 && mvs >= 0.01) {
        const inv = 1 / Math.sqrt(mvs);
        return [x * inv, y * inv, z * inv];
      }
    }
    return [0, 0, 1];
  }
  if (pattern & (PART_PATTERN_ANGLE | PART_PATTERN_CONE | PART_PATTERN_CONE_EMPTY)) {
    let angle;
    if (pattern & PART_PATTERN_CONE_EMPTY) {
      // Hollow cone surface: emit at the outer angle only. The viewer never
      // implemented EMPTY separately (it falls through to DROP), but LSL
      // documents it as outer-surface-only, which is the "2nd radius" ring.
      angle = outerAngle || 0;
    } else {
      angle = (innerAngle || 0) + Math.random() * Math.max(0, (outerAngle || 0) - (innerAngle || 0));
      if (!(pattern & PART_PATTERN_CONE) && Math.random() < 0.5) angle = -angle;
    }
    const s = Math.sin(angle), c = Math.cos(angle);
    if (pattern & (PART_PATTERN_CONE | PART_PATTERN_CONE_EMPTY)) {
      const phi = Math.random() * Math.PI * 2;
      return [s * Math.sin(phi), -s * Math.cos(phi), c];
    }
    return [0, -s, c];
  }
  return [0, 0, 0]; // DROP and unknown patterns: no velocity
}

// Sim-frame (x,y,z z-up) to this parent's three-local frame. Meshes are
// placed via simToThree, so local +Y is sim +Z: [x, z, -y].
function simDirToLocal(d) { return [d[0], d[2], -d[1]]; }

class SimpleParticles {
  constructor(parent, params) {
    this.parent = parent;
    this.params = params || {};
    this.textureId = params.textureId;
    this.pattern = params.pattern || PART_PATTERN_EXPLODE;
    this.innerAngle = params.innerAngle || 0;
    this.outerAngle = params.outerAngle || 0;
    this.burstRadius = params.burstRadius || 0;
    this.speedMin = params.burstSpeedMin ?? params.burstSpeedMax ?? 1.0;
    this.speedMax = params.burstSpeedMax ?? params.burstSpeedMin ?? 1.0;
    if (this.speedMax < this.speedMin) [this.speedMin, this.speedMax] = [this.speedMax, this.speedMin];
    // Per-particle lifetime: PartData maxAge (bridge partMaxAge), falling
    // back to the system maxAge. Viewer clamps to 30s (setMaxAge).
    this.life = Math.max(0.1, Math.min(30, params.partMaxAge || params.maxAge || 2));
    this.partFlags = params.partFlags || 0;
    this.startColor = params.startColor || [1, 1, 1, 1];
    this.endColor = params.endColor || this.startColor;
    while (this.startColor.length < 4) this.startColor.push(1);
    while (this.endColor.length < 4) this.endColor.push(1);
    this.startScale = params.startScale || [0.15, 0.15];
    this.endScale = params.endScale || this.startScale;
    this.startGlow = params.startGlow || 0;
    this.endGlow = params.endGlow || 0;
    // Pool size from the emission rate (burstCount per burstRate seconds over
    // one lifetime), capped: login bursts must not allocate unbounded pools.
    const rate = Math.max(0.02, params.burstRate || 0.07);
    const perBurst = Math.max(1, params.burstPartCount || 1);
    const count = params.maxParticles
      ? Math.min(params.maxParticles, 120)
      : Math.max(4, Math.min(120, Math.ceil(perBurst * this.life / rate)));
    this.count = count;
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 4);
    const size = new Float32Array(count);
    const glow = new Float32Array(count);
    this.geo = geo;
    this.vel = new Float32Array(count * 3);
    this.age = new Float32Array(count);
    this.pos = pos;
    this.colAttr = col;
    this.sizeAttr = size;
    this.glowAttr = glow;
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aColor', new THREE.BufferAttribute(col, 4));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    geo.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1));
    const tex = params.textureId ? loadTexture(params.textureId) : getParticleFallbackTexture();
    // Additive exactly when the viewer would add light: glow present,
    // emissive bit, or an explicit BF_ONE source blend. Default
    // (SOURCE_ALPHA, ONE_MINUS_SOURCE_ALPHA) stays normal alpha blending.
    const glowMax = Math.max(this.startGlow, this.endGlow);
    const useAdditive = glowMax > 0.01 || (this.partFlags & PART_EMISSIVE) || params.blendSrc === 0;
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        map: { value: tex || getParticleFallbackTexture() },
        uPixelScale: { value: particlePixelScale() },
      },
      vertexShader: `
        attribute vec4 aColor;
        attribute float aSize;
        attribute float aGlow;
        varying vec4 vColor;
        varying float vGlow;
        uniform float uPixelScale;
        void main() {
          vColor = aColor;
          vGlow = aGlow;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float ps = aSize * uPixelScale / max(0.1, -mv.z);
          gl_PointSize = clamp(ps, 1.0, 256.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform sampler2D map;
        varying vec4 vColor;
        varying float vGlow;
        void main() {
          // Match PointsMaterial's orientation (it samples
          // (x, 1-y) off gl_PointCoord).
          vec4 tex = texture2D(map, vec2(gl_PointCoord.x, 1.0 - gl_PointCoord.y));
          vec2 pc = gl_PointCoord * 2.0 - 1.0;
          float r = length(pc);
          // Core radius: the texture's own alpha, faded per-particle.
          float coreA = tex.a * vColor.a;
          vec3 coreRGB = tex.rgb * vColor.rgb;
          // 2nd radius: outer glow halo past the core, driven by the
          // interpolated start/end glow (viewer's emissive second pass).
          float halo = pow(clamp(1.0 - r, 0.0, 1.0), 2.0) * vGlow;
          vec3 col = coreRGB * coreA + vColor.rgb * halo;
          float a = clamp(coreA + halo, 0.0, 1.0);
          if (a < 0.003) discard;
          gl_FragColor = vec4(col, a);
        }`,
      transparent: true,
      depthWrite: false,
      blending: useAdditive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    this.mat = mat;
    this.partTex = tex || null;
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    // Sim-frame accel (z-up) from the wire; converted per-frame below.
    const a = params.accel || [0, 0, 0.35];
    this.accelSim = Array.isArray(a) && a.length === 3 ? a : [0, 0, 0.35];
    for (let i = 0; i < count; i++) {
      this.spawn(i, true);
      this.writeAttrs(i);
    }
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aColor.needsUpdate = true;
    geo.attributes.aSize.needsUpdate = true;
    geo.attributes.aGlow.needsUpdate = true;
    parent.add(this.points);
  }
  spawnSpeed() {
    return this.speedMin + Math.random() * Math.max(0, this.speedMax - this.speedMin);
  }
  spawn(i, initial) {
    const pos = this.pos, vel = this.vel;
    const dirSim = particleEmissionDir(this.pattern, this.innerAngle, this.outerAngle);
    const dir = simDirToLocal(dirSim);
    const speed = this.spawnSpeed();
    const br = this.burstRadius;
    pos[i * 3] = dir[0] * br;
    pos[i * 3 + 1] = dir[1] * br;
    pos[i * 3 + 2] = dir[2] * br;
    vel[i * 3] = dir[0] * speed;
    vel[i * 3 + 1] = dir[1] * speed;
    vel[i * 3 + 2] = dir[2] * speed;
    // Stagger initial ages so a new system does not pulse in lockstep.
    this.age[i] = initial ? Math.random() * this.life : 0;
  }
  writeAttrs(i) {
    const frac = Math.max(0, Math.min(1, this.age[i] / this.life));
    const lerp = (s, e) => s + (e - s) * frac;
    const sc = this.startColor, ec = this.endColor;
    const interpC = (this.partFlags & PART_INTERP_COLOR) !== 0;
    this.colAttr[i * 4] = interpC ? lerp(sc[0], ec[0]) : sc[0];
    this.colAttr[i * 4 + 1] = interpC ? lerp(sc[1], ec[1]) : sc[1];
    this.colAttr[i * 4 + 2] = interpC ? lerp(sc[2], ec[2]) : sc[2];
    this.colAttr[i * 4 + 3] = interpC ? lerp(sc[3], ec[3]) : sc[3];
    const ss = this.startScale, es = this.endScale;
    const interpS = (this.partFlags & PART_INTERP_SCALE) !== 0;
    this.sizeAttr[i] = Math.max(0.02, interpS ? lerp(ss[0], es[0]) : ss[0]);
    // Glow always interpolates (llviewerpartsim.cpp:396, unconditional).
    this.glowAttr[i] = lerp(this.startGlow, this.endGlow);
  }
  update(dt) {
    // Until the sprite texture has really arrived (or if it never does) loadTexture hands
    // out a 1x1 white placeholder, which draws as opaque white squares. Show the soft
    // round fallback sprite meanwhile.
    const pt = this.partTex;
    this.mat.uniforms.map.value = (pt && pt.userData && pt.userData.ready && !pt.userData.failed) ? pt : getParticleFallbackTexture();
    if (this.mat.uniforms.uPixelScale) this.mat.uniforms.uPixelScale.value = particlePixelScale();
    // Wire accel is sim-frame z-up; convert once per frame.
    const acc = simDirToLocal(this.accelSim);
    const pos = this.pos, vel = this.vel, age = this.age;
    for (let i = 0; i < this.count; i++) {
      age[i] += dt;
      if (age[i] >= this.life) {
        this.spawn(i, false);
      } else {
        vel[i * 3] += acc[0] * dt;
        vel[i * 3 + 1] += acc[1] * dt;
        vel[i * 3 + 2] += acc[2] * dt;
        pos[i * 3] += vel[i * 3] * dt;
        pos[i * 3 + 1] += vel[i * 3 + 1] * dt;
        pos[i * 3 + 2] += vel[i * 3 + 2] * dt;
      }
      this.writeAttrs(i);
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.aColor.needsUpdate = true;
    this.geo.attributes.aSize.needsUpdate = true;
    this.geo.attributes.aGlow.needsUpdate = true;
  }
  dispose() {
    if (this.points.parent) this.points.parent.remove(this.points);
    this.geo.dispose();
    this.mat.dispose();
  }
}

function ensureParticleSystem(localId, parentMesh, params) {
  let ps = particleSystems.get(localId);
  if (ps) {
    // Late-arriving texture: swap the shader's map if the system started
    // on the fallback (or a different id).
    const tid = params.textureId || params.partImageId || null;
    if (tid && tid !== ps.textureId) {
      const tex = loadTexture(tid);
      if (tex) {
        ps.mat.uniforms.map.value = tex;
        ps.textureId = tid;
      }
    }
    return ps;
  }
  // params from bridge: already decoded to friendly JSON
  const p = {
    textureId: params.textureId || params.partImageId,
    maxAge: params.maxAge || params.partMaxAge || 2,
    partMaxAge: params.partMaxAge || params.maxAge || 2,
    pattern: params.pattern,
    innerAngle: params.innerAngle || 0,
    outerAngle: params.outerAngle || 0,
    burstRate: params.burstRate || 0.07,
    burstPartCount: params.burstPartCount || 1,
    burstSpeedMin: params.burstSpeedMin ?? params.burstSpeedMax ?? 1.4,
    burstSpeedMax: params.burstSpeedMax || 1.4,
    burstRadius: params.burstRadius || 0,
    startScale: params.startScale || [0.15, 0.15],
    endScale: params.endScale || params.startScale || [0.15, 0.15],
    accel: params.accel || [0, 0, 0.35],
    startColor: params.startColor || [1, 0.6, 0.2, 1],
    endColor: params.endColor || params.startColor || [1, 0.6, 0.2, 1],
    partFlags: params.partFlags || 0,
    startGlow: params.startGlow || 0,
    endGlow: params.endGlow || 0,
    blendSrc: params.blendSrc,
    blendDst: params.blendDst,
  };
  ps = new SimpleParticles(parentMesh, p);
  particleSystems.set(localId, ps);
  return ps;
}

// legacy: if bridge sends generic particle flag without details, make a simple fountain
function ensureGenericParticles(localId, parentMesh) {
  if (particleSystems.has(localId)) return;
  particleSystems.set(localId, new SimpleParticles(parentMesh, { maxAge: 2, partMaxAge: 2, pattern: PART_PATTERN_EXPLODE, burstSpeedMax: 1.5, startScale: [0.2, 0.2], startColor: [0.9, 0.7, 0.3, 1] }));
}

// --------------------------------------------------------------------
// WebSocket bridge connection
// --------------------------------------------------------------------
let loggedIn = false;
// A proxy or sleeping network can occasionally close an otherwise healthy
// WebSocket.  The UDP session is then logged out by the bridge, so reconnect
// using the normal login path and ask the grid for the avatar's last location
// instead of dropping them back at the custom spawn coordinates.
let lastLoginRequest = null;
let reconnectTimer = null;
// Set by /t: the next (re)login starts in this region instead of Last Location.
let pendingRegionHop = null;
let reconnectAttempts = 0;
let loginInProgress = false;
const MAX_RECONNECT_ATTEMPTS = 3;

function setLoginInProgress(inProgress) {
  loginInProgress = inProgress;
  if (typeof loginSubmitButton === 'undefined' || !loginSubmitButton) return;
  loginSubmitButton.disabled = inProgress;
  loginSubmitButton.textContent = inProgress ? 'Logging in…' : 'Log In';
}

function clearSessionObjects() {
  const ids = new Set([...objectMeshes.keys(), ...objectState.keys()]);
  for (const id of ids) {
    try { killObject(id); } catch (err) { console.warn('[craftstorm] clear object failed', id, err); }
  }
  objectState.clear();
  // Children still waiting for a parent from the old session would otherwise
  // attach to whatever reuses that local id later.
  pendingChildren.clear();
}

function scheduleBridgeReconnect() {
  if (!lastLoginRequest || reconnectTimer) return;
  if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    setLoginInProgress(false);
    setLoginStatus('Connection lost. Please try logging in again.');
    return;
  }
  const attempt = ++reconnectAttempts;
  const delayMs = attempt * 1000;
  setLoginInProgress(true);
  console.warn(`[craftstorm] bridge connection lost; reconnecting at Last Location (attempt ${attempt})`);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      // A new login is a new session: every object (attachments included)
      // comes back under new local ids. Anything left from the old session
      // would stay on screen as a duplicate -- e.g. the old pants and shoes,
      // no longer bound to the avatar, next to the freshly worn ones.
      clearSessionObjects();
      await connectBridge();
      const hop = pendingRegionHop;
      pendingRegionHop = null;
      if (hop) lastLoginRequest = { ...lastLoginRequest, ...hop };
      send(hop ? lastLoginRequest : { ...lastLoginRequest, startType: 'last' });
      sendDrawDistance();
    } catch (err) {
      console.warn('[craftstorm] bridge reconnect failed', err);
      scheduleBridgeReconnect();
    }
  }, delayMs);
}

const bridge = new BridgeClient({
  onClose: (ev) => {
    console.log('[craftstorm] websocket closed', ev.code, ev.reason);
    const wasLoggedIn = loggedIn;
    loggedIn = false;
    touchControls?.setActive(false);
    // Media cannot survive the signaling path going away; drop the call
    // silently (reconnect re-provisions on demand, same as Firestorm).
    if (voiceClient && voiceClient.state !== 'off') voiceClient.stop();
    voiceAutoTried = false;   // the next login auto-joins again
    currentParcelLocalId = 0;
    if (voiceAutoWaitTimer) { clearTimeout(voiceAutoWaitTimer); voiceAutoWaitTimer = null; }
    refreshVoiceUI();
    if (!wasLoggedIn && !reconnectTimer) setLoginInProgress(false);
    if (wasLoggedIn) scheduleBridgeReconnect();
  },
});

function connectBridge() {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = location.host || 'localhost:8088';
  const url = `${scheme}//${host}/`;
  dbg('[craftstorm] connecting to bridge at', url);
  return bridge.connect(url).then(() => dbg('[craftstorm] websocket connected'));
}

// llDialog / llTextBox / llRequestPermissions / llLoadURL / alerts (ui/script_dialogs.js)
let _scriptDialogs = null;
function scriptDialogs() {
  return _scriptDialogs || (_scriptDialogs = createScriptDialogs({ send, notify: (t) => { try { addChatLine('System', t); } catch {} } }));
}

function send(obj) {
  bridge.send(obj);
}

// Incoming bridge traffic is queued and drained with a per-frame time budget:
// a 60-object release burst used to run 60 full upserts (geometry + materials
// + spatial hash each) inside one ws event -- a single 100ms+ main-thread
// block, i.e. a red frame. Bursts now spread over frames; the HUD shows the
// backlog (Q) instead of the tab freezing.
const msgQueue = bridge.queue;
// Per-frame CPU ledger for a 50ms frame (leaves room for render on top):
//   messages  6ms + deferred 4ms + cull 12ms + pick 8ms = ~30ms CPU,
//   ~20ms headroom for renderer.render + GPU uploads.
// Was 8ms/500 msgs: a 500-upsert burst in one frame allocated hundreds of
// geometries/materials at once and the resulting major GC pause was itself a
// 500ms+ hitch. 120/frame spreads bursts over more frames (Q drains a little
// slower, input never freezes).
const MSG_BUDGET_MS = 6, MSG_MAX_PER_FRAME = 120;
function drainMsgQueue() {
  bridge.drain((msg) => {
    try {
      handleBridgeMessage(msg);
    } catch (err) {
      console.error('[craftstorm] bridge message failed:', err);
    }
  }, { budgetMs: MSG_BUDGET_MS, maxMessages: MSG_MAX_PER_FRAME });
}

// Deferred frame work -- the "yield" trick for callbacks that run OUTSIDE
// drainMsgQueue's per-frame budget: fetch onloads, /mesh/ settles and terrain
// neighbor refreshes. One shared asset dressing hundreds of instances (or one
// patch touching 8 neighbors) used to run fully inside a single microtask /
// message, i.e. one long main-thread block with input queued behind it.
// Heavy fan-outs dress the first few items inline and push the rest here;
// animate() drains with a small time budget, so the window keeps answering
// input, chat and camera mid-burst. Backlog shows in the HUD as D:n.
const deferredFrameWork = [];
let deferredFrameHead = 0;
function deferFrameWork(fn) { deferredFrameWork.push(fn); }
const DEFERRED_BUDGET_MS = 4, DEFERRED_MAX_PER_FRAME = 32;
function drainDeferredWork() {
  let n = 0;
  const t0 = performance.now();
  while (deferredFrameHead < deferredFrameWork.length && n < DEFERRED_MAX_PER_FRAME && performance.now() - t0 < DEFERRED_BUDGET_MS) {
    const fn = deferredFrameWork[deferredFrameHead++];
    n++;
    try { fn(); } catch (err) { console.error('[craftstorm] deferred work failed:', err); }
  }
  // Compact without reindexing on every item: Array#shift() is O(n) per call,
  // which turns a large deferred backlog into quadratic main-thread work and
  // its own >100ms hitch. A head cursor keeps dequeue O(1); slice only once
  // the consumed prefix is large enough to matter.
  if (deferredFrameHead > 0 && (deferredFrameHead >= 128 || deferredFrameHead >= deferredFrameWork.length)) {
    if (deferredFrameHead >= deferredFrameWork.length) {
      deferredFrameWork.length = 0;
    } else {
      deferredFrameWork.splice(0, deferredFrameHead);
    }
    deferredFrameHead = 0;
  }
}

// 50ms rule: NO synchronous task may hold the main thread past 50ms.
// Input, chat and camera only run BETWEEN our tasks, so any task that tries
// to go longer must stop and yield immediately, resuming the remainder on a
// later frame. Checkpoints below use this; violations show up first in the
// HUD cpu line (cull/diag), which is where to look when the light goes red.
// (Was 200ms: a 200ms block is 12 dropped frames where clicks/keys/chat do
// nothing -- that reads as "the tab froze while loading". 50ms keeps input
// latency under ~3 frames even on 11k-object regions.)
const UI_YIELD_MS = 50;
// Sub-budget for the cull pass specifically: it runs ahead of render in the
// same frame, so letting it use the full 50ms leaves nothing for the draw.
// 3ms/frame: a whole pass in one go was a ~6ms hitch four times a second on
// a 4k-object scene (weak laptop, perf probe); sliced, it costs the same in
// total but spreads over 2-3 frames. An 11k sweep still lands well inside
// one CULL_INTERVAL via the cursor.
const CULL_BUDGET_MS = 3;
// Sub-budget for hover picking: intersectObjectsAccelerated over thousands of
// roots can itself take 100s of ms on dense regions. Abort back to the old
// selection when the budget trips; the next throttled pass retries.
const PICK_BUDGET_MS = 8;

let customStartPos = null;

// --------------------------------------------------------------------
// Skeletal animation playback (avatars + animesh).
//
// The sim streams the FULL playing set per target (AvatarAnimation /
// ObjectAnimation, anim UUID + sequence id); .anim clips arrive separately
// over /anim/ and are decoded bridge-side. Per joint, contributors blend with
// the viewer's takeover chain (highest priority first; at full weights the
// strongest wins, weaker ones showing across ease transitions), seeded from
// the live pose so starts never snap. When no clip data is playable the
// existing procedural posing below runs unchanged, so this is strictly
// additive.
// --------------------------------------------------------------------
const animTargets = new Map(); // fullId -> {kind, fullId, lid, tracks, union}
const animClipCache = new Map();
const pendingAnimClips = new Map();
const failedAnimClips = new Map(); // animId -> last failure timestamp

function loadAnimClip(id) {
  const hit = animClipCache.get(id);
  if (hit) return Promise.resolve(hit);
  const pending = pendingAnimClips.get(id);
  if (pending) return pending;
  const p = fetch(`/anim/${id}`).then((resp) => {
    if (!resp.ok) throw new Error(String(resp.status));
    return resp.json();
  }).then((clip) => {
    if (!clip || !clip.joints || !Object.keys(clip.joints).length) throw new Error('empty clip');
    animClipCache.set(id, clip);
    pendingAnimClips.delete(id);
    failedAnimClips.delete(id);
    return clip;
  }).catch((err) => {
    pendingAnimClips.delete(id);
    failedAnimClips.set(id, Date.now());
    throw err;
  });
  pendingAnimClips.set(id, p);
  return p;
}

function refreshTargetUnion(target) {
  target.union = targetJoints(target);
}

function updateAnimTarget(fullId, lid, kind, anims) {
  if (!fullId) return;
  let target = animTargets.get(fullId);
  if (!target) {
    target = { kind, fullId, lid: null, tracks: new Map(), union: new Set() };
    animTargets.set(fullId, target);
  }
  target.kind = kind;
  if (lid !== undefined && lid !== null) target.lid = lid;
  const nowMs = performance.now();
  const need = reconcileTracks(target, anims, nowMs, failedAnimClips);
  for (const id of need) {
    loadAnimClip(id).then((clip) => {
      const tr = target.tracks.get(id);
      if (!tr) return;
      tr.clip = clip;
      tr.t0 = performance.now();
      refreshTargetUnion(target);
    }).catch(() => {});
  }
  refreshTargetUnion(target);
  if (!target.tracks.size) {
    // Nobody playing: settle mounted rigs back to bind pose instead of
    // freezing wherever the last clip left off. Rigs usually live on child
    // parts, not the scripted root (see resolveAnimeshParts, hoisted).
    const rigged = [];
    if (target.lid != null) {
      const root = objectMeshes.get(target.lid);
      if (root) rigged.push(root);
      for (const part of resolveAnimeshParts(target)) {
        if (part && !rigged.includes(part)) rigged.push(part);
      }
    }
    for (const mesh of rigged) if (mesh && mesh.userData._animRig) resetAnimRig(mesh.userData._animRig);
    animTargets.delete(fullId);
  }
}

function findAnimTargetForLid(lid, fullId) {
  for (const t of animTargets.values()) {
    if (t.lid === lid && (!fullId || t.fullId === fullId)) return t;
  }
  return null;
}

// Blend one target's contributors onto a bone map. Returns true when any
// joint moved. `positions` gates which joints may drive translation:
// 'pelvis' (avatars: limb rests here come from skeleton.json, not the
// asset's bind pose, so absolute limb positions would snap) or 'all'
// (animesh: rest is bind-derived, so absolute keys land exactly).
// Per-contributor lastW is written back for ease-out residuals.
const _blendQ = new THREE.Quaternion();
const _blendP = new THREE.Vector3();

// Diagnostic: craftAnimSkip('face'|'hand'|'bento'|'') leaves those joint
// groups at rest instead of animating them (bento = face + fingers).
let animSkipRe = null;
window.craftAnimSkip = (what = 'bento') => {
  const re = { face: /^mFace/, hand: /^mHand/, bento: /^m(Face|Hand)/ }[what] || null;
  animSkipRe = re;
  if (re) for (const av of [selfAvatarMesh, ...avatarMeshByFullId.values()]) {
    if (!av) continue;
    for (const [name, b] of av.userData.bones || []) if (re.test(name)) b.quaternion.identity();
  }
  return re ? `animations off for ${what} joints` : 'all joints animate';
};

function applyTargetToBones(target, bones, nowMs, positions) {
  let played = false;
  for (const joint of target.union || []) {
    if (animSkipRe && animSkipRe.test(joint)) continue;
    const contributors = jointContributors(target, joint, nowMs);
    if (!contributors.length) continue;
    const bone = bones.get(joint);
    if (!bone) continue; // face/tail/wing joints this body lacks
    const rotS = [], posS = [];
    for (const c of contributors) {
      c.track.samples = c.track.samples || {};
      const s = sampleJoint(c.track.clip, joint, c.t, c.track.samples[joint]);
      if (s.q) rotS.push({ q: s.q, w: c.weight });
      if (s.p && (positions === 'all' || joint === 'mPelvis')) posS.push({ p: s.p, w: c.weight });
      c.track.lastW = c.weight;
    }
    if (rotS.length && blendRotations(rotS, bone.quaternion, _blendQ)) {
      bone.quaternion.copy(_blendQ);
      played = true;
    }
    if (posS.length && blendPositions(posS, bone.position, _blendP)) {
      bone.position.copy(_blendP);
      played = true;
    }
  }
  return played;
}

// Overlay blended joint motion onto procedurally posed avatar bones. Bones
// without contributors keep whatever poseAvatar wrote this frame.
function applyAvatarAnims(mesh, lid, nowMs) {
  const bones = mesh.userData.bones;
  if (!bones) return;
  const st = objectState.get(lid);
  const target = findAnimTargetForLid(lid, st && st.fullId);
  if (!target || !target.tracks.size) return;
  applyTargetToBones(target, bones, nowMs, 'pelvis');
}

// Native SL ignores a rigged part's own link offset/rotation/scale: placement
// comes from the linkset root's transform times the bind pose
// (LLDrawPoolAvatar::renderRigged / LLSkinningUtil -- the same rule the worn
// path already relies on for the attachment offset). Parenting an animesh
// rig under the part's own mesh therefore applies the link offset on top of
// the skinning -- a multi-part animesh (horse: body root + five mesh children
// with ~30cm link offsets) renders scattered by exactly those offsets,
// rigidly, at rest and mid-animation. So the rig root hangs under the linkset
// ROOT with an identity local transform, never under the part's mesh.
// Only the bones' ancestry matters: the SkinnedMesh uses the default
// 'attached' bind, which cancels its own world transform live (see
// buildRiggedSkinnedMesh), so it stays where it is.
// Walk parentId to the topmost streamed ancestor; fall back to the part
// itself for single-prim animesh or a not-yet-streamed root.
function animeshRigMount(mesh) {
  let id = mesh ? mesh.userData._localId : null;
  let mount = mesh;
  for (let depth = 0; depth < 8 && id != null; depth++) {
    const st = objectState.get(id);
    if (st && st.isAvatar) break;
    const pid = st ? st.parentId : 0;
    if (!pid) break;
    const pm = objectMeshes.get(pid);
    if (!pm) break;
    // An animesh linkset worn as an attachment homes under its own root
    // (whose world already includes the attachment point), never under the
    // avatar itself -- the avatar root is not the bind-pose frame.
    const pst = objectState.get(pid);
    if (pst && pst.isAvatar) break;
    mount = pm;
    id = pid;
  }
  return mount || mesh;
}

// Root rotation of a free-standing animesh rig. Indra's control avatar does
// NOT follow the root prim's rotation alone: LLControlAvatar::
// matchVolumeTransform (MAINT-8671) composes the ROOT part's bind_shape_matrix
// rotation -- rows unscaled, inverted -- in front of it (bind_rot * obj_rot).
// Mounting the rig with an identity local instead left every animesh whose
// mesh was exported with a rotated bind pose lying on its side, while assets
// exported in SL's frame have an identity bind rotation and never showed it.
// (Do not trust the asset names earlier revisions attached to those two
// cases -- see assets/anim_root.js. A rig can also tip for a reason that has
// nothing to do with bind_rot: see buildAnimRig on the boneInverse pairing.) Identity for attachments (indra composes
// obj_rot * joint_rot there, no bind_rot), for a plain-prim root with no skin
// block (script root + mesh child), and until the root's asset is cached --
// syncAnimRootRotation picks it up per frame once it arrives. Math lives in
// assets/anim_root.js (unit-tested); this just caches per asset.
const animRootQCache = new Map(); // meshId -> THREE.Quaternion
const _identityQ = new THREE.Quaternion();
// Every mesh carrying a rig, playing or idle. stepAnimeshTargets only walks
// targets with animations; idle rigs (mounted off the animated flag) still
// need the root bind rotation picked up once the root's asset caches, and a
// re-home when their linkset changes. Pruned as meshes leave the scene.
const animRigMeshes = new Set();
function syncIdleAnimRigs() {
  for (const mesh of animRigMeshes) {
    if (!mesh.parent || !mesh.userData._animRig ||
        objectMeshes.get(mesh.userData._localId) !== mesh) {
      animRigMeshes.delete(mesh);
      continue;
    }
    if (mesh.userData._animRigMount && mesh.userData._animRigMount !== animeshRigMount(mesh)) {
      homeAnimRig(mesh);
    }
    syncAnimRootRotation(mesh);
  }
}
function animRootQuaternion(mesh, mount) {
  if (!mount) return _identityQ;
  const lid = mount.userData._localId;
  const st = lid != null ? objectState.get(lid) : null;
  if (st && st.parentId) {
    const pst = objectState.get(st.parentId);
    if (pst && pst.isAvatar) return _identityQ; // worn animesh: no bind_rot
  }
  const meshId = mesh.userData._meshId;
  if (!meshId) return _identityQ;
  let q = animRootQCache.get(meshId);
  if (q) return q;
  const md = meshAssetCache.get(meshId);
  const bind = md && md.skin && md.skin.bindShapeMatrix;
  if (!bind) return _identityQ; // not cached yet, or root is not a skinned mesh
  const arr = bindShapeRootQuaternion(bind);
  q = arr ? new THREE.Quaternion(arr[0], arr[1], arr[2], arr[3]) : _identityQ.clone();
  animRootQCache.set(meshId, q);
  return q;
}
// Is this part of an animated object? Indra reads the flag off the linkset
// ROOT (LLVOVolume::isAnimatedObject -> getRootEdit()->getExtendedMeshFlags),
// never off the child, so walk up and ask the root. Attachments to an avatar
// stop at the attached linkset's own root.
function animeshFlagged(mesh) {
  let id = mesh ? mesh.userData._localId : null;
  for (let depth = 0; depth < 8 && id != null; depth++) {
    const st = objectState.get(id);
    if (!st || st.isAvatar) return false;
    const pid = st.parentId;
    if (!pid) return !!st.animated;
    const pst = objectState.get(pid);
    if (!pst || pst.isAvatar) return !!st.animated;
    id = pid;
  }
  return false;
}
// Per-frame: the root's asset may cache after the rig was homed, and a
// re-home changes which mesh is the root.
function syncAnimRootRotation(mesh) {
  const rig = mesh.userData._animRig;
  if (!rig || !rig.root) return;
  const q = animRootQuaternion(mesh, mesh.userData._animRigMount || animeshRigMount(mesh));
  if (!rig.root.quaternion.equals(q)) rig.root.quaternion.copy(q);
}

// (Re)parent an animesh part's rig root under its linkset root: zero offset,
// unit scale, and the root's bind_shape rotation (see animRootQuaternion).
// Records the mount so the per-frame step can re-home when the linkset
// changes around a live rig (late root, relink).
function homeAnimRig(mesh) {
  const rig = mesh.userData._animRig;
  if (!rig || !rig.root) return null;
  const mount = animeshRigMount(mesh);
  if (rig.root.parent !== mount) mount.add(rig.root);
  rig.root.position.set(0, 0, 0);
  rig.root.quaternion.copy(animRootQuaternion(mesh, mount));
  rig.root.scale.set(1, 1, 1);
  mesh.userData._animRigMount = mount;
  return mount;
}

// Build an object-local skeleton for an animesh mesh. Rest pose is derived
// from the asset's own inverse bind matrices (exact by construction: at rest
// the rig reproduces riggedBindBake, the same bind pose the static fallback
// of a rigged asset draws), with the avatar-skeleton hierarchy supplying
// parents. Joints the avatar skeleton never heard of hang off the rig root.
//
// Two DIFFERENT conversions of the same inverse-bind matrices, and they are
// not interchangeable -- getting this wrong is what laid every animesh on
// its side through v2.0.12:
//
//   rest pose (threeBind)  slAffineToThree, the full C*M*C^-1. This is the
//       bone's world transform, read on its own with no live avatar skeleton
//       to borrow a position from, so its translation must be relabelled
//       into three's axes as well as its rotation.
//   boneInverse (Skeleton) slInverseBindToThree, the asymmetric C*M. Its
//       partner is the geometry, which buildMeshAssetGeometry baked with
//       slBindShapeToThree (M*C^-1); the two halves supply the C and the
//       C^-1 that the conjugation needs and cancel in the middle, exactly as
//       on the worn path. Conjugating this one too inserts a spare C^-1
//       between the joint and the bind shape, and the rig renders its bind
//       pose in SL's frame -- a rigid 90-degree tip, cancelling the fix
//       above. See assets/anim_frame.js and tests/anim_frame.test.mjs.
function buildAnimRig(meshData, skelData) {
  const names = meshData.skin.jointNames;
  const invs = meshData.skin.inverseBindMatrix;
  const idx = new Map(names.map((n, i) => [n, i]));
  const joints = (skelData && skelData.joints) || {};
  const threeBind = names.map((_, i) => {
    const a = invs && invs[i];
    if (!a || a.length !== 16 || !a.every(Number.isFinite)) return null;
    try {
      return new THREE.Matrix4().copy(slAffineToThree(THREE, a)).invert();
    } catch {
      return null;
    }
  });
  const byName = new Map();
  const root = new THREE.Bone();
  root.name = '_animRoot';
  const _pm = new THREE.Matrix4(), _lm = new THREE.Matrix4();
  const _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
  // Create every bone first.  Asset joint order is not guaranteed to be
  // parent-first, while bind-pose transforms refer to arbitrary parents.
  names.forEach((name) => {
    const bone = new THREE.Bone();
    bone.name = name;
    byName.set(name, bone);
  });
  // Nearest ancestor that this asset actually rigs to, per joint: the skeleton
  // hierarchy names parents the asset may have skipped.
  const parentOf = names.map((name) => {
    let p = joints[name] ? (joints[name].parent || null) : null;
    while (p) {
      if (idx.has(p)) return idx.get(p);
      const pj = joints[p];
      p = pj ? (pj.parent || null) : null;
    }
    return -1;
  });
  // Local rest transforms, scale included -- see assets/anim_rest.js for why
  // dropping the bind scale breaks bone.matrixWorld * boneInverse == identity.
  const rest = restFromBind(THREE, threeBind, parentOf);
  names.forEach((name, i) => {
    const pIdx = parentOf[i];
    const parentBone = pIdx >= 0 ? byName.get(names[pIdx]) : root;
    const bone = byName.get(name);
    if (threeBind[i]) bone.userData.bindWorld = threeBind[i].clone();
    if (rest[i]) {
      bone.position.copy(rest[i].position);
      bone.quaternion.copy(rest[i].quaternion);
      bone.scale.copy(rest[i].scale);
    } else {
      const sj = joints[name];
      if (sj && sj.pos) bone.position.set(sj.pos[0], sj.pos[1], sj.pos[2]);
      if (sj && sj.rotDeg) {
        const q = slEulerToQuat(sj.rotDeg[0], sj.rotDeg[1], sj.rotDeg[2]);
        bone.quaternion.set(q[0], q[2], -q[1], q[3]);
      }
    }
    parentBone.add(bone);
  });
  // Pass 2: joints the avatar skeleton never heard of (custom animesh rigs)
  // landed on the rig root in pass 1. Reparent each to its nearest placed
  // joint by bind-pose distance -- an ear tip near the head follows the head
  // -- recomputing rest relative to the new parent so the bind pose stays
  // exact. Customs placed here join the candidates, so clustered custom
  // joints (ear base -> ear tip) chain naturally.
  const placed = [];
  for (const b of byName.values()) {
    if (b.userData.bindWorld) placed.push(b);
  }
  for (const [name, bone] of byName) {
    if (joints[name] || !bone.userData.bindWorld || !placed.length) continue;
    if (bone.parent !== root) continue; // already sensibly parented
    const e = bone.userData.bindWorld.elements;
    let best = null, bestD = Infinity;
    for (const candidate of placed) {
      if (candidate === bone) continue;
      const pe = candidate.userData.bindWorld.elements;
      const dx = e[12] - pe[12], dy = e[13] - pe[13], dz = e[14] - pe[14];
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bestD) { bestD = d; best = candidate; }
    }
    if (best && best !== bone.parent) {
      _pm.copy(best.userData.bindWorld).invert();
      _lm.multiplyMatrices(_pm, bone.userData.bindWorld);
      _lm.decompose(_p, _q, _s);
      best.add(bone);
      bone.position.copy(_p);
      bone.quaternion.copy(_q);
      bone.scale.copy(_s); // bind scale matters here too (assets/anim_rest.js)
      placed.push(bone);
    }
  }
  root.updateMatrixWorld(true);
  const boneList = [], inverses = [];
  names.forEach((n, i) => {
    boneList.push(byName.get(n) || root);
    const a = invs && invs[i];
    // NOT slAffineToThree: boneInverse's partner is the geometry, which
    // buildMeshAssetGeometry baked with slBindShapeToThree (M*C^-1). The two
    // asymmetric halves compose to the full conjugation -- see above.
    inverses.push(a && a.length === 16 ? slInverseBindToThree(a) : new THREE.Matrix4());
  });
  const rig = { root, byName, skeleton: new THREE.Skeleton(boneList, inverses), rest: new Map() };
  for (const [name, bone] of byName) {
    rig.rest.set(name, { p: bone.position.clone(), q: bone.quaternion.clone(), s: bone.scale.clone() });
  }
  return rig;
}

// Park every rig bone back on its bind-pose rest (see buildAnimRig): without
// this an object whose animations all stop keeps its last sampled pose
// forever instead of settling back to static.
function resetAnimRig(rig) {
  if (!rig) return;
  for (const [name, bone] of rig.byName) {
    const rest = rig.rest.get(name);
    if (!rest) continue;
    bone.position.copy(rest.p);
    bone.quaternion.copy(rest.q);
    if (rest.s) bone.scale.copy(rest.s);
  }
}

// Animesh silhouette: a rim of colour that reads as "this thing is animated"
// at a glance, so a rig can be picked out of a crowded scene (and told from
// the static fallback of the same asset) without clicking anything.
//
// Inverted hull, not a post-process outline: a second SkinnedMesh sharing the
// rig's geometry AND skeleton, expanded along the vertex normal and drawn
// back-faces-only, so the front faces of the real body cover everything but
// the fringe. Sharing the skeleton is what keeps the outline glued to the
// body through every animation -- it is skinned by the same bones, in the
// same pass, with no per-frame work here at all.
//
// The expansion has to happen BEFORE skinning. three's basic vertex shader
// runs <skinnormal_vertex> ahead of <begin_vertex>, so `objectNormal` is
// already in skinned space by then and adding it to the raw `transformed`
// would offset the shell along a direction the skin transform then applies a
// second time -- the outline would swim away from the body as the rig moves.
// The raw `normal` attribute (always declared by three) is the pre-skin
// direction, and <skinning_vertex> below carries the widened position through
// exactly like any other vertex.
const ANIMESH_SILHOUETTE_COLOR = 0xc9a0ff;
function makeAnimeshSilhouetteMaterial() {
  const mat = new THREE.MeshBasicMaterial({
    color: ANIMESH_SILHOUETTE_COLOR,
    side: THREE.BackSide,
    transparent: true,
    opacity: 0.55,
    // Never write depth: the shell sits slightly proud of the body, and a
    // depth-writing hull would z-fight the real surface and occlude whatever
    // stands behind it by its full width.
    depthWrite: false,
    fog: true,
  });
  mat.onBeforeCompile = (shader) => {
    // Metres, in the asset's own bind space (bind_shape_matrix is already
    // baked into the geometry, so this is real-world scale, not normalised).
    shader.uniforms.uOutline = { value: 0.025 };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uOutline;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed += normalize(normal) * uOutline;');
  };
  return mat;
}

// Mount (or re-mount after an asset rebuild) the rig's skinned body,
// mirroring the worn-attachment path: static placeholder geometry out,
// skinned child in, same materials so face/texture updates keep working.
// Unlike the worn path the rig skeleton is REUSED across re-mounts (bone
// animation state survives asset rebuilds), so only its geometry is freed.
function remountAnimRig(mesh, meshData) {
  const rig = mesh.userData._animRig;
  if (!rig || !meshData || !meshData.skin) return false;
  // Keep the rig root homed under the linkset root (see homeAnimRig): the
  // mount may have changed since the rig was built (late root, relink), and
  // the skinned body's 'attached' bind cancels its own placement anyway, so
  // only the bones' ancestry decides where the part renders.
  homeAnimRig(mesh);
  const old = mesh.userData._riggedMesh;
  if (old) {
    mesh.remove(old);
    disposeGeometry(old.geometry);
    mesh.userData._riggedMesh = null;
  }
  // The silhouette borrows the body's geometry (disposed just above) and the
  // rig's skeleton, so there is nothing of its own to free but the material,
  // which is per-rig and would otherwise leak on every asset rebuild.
  const oldShell = mesh.userData._animSilhouette;
  if (oldShell) {
    mesh.remove(oldShell);
    try { oldShell.material.dispose(); } catch {}
    mesh.userData._animSilhouette = null;
  }
  const scale = mesh.userData._scale || [1, 1, 1];
  const geo = buildMeshAssetGeometry(meshData, scale, true);
  if (!geo.attributes.skinIndex) { disposeGeometry(geo); return false; }
  if (!geo.boundingBox) geo.computeBoundingBox();
  // Collision culls on mesh.geometry, which becomes empty below: keep the
  // rest-pose bounds aside for updateSpatialHash (spin loop refreshes them).
  mesh.userData._animBounds = geo.boundingBox.clone();
  const sm = new THREE.SkinnedMesh(geo, mesh.material);
  sm.bind(rig.skeleton, new THREE.Matrix4());
  sm.frustumCulled = false; // bounds live wherever the bones are, like worn rigs
  const bs = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
  sm.boundingSphere = new THREE.Sphere(bs.center.clone(), bs.radius + 1);
  sm.boundingBox = null;
  sm.castShadow = true;
  sm.receiveShadow = false;   // see makeSkinned: self-shadow lags the pose and flashes
  disposeGeometry(mesh.geometry);
  mesh.geometry = emptyGeometry();
  mesh.add(sm);
  mesh.userData._riggedMesh = sm;
  // Same geometry, same skeleton, drawn as a back-face shell behind the body.
  const shell = new THREE.SkinnedMesh(geo, makeAnimeshSilhouetteMaterial());
  shell.bind(rig.skeleton, new THREE.Matrix4());
  shell.frustumCulled = false;
  shell.boundingSphere = sm.boundingSphere;
  shell.boundingBox = null;
  // Decoration only: it must not cast shadows (it would fatten every one),
  // and must be invisible to picking, or every click on an animesh would hit
  // the shell instead of the body it is drawn around.
  shell.castShadow = false;
  shell.receiveShadow = false;
  shell.raycast = () => {};
  shell.renderOrder = (sm.renderOrder || 0) - 1;
  mesh.add(shell);
  mesh.userData._animSilhouette = shell;
  return true;
}

async function ensureAnimRig(mesh) {
  if (mesh.userData._animRig || mesh.userData._animRigPending) return;
  const meshId = mesh.userData._meshId;
  const meshData = meshId ? meshAssetCache.get(meshId) : null;
  if (!meshData || !meshData.skin || !meshData.skin.jointNames ||
      !meshData.skin.jointNames.length || mesh.userData._deferredMeshAsset) return;
  mesh.userData._animRigPending = true;
  mesh.userData._animRigError = null;
  try {
    const skelData = await loadSkeletonData();
    if (!mesh.parent || mesh.userData._animRig) return;
    const rig = buildAnimRig(meshData, skelData);
    // remountAnimRig reads the rig back off mesh.userData: assign BEFORE
    // calling it. (Assigning after meant it always saw nothing and returned
    // false -- every first-time animesh mount failed silently, forever.)
    mesh.userData._animRig = rig;
    // Home under the linkset root (see homeAnimRig): the part's own mesh
    // carries the link offset, which must not apply on top of the skinning.
    homeAnimRig(mesh);
    if (!remountAnimRig(mesh, meshData)) {
      // The rig root hangs under the linkset root (see homeAnimRig), not
      // necessarily under this mesh -- detach from wherever it lives.
      if (rig.root.parent) rig.root.parent.remove(rig.root);
      mesh.userData._animRig = null;
      mesh.userData._animRigMount = null;
      mesh.userData._animRigError = 'remount-false';
      return;
    }
    animRigMeshes.add(mesh);
  } catch (err) {
    mesh.userData._animRigError = String((err && err.message) || err).slice(0, 120);
    console.warn('[anim] rig build failed', err);
  } finally {
    mesh.userData._animRigPending = false;
  }
}

// Animesh linksets usually keep the script in a plain root prim while the
// rigged mesh lives in a CHILD (tavern cats: script root + one mesh child,
// and the root itself is mesh-flagged with no asset). The animation target
// names the root, so resolve the part(s) that can actually carry a rig:
// meshes whose asset is already cached and skinned. Self first, then a
// breadth-first walk of linkset children (capped). Memoized on the target;
// re-resolved (throttled) only while no part has a rig yet.
function meshHasSkinnedAsset(mesh) {
  const id = mesh && mesh.userData._meshId;
  const md = id ? meshAssetCache.get(id) : null;
  return !!(md && md.skin && md.skin.jointNames && md.skin.jointNames.length);
}
function resolveAnimeshParts(target) {
  const out = [];
  const consider = (mesh) => {
    if (mesh && !out.includes(mesh) && meshHasSkinnedAsset(mesh)) out.push(mesh);
  };
  consider(target.lid != null ? objectMeshes.get(target.lid) : null);
  if (target.lid != null) {
    const seen = new Set([target.lid]);
    let frontier = [target.lid];
    while (frontier.length && out.length < 64) {
      const next = [];
      for (const [lid, st] of objectState) {
        if (!st || seen.has(lid)) continue;
        if (st.parentId && frontier.includes(st.parentId)) {
          seen.add(lid);
          next.push(lid);
          consider(objectMeshes.get(lid));
        }
      }
      frontier = next;
    }
  }
  return out;
}
// Per-frame animesh sampling. Positions apply to every joint here (unlike
// avatars): rest comes from the asset's own bind matrices, so absolute
// position keys land exactly where the asset was authored.
function stepAnimeshTargets(nowMs) {
  for (const target of animTargets.values()) {
    if (target.kind !== 'animesh' || target.lid == null) continue;
    // A multi-part animesh's root is often a plain script prim (see
    // resolveAnimeshParts): the sim can legitimately drop it from our
    // interest list -- and killObject delete its objectState entry -- while
    // the rigged CHILDREN, which are what actually render, stay live. That
    // used to bail out of this whole target unconditionally, which did two
    // things at once: stopped sampling the clip (bones froze mid-pose, the
    // "wrong shape" symptom) AND left every part's rig mounted on the now-
    // detached root object forever (its matrixWorld stops updating once
    // three's traversal can no longer reach it from the scene, so the whole
    // flock also stopped tracking the root's own movement -- "moves very
    // slowly"). The re-home check below already handles a missing root by
    // falling back to each part's own placeholder (animeshRigMount's
    // documented behaviour for "not-yet-streamed root") -- it just never got
    // to run. Only bail here on proof the lid was reused by something else;
    // an absent st is silence, not evidence.
    const st = objectState.get(target.lid);
    if (st && (st.fullId !== target.fullId || st.isAvatar)) continue;
    // Rig-capable parts, throttled: the script usually lives in a plain root
    // while the rigged mesh is a CHILD (tavern cats), so sampling only the
    // root leaves the pet frozen forever (see resolveAnimeshParts).
    // Re-resolved every 3s even once some parts have rigs: a linkset's parts
    // stream in one by one, and a part whose asset cached after the first
    // resolve was never picked up -- it stayed a frozen bind-pose static bake
    // beside its animated siblings (the horse with a stiff head/tail).
    if (!target._parts || nowMs - (target._partsAt || 0) > (target._parts.length ? 3000 : 2000)) {
      target._parts = resolveAnimeshParts(target);
      target._partsAt = nowMs;
    }
    let parts = (target._parts || []).filter((p) =>
      p && p.parent && objectMeshes.get(p.userData._localId) === p);
    if (parts.length !== (target._parts || []).length) target._parts = parts;
    if (!parts.length) {
      // No cached skinned asset anywhere in the linkset yet: poke the root
      // (covers single-prim animesh; no-op until its asset caches).
      const mesh = objectMeshes.get(target.lid);
      if (mesh && mesh.visible !== false && !mesh.userData._animRig && !mesh.userData._animRigPending) {
        ensureAnimRig(mesh);
      }
      continue;
    }
    for (const mesh of parts) {
      if (mesh.visible === false) continue;
      if (!mesh.userData._animRig && !mesh.userData._animRigPending) {
        ensureAnimRig(mesh);
        continue;
      }
      const rig = mesh.userData._animRig;
      if (!rig || !target.tracks.size) continue;
      // Linkset changed around a live rig (late root, relink): re-home so
      // the part keeps rendering at the root transform, not a stale mount.
      if (mesh.userData._animRigMount && mesh.userData._animRigMount !== animeshRigMount(mesh)) {
        homeAnimRig(mesh);
      }
      syncAnimRootRotation(mesh);
      if (applyTargetToBones(target, rig.byName, nowMs, 'all')) {
        const lid = mesh.userData._localId;
        if (lid != null) updateSpatialHash(lid);
      }
    }
  }
}

function handleBridgeMessage(msg) {
  switch (msg.type) {
    case 'scene_reset':
      // New login/reconnect: drop already-rendered objects, terrain and
      // selection state. Queue clearing alone leaves the old scene on screen.
      try {
        for (const lid of Array.from(objectMeshes.keys())) killObject(lid);
      } catch {}
      break;
    case 'region_changed': {
      // In-session teleport to another region: the bridge moved its circuit.
      if (Array.isArray(msg.regionSize) && msg.regionSize.length >= 2) {
        regionSize = [Number(msg.regionSize[0]) || 256, Number(msg.regionSize[1]) || 256];
        waterUniforms.uRegionSize.value.set(regionSize[0], regionSize[1]);
        if (waterHeightmapArmed) refreshWaterHeightmap();
      }
      addChatLine('System', 'Arrived in a new region.');
      break;
    }
    case 'clear_cache':
      if (confirm('The server requested a cache wipe. Clear all downloaded geometry and reload the page?')) {
        Promise.resolve().then(() => indexedDB.databases ? indexedDB.databases() : []).then(dbs => {
          for (const dbInfo of dbs) indexedDB.deleteDatabase(dbInfo.name);
        }).catch(() => { 
          indexedDB.deleteDatabase('craftstorm-geo');
        }).finally(() => window.location.reload());
      }
      break;
    case 'login_ok':
      loggedIn = true;
      saveAccountAfterLogin(msg);
      touchControls?.setActive(true);
      setLoginInProgress(false);
      onLoggedIn(msg);
      maybeAutoStartVoice();
      break;
    case 'physics_shape':
      if (msg.shape === 1) markNonSolid(physicsShapeAsked.get(msg.fullId));
      break;
    case 'object_media':
      mediaLayer.setFaces(msg.localId, msg.faces);
      break;
    case 'sim_features':
      // The region's SimulatorFeatures map (mesh, voice type, ...). Kept for
      // feature checks and the debug report; nothing is hidden by it yet.
      window.simFeatures = msg.features && typeof msg.features === 'object' ? msg.features : null;
      dbg(`[caps] SimulatorFeatures: ${Object.keys(window.simFeatures || {}).length} keys`, window.simFeatures);
      break;
    case 'voice_caps':
      voiceCaps = { provision: !!msg.provision, signaling: !!msg.signaling, chatSession: !!msg.chatSession };
      dbg(`[voice] region caps: provision=${voiceCaps.provision} signaling=${voiceCaps.signaling} chatSession=${voiceCaps.chatSession}`);
      refreshVoiceUI();
      maybeAutoStartVoice();
      break;
    case 'voice_cap_response':
      voiceClient?.onCapResponse(msg);
      break;
    case 'voice_call_invite':
      onIncomingVoiceCall(msg);
      break;
    case 'voice_call_agents':
      if (voiceClient?.callPeer && voiceClient.callPeer.sessionId === msg.sessionId) {
        flashNotice(`Voice call connected with ${voiceClient.callPeer.name}`);
        refreshVoiceUI();
      }
      break;
    case 'region_handle': {
      // Region crossing or teleport: fly speed is a per-region setting, and a
      // stale estimate from the last one would overshoot into a rubber-band.
      resetFlySpeed(flySpeed);
      haveFlyPrevServer = false;
      const h = Number(msg.handle);
      if (Number.isFinite(h) && h > 0 && h !== voiceRegionHandle) {
        const prev = voiceRegionHandle;
        voiceRegionHandle = h;
        // Only rejoin when crossing from a PREVIOUS non-zero region to a new
        // one. On initial login (prev === 0), voice just started on this exact
        // region; rejoining here tore down the fresh session and raced OpenSim's
        // CleanupDuplicateSessions.
        if (prev > 0) {
          currentParcelLocalId = 0;
          if (voiceClient?.isConnected()) {
            voiceClient.rejoin().catch(() => {});
          }
        } else if (voiceClient?.isConnected()) {
          voiceClient._sendPosition?.();
        }
      }
      break;
    }
    case 'error':
      setLoginInProgress(false);
      setLoginStatus(msg.message || 'login failed');
      break;
    case 'display_name_result':
      addChatLine('System', msg.ok ? 'Display name changed -- everyone should see it.' : `Display name not changed: ${msg.message || 'unknown error'}`);
      break;
    case 'self_pos': {
      const p = simToThree(msg.pos);
      const firstServerPosition = !haveServerPos;
      sampleFlySpeed(p);
      sampleRunSpeed(p);
      serverPlayerPos.copy(p);
      serverPosSeq++;
      haveServerPos = true;
      if (customStartPos) {
        playerPos.copy(customStartPos);
        customStartPos = null;
        verticalVel = 0;
        lastTerseServerPos.copy(p);
        haveLastTerse = true;
      } else if (firstServerPosition) {
        // Initialise from the simulator once. Terse self-position updates
        // arrive around 10Hz; copying every one into the predicted position
        // caused visible rubber-banding and made sustained walking impossible.
        playerPos.copy(p);
        verticalVel = 0;
        lastTerseServerPos.copy(p);
        haveLastTerse = true;
      } else {
        if (!flying) {
          // Keep horizontal prediction independent, but use the simulator's Z:
          // it includes the avatar capsule and walkable prim surfaces that the
          // terrain-only local floor cannot know about. Without this, gravity
          // puts the model origin directly on terrain and buries its lower half.
          //
          // Two guards around the raw assignment, because the sim's resting
          // contact jitters a few cm at 10Hz and every centimeter copied
          // reads as bobbing while standing:
          //  - deadband: server reports us horizontally still AND within 5cm
          //    vertically -> ignore the tick entirely, trust the local floor
          //    clamp (which already holds us). Zero steady-state motion.
          //  - otherwise ease halfway instead of snapping, so stairs, ramps
          //    and landings converge in ~3 ticks without a visible step.
          if (isMoving) {
            playerPos.y += (p.y - playerPos.y) * 0.5;
            verticalVel = 0;
          }
        }
        lastTerseServerPos.copy(p);
        haveLastTerse = true;
        // Horizontal drift check on every terse tick, not just the rare full
        // self ObjectUpdate -- this is the path that actually runs while
        // walking, so it's the one that has to enforce SERVER_SNAP_DISTANCE.
        maybeSnapToServer(p);
        // Keep the camera floor following the avatar on every terse tick.
        // It was only refreshed by the rare full self ObjectUpdate, so walking
        // down stairs left it at the height of the last full update and the
        // boom/ground clamp held the camera up there.
        if (!flying && haveRealWaterHeight && Math.abs((p.y - 0.8) - worldFloorY) > 0.05) {
          worldFloorY = p.y - 0.8;
          repositionGroundWater();
        }
      }
      if (!haveRealWaterHeight) {
        // before the region handshake arrives, use the agent's own terrain
        // height as a rough guess for the flat placeholder ground
        worldFloorY = p.y - 0.8 - 2;
        repositionGroundWater();
      }
      break;
    }
    case 'admin':
      setConsoleAdmin(!!msg.isAdmin);
      break;
    case 'console_reply':
      onConsoleReply(msg);
      break;
    case 'region':
      waterHeight = msg.waterHeight;
      worldFloorY = msg.waterHeight;
      haveRealWaterHeight = true;
      if (msg.simName) currentRegionName = msg.simName;
      if (msg.terrain) applyRealTerrainTextures(msg.terrain);
      repositionGroundWater();
      updateHudStats();
      addChatLine('System', `Region "${msg.simName}", water height ${msg.waterHeight.toFixed(1)}m.`);
      break;
    case 'sun':
      applySunUpdate(msg);
      break;
    case 'object':
      if (DEBUG_LOG) console.log('[bridge object]', msg);
      upsertObject(msg);
      break;
    case 'object_transform':
      applyObjectTransform(msg);
      break;
    case 'inv_folder':
    case 'inv_error':
    case 'inv_result':
    case 'inv_asset':
    case 'obj_contents':
    case 'notecard_saved':
    case 'upload_document_ready':
    case 'inv_document_ready':
      window.dispatchEvent(new CustomEvent('craft-inv', { detail: msg }));
      break;
    case 'avatar_tex':
      if (DEBUG_LOG) console.log('[bridge avatar_tex]', msg);
      applyAvatarTextures(msg);
      break;
    case 'friends':
      setFriends(msg.friends);
      break;
    case 'display_name': {
      if (!msg.avatarId) break;
      const label = (msg.displayName || msg.legacyName || '').trim();
      if (!label) break;
      displayNames.set(msg.avatarId, label);
      if (friendsList.some((f) => f.id === msg.avatarId)) refreshFriends();
      if (msg.isSelf) { setSelfName(label); break; }
      // The tag is usually already up with the legacy name by the time the
      // capability answers, so rebuild it in place.
      for (const [lid, st] of objectState) {
        if (!st.isAvatar || st.fullId !== msg.avatarId) continue;
        const existing = avatarNameSprites.get(lid);
        if (existing && existing.name === label) continue;
        const groupTitle = existing?.title ?? st.title ?? '';
        if (existing) { scene.remove(existing.sprite); existing.sprite.material.map.dispose(); existing.sprite.material.dispose(); }
        const sprite = makeNameSprite(label, groupTitle);
        scene.add(sprite);
        avatarNameSprites.set(lid, { sprite, name: label, title: groupTitle });
      }
      break;
    }
    case 'kill':
      if (DEBUG_LOG) console.log('[bridge kill]', msg);
      killObject(msg.localId);
      break;
    case 'avatar_anim':
      updateAnimTarget(msg.fullId, msg.localId, 'avatar', msg.anims);
      break;
    case 'object_anim':
      updateAnimTarget(msg.fullId, msg.localId, 'animesh', msg.anims);
      break;
    case 'terrain_patch':
      applyTerrainPatch(msg);
      break;
    case 'object_properties': {
      window.dispatchEvent(new CustomEvent('craft-objprops', { detail: msg }));   // ui/editor.js
      const { fullId, name, desc, touchName, sitName } = msg;
      if (fullId) {
        objectPropertiesCache.set(fullId, { name, desc, touchName, sitName });
        for (const [lid, st] of objectState.entries()) {
          if (st.fullId === fullId) {
            if (name) st.name = name;
            if (desc) st.desc = desc;
            if (touchName) st.touchName = touchName;
            if (sitName) st.sitName = sitName;
            if (selectedLocalId === lid) updateClickableSilhouette(lid);

            const newShape = resolveObjectShape(st);
            const m = objectMeshes.get(lid);
            if (m && !st.isAvatar && m.userData._shape !== newShape
                && !m.userData._isMeshAsset && !m.userData._meshId && !m.userData._sculptId
                && !m.userData._volume && !m.userData._instanceKey) {
              m.userData._shape = newShape;
              const scale = m.userData._scale || [1, 1, 1];
              const detail = m.userData._detail || 'high';
              const newKey = `${newShape}:${scale[0].toFixed(3)},${scale[1].toFixed(3)},${scale[2].toFixed(3)}:${detail}`;
              m.userData._scaleKey = newKey;
              m.geometry.dispose();
              m.geometry = makePrimGeometry(newShape, scale, detail, m.userData._treeSpecies);
              if (!Array.isArray(m.material) && !m.material.map && (newShape === 'tree' || newShape === 'grass')) {
                m.material.color.set(0x3e7a44);
              }
            }

            if (selectedLocalId === lid) {
              updateTargetHint(st, lastPointingDist);
            }
          }
        }
      }
      break;
    }
    case 'map_blocks': {
      // The map window's picture list: quiet, no chat lines.
      if (msg.browse) {
        window.dispatchEvent(new CustomEvent('craft-mapbrowse', { detail: msg.regions || [] }));   // ui/map.js
        break;
      }
      clearTimeout(regionSearchTimer);
      window.dispatchEvent(new CustomEvent('craft-mapblocks', { detail: msg.regions || [] }));   // ui/map.js
      // A miss comes back as a placeholder at (0,0); real regions have coordinates.
      const found = (msg.regions || []).filter(r => r.x || r.y);
      if (found.length) {
        rememberRegions(found);
        addRegionLine('Regions:', found);
      } else {
        addChatLine('System', 'No matching region.');
      }
      break;
    }
    case 'teleport_result':
      if (msg.ok) {
        worldAudio.uiSound('tp');
      } else {
        worldAudio.uiSound('fail');
        addChatLine('System', `Teleport failed: ${msg.reason || 'refused'}`);
        flashNotice(`Teleport failed: ${msg.reason || 'refused'}`);
      }
      break;
    case 'sound_trigger': {
      // Region-local sim position -> world. Sounds from neighbouring regions
      // would need their offset; this viewer only shows one region.
      const p = simToThree(msg.pos);
      worldAudio.trigger(msg.soundId, p.x, p.y, p.z, msg.gain, camera.position);
      break;
    }
    case 'attached_sound':
      worldAudio.attached(msg.objectId, msg.soundId, msg.gain, msg.flags);
      break;
    case 'sound_gain':
      worldAudio.gainChange(msg.objectId, msg.gain);
      break;
    case 'sound_preload':
      worldAudio.preload(msg.soundIds);
      break;
    case 'parcel':
      if (msg.musicUrl !== worldAudio.getMusicUrl()) {
        worldAudio.setMusic(msg.musicUrl);
        if (msg.musicUrl) addChatLine('System', `Parcel music${msg.name ? ` (${msg.name})` : ''}: ${msg.musicUrl}`);
      }
      currentParcelName = msg.name || '';
      if (Number.isInteger(Number(msg.localId)) && Number(msg.localId) > 0) {
        const nextParcelId = Number(msg.localId);
        const changedParcel = nextParcelId !== currentParcelLocalId;
        currentParcelLocalId = nextParcelId;
        if (voiceAutoWaitTimer) {
          clearTimeout(voiceAutoWaitTimer);
          voiceAutoWaitTimer = null;
          maybeAutoStartVoice(true);
        } else if (changedParcel && voiceClient &&
                   (voiceClient.state === 'on' || voiceClient.state === 'joining') &&
                   voiceClient.channelType === 'local' &&
                   voiceClient.provisionedParcelId !== nextParcelId) {
          // Matches C++ LLWebRTCVoiceClient parcelChanged(): move into the
          // parcel's voice room when PF_USE_ESTATE_VOICE_CHAN is off.
          voiceClient.rejoin().catch(() => {});
        }
      }
      refreshAudioPanel();
      break;
    case 'load_url': {
      const el = scriptDialogs().loadUrl(msg);
      xrMode?.dialog(el);
      break;
    }
    case 'script_dialog': {
      if (document.pointerLockElement) document.exitPointerLock();
      const el = scriptDialogs().scriptDialog(msg);
      xrMode?.dialog(el);
      break;
    }
    case 'script_question': {
      if (document.pointerLockElement) document.exitPointerLock();
      const el = scriptDialogs().scriptQuestion(msg);
      xrMode?.dialog(el);
      break;
    }
    case 'alert': {
      const el = scriptDialogs().alert(msg);
      xrMode?.dialog(el);
      break;
    }
    case 'chat': {
      const dName = (msg.sourceId && displayNames.get(msg.sourceId)) || msg.from;
      addChatLine(dName, msg.message);
      // Fallback: check if either dName or msg.from matches selfChatName
      if (dName !== selfChatName && msg.from !== selfChatName) speakLine(dName, msg.message);
      break;
    }
    case 'im': {
      // Session traffic carries its session id (bridge tracks invites/sends/
      // leaves); plain 1:1 messages have none. Remember the session per peer
      // so /im replies go back inside it instead of as stray messages.
      if (msg.sessionId && msg.fromId) {
        if (msg.left) {
          imSessions.delete(msg.fromId);
          addChatLine('System', `${msg.from || 'Someone'} left the conversation.`);
        } else {
          imSessions.set(msg.fromId, { sessionId: msg.sessionId, name: msg.from || 'Someone' });
          if (msg.invite) addChatLine('System', `${msg.from || 'Someone'} invited you to a conversation -- reply with /im.`);
          if (msg.message) addImLine(msg.from || 'Someone', msg.message, false, msg.fromId);
        }
      } else {
        addImLine(msg.from || 'Someone', msg.message, false, msg.fromId);
      }
      break;
    }
    case 'group_notice':
      addGroupNotice(msg);
      break;
    case 'tp_offer': {
      onIncomingTpOffer(msg);
      break;
    }
    case 'tp_request': {
      onIncomingTpRequest(msg);
      break;
    }
    case 'tp_reply': {
      const who = msg.from || 'Someone';
      const txt = `${who} ${msg.accepted ? 'accepted' : 'declined'} your teleport offer.`;
      addChatLine('System', txt);
      flashNotice(txt);
      break;
    }
  }
}

// --------------------------------------------------------------------
// Instant messages: their own panel and colours, apart from public chat.
// The panel only shows while an avatar is within 50m -- IM is for people
// around you; the toast still announces arrivals from anywhere.
// --------------------------------------------------------------------
function nearestAvDist() {
  let best = Infinity;
  for (const [lid, st] of objectState) {
    if (!st?.isAvatar) continue;
    const mesh = objectMeshes.get(lid);
    if (!mesh) continue;
    const d = mesh.position.distanceTo(playerPos);
    if (d < best) best = d;
  }
  return best;
}
const imPanel = createImPanel({ document, nearestAvatarDistance: nearestAvDist,
  onReply: (target, text) => sendImToTarget({ fullId: target.fullId, label: target.label, isNPC: false }, text) });
// Peer agent UUID -> {sessionId, name}, learned from inbound session traffic
// (see case 'im'). /im answers inside the session when one is known.
const imSessions = new Map();
function refreshImPanel() { imPanel.refresh(); }
function addImLine(from, text, outgoing, targetLabel) {
  imPanel.addLine(from, text, outgoing, targetLabel);
  historyAdd('im', outgoing ? `To ${targetLabel}` : (from || 'Someone'), text);
}

// --------------------------------------------------------------------
// Nearby avatars panel (Ctrl+F / People):
// Send TP (StartLure), Receive/Request TP (IM_TELEPORT_REQUEST + accept
// inbound IM_LURE_USER), IM, Voice IM (WebRTC voice or spoken IM), See.
// --------------------------------------------------------------------
const nearbyAvEl = document.getElementById('nearby-av');
const avPendingEl = document.getElementById('av-pending');
const avListEl = document.getElementById('av-list');
const avImBarEl = document.getElementById('av-imbar');
const avImInputEl = document.getElementById('av-im-input');
const avImMicBtn = document.getElementById('av-im-mic');
const avImSendBtn = document.getElementById('av-im-send');
const tpToastEl = document.getElementById('tp-toast');
const avFindEl = document.getElementById('av-find');
const pendingTpOffers = new Map();     // lureId -> { lureId, from, fromId, message }
const pendingTpRequests = new Map();   // fromId -> { fromId, from, message }
const pendingVoiceCalls = new Map();   // sessionId -> { sessionId, from, fromId, channelUri, credentials }
let nearbyImTarget = null;             // { fullId, label, isNPC }
let followAvatarLocalId = null;        // localId camera is orbiting ("See")
let lastNearbyRenderT = 0;
let imVoiceRec = null;
let imVoiceListening = false;

function avatarLabelFor(st) {
  const dn = st.fullId && displayNames.get(st.fullId);
  if (dn) return dn;
  const full = `${st.firstName || ''} ${st.lastName || ''}`.trim();
  return full || (st.fullId ? st.fullId.slice(0, 8) : 'Avatar');
}

function listNearbyAvatars() {
  const out = [];
  for (const [lid, st] of objectState) {
    if (!st?.isAvatar || !st.fullId) continue;
    if (selfAgentId && st.fullId === selfAgentId) continue;
    const mesh = objectMeshes.get(lid);
    const dist = mesh ? mesh.position.distanceTo(playerPos) : Infinity;
    out.push({
      localId: lid,
      fullId: st.fullId,
      label: avatarLabelFor(st),
      isNPC: !!st.isNPC,
      dist,
    });
  }
  out.sort((a, b) => a.dist - b.dist || a.label.localeCompare(b.label));
  return out;
}

function sendImToTarget(target, message) {
  const text = String(message || '').trim();
  if (!target || !text) return;
  if (target.isNPC) {
    addChatLine('System', `${target.label} is an NPC and can't receive IMs -- walk close and talk instead.`);
    return;
  }
  const known = imSessions.get(target.fullId);
  if (known) send({ type: 'im', targetId: target.fullId, message: text, sessionId: known.sessionId, dialog: 17 });
  else send({ type: 'im', targetId: target.fullId, message: text });
  addImLine(null, text, true, target.label);
  if (window.craftWindows && !window.craftWindows.isOpen('implog')) window.craftWindows.toggle('implog');
}

function openInlineIm(av) {
  nearbyImTarget = av;
  if (!avImBarEl || !avImInputEl) return;
  avImBarEl.classList.add('show');
  avImInputEl.placeholder = `IM to ${av.label}…`;
  avImInputEl.focus();
}

function startImDictation() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || !window.isSecureContext || !avImInputEl) {
    flashNotice('Microphone dictation requires HTTPS and browser SpeechRecognition.');
    return;
  }
  if (imVoiceListening && imVoiceRec) { imVoiceRec.stop(); return; }
  if (!imVoiceRec) {
    imVoiceRec = new SR();
    imVoiceRec.lang = SPEECH_LANG;
    imVoiceRec.interimResults = true;
    imVoiceRec.continuous = false;
    imVoiceRec.onresult = (ev) => {
      let text = '';
      for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript;
      avImInputEl.value = text.trim();
    };
    imVoiceRec.onstart = () => {
      imVoiceListening = true;
      if (avImMicBtn) avImMicBtn.classList.add('hi');
    };
    imVoiceRec.onend = () => {
      imVoiceListening = false;
      if (avImMicBtn) avImMicBtn.classList.remove('hi');
      avImInputEl.focus();
    };
    imVoiceRec.onerror = () => {
      imVoiceListening = false;
      if (avImMicBtn) avImMicBtn.classList.remove('hi');
    };
  }
  try { imVoiceRec.start(); } catch {}
}

async function startVoiceIm(av) {
  if (loggedIn && voiceCaps.provision && voiceCaps.signaling) {
    if (!voiceClient) voiceClient = makeVoiceClient();
    if (voiceCaps.chatSession) {
      try {
        flashNotice(`Calling ${av.label}…`);
        await voiceClient.startCall({ peerId: av.fullId, peerName: av.label });
        refreshVoiceUI();
        if (window.craftWindows && !window.craftWindows.isOpen('voice-roster')) window.craftWindows.toggle('voice-roster');
        addChatLine('System', `Voice call started with ${av.label}.`);
        return;
      } catch (e) {
        addChatLine('System', `P2P voice call failed (${e?.message || e}); falling back to spatial voice.`);
      }
    }
    await voiceClient.start({ unmute: true });
    if (voiceClient.state === 'on') {
      voiceClient.setPeerMuted(av.fullId, false);
      refreshVoiceUI();
      if (window.craftWindows && !window.craftWindows.isOpen('voice-roster')) window.craftWindows.toggle('voice-roster');
      flashNotice(`Voice active with ${av.label}`);
      return;
    }
  }
  openInlineIm(av);
  startImDictation();
}

async function answerVoiceCall(inv) {
  pendingVoiceCalls.delete(inv.sessionId);
  renderTpToast();
  refreshNearbyAvatars();
  if (!voiceClient) voiceClient = makeVoiceClient();
  try {
    flashNotice(`Answering call from ${inv.from}…`);
    await voiceClient.startCall({
      peerId: inv.fromId,
      peerName: inv.from,
      sessionId: inv.sessionId,
      channelUri: inv.channelUri,
      credentials: inv.credentials,
      incoming: true,
    });
    refreshVoiceUI();
    if (window.craftWindows && !window.craftWindows.isOpen('voice-roster')) window.craftWindows.toggle('voice-roster');
    addChatLine('System', `In voice call with ${inv.from}.`);
  } catch (e) {
    addChatLine('System', `Could not answer call from ${inv.from}: ${e?.message || e}`);
    flashNotice(`Voice call failed: ${e?.message || e}`);
  }
}

function declineVoiceCall(inv) {
  pendingVoiceCalls.delete(inv.sessionId);
  if (inv.fromId && inv.sessionId) {
    send({ type: 'im', targetId: inv.fromId, message: 'Call declined', dialog: 18, sessionId: inv.sessionId });
  }
  renderTpToast();
  refreshNearbyAvatars();
}

function onIncomingVoiceCall(msg) {
  if (!msg.sessionId) return;
  if (document.pointerLockElement) document.exitPointerLock();
  const inv = {
    sessionId: msg.sessionId,
    from: msg.from || 'Someone',
    fromId: msg.fromId || '',
    channelUri: msg.channelUri || msg.sessionId,
    credentials: msg.credentials || '',
  };
  pendingVoiceCalls.set(inv.sessionId, inv);
  addChatLine('System', `📞 Incoming voice call from ${inv.from} — click Answer to talk.`);
  worldAudio.uiSound('send');
  renderTpToast();
  refreshNearbyAvatars();
}

function seeAvatar(av) {
  if (followAvatarLocalId === av.localId) {
    resetCameraView();
    camPad.yaw = 0;
    camPad.pitch = 0;
    flashNotice('Camera: rear view');
  } else {
    followAvatarLocalId = av.localId;
    cameraMode = 'rear';
    flashNotice(`Viewing ${av.label} (Ctrl+B to return)`);
  }
  refreshNearbyAvatars();
}

function acceptTpOffer(offer) {
  pendingTpOffers.delete(offer.lureId);
  send({ type: 'tp_lure_accept', lureId: offer.lureId });
  const msg = `Accepting teleport from ${offer.from}…`;
  addChatLine('System', msg);
  flashNotice(msg);
  renderTpToast();
  refreshNearbyAvatars();
}

function declineTpOffer(offer) {
  pendingTpOffers.delete(offer.lureId);
  if (offer.fromId) {
    send({ type: 'im', targetId: offer.fromId, message: 'Teleport declined', dialog: 24, sessionId: offer.lureId });
  }
  renderTpToast();
  refreshNearbyAvatars();
}

function approveTpRequest(req) {
  pendingTpRequests.delete(req.fromId);
  send({ type: 'tp_offer', targetId: req.fromId, message: 'Join me here!' });
  const msg = `Teleport offer sent to ${req.from}.`;
  addChatLine('System', msg);
  flashNotice(msg);
  renderTpToast();
  refreshNearbyAvatars();
}

function declineTpRequest(req) {
  pendingTpRequests.delete(req.fromId);
  renderTpToast();
  refreshNearbyAvatars();
}

function renderTpToast() {
  if (!tpToastEl) return;
  tpToastEl.replaceChildren();
  const call = pendingVoiceCalls.values().next().value;
  const offer = pendingTpOffers.values().next().value;
  const req = pendingTpRequests.values().next().value;
  if (!call && !offer && !req) {
    tpToastEl.classList.remove('show');
    return;
  }
  if (call) {
    const t = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = call.from;
    t.append(document.createTextNode('📞 Incoming voice call from '), b);
    const btns = document.createElement('div');
    btns.className = 'av-offer-btns';
    const acc = document.createElement('button');
    acc.type = 'button'; acc.className = 'tbtn av-btn hi'; acc.textContent = '📞 Answer';
    acc.addEventListener('click', () => answerVoiceCall(call));
    const dec = document.createElement('button');
    dec.type = 'button'; dec.className = 'tbtn av-btn'; dec.textContent = 'Decline';
    dec.addEventListener('click', () => declineVoiceCall(call));
    btns.append(acc, dec);
    tpToastEl.append(t, btns);
  } else if (offer) {
    const t = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = offer.from;
    t.append(b, document.createTextNode(` offered a teleport${offer.message ? `: ${offer.message}` : ''}`));
    const btns = document.createElement('div');
    btns.className = 'av-offer-btns';
    const acc = document.createElement('button');
    acc.type = 'button'; acc.className = 'tbtn av-btn hi'; acc.textContent = 'Accept TP';
    acc.addEventListener('click', () => acceptTpOffer(offer));
    const dec = document.createElement('button');
    dec.type = 'button'; dec.className = 'tbtn av-btn'; dec.textContent = 'Decline';
    dec.addEventListener('click', () => declineTpOffer(offer));
    btns.append(acc, dec);
    tpToastEl.append(t, btns);
  } else if (req) {
    const t = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = req.from;
    t.append(b, document.createTextNode(` requested a teleport${req.message ? `: ${req.message}` : ''}`));
    const btns = document.createElement('div');
    btns.className = 'av-offer-btns';
    const acc = document.createElement('button');
    acc.type = 'button'; acc.className = 'tbtn av-btn hi'; acc.textContent = 'Send TP';
    acc.addEventListener('click', () => approveTpRequest(req));
    const dec = document.createElement('button');
    dec.type = 'button'; dec.className = 'tbtn av-btn'; dec.textContent = 'Dismiss';
    dec.addEventListener('click', () => declineTpRequest(req));
    btns.append(acc, dec);
    tpToastEl.append(t, btns);
  }
  tpToastEl.classList.add('show');
}

function onIncomingTpOffer(msg) {
  if (!msg.lureId) return;
  const offer = { lureId: msg.lureId, from: msg.from || 'Someone', fromId: msg.fromId || '', message: msg.message || '' };
  pendingTpOffers.set(offer.lureId, offer);
  addChatLine('System', `${offer.from} offered you a teleport${offer.message ? `: ${offer.message}` : ''} (open Ctrl+P or use Accept TP).`);
  renderTpToast();
  refreshNearbyAvatars();
}

function onIncomingTpRequest(msg) {
  if (!msg.fromId) return;
  const req = { fromId: msg.fromId, from: msg.from || 'Someone', message: msg.message || '' };
  pendingTpRequests.set(req.fromId, req);
  addChatLine('System', `${req.from} requested a teleport to you${req.message ? `: ${req.message}` : ''}.`);
  renderTpToast();
  refreshNearbyAvatars();
}

// Find box shared by People (Ctrl+P) and Friends (Ctrl+F): rows are
// filtered to names containing the text and the match is highlighted.
function peopleFindQuery(el) {
  return (el && el.value || '').trim().toLowerCase();
}
function highlightInto(el, text, q) {
  el.replaceChildren();
  const i = q ? text.toLowerCase().indexOf(q) : -1;
  if (i < 0) { el.textContent = text; return; }
  const m = document.createElement('mark');
  m.textContent = text.slice(i, i + q.length);
  el.append(text.slice(0, i), m, text.slice(i + q.length));
}

function refreshNearbyAvatars() {
  if (!avListEl || !avPendingEl) return;
  lastNearbyRenderT = performance.now();
  avPendingEl.replaceChildren();
  for (const call of pendingVoiceCalls.values()) {
    const card = document.createElement('div');
    card.className = 'av-offer';
    const txt = document.createElement('div');
    txt.className = 'av-offer-txt';
    txt.textContent = `📞 Incoming voice call from ${call.from}`;
    const btns = document.createElement('div');
    btns.className = 'av-offer-btns';
    const acc = document.createElement('button');
    acc.type = 'button'; acc.className = 'tbtn av-btn hi'; acc.textContent = '📞 Answer';
    acc.addEventListener('click', () => answerVoiceCall(call));
    const dec = document.createElement('button');
    dec.type = 'button'; dec.className = 'tbtn av-btn'; dec.textContent = 'Decline';
    dec.addEventListener('click', () => declineVoiceCall(call));
    btns.append(acc, dec);
    card.append(txt, btns);
    avPendingEl.appendChild(card);
  }
  for (const offer of pendingTpOffers.values()) {
    const card = document.createElement('div');
    card.className = 'av-offer';
    const txt = document.createElement('div');
    txt.className = 'av-offer-txt';
    txt.textContent = `TP offer from ${offer.from}${offer.message ? `: ${offer.message}` : ''}`;
    const btns = document.createElement('div');
    btns.className = 'av-offer-btns';
    const acc = document.createElement('button');
    acc.type = 'button'; acc.className = 'tbtn av-btn hi'; acc.textContent = 'Accept TP';
    acc.addEventListener('click', () => acceptTpOffer(offer));
    const dec = document.createElement('button');
    dec.type = 'button'; dec.className = 'tbtn av-btn'; dec.textContent = 'Decline';
    dec.addEventListener('click', () => declineTpOffer(offer));
    btns.append(acc, dec);
    card.append(txt, btns);
    avPendingEl.appendChild(card);
  }
  for (const req of pendingTpRequests.values()) {
    const card = document.createElement('div');
    card.className = 'av-offer';
    const txt = document.createElement('div');
    txt.className = 'av-offer-txt';
    txt.textContent = `${req.from} asked for a teleport`;
    const btns = document.createElement('div');
    btns.className = 'av-offer-btns';
    const acc = document.createElement('button');
    acc.type = 'button'; acc.className = 'tbtn av-btn hi'; acc.textContent = 'Send TP';
    acc.addEventListener('click', () => approveTpRequest(req));
    const dec = document.createElement('button');
    dec.type = 'button'; dec.className = 'tbtn av-btn'; dec.textContent = 'Dismiss';
    dec.addEventListener('click', () => declineTpRequest(req));
    btns.append(acc, dec);
    card.append(txt, btns);
    avPendingEl.appendChild(card);
  }

  const avQ = peopleFindQuery(avFindEl);
  const avs = listNearbyAvatars().filter((av) => !avQ || av.label.toLowerCase().includes(avQ));
  avListEl.replaceChildren();
  if (!avs.length) {
    const empty = document.createElement('div');
    empty.className = 'av-empty';
    empty.textContent = avQ ? `Nobody nearby matches "${avQ}".` : 'No other avatars nearby.';
    avListEl.appendChild(empty);
    return;
  }
  for (const av of avs) {
    const row = document.createElement('div');
    row.className = 'av-row' + (followAvatarLocalId === av.localId ? ' viewing' : '');
    const meta = document.createElement('div');
    meta.className = 'av-meta';
    const nm = document.createElement('span');
    nm.className = 'av-name';
    highlightInto(nm, av.label, avQ);
    nm.title = av.label;
    const ds = document.createElement('span');
    ds.className = 'av-dist';
    ds.textContent = Number.isFinite(av.dist) ? `${Math.round(av.dist)}m` : '?';
    meta.append(nm, ds);
    if (av.isNPC) {
      const tag = document.createElement('span');
      tag.className = 'av-tag';
      tag.textContent = 'NPC';
      meta.appendChild(tag);
    }
    const acts = document.createElement('div');
    acts.className = 'av-acts';

    const sendTpBtn = document.createElement('button');
    sendTpBtn.type = 'button'; sendTpBtn.className = 'tbtn av-btn'; sendTpBtn.textContent = 'Send TP';
    sendTpBtn.title = `Offer teleport to ${av.label}`;
    sendTpBtn.disabled = av.isNPC;
    sendTpBtn.addEventListener('click', () => {
      send({ type: 'tp_offer', targetId: av.fullId, message: 'Join me here!' });
      const msg = `Teleport offer sent to ${av.label}.`;
      addChatLine('System', msg);
      flashNotice(msg);
    });

    const offerFromPeer = [...pendingTpOffers.values()].find((o) => o.fromId === av.fullId);
    const recvTpBtn = document.createElement('button');
    recvTpBtn.type = 'button';
    recvTpBtn.className = 'tbtn av-btn' + (offerFromPeer ? ' hi' : '');
    recvTpBtn.textContent = offerFromPeer ? 'Accept TP' : 'Req TP';
    recvTpBtn.title = offerFromPeer ? `Accept teleport from ${av.label}` : `Request teleport from ${av.label}`;
    recvTpBtn.disabled = av.isNPC && !offerFromPeer;
    recvTpBtn.addEventListener('click', () => {
      if (offerFromPeer) { acceptTpOffer(offerFromPeer); return; }
      send({ type: 'tp_request', targetId: av.fullId, message: 'Can I teleport to you?' });
      const msg = `Teleport request sent to ${av.label}.`;
      addChatLine('System', msg);
      flashNotice(msg);
    });

    const imBtn = document.createElement('button');
    imBtn.type = 'button'; imBtn.className = 'tbtn av-btn'; imBtn.textContent = 'IM';
    imBtn.title = `Send instant message to ${av.label}`;
    imBtn.disabled = av.isNPC;
    imBtn.addEventListener('click', () => openInlineIm(av));

    const canVoice = loggedIn && voiceCaps.provision && voiceCaps.signaling;
    const voiceBtnRow = document.createElement('button');
    voiceBtnRow.type = 'button'; voiceBtnRow.className = 'tbtn av-btn'; voiceBtnRow.textContent = 'Voice';
    voiceBtnRow.title = canVoice ? `Talk with ${av.label} on voice` : `Dictate an IM to ${av.label}`;
    voiceBtnRow.disabled = av.isNPC;
    voiceBtnRow.addEventListener('click', () => { startVoiceIm(av); });

    const seeBtn = document.createElement('button');
    seeBtn.type = 'button';
    seeBtn.className = 'tbtn av-btn' + (followAvatarLocalId === av.localId ? ' hi' : '');
    seeBtn.textContent = followAvatarLocalId === av.localId ? 'Back' : 'See';
    seeBtn.title = followAvatarLocalId === av.localId ? 'Return camera to your avatar (Ctrl+B)' : `Look at ${av.label}`;
    seeBtn.addEventListener('click', () => seeAvatar(av));

    acts.append(sendTpBtn, recvTpBtn, imBtn, voiceBtnRow, seeBtn);
    row.append(meta, acts);
    avListEl.appendChild(row);
  }
}

function maybeRefreshNearbyAvatars() {
  if (!window.craftWindows?.isOpen('nearby-av')) return;
  if (performance.now() - lastNearbyRenderT < 900) return;
  refreshNearbyAvatars();
}

if (nearbyAvEl) {
  nearbyAvEl.addEventListener('win-open', () => refreshNearbyAvatars());
}
if (avImSendBtn && avImInputEl) {
  const submitInlineIm = () => {
    if (!nearbyImTarget) return;
    const text = avImInputEl.value.trim();
    if (!text) return;
    sendImToTarget(nearbyImTarget, text);
    avImInputEl.value = '';
  };
  avImSendBtn.addEventListener('click', submitInlineIm);
  avImInputEl.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); submitInlineIm(); }
    else if (e.key === 'Escape') { avImInputEl.blur(); }
  });
}
if (avImMicBtn) avImMicBtn.addEventListener('click', startImDictation);
if (avFindEl) avFindEl.addEventListener('input', () => refreshNearbyAvatars());

// --------------------------------------------------------------------
// Friends panel (Ctrl+F): buddy list from the login reply, online state from
// the sim's Online/OfflineNotification, names from UUIDNameReply or display
// names. Find box, highlight, "Online" filter (remembered per browser).
// --------------------------------------------------------------------
const friendsPanelEl = document.getElementById('friends-panel');
const frListEl = document.getElementById('fr-list');
const frFindEl = document.getElementById('fr-find');
const frOnlineEl = document.getElementById('fr-online-only');
const frCountEl = document.getElementById('fr-count');
const frImBarEl = document.getElementById('fr-imbar');
const frImInputEl = document.getElementById('fr-im-input');
const frImSendBtn = document.getElementById('fr-im-send');
const FR_ONLINE_KEY = 'craftstorm-friends-online-only';
let friendsList = [];          // [{ id, name, online }]
let friendsLoadedAt = 0;
let friendImTarget = null;     // { fullId, label, isNPC: false }
if (frOnlineEl) { try { frOnlineEl.checked = localStorage.getItem(FR_ONLINE_KEY) === '1'; } catch {} }

// Friend entering / leaving the grid, in local chat: italic, green when
// they come online, grey-orange when they leave.
function addPresenceLine(name, online) {
  if (!chatlog) return;
  const div = document.createElement('div');
  div.className = 'presence-line ' + (online ? 'presence-on' : 'presence-off');
  div.textContent = `${name} ${online ? 'is online' : 'is offline'}.`;
  historyAdd('sys', '', div.textContent);
  chatlog.appendChild(div);
  chatlog.scrollTop = chatlog.scrollHeight;
}

function friendLabel(f) {
  return (displayNames.get(f.id) || f.name || '').trim() || `(${String(f.id).slice(0, 8)}…)`;
}

function setFriends(list) {
  const prev = new Map(friendsList.map((f) => [f.id, !!f.online]));
  const now = performance.now();
  if (!friendsLoadedAt) friendsLoadedAt = now;
  friendsList = Array.isArray(list) ? list.filter((f) => f && f.id) : [];
  // Firestorm-style "X is online" notices, but not for the burst of
  // notifications the sim sends right after login.
  if (now - friendsLoadedAt > 10000) {
    for (const f of friendsList) {
      if (prev.has(f.id) && prev.get(f.id) !== !!f.online) {
        addPresenceLine(friendLabel(f), !!f.online);
      }
    }
  }
  refreshFriends();
}

function refreshFriends() {
  if (!frListEl) return;
  const q = peopleFindQuery(frFindEl);
  const onlineOnly = !!frOnlineEl?.checked;
  const all = friendsList.map((f) => ({ ...f, label: friendLabel(f) }));
  const onlineCount = all.filter((f) => f.online).length;
  if (frCountEl) frCountEl.textContent = `${onlineCount}/${all.length} online`;
  const rows = all
    .filter((f) => (!onlineOnly || f.online) && (!q || f.label.toLowerCase().includes(q)))
    .sort((x, y) => (Number(!!y.online) - Number(!!x.online)) || x.label.localeCompare(y.label));
  frListEl.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'av-empty';
    empty.textContent = !all.length ? (friendsLoadedAt ? 'No friends on this grid yet.' : 'Friends list not loaded yet (log in again).')
      : q ? `No friend matches "${q}".` : 'No friends online.';
    frListEl.appendChild(empty);
    return;
  }
  for (const f of rows) {
    const target = { fullId: f.id, label: f.label, isNPC: false };
    const row = document.createElement('div');
    row.className = 'av-row' + (f.online ? '' : ' offline');
    const meta = document.createElement('div');
    meta.className = 'av-meta';
    const dot = document.createElement('span');
    dot.className = 'fr-dot' + (f.online ? ' on' : '');
    dot.title = f.online ? 'Online' : 'Offline';
    const nm = document.createElement('span');
    nm.className = 'av-name';
    highlightInto(nm, f.label, q);
    nm.title = f.label;
    meta.append(dot, nm);
    const acts = document.createElement('div');
    acts.className = 'av-acts';
    const imBtn = document.createElement('button');
    imBtn.type = 'button'; imBtn.className = 'tbtn av-btn'; imBtn.textContent = 'IM';
    imBtn.title = f.online ? `Send instant message to ${f.label}` : `Send an offline IM to ${f.label}`;
    imBtn.addEventListener('click', () => {
      friendImTarget = target;
      if (!frImBarEl || !frImInputEl) return;
      frImBarEl.classList.add('show');
      frImInputEl.placeholder = `IM to ${f.label}…`;
      frImInputEl.focus();
    });
    const sendTpBtn = document.createElement('button');
    sendTpBtn.type = 'button'; sendTpBtn.className = 'tbtn av-btn'; sendTpBtn.textContent = 'Send TP';
    sendTpBtn.title = `Offer teleport to ${f.label}`;
    sendTpBtn.disabled = !f.online;
    sendTpBtn.addEventListener('click', () => {
      send({ type: 'tp_offer', targetId: f.id, message: 'Join me here!' });
      const msg = `Teleport offer sent to ${f.label}.`;
      addChatLine('System', msg);
      flashNotice(msg);
    });
    const reqTpBtn = document.createElement('button');
    reqTpBtn.type = 'button'; reqTpBtn.className = 'tbtn av-btn'; reqTpBtn.textContent = 'Req TP';
    reqTpBtn.title = `Request teleport from ${f.label}`;
    reqTpBtn.disabled = !f.online;
    reqTpBtn.addEventListener('click', () => {
      send({ type: 'tp_request', targetId: f.id, message: 'Can I teleport to you?' });
      const msg = `Teleport request sent to ${f.label}.`;
      addChatLine('System', msg);
      flashNotice(msg);
    });
    acts.append(imBtn, sendTpBtn, reqTpBtn);
    row.append(meta, acts);
    frListEl.appendChild(row);
  }
}

function togglePeopleWindow(id, findEl) {
  const w = window.craftWindows;
  if (!w) return;
  w.toggle(id);
  if (w.isOpen(id)) { if (findEl) { findEl.focus(); findEl.select(); } }
  else if (findEl && document.activeElement === findEl) findEl.blur();
}

if (friendsPanelEl) friendsPanelEl.addEventListener('win-open', () => refreshFriends());
if (frFindEl) frFindEl.addEventListener('input', () => refreshFriends());
if (frOnlineEl) {
  frOnlineEl.addEventListener('change', () => {
    try { localStorage.setItem(FR_ONLINE_KEY, frOnlineEl.checked ? '1' : '0'); } catch {}
    refreshFriends();
  });
}
if (frImSendBtn && frImInputEl) {
  const submitFriendIm = () => {
    if (!friendImTarget) return;
    const text = frImInputEl.value.trim();
    if (!text) return;
    sendImToTarget(friendImTarget, text);
    frImInputEl.value = '';
  };
  frImSendBtn.addEventListener('click', submitFriendIm);
  frImInputEl.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); submitFriendIm(); }
    else if (e.key === 'Escape') { frImInputEl.blur(); }
  });
}

// Resolve a person (avatar or NPC) to a UUID from streamed state: display
// names first, then avatar first/last names. Returns {uuid, label, isNPC}.
function resolveImTarget(q) {
  const cands = [];
  const seen = new Set();
  const consider = (uuid, label, isNPC) => {
    if (!uuid || seen.has(uuid)) return;
    seen.add(uuid);
    const lq = label.toLowerCase();
    if (lq === q) cands.push({ score: 0, uuid, label, isNPC });
    else if (lq.includes(q)) cands.push({ score: 1, uuid, label, isNPC });
  };
  for (const [uuid, name] of displayNames) {
    if (name) consider(uuid, name, false);
  }
  for (const [, st] of objectState) {
    if (!st?.isAvatar || !st.fullId) continue;
    const full = `${st.firstName || ''} ${st.lastName || ''}`.trim();
    if (full) consider(st.fullId, full, (st.lastName || '').toLowerCase() === 'npc');
  }
  cands.sort((a, b) => a.score - b.score);
  return cands.length ? cands[0] : null;
}

// --------------------------------------------------------------------
// Login form
// --------------------------------------------------------------------
const loginDiv = document.getElementById('login');
const loginForm = document.getElementById('login-form');
const loginStatus = document.getElementById('login-status');
const loginSubmitButton = document.getElementById('login-submit');
const startTypeSelect = document.getElementById('start-type');

// Pre-fill the login form from the page URL, e.g.
//   /?grid=http://host:8002/&first=Jane&last=Doe&region=Medieval%20Castle&x=128&y=128&z=40
// and start=last|home|custom picks the start location (last ignores region and coordinates).
// The password is deliberately never read from the URL.
{
  const q = new URLSearchParams(location.search);
  const fill = (param, id) => { if (q.has(param)) document.getElementById(id).value = q.get(param); };
  fill('grid', 'login-uri'); fill('first', 'first'); fill('last', 'last');
  fill('region', 'region-name');
  fill('x', 'start-x'); fill('y', 'start-y'); fill('z', 'start-z');
  if (q.has('region')) startTypeSelect.value = 'custom';
  // start=last | home | custom: where to log in. "last" ignores region/x/y/z and uses the grid's last location.
  const start = q.get('start');
  if (start === 'last' || start === 'home' || start === 'custom') startTypeSelect.value = start;
}
const startCoordsRow = document.getElementById('start-coords-row');
if (startTypeSelect && startCoordsRow) {
  startTypeSelect.addEventListener('change', () => {
    startCoordsRow.style.display = startTypeSelect.value === 'custom' ? 'flex' : 'none';
  });
}

function setLoginStatus(msg) {
  if (loginStatus) loginStatus.textContent = msg;
}

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  // The login form is hidden after a successful login, but its focused submit
  // control can still receive Enter in some browsers.  A second submission
  // closes the live socket, and the bridge correctly treats that close as a
  // logout -- which looked like an unexpected teleport back to the spawn.
  if (loggedIn || loginInProgress) {
    console.warn('[craftstorm] ignoring duplicate login submit while login is active');
    return;
  }
  setLoginInProgress(true);
  bridge.close();
  setLoginStatus('Connecting to bridge...');
  try {
    await connectBridge();
  } catch (err) {
    setLoginInProgress(false);
    setLoginStatus('Could not reach the bridge at ' + location.host + '. Is bridge.py running?');
    return;
  }
  setLoginStatus('Logging in...');

  const loginUriInput = document.getElementById('login-uri');
  const resolvedGrid = resolveGridUri(loginUriInput ? loginUriInput.value : '');
  if (loginUriInput && resolvedGrid) {
    loginUriInput.value = resolvedGrid;
    saveLoginGrid(resolvedGrid);
  }
  const region = document.getElementById('region-name')?.value.trim() || 'SynthSim';
  rememberGridRegion(resolvedGrid, region);
  currentRegionName = region;
  const startType = startTypeSelect ? startTypeSelect.value : 'custom';
  const startX = parseFloat(document.getElementById('start-x')?.value) || 128;
  const startY = parseFloat(document.getElementById('start-y')?.value) || 128;
  const startZ = parseFloat(document.getElementById('start-z')?.value) || 25;

  if (startType === 'custom') {
    customStartPos = new THREE.Vector3(startX, startZ, -startY);
    playerPos.copy(customStartPos);
  } else {
    customStartPos = null;
  }
  updateHudStats();

  lastLoginRequest = {
    type: 'login',
    pageHost: location.hostname,   // bridge: can a site be framed on this page?
    loginUri: resolvedGrid || (loginUriInput ? loginUriInput.value.trim() : ''),
    first: document.getElementById('first').value.trim(),
    last: document.getElementById('last').value.trim(),
    passwd: document.getElementById('passwd').value,
    region,
    startType,
    startX,
    startY,
    startZ,
  };
  send(lastLoginRequest);
  // The bridge gates which objects it streams by distance, so tell it what the
  // slider is set to before the region starts arriving.
  sendDrawDistance();
});

// Saved accounts, the way Firestorm keeps them: grid + name + the hashed
// credential ("$1$" + MD5 of the password, made by the bridge), never the
// password itself. Shown as pills on the login form; one click logs in.
// The hash still logs in to that account, so it only lives in this browser's
// localStorage, like Firestorm's file on the user's own disk.
const SAVED_ACCOUNTS_KEY = 'craftstorm-saved-accounts';
const SAVED_ACCOUNTS_MAX = 12;

function loadSavedAccounts() {
  try {
    const v = JSON.parse(localStorage.getItem(SAVED_ACCOUNTS_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x) => x && x.first && x.grid) : [];
  } catch { return []; }
}
function storeSavedAccounts(list) {
  try { localStorage.setItem(SAVED_ACCOUNTS_KEY, JSON.stringify(list.slice(0, SAVED_ACCOUNTS_MAX))); } catch {}
}
function savedAccountKey(x) {
  return `${gridHostKey(x.grid)}|${String(x.first).toLowerCase()}|${String(x.last).toLowerCase()}`;
}
function gridLabel(uri) {
  const k = gridHostKey(uri);
  for (const [alias, full] of Object.entries(GRID_ALIASES)) {
    if (gridHostKey(full) === k) return alias;
  }
  return k;
}

function saveAccountAfterLogin(msg) {
  const req = lastLoginRequest;
  if (!req || !msg.credential) return;
  if (!document.getElementById('save-account')?.checked) return;
  const entry = {
    grid: req.loginUri, first: req.first, last: req.last, cred: msg.credential,
    region: req.region, startType: req.startType,
    x: req.startX, y: req.startY, z: req.startZ, t: Date.now(),
  };
  const key = savedAccountKey(entry);
  const list = loadSavedAccounts().filter((x) => savedAccountKey(x) !== key);
  list.unshift(entry);
  storeSavedAccounts(list);
  renderSavedAccounts();
}

function loginWithSavedAccount(acc) {
  const set = (id, v) => { const el = document.getElementById(id); if (el && v != null) el.value = v; };
  set('login-uri', acc.grid); set('first', acc.first); set('last', acc.last);
  set('passwd', acc.cred); set('region-name', acc.region);
  set('start-x', acc.x); set('start-y', acc.y); set('start-z', acc.z);
  // Like Firestorm's default: back where the avatar last logged out.
  if (startTypeSelect) {
    startTypeSelect.value = 'last';
    startTypeSelect.dispatchEvent(new Event('change'));
  }
  try { syncGridUi(false); } catch {}
  loginForm.requestSubmit();
}

function renderSavedAccounts() {
  const box = document.getElementById('saved-accounts');
  if (!box) return;
  box.replaceChildren();
  for (const acc of loadSavedAccounts()) {
    const pill = document.createElement('span');
    pill.className = 'account-pill';
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'grid-chip';
    go.textContent = `${acc.first} ${acc.last} · ${gridLabel(acc.grid)}`;
    go.title = `Log in as ${acc.first} ${acc.last} on ${acc.grid}, at the last location`;
    go.addEventListener('click', () => loginWithSavedAccount(acc));
    const forget = document.createElement('button');
    forget.type = 'button';
    forget.className = 'grid-chip forget';
    forget.textContent = '×';
    forget.title = `Forget ${acc.first} ${acc.last} and its password`;
    forget.addEventListener('click', () => {
      const key = savedAccountKey(acc);
      storeSavedAccounts(loadSavedAccounts().filter((x) => savedAccountKey(x) !== key));
      renderSavedAccounts();
    });
    pill.append(go, forget);
    box.appendChild(pill);
  }
}
queueMicrotask(renderSavedAccounts);

// Log out: closing the socket is a logout for the bridge (it sends the sim a
// LogoutRequest). Drop the login first so no auto-reconnect starts, then
// reload for a clean page with the login form and the saved-account pills.
document.getElementById('hud-logout-btn')?.addEventListener('click', () => {
  lastLoginRequest = null;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  loggedIn = false;
  try { bridge.close(); } catch {}
  setTimeout(() => location.reload(), 300);
});

// Remember-last-location (opt-in): while logged in, the sim's own position
// for us is saved every few seconds; with the checkbox on, the next login
// starts from that saved spot as a web-side "custom" start. Same localStorage
// pattern as sex/draw-distance. URL ?start=/region params still
// win (they apply after this prefill).
const LAST_LOC_KEY = 'craftstorm-last-location';
const REMEMBER_LOC_KEY = 'craftstorm-remember-loc';
let lastLocSaveT = 0;
function isRememberLocOn() {
  try { return document.getElementById('remember-loc')?.checked
    || localStorage.getItem(REMEMBER_LOC_KEY) === '1'; } catch { return false; }
}
function saveLastLocation(nowMs) {
  try {
    if (!loggedIn || !haveServerPos) return;
    if (nowMs - lastLocSaveT < 10000) return;
    lastLocSaveT = nowMs;
    const s = threeToSim(serverPlayerPos);
    if (!s.every(Number.isFinite)) return;
    localStorage.setItem(LAST_LOC_KEY, JSON.stringify({
      region: currentRegionName, x: +s[0].toFixed(1), y: +s[1].toFixed(1), z: +s[2].toFixed(1),
    }));
  } catch {}
}
function prefillLastLocation() {
  try {
    const box = document.getElementById('remember-loc');
    const remembered = localStorage.getItem(REMEMBER_LOC_KEY) === '1';
    if (box && remembered) box.checked = true;
    if (!remembered) return;
    const raw = localStorage.getItem(LAST_LOC_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || !Number.isFinite(saved.x) || !Number.isFinite(saved.y) || !Number.isFinite(saved.z)) return;
    if (saved.region) {
      const reg = document.getElementById('region-name');
      if (reg) reg.value = saved.region;
    }
    const setN = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
    setN('start-x', saved.x); setN('start-y', saved.y); setN('start-z', saved.z);
    if (startTypeSelect) { startTypeSelect.value = 'custom'; startTypeSelect.dispatchEvent(new Event('change')); }
  } catch {}
}
document.getElementById('remember-loc')?.addEventListener('change', (e) => {
  try { localStorage.setItem(REMEMBER_LOC_KEY, e.target.checked ? '1' : '0'); } catch {}
});
prefillLastLocation();

// --------------------------------------------------------------------
// Grid aliases, remembered grid, and live region autocompletion (1st mask)
// --------------------------------------------------------------------
const GRID_ALIASES = {
  craft: 'http://craft-world.org:8002/',
  'craft-world': 'http://craft-world.org:8002/',
  'craft-world:8002': 'http://craft-world.org:8002/',
  'http://craft-world:8002': 'http://craft-world.org:8002/',
  craftsim: 'http://craft.edu3d.it:9203/',
  edu3d: 'http://craft.edu3d.it:9203/',
  osgrid: 'http://login.osgrid.org/',
  kitely: 'http://grid.kitely.com:8002/',
  wolf: 'http://grid.wolfterritories.org:8002/',
};
const GRID_SEEDS = {
  'craft.edu3d.it:9203': ['PKC', 'pakkio2', 'Nexus', 'Sandbox'],
  'craft-world.org:8002': ['Medieval Castle', 'Medieval Gdr', 'Craft', 'Welcome'],
};
const LOGIN_GRID_KEY = 'craftstorm-login-grid';
const GRID_REGIONS_KEY = 'craftstorm-grid-regions';
const remoteGridRegions = new Map();  // gridKey -> string[]

function resolveGridUri(raw) {
  const s = (raw || '').trim();
  if (!s) return '';
  const key = s.replace(/\/+$/, '').toLowerCase();
  if (GRID_ALIASES[key]) return GRID_ALIASES[key];
  return /^https?:\/\//i.test(s) ? s : `http://${s}`;
}
function gridHostKey(raw) {
  const u = resolveGridUri(raw);
  try { return new URL(u).host.toLowerCase(); } catch { return u.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase(); }
}
function saveLoginGrid(uri) {
  const resolved = resolveGridUri(uri);
  if (!resolved) return;
  try { localStorage.setItem(LOGIN_GRID_KEY, resolved); } catch {}
}
function loadGridRegionsMap() {
  try { return JSON.parse(localStorage.getItem(GRID_REGIONS_KEY) || '{}') || {}; } catch { return {}; }
}
function rememberGridRegion(gridUri, regionName) {
  const gkey = gridHostKey(gridUri);
  const name = (regionName || '').trim();
  if (!gkey || !name) return;
  const map = loadGridRegionsMap();
  const arr = Array.isArray(map[gkey]) ? map[gkey] : [];
  if (!arr.some((x) => x.toLowerCase() === name.toLowerCase())) {
    arr.push(name);
    arr.sort((a, b) => a.localeCompare(b));
    map[gkey] = arr.slice(0, 300);
    try { localStorage.setItem(GRID_REGIONS_KEY, JSON.stringify(map)); } catch {}
  }
}
function regionsForGrid(gridUri) {
  const gkey = gridHostKey(gridUri);
  const seen = new Map();
  const add = (n) => {
    const t = (n || '').trim();
    if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  };
  for (const n of GRID_SEEDS[gkey] || []) add(n);
  const saved = loadGridRegionsMap()[gkey] || [];
  for (const n of saved) add(n);
  for (const n of remoteGridRegions.get(gkey) || []) add(n);
  try {
    for (const r of JSON.parse(localStorage.getItem('craftstorm.knownRegions') || '[]')) add(r?.name);
  } catch {}
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

const loginUriEl = document.getElementById('login-uri');
const gridAliasHintEl = document.getElementById('grid-alias-hint');
const gridChipsEl = document.getElementById('grid-chips');
const regionNameEl = document.getElementById('region-name');
const regionPresetsEl = document.getElementById('region-presets');
const regionAcEl = document.getElementById('region-ac');
let regionAcIdx = -1;

function syncGridUi(fetchRemote = false) {
  if (!loginUriEl) return;
  const raw = loginUriEl.value.trim();
  const resolved = resolveGridUri(raw);
  const gkey = gridHostKey(resolved);
  if (gridAliasHintEl) {
    const isAlias = raw && GRID_ALIASES[raw.replace(/\/+$/, '').toLowerCase()];
    gridAliasHintEl.textContent = isAlias ? `→ ${resolved}` : '';
  }
  if (gridChipsEl) {
    for (const btn of gridChipsEl.querySelectorAll('.grid-chip')) {
      const alias = btn.dataset.grid || '';
      btn.classList.toggle('on', gridHostKey(alias) === gkey);
    }
  }
  refreshRegionDatalist(resolved);
  if (fetchRemote && gkey) {
    fetch(`/known_regions?grid=${encodeURIComponent(resolved)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && Array.isArray(d.regions)) {
          remoteGridRegions.set(gkey, d.regions);
          refreshRegionDatalist(resolved);
        }
      })
      .catch(() => {});
  }
}

function refreshRegionDatalist(gridUri) {
  const names = regionsForGrid(gridUri || (loginUriEl ? loginUriEl.value : ''));
  if (regionPresetsEl) {
    regionPresetsEl.replaceChildren();
    for (const n of names) {
      const o = document.createElement('option');
      o.value = n;
      regionPresetsEl.appendChild(o);
    }
  }
}

function closeRegionAc() {
  if (regionAcEl) { regionAcEl.classList.remove('show'); regionAcEl.replaceChildren(); }
  regionAcIdx = -1;
}
function renderRegionAc() {
  if (!regionNameEl || !regionAcEl) return;
  const q = regionNameEl.value.trim().toLowerCase();
  const all = regionsForGrid(loginUriEl ? loginUriEl.value : '');
  const prefix = all.filter((n) => !q || n.toLowerCase().startsWith(q));
  const substr = q ? all.filter((n) => !n.toLowerCase().startsWith(q) && n.toLowerCase().includes(q)) : [];
  const matches = [...prefix, ...substr].slice(0, 12);
  regionAcEl.replaceChildren();
  if (!matches.length) { closeRegionAc(); return; }
  regionAcIdx = -1;
  matches.forEach((name, idx) => {
    const item = document.createElement('div');
    item.className = 'ac-item';
    item.textContent = name;
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      regionNameEl.value = name;
      closeRegionAc();
    });
    item.dataset.idx = String(idx);
    regionAcEl.appendChild(item);
  });
  regionAcEl.classList.add('show');
}

if (loginUriEl) {
  try {
    const savedGrid = localStorage.getItem(LOGIN_GRID_KEY);
    if (savedGrid) loginUriEl.value = savedGrid;
  } catch {}
  loginUriEl.addEventListener('input', () => syncGridUi(false));
  loginUriEl.addEventListener('change', () => {
    const resolved = resolveGridUri(loginUriEl.value);
    if (resolved) {
      loginUriEl.value = resolved;
      saveLoginGrid(resolved);
    }
    syncGridUi(true);
  });
  loginUriEl.addEventListener('blur', () => {
    const resolved = resolveGridUri(loginUriEl.value);
    if (resolved && resolved !== loginUriEl.value.trim()) {
      loginUriEl.value = resolved;
      saveLoginGrid(resolved);
      syncGridUi(true);
    }
  });
}
if (gridChipsEl && loginUriEl) {
  for (const btn of gridChipsEl.querySelectorAll('.grid-chip')) {
    btn.addEventListener('click', () => {
      const resolved = resolveGridUri(btn.dataset.grid || '');
      if (!resolved) return;
      loginUriEl.value = resolved;
      saveLoginGrid(resolved);
      syncGridUi(true);
      const seeds = regionsForGrid(resolved);
      if (regionNameEl && seeds.length && !seeds.some((n) => n.toLowerCase() === regionNameEl.value.trim().toLowerCase())) {
        regionNameEl.value = seeds[0];
      }
    });
  }
}
if (regionNameEl) {
  regionNameEl.addEventListener('focus', () => renderRegionAc());
  regionNameEl.addEventListener('input', () => renderRegionAc());
  regionNameEl.addEventListener('blur', () => setTimeout(closeRegionAc, 120));
  regionNameEl.addEventListener('keydown', (e) => {
    if (!regionAcEl || !regionAcEl.classList.contains('show')) return;
    const items = regionAcEl.querySelectorAll('.ac-item');
    if (!items.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      regionAcIdx = (regionAcIdx + 1) % items.length;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      regionAcIdx = (regionAcIdx - 1 + items.length) % items.length;
    } else if (e.key === 'Enter' && regionAcIdx >= 0) {
      e.preventDefault();
      regionNameEl.value = items[regionAcIdx].textContent;
      closeRegionAc();
      return;
    } else if (e.key === 'Escape') {
      closeRegionAc();
      return;
    } else {
      return;
    }
    items.forEach((it, i) => it.classList.toggle('sel', i === regionAcIdx));
  });
}
syncGridUi(true);

// Draw distance: the bridge holds back anything further than this and releases
// what is left nearest-first, so this is a live streaming budget rather than a
// render-side fog setting. Dragging it down also kills objects already sent.
const drawDistanceInput = document.getElementById('draw-distance');
const drawDistanceValue = document.getElementById('draw-distance-value');
const DRAW_DISTANCE_STORAGE_KEY = 'craftstorm-draw-distance';
// Remember the slider across reloads; default 20m for heavy regions (see the
// slider element's own default).
try {
  const saved = Number(localStorage.getItem(DRAW_DISTANCE_STORAGE_KEY));
  if (Number.isFinite(saved) && saved >= 10 && saved <= 256) drawDistanceInput.value = String(saved);
} catch {}
drawDistanceValue.textContent = `${drawDistanceInput.value}m`;

function sendDrawDistance() {
  const meters = Number(drawDistanceInput.value);
  drawDistanceValue.textContent = `${meters}m`;
  // Local gate first: instant, no round trip -- the next cull pass hides
  // everything beyond it, which is what makes the slider feel alive even
  // while the tab is struggling.
  DRAW_DISTANCE = meters;
  try { localStorage.setItem(DRAW_DISTANCE_STORAGE_KEY, String(meters)); } catch {}
  send({ type: 'set_draw_distance', meters });
}

drawDistanceInput.addEventListener('input', () => {
  drawDistanceValue.textContent = `${drawDistanceInput.value}m`;
  // Live local response on every drag tick (visibility flags only -- no
  // restream, so this stays cheap); the bridge push waits for release.
  DRAW_DISTANCE = Number(drawDistanceInput.value) || DRAW_DISTANCE;
  try { localStorage.setItem(DRAW_DISTANCE_STORAGE_KEY, String(drawDistanceInput.value)); } catch {}
});
// Only push on release: every change restreams the scene, and firing that on
// each pixel of drag would queue hundreds of full rebuilds.
drawDistanceInput.addEventListener('change', sendDrawDistance);

// Scene brightness is fixed at the top of the range the old slider offered.
// That control existed because a region with no usable terrain textures (see
// applyRealTerrainTextures) left the ground flat and hard to read under the
// fallback lighting -- but in practice it was dragged straight to maximum and
// left there, so the slider was a step between every user and the only
// setting they wanted. Pinned here instead, with the storage key dropped so a
// dimmer value remembered from an earlier session cannot resurrect itself
// with no control left to undo it.
// 1.2 since 2026-11-04 (was 2.5, which clipped bright interiors to white;
// chosen side by side against the desktop viewer, with shadows on).
// ?exposure=N (0.5-4) overrides it.
const SCENE_EXPOSURE = (() => {
  const v = Number(new URLSearchParams(location.search).get('exposure'));
  return Number.isFinite(v) && v >= 0.5 && v <= 4 ? v : 1.2;
})();
renderer.toneMappingExposure = SCENE_EXPOSURE;

// Manual time of day. This grid's OpenSim build has no sun module (its
// binaries carry ISunModule but no class implementing it), so
// SimulatorViewerTimeMessage never arrives and the whole day/night path --
// sun and moon direction, sky/fog/ambient palette, the HUD clocks -- sits
// idle waiting for a clock that will never tick. These drive it directly by
// synthesising the same message the sim would have sent, so the lighting is
// controllable here regardless.
//
// Inverse of simHourOfDay's conversion: dayFrac = phase/2PI + 0.25, so
// phase = (dayFrac - 0.25) * 2PI, which also places the sun sensibly on a
// simple east-to-west arc -- 6am due east on the horizon, noon overhead,
// 6pm due west, midnight below. Sim axes are X east, Y north, Z up.
function setTimeOfDay(hour) {
  const dayFrac = ((hour % 24) + 24) % 24 / 24;
  const angle = (dayFrac - 0.25) * Math.PI * 2;
  applySunUpdate({ direction: [Math.cos(angle), 0, Math.sin(angle)], phase: angle });
  addChatLine('System', `Time of day set to ${formatSimClock() || `${hour}:00`}.`);
}
const timeButtons = [['set-afternoon', 15], ['set-noon', 12], ['set-night', 0]];
for (const [id, hour] of timeButtons) {
  const btn = document.getElementById(id);
  if (btn) btn.addEventListener('click', () => setTimeOfDay(hour));
}

// Prefill (and, if enough is present, auto-submit) the login form from URL
// query params, e.g.:
//   ?first=Guest&last=User&pass=guest&grid=http%3A%2F%2Fedu3d.it%3A9000%2F
//   &region=Nexus&x=128&y=128&z=25
// so a bookmark/link can drop straight into a specific grid+region+spot
// instead of retyping the form every time. Accepts `grid` or `uri` for the
// login URI, `start=last`/`start=home` as an alternative to x/y/z, `sex`,
// and `auto=0` to only prefill without submitting.
// NOTE: a password in the URL lands in browser history -- fine for a shared
// guest-style login, not for anything you actually care about keeping secret.
(function applyLoginParamsFromURL() {
  const p = new URLSearchParams(location.search);
  const setVal = (id, key) => {
    const v = p.get(key);
    if (v == null) return;
    const el = document.getElementById(id);
    if (el) el.value = v;
  };
  setVal('login-uri', 'grid');
  setVal('login-uri', 'uri'); // alias; if both given, this one wins
  if ((p.has('grid') || p.has('uri')) && loginUriEl) {
    const resolved = resolveGridUri(loginUriEl.value);
    if (resolved) { loginUriEl.value = resolved; saveLoginGrid(resolved); }
    syncGridUi(true);
  }
  setVal('first', 'first');
  setVal('last', 'last');
  setVal('passwd', 'pass');
  setVal('region-name', 'region');
  setVal('sex', 'sex');
  if (p.has('x') || p.has('y') || p.has('z')) {
    setVal('start-x', 'x');
    setVal('start-y', 'y');
    setVal('start-z', 'z');
    if (startTypeSelect) { startTypeSelect.value = 'custom'; startTypeSelect.dispatchEvent(new Event('change')); }
  } else if (p.has('start') && startTypeSelect) {
    startTypeSelect.value = p.get('start');
    startTypeSelect.dispatchEvent(new Event('change'));
  }
  const hasEnough = p.has('region') || (p.has('first') && p.has('last'));
  if (hasEnough && p.get('auto') !== '0') {
    loginForm.requestSubmit();
  }
})();

function onLoggedIn(msg) {
  reconnectAttempts = 0;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  setLoginStatus('');
  loginDiv.style.display = 'none';
  document.getElementById('hud').style.display = 'block';
  document.getElementById('chatlog').style.display = 'block';
  document.getElementById('chatbar').style.display = 'flex';
  const qb = document.getElementById('quick-bar');
  if (qb) qb.style.display = 'flex';
  document.getElementById('toolbar').style.display = 'flex';
  document.getElementById('campad').style.display = 'flex';
  document.getElementById('crosshair').style.display = 'none';
  selectedSex = getSelectedSex();
  rebuildSelfAvatar(selectedSex, false);
  selfChatName = `${msg.firstName || ''} ${msg.lastName || ''}`.trim();
  if (msg.agentId) {
    selfAgentId = msg.agentId;
    if (voiceClient) voiceClient.deps.selfId = selfAgentId;
  }
  if (!voiceClient) voiceClient = makeVoiceClient();
  refreshVoiceUI();
  if (Array.isArray(msg.regionSize) && msg.regionSize.length >= 2) {
    regionSize = [Number(msg.regionSize[0]) || 256, Number(msg.regionSize[1]) || 256];
    // Region extent remaps the water depth texture: repaint stored patches
    // under the new size.
    waterUniforms.uRegionSize.value.set(regionSize[0], regionSize[1]);
    if (waterHeightmapArmed) refreshWaterHeightmap();
  }
  addChatLine('System', `Logged in as ${msg.firstName} ${msg.lastName}. Click the 3D view to look around. Click an object to touch it, double-click to teleport, G to sit.`);
  if (!window._diagTimer) window._diagTimer = setInterval(sendSceneDiag, 3000);
}

// --------------------------------------------------------------------
// Chat UI
// --------------------------------------------------------------------
const chatlog = document.getElementById('chatlog');
const chatInput = document.getElementById('chat-input');

function addChatLine(from, text) {
  const div = document.createElement('div');
  const nameSpan = document.createElement('span');
  nameSpan.className = 'name';
  nameSpan.textContent = from + ': ';
  div.appendChild(nameSpan);
  div.appendChild(linkify(text));
  chatlog.appendChild(div);
  chatlog.scrollTop = chatlog.scrollHeight;
  historyAdd(from === 'System' ? 'sys' : 'chat', from, text);
}

// --------------------------------------------------------------------
// History (Ctrl+H, like Firestorm's conversation log): local chat, IMs and
// group notices with time, kept in this browser (last 2000 lines), with a
// find box, filters and Copy. Text is selectable and links are clickable.
// --------------------------------------------------------------------
var HISTORY_KEY = 'craftstorm-history';
var HISTORY_MAX = 2000;
var historyLines = [];
try { historyLines = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]') || []; } catch { historyLines = []; }
var historyKind = 'all';
var historySaveTimer = 0;
var histWinEl = document.getElementById('history-win');
var histLogEl = document.getElementById('hist-log');
var histFindEl = document.getElementById('hist-find');

function historyAdd(kind, who, text) {
  if (!Array.isArray(historyLines)) historyLines = [];
  const line = { t: Date.now(), k: kind, w: String(who || ''), x: String(text || '') };
  historyLines.push(line);
  if (historyLines.length > HISTORY_MAX) historyLines.splice(0, historyLines.length - HISTORY_MAX);
  clearTimeout(historySaveTimer);
  historySaveTimer = setTimeout(() => {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(historyLines)); } catch {}
  }, 1000);
  if (window.craftWindows?.isOpen('history-win') && historyMatches(line, historyFilter())) {
    const stick = histLogEl.scrollTop + histLogEl.clientHeight >= histLogEl.scrollHeight - 30;
    histLogEl.appendChild(historyRow(line));
    if (stick) histLogEl.scrollTop = histLogEl.scrollHeight;
  }
}
function historyFilter() { return (histFindEl?.value || '').trim().toLowerCase(); }
function historyMatches(l, q) {
  if (historyKind !== 'all' && l.k !== historyKind && !(historyKind === 'chat' && l.k === 'sys')) return false;
  return !q || l.w.toLowerCase().includes(q) || l.x.toLowerCase().includes(q);
}
function historyTime(t) {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return today ? hm : `${d.toLocaleDateString([], { day: '2-digit', month: '2-digit' })} ${hm}`;
}
function historyRow(l) {
  const div = document.createElement('div');
  div.className = 'k-' + l.k;
  const t = document.createElement('span');
  t.className = 'hist-t';
  t.textContent = `[${historyTime(l.t)}]`;
  div.append(t);
  if (l.w) {
    const w = document.createElement('span');
    w.className = 'hist-who';
    w.textContent = l.w + ':';
    div.append(w);
  }
  div.append(linkify(l.x));
  return div;
}
function renderHistory() {
  if (!histLogEl) return;
  const q = historyFilter();
  histLogEl.replaceChildren(...historyLines.filter((l) => historyMatches(l, q)).map(historyRow));
  histLogEl.scrollTop = histLogEl.scrollHeight;
}
if (histWinEl) histWinEl.addEventListener('win-open', () => renderHistory());
if (histFindEl) {
  histFindEl.addEventListener('input', () => renderHistory());
  histFindEl.addEventListener('keydown', (e) => e.stopPropagation());
}
document.getElementById('hist-tabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-k]');
  if (!btn) return;
  historyKind = btn.dataset.k;
  for (const b of btn.parentNode.children) b.classList.toggle('on', b === btn);
  renderHistory();
});
document.getElementById('hist-copy')?.addEventListener('click', async () => {
  const q = historyFilter();
  const text = historyLines.filter((l) => historyMatches(l, q))
    .map((l) => `[${historyTime(l.t)}] ${l.w ? l.w + ': ' : ''}${l.x}`).join('\n');
  try { await navigator.clipboard.writeText(text); flashNotice('History copied to the clipboard'); }
  catch { flashNotice('Copy failed -- select the text and press Ctrl+C'); }
});
document.getElementById('hist-clear')?.addEventListener('click', () => {
  historyLines = [];
  try { localStorage.removeItem(HISTORY_KEY); } catch {}
  renderHistory();
});

// SLURL links in chat/IM/history/notices teleport like Firestorm does.
window.addEventListener('craft-slurl', (e) => {
  const d = e.detail || {};
  if (!d.region) return;
  addChatLine('System', `Teleporting to ${d.region}${d.x != null ? ` (${d.x}, ${d.y}, ${d.z ?? ''})` : ''}…`);
  handleRegionTeleport({ region: d.region, x: d.x, y: d.y, z: d.z });
});

function addGroupNotice(msg) {
  const subject = msg.subject || '(no subject)';
  const div = document.createElement('div');
  div.className = 'group-notice';
  const head = document.createElement('div');
  head.className = 'gn-head';
  head.textContent = `Group notice from ${msg.from || 'someone'}`;
  const subj = document.createElement('div');
  subj.className = 'gn-subj';
  subj.textContent = subject;
  const body = document.createElement('div');
  body.className = 'gn-body';
  body.append(linkify(msg.message || ''));
  div.append(head, subj, body);
  if (msg.attachment) {
    const att = document.createElement('div');
    att.className = 'gn-att';
    att.textContent = `Attachment: ${msg.attachment} (open it in Firestorm)`;
    div.append(att);
  }
  chatlog.appendChild(div);
  chatlog.scrollTop = chatlog.scrollHeight;
  if (window.craftWindows && !window.craftWindows.isOpen('chatlog')) window.craftWindows.toggle('chatlog');
  flashNotice(`Group notice: ${subject}`);
  historyAdd('notice', msg.from || 'Group', `${subject}\n${msg.message || ''}${msg.attachment ? `\n[attachment: ${msg.attachment}]` : ''}`);
}

// --------------------------------------------------------------------
// Admin console panel: only offered once the bridge reports the logged-in
// avatar is an estate manager (the bridge enforces the same gate, so hiding
// the panel is convenience, not security). Plain words go to the cheap LLM
// (console_ask); a leading "/" runs a console command directly.
// --------------------------------------------------------------------
const consPanel = document.getElementById('conspanel');
const consLog = document.getElementById('conslog');
const consInput = document.getElementById('cons-input');
const consBtn = document.getElementById('console-btn');
let consBusy = false;

function setConsoleAdmin(isAdmin) {
  consBtn.style.display = isAdmin ? '' : 'none';
  if (!isAdmin) consPanel.style.display = 'none';
}

function addConsoleLine(text, cls) {
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = text;
  consLog.appendChild(div);
  consLog.scrollTop = consLog.scrollHeight;
}

function onConsoleReply(msg) {
  consBusy = false;
  consInput.disabled = false;
  addConsoleLine(msg.text || '(no output)', msg.error ? 'con-err' : '');
  consInput.focus();
}

consBtn.addEventListener('click', () => {
  const show = consPanel.style.display !== 'flex';
  consPanel.style.display = show ? 'flex' : 'none';
  if (show) consInput.focus();
});

consInput.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') { consInput.blur(); return; }
  if (e.key !== 'Enter' || consBusy) return;
  const text = consInput.value.trim();
  if (!text) return;
  consInput.value = '';
  addConsoleLine('> ' + text, 'con-q');
  consBusy = true;
  consInput.disabled = true;
  if (text.startsWith('/')) send({ type: 'console_cmd', command: text.slice(1).trim() });
  else send({ type: 'console_ask', question: text });
});

// --------------------------------------------------------------------
// Browser speech (unrelated to OpenSim's FreeSwitch/Vivox voice).
//
// Two different APIs with two different constraints:
//   speechSynthesis  -- reading chat aloud. Works on plain HTTP.
//   SpeechRecognition -- dictation. Chrome requires a *secure context*, so it
//                        is unavailable over http://<ip>:8088 and the button
//                        says why rather than failing silently on click.
// Both are pinned to Italian: the grid's content and its NPCs speak it, and
// left to the browser default an Italian line gets read with English phonetics.
// --------------------------------------------------------------------
const SPEECH_LANG = 'it-IT';
let selfChatName = '';   // set at login; own lines are not read aloud
const dictateBtn = document.getElementById('dictate-btn');
const speakBtn = document.getElementById('speak-btn');
let readChatAloud = false;
let italianVoice = null;

function pickItalianVoice() {
  const voices = window.speechSynthesis ? speechSynthesis.getVoices() : [];
  italianVoice = voices.find(v => v.lang && v.lang.toLowerCase().startsWith('it')) || null;
}
if (window.speechSynthesis) {
  pickItalianVoice();
  // The list is populated asynchronously and is empty on first call in Chrome.
  speechSynthesis.addEventListener('voiceschanged', pickItalianVoice);
}

function speakLine(from, text) {
  if (!readChatAloud || !window.speechSynthesis || !text) return;
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = SPEECH_LANG;
  if (italianVoice) utter.voice = italianVoice;
  utter.rate = 1.0;
  speechSynthesis.speak(utter);   // the API queues, so lines do not overlap
}

if (speakBtn) {
  speakBtn.addEventListener('click', () => {
    if (!window.speechSynthesis) {
      addChatLine('System', 'Questo browser non supporta la sintesi vocale.');
      return;
    }
    readChatAloud = !readChatAloud;
    speakBtn.textContent = `🔊 Leggi: ${readChatAloud ? 'on' : 'off'}`;
    if (!readChatAloud) speechSynthesis.cancel();
  });
}

const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let listening = false;
let dictationBase = '';   // text already in the box when dictation started

if (dictateBtn) {
  if (!SpeechRec) {
    dictateBtn.disabled = true;
    dictateBtn.title = 'Questo browser non supporta il riconoscimento vocale';
  } else if (!window.isSecureContext) {
    // Chrome refuses microphone access outside a secure context, and the
    // failure is otherwise silent -- the recogniser just never fires.
    dictateBtn.disabled = true;
    dictateBtn.title = 'Il microfono richiede HTTPS (o localhost): apri il viewer su una origine sicura';
    dictateBtn.textContent = '🎤 Detta (serve HTTPS)';
  } else {
    dictateBtn.addEventListener('click', () => {
      if (listening) { recognition.stop(); return; }
      if (!recognition) {
        recognition = new SpeechRec();
        recognition.lang = SPEECH_LANG;
        recognition.interimResults = true;
        recognition.continuous = false;
        recognition.onresult = (ev) => {
          let text = '';
          for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript;
          // Append to whatever is already typed rather than replacing it, so
          // dictation can extend a half-written line; the base is captured when
          // recognition starts because interim results fire repeatedly.
          const spoken = text.trim();
          chatInput.value = dictationBase && spoken
            ? `${dictationBase} ${spoken}`
            : (spoken || dictationBase);
        };
        recognition.onend = () => {
          listening = false;
          dictateBtn.textContent = '🎤 Detta';
          if (chatInput.value.trim()) chatInput.focus();
        };
        recognition.onerror = (ev) => {
          listening = false;
          dictateBtn.textContent = '🎤 Detta';
          addChatLine('System', `Dettatura non riuscita: ${ev.error}`);
        };
      }
      listening = true;
      dictationBase = chatInput.value.trim();
      dictateBtn.textContent = '🎤 Ascolto...';
      recognition.start();
    });
  }
}

// --------------------------------------------------------------------
// WebRTC voice — OpenSim native voice through wolfvoice, the same room
// Firestorm users are in. Signaling rides the bridge's voice_cap proxy;
// media flows browser <-> wolfvoice directly. See voice/voice_client.js.
// --------------------------------------------------------------------
let voiceCaps = { provision: false, signaling: false, chatSession: false };
let voiceRegionHandle = 0;
let currentParcelLocalId = 0;
let selfAgentId = '';
let voiceClient = null;
let announcedVoiceFail = '';
const voiceBtn = document.getElementById('voice-btn');
const micBtn = document.getElementById('mic-btn');
const voiceRosterEl = document.getElementById('voice-roster');

function voiceIceServers() {
  const raw = window.simFeatures && window.simFeatures['stun-servers'];
  const urls = typeof raw === 'string'
    ? raw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  if (!urls.length) urls.push('stun:stun.l.google.com:19302');
  return urls.map((u) => ({ urls: u.startsWith('stun:') || u.startsWith('turn:') ? u : `stun:${u}` }));
}

function makeVoiceClient() {
  const vc = new VoiceClient({
    send,
    capsAvailable: () => loggedIn && voiceCaps.provision && voiceCaps.signaling,
    getIceServers: voiceIceServers,
    getAvatarSimPos: () => threeToSim(playerPos),
    getYaw: () => yawEuler,
    getCameraSimPos: () => (typeof camera !== 'undefined' ? threeToSim(camera.position) : null),
    getRegionHandle: () => voiceRegionHandle,
    getParcelLocalId: () => currentParcelLocalId,
    getDisplayName: (uuid) => displayNames.get(uuid) || null,
    selfId: selfAgentId,
    onState: () => refreshVoiceUI(),
    onDiag: (d) => send({ type: 'diag', text: JSON.stringify({ voice: d }) }),
  });
  return vc;
}

function refreshVoiceUI() {
  if (!voiceBtn) return;
  const vc = voiceClient;
  const st = vc ? vc.state : 'off';
  const canVoice = loggedIn && voiceCaps.provision && voiceCaps.signaling;
  if (st === 'joining') {
    voiceBtn.disabled = true;
    voiceBtn.textContent = '🎤 Voice…';
    voiceBtn.title = 'Joining voice…';
  } else if (st === 'on') {
    voiceBtn.disabled = false;
    voiceBtn.textContent = '🎤 Voice: on';
    voiceBtn.title = 'Leave voice';
  } else if (st === 'failed') {
    voiceBtn.disabled = false;
    voiceBtn.textContent = '🎤 Voice: retry';
    voiceBtn.title = vc.failMessage || 'Voice failed';
    if (vc.failMessage && announcedVoiceFail !== vc.failMessage) {
      announcedVoiceFail = vc.failMessage;
      addChatLine('System', `Voice: ${vc.failMessage}`);
    }
  } else {
    voiceBtn.disabled = !canVoice;
    voiceBtn.textContent = '🎤 Voice';
    voiceBtn.title = canVoice
      ? 'Join spatial voice (same room as Firestorm users)'
      : (loggedIn ? 'This region did not grant voice capabilities' : 'Log in to use voice');
  }
  if (micBtn) {
    const show = st === 'on';
    micBtn.style.display = show ? '' : 'none';
    if (show) {
      micBtn.textContent = vc.micMuted ? '🔇 Mic off' : '🎙 Mic on';
      micBtn.title = vc.micMuted ? 'Unmute microphone' : 'Mute microphone';
    }
  }
  const qbSpeak = document.getElementById('qb-speak');
  const qbSpeakLbl = document.getElementById('qb-speak-lbl');
  if (qbSpeak && qbSpeakLbl) {
    const inCall = !!(vc && vc.callPeer);
    qbSpeak.disabled = !canVoice && st !== 'on' && st !== 'failed';
    qbSpeak.classList.toggle('talking', st === 'on' && !vc.micMuted);
    qbSpeak.classList.toggle('on', st === 'on' && vc.micMuted);
    if (st === 'joining') qbSpeakLbl.textContent = inCall ? 'Calling…' : 'Joining…';
    else if (inCall && st === 'on') qbSpeakLbl.textContent = vc.micMuted ? 'Call (muted)' : 'In Call';
    else if (st === 'on' && !vc.micMuted) qbSpeakLbl.textContent = 'Talking';
    else if (st === 'on') qbSpeakLbl.textContent = 'Speak';
    else if (st === 'failed') qbSpeakLbl.textContent = 'Voice!';
    else qbSpeakLbl.textContent = 'Speak';
    qbSpeak.title = inCall
      ? `In P2P voice call with ${vc.callPeer.name} — click to mute/unmute (End Call in Voice panel)`
      : (st === 'on'
        ? (vc.micMuted ? 'Listening — click to talk (mic muted)' : 'Talking — click to mute mic')
        : (canVoice ? 'Join spatial voice & speak (like CraftStorm C++)' : 'Voice not granted on this region'));
  }
  renderVoiceRoster();
}

function renderVoiceRoster() {
  if (!voiceRosterEl) return;
  const vc = voiceClient;
  const st = vc ? vc.state : 'off';
  const inCall = !!(vc && vc.callPeer);
  const peers = (vc && st === 'on') ? vc.getPeers() : [];
  voiceRosterEl.textContent = '';

  const head = document.createElement('div');
  head.className = 'voice-roster-head';
  const title = document.createElement('span');
  title.className = 'voice-roster-title';
  const dcOpen = vc?.dc?.readyState === 'open';
  const linkNote = st === 'on' && !dcOpen ? ` · connecting (${vc?.pc?.iceConnectionState || 'ice'})…` : '';
  title.textContent = inCall
    ? `📞 Call: ${vc.callPeer.name} (${st === 'on' ? (vc.micMuted ? 'muted' : 'live') : st})${linkNote}`
    : (st === 'on'
      ? `Nearby Speakers (${peers.length}) — ${vc.micMuted ? 'listening' : 'talking'}${linkNote}`
      : (st === 'joining' ? 'Connecting to voice…' : 'Voice is off'));
  const joinBtn = document.createElement('button');
  joinBtn.type = 'button';
  joinBtn.className = 'tbtn voice-mini';
  if (inCall) {
    joinBtn.textContent = 'End Call';
    joinBtn.style.background = '#a83232';
    joinBtn.style.borderColor = '#e05252';
    joinBtn.style.color = '#fff';
    joinBtn.addEventListener('click', () => vc.endCall().then(refreshVoiceUI, refreshVoiceUI));
  } else {
    joinBtn.textContent = st === 'on' ? 'Leave' : 'Join Voice';
    joinBtn.disabled = st === 'joining' || (st !== 'on' && !(loggedIn && voiceCaps.provision && voiceCaps.signaling));
    joinBtn.addEventListener('click', () => voiceBtn?.click());
  }
  head.append(title, joinBtn);
  voiceRosterEl.appendChild(head);

  if (!peers.length) {
    const note = document.createElement('div');
    note.style.cssText = 'font-size:11.5px;color:var(--muted);padding:4px 2px;';
    note.textContent = st === 'on' ? 'No other speakers in this parcel yet.' : 'Click Speak or Join Voice to enter spatial audio.';
    voiceRosterEl.appendChild(note);
    return;
  }
  for (const p of peers) {
    const row = document.createElement('div');
    row.className = 'voice-peer' + (p.speaking ? ' speaking' : '') + (p.muted ? ' muted' : '');
    const dot = document.createElement('span');
    dot.className = 'voice-dot';
    dot.textContent = '●';
    const nm = document.createElement('span');
    nm.className = 'voice-name';
    nm.textContent = p.isSelf ? `${p.name} (you)` : p.name;
    nm.title = p.name;
    const lvl = document.createElement('span');
    lvl.className = 'voice-level';
    lvl.textContent = p.muted ? 'muted' : '▮'.repeat(Math.max(1, Math.min(5, Math.round(p.level * 5))));
    row.append(dot, nm, lvl);
    if (!p.isSelf) {
      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = 'tbtn voice-mini';
      muteBtn.textContent = p.muted ? '🔇' : '🔊';
      muteBtn.title = p.muted ? `Unmute ${p.name}` : `Mute ${p.name}`;
      muteBtn.addEventListener('click', () => voiceClient?.setPeerMuted(p.agentId, !p.muted));

      const vol = document.createElement('input');
      vol.type = 'range';
      vol.className = 'voice-vol';
      vol.min = '0';
      vol.max = '200';
      vol.step = '5';
      vol.value = String(Math.round((p.volume ?? 1) * 100));
      vol.title = `Volume: ${vol.value}%`;
      vol.addEventListener('input', () => {
        vol.title = `Volume: ${vol.value}%`;
        voiceClient?.setPeerVolume(p.agentId, Number(vol.value) / 100);
      });

      const soloBtn = document.createElement('button');
      soloBtn.type = 'button';
      soloBtn.className = 'tbtn voice-mini';
      soloBtn.textContent = '◎';
      soloBtn.title = `Solo ${p.name} (mute others / restore all)`;
      soloBtn.addEventListener('click', () => voiceClient?.soloPeer(p.agentId));

      row.append(muteBtn, vol, soloBtn);
    }
    voiceRosterEl.appendChild(row);
  }
}

// --------------------------------------------------------------------
// Voice visualizer: the desktop viewer's white dot over every avatar in the
// voice channel, with waves that fire while it speaks. A straight port of
// LLVoiceVisualizer::render (indra/newview/llvoicevisualizer.cpp): same
// textures (skins/default voice_meter_dot / voice_meter_rings, white with the
// shape in alpha), same sizes, timings and gray -> green -> red tint.
// --------------------------------------------------------------------
const VV_HEIGHT_ABOVE_HEAD = 0.3;
const VV_RED_THRESHOLD = 0.7;      // LLVoiceClient::OVERDRIVEN_POWER_LEVEL
const VV_GREEN_THRESHOLD = 0.2;
const VV_FADE_OUT_DURATION = 0.4;
const VV_EXPANSION_RATE = 1.0;
const VV_EXPANSION_MAX = 1.5;
const VV_WAVE_WIDTH_SCALE = 0.03;
const VV_WAVE_HEIGHT_SCALE = 0.02;
const VV_BASE_BRIGHTNESS = 0.7;
const VV_DOT_SIZE = 0.05;
const VV_DOT_OPACITY = 0.7;
const VV_WAVE_MOTION_RATE = 1.5;
const VV_NUM_WAVES = 7;            // index 0 is the dot's own slot (zero size)
const _vvLoader = new THREE.TextureLoader();
const _vvDotTex = _vvLoader.load('assets/voice_meter_dot.png');
const _vvRingTex = _vvLoader.load('assets/voice_meter_rings.png');
_vvDotTex.colorSpace = THREE.SRGBColorSpace;
_vvRingTex.colorSpace = THREE.SRGBColorSpace;
const voiceVisualizers = new Map(); // agentId -> {group, dot, waves[], state}
const _vvHeadPos = new THREE.Vector3();
let _vvLastT = 0;
let _vvSelfLevel = 0;
let _vvAppliedGain = null;

// Same gray -> green -> red ramp as the waves, written to the Mic button.
let _micMeterShown = -1;
function updateMicMeter(level) {
  if (!micBtn) return;
  const lvl = Math.round(Math.max(0, Math.min(1, level)) * 50) / 50;
  if (lvl === _micMeterShown) return;   // style writes only on change
  _micMeterShown = lvl;
  let col;
  if (lvl >= VV_RED_THRESHOLD) col = 'rgb(255,51,51)';
  else if (lvl < VV_GREEN_THRESHOLD) col = 'rgb(179,179,179)';
  else {
    const f = (lvl - VV_GREEN_THRESHOLD) / (1 - VV_GREEN_THRESHOLD);
    const c = (v) => Math.round(v * 255);
    col = `rgb(${c(VV_BASE_BRIGHTNESS * (1 - f))},${c(VV_BASE_BRIGHTNESS + f * (1 - VV_BASE_BRIGHTNESS))},${c(VV_BASE_BRIGHTNESS * (1 - f))})`;
  }
  if (micBtn) {
    micBtn.style.setProperty('--mic-lvl', String(lvl));
    micBtn.style.setProperty('--mic-col', col);
  }
  const qbSpeak = document.getElementById('qb-speak');
  if (qbSpeak) {
    qbSpeak.style.setProperty('--mic-lvl', String(lvl));
    qbSpeak.style.setProperty('--mic-col', col);
  }
}

function makeVoiceVisualizer() {
  const group = new THREE.Group();
  const spriteMat = (map) => new THREE.SpriteMaterial({ map, transparent: true, depthWrite: false,
                                                        depthTest: true, fog: false, toneMapped: false });
  const dot = new THREE.Sprite(spriteMat(_vvDotTex));
  dot.material.opacity = VV_DOT_OPACITY;
  dot.scale.set(VV_DOT_SIZE * 2, VV_DOT_SIZE * 2, 1);
  dot.renderOrder = 10;
  group.add(dot);
  const waves = [];
  for (let i = 0; i < VV_NUM_WAVES; i++) {
    const w = new THREE.Sprite(spriteMat(_vvRingTex));
    w.visible = false;
    w.renderOrder = 11;
    group.add(w);
    waves.push({ sprite: w, active: false, opacity: 1, expansion: 1, fadeStart: 0 });
  }
  scene.add(group);
  return { group, dot, waves };
}

function disposeVoiceVisualizer(v) {
  scene.remove(v.group);
  v.dot.material.dispose();
  for (const w of v.waves) w.sprite.material.dispose();
}

function voiceAvatarMesh(agentId) {
  if (agentId && agentId === selfAgentId) return selfAvatarMesh;
  const m = avatarMeshByFullId.get(agentId);
  return m && m.parent ? m : null;
}

function updateVoiceVisualizers(nowMs) {
  const vc = voiceClient;
  const on = vc && vc.state === 'on';
  if (!on) {
    updateMicMeter(0);
    if (voiceVisualizers.size) { for (const v of voiceVisualizers.values()) disposeVoiceVisualizer(v); voiceVisualizers.clear(); }
    return;
  }
  // A (re)joined call builds a fresh gain node at 1.0: put the mixer's
  // voice level on it.
  if (vc.masterGain && vc.masterGain !== _vvAppliedGain) { _vvAppliedGain = vc.masterGain; worldAudio.applyLevels(); }
  const t = nowMs / 1000;
  const dt = _vvLastT ? Math.min(0.25, t - _vvLastT) : 0;
  _vvLastT = t;
  // Our own dot is driven by the local mic, not the server's power report:
  // alone in the channel the server may never list us, and the local
  // analyser has no network lag. Same 0.30 speaking threshold as the client.
  const peers = vc.roster ? [...vc.roster.values()].filter((p) => p.agentId !== selfAgentId) : [];
  const dcOpen = vc.dc?.readyState === 'open';
  if (selfAgentId) {
    const mic = vc.getMicLevel();
    _vvSelfLevel += ((mic == null ? 0 : mic) - _vvSelfLevel) * 0.35;
    if (dcOpen) {
      peers.push({ agentId: selfAgentId, level: _vvSelfLevel, speaking: !vc.micMuted && _vvSelfLevel > 0.3, muted: false });
    }
  }
  updateMicMeter(vc.micMuted ? 0 : _vvSelfLevel);
  for (const [id, v] of voiceVisualizers) {
    if (!peers.some((p) => p.agentId === id)) { disposeVoiceVisualizer(v); voiceVisualizers.delete(id); }
  }
  for (const p of peers) {
    const mesh = voiceAvatarMesh(p.agentId);
    let v = voiceVisualizers.get(p.agentId);
    if (!mesh) { if (v) v.group.visible = false; continue; }
    if (!v) { v = makeVoiceVisualizer(); voiceVisualizers.set(p.agentId, v); }
    v.group.visible = mesh.visible !== false;
    if (!v.group.visible) continue;
    // Over the head joint like the desktop (falls back to eye height while
    // the body is still loading).
    const head = mesh.userData.bones && mesh.userData.bones.get('mHead');
    if (head) head.getWorldPosition(_vvHeadPos);
    else _vvHeadPos.copy(mesh.position).setY(mesh.position.y + EYE_HEIGHT);
    v.group.position.set(_vvHeadPos.x, _vvHeadPos.y + VV_HEIGHT_ABOVE_HEAD, _vvHeadPos.z);

    const amp = Math.max(0, Math.min(1, p.level || 0));
    const speaking = !!p.speaking && (!p.muted || p.agentId === selfAgentId);
    if (speaking) {
      const fraction = Math.min(1, (amp - 0.2) / (0.7 - 0.2));
      const level = 1 + Math.trunc(fraction * (VV_NUM_WAVES - 2));
      for (let i = 0; i < level + 1 && i < VV_NUM_WAVES; i++) {
        const w = v.waves[i];
        w.active = true; w.opacity = 1; w.fadeStart = t;
      }
    }
    let r, g, b;
    if (amp < VV_RED_THRESHOLD) {
      if (amp < VV_GREEN_THRESHOLD) { r = g = b = VV_BASE_BRIGHTNESS; }
      else {
        const f = (amp - VV_GREEN_THRESHOLD) / (1 - VV_GREEN_THRESHOLD);
        r = VV_BASE_BRIGHTNESS - f * VV_BASE_BRIGHTNESS;
        g = VV_BASE_BRIGHTNESS + f * (1 - VV_BASE_BRIGHTNESS);
        b = VV_BASE_BRIGHTNESS - f * VV_BASE_BRIGHTNESS;
      }
    } else { r = 1; g = 0.2; b = 0.2; }
    for (let i = 0; i < VV_NUM_WAVES; i++) {
      const w = v.waves[i];
      if (!w.active) { w.sprite.visible = false; continue; }
      w.opacity = 1 - (t - w.fadeStart) / VV_FADE_OUT_DURATION;
      if (w.opacity < 0) { w.opacity = 0; w.active = false; w.fadeStart = t; }
      w.expansion *= 1 + VV_EXPANSION_RATE * dt * amp * VV_WAVE_MOTION_RATE;
      if (w.expansion > VV_EXPANSION_MAX) w.expansion = 1;
      const width = i * VV_WAVE_WIDTH_SCALE * w.expansion;
      const height = i * VV_WAVE_HEIGHT_SCALE * w.expansion;
      w.sprite.visible = w.active && width > 0;
      w.sprite.scale.set(width * 2, height * 2, 1);
      w.sprite.material.color.setRGB(r, g, b);
      w.sprite.material.opacity = w.opacity;
    }
  }
}

// --------------------------------------------------------------------
// World audio (object sounds, parcel music, wind) and the volume mixer.
// Levels follow the desktop's AudioLevel* settings, are remembered per
// browser and also drive the voice volume.
// --------------------------------------------------------------------
const lidByFullId = new Map();   // object uuid -> localId (sound sources name objects by uuid)
const _audioWorldPos = new THREE.Vector3();
const _audioFwd = new THREE.Vector3();
const _audioUp = new THREE.Vector3();
let currentParcelName = '';
const worldAudio = createWorldAudio({
  objectWorldPos(fullId, out) {
    const lid = lidByFullId.get(fullId);
    const mesh = lid != null ? (avatarMeshForLocalId(lid) || objectMeshes.get(lid)) : null;
    if (!mesh) return false;
    mesh.getWorldPosition(_audioWorldPos);
    out.x = _audioWorldPos.x; out.y = _audioWorldPos.y; out.z = _audioWorldPos.z;
    return true;
  },
  agentId: () => selfAgentId,
  voiceGain: () => (voiceClient && voiceClient.masterGain) || null,
  log: (m) => dbg('[audio]', m),
});
window.worldAudio = worldAudio;   // console: worldAudio.stats()
const AUDIO_LEVELS_KEY = 'craftstorm_audio_levels';
try {
  const saved = JSON.parse(localStorage.getItem(AUDIO_LEVELS_KEY) || 'null');
  if (saved && typeof saved === 'object') {
    for (const k of Object.keys(DEFAULT_LEVELS)) {
      if (typeof saved.levels?.[k] === 'number') worldAudio.setLevel(k, saved.levels[k]);
      if (typeof saved.muted?.[k] === 'boolean') worldAudio.setMuted(k, saved.muted[k]);
    }
  }
} catch {}
function saveAudioLevels() {
  try { localStorage.setItem(AUDIO_LEVELS_KEY, JSON.stringify({ levels: worldAudio.getLevels(), muted: worldAudio.getMuted() })); } catch {}
}
const AUDIO_ROWS = [
  ['master', 'Master'], ['sfx', 'Sounds'], ['ambient', 'Ambient'], ['music', 'Music'], ['voice', 'Voice'],
];
const audioBtn = document.getElementById('audio-btn');
const audioPanel = document.getElementById('audio-panel');
function buildAudioPanel() {
  if (!audioPanel || audioPanel.childElementCount) return;
  const title = document.createElement('div');
  title.className = 'audio-title';
  audioPanel.appendChild(title);
  for (const [k, label] of AUDIO_ROWS) {
    const row = document.createElement('label');
    row.className = 'audio-row';
    const mute = document.createElement('button');
    mute.type = 'button';
    mute.className = 'audio-mute';
    mute.dataset.k = k;
    mute.title = `Mute ${label.toLowerCase()}`;
    mute.addEventListener('click', (e) => {
      e.preventDefault();
      worldAudio.setMuted(k, !worldAudio.getMuted()[k]);
      saveAudioLevels(); refreshAudioPanel();
    });
    const name = document.createElement('span');
    name.className = 'audio-name';
    name.textContent = label;
    const slider = document.createElement('input');
    slider.type = 'range'; slider.min = '0'; slider.max = '100'; slider.step = '1';
    slider.dataset.k = k;
    slider.addEventListener('input', () => {
      worldAudio.setLevel(k, slider.valueAsNumber / 100);
      if (worldAudio.getMuted()[k]) worldAudio.setMuted(k, false);
      saveAudioLevels(); refreshAudioPanel();
    });
    const val = document.createElement('span');
    val.className = 'audio-val';
    val.dataset.k = k;
    row.append(mute, name, slider, val);
    audioPanel.appendChild(row);
  }
  const music = document.createElement('div');
  music.className = 'audio-music';
  audioPanel.appendChild(music);
}
function refreshAudioPanel() {
  if (!audioPanel) return;
  buildAudioPanel();
  const lv = worldAudio.getLevels(), mu = worldAudio.getMuted();
  audioPanel.querySelector('.audio-title').textContent = 'Sound';
  for (const el of audioPanel.querySelectorAll('input[type=range]')) el.value = String(Math.round(lv[el.dataset.k] * 100));
  for (const el of audioPanel.querySelectorAll('.audio-val')) el.textContent = mu[el.dataset.k] ? 'off' : `${Math.round(lv[el.dataset.k] * 100)}`;
  for (const el of audioPanel.querySelectorAll('.audio-mute')) el.textContent = mu[el.dataset.k] ? '🔇' : '🔊';
  const url = worldAudio.getMusicUrl();
  audioPanel.querySelector('.audio-music').textContent = url
    ? `♪ ${currentParcelName ? currentParcelName + ': ' : ''}${url}` : (currentParcelName ? `${currentParcelName}: no parcel music` : 'No parcel music');
  if (audioBtn) audioBtn.textContent = mu.master ? '🔇 Sound' : '🔊 Sound';
}
if (audioBtn && audioPanel) {
  audioBtn.addEventListener('click', () => {
    worldAudio.ensure(); worldAudio.resume();
    audioPanel.style.display = audioPanel.style.display === 'block' ? 'none' : 'block';
    refreshAudioPanel();
  });
}
refreshAudioPanel();

// Voice joins by itself after login, like the desktop viewer, once the
// region grants the voice caps -- unless the user last left voice with the
// button (remembered per browser; joining with the button turns it back on).
// Only on a secure origin: anywhere else getUserMedia is refused outright.
const VOICE_AUTO_KEY = 'craftstorm_voice_auto';
function voiceAutoWanted() {
  try { return localStorage.getItem(VOICE_AUTO_KEY) !== '0'; } catch { return true; }
}
function setVoiceAutoWanted(on) {
  try { localStorage.setItem(VOICE_AUTO_KEY, on ? '1' : '0'); } catch {}
}
let voiceAutoTried = false;
let voiceAutoWaitTimer = null;
function maybeAutoStartVoice(forceNow = false) {
  if (voiceAutoTried || !loggedIn || !voiceCaps.provision || !voiceCaps.signaling) return;
  if (!voiceAutoWanted() || !window.isSecureContext) return;
  // Wait briefly for the first ParcelProperties event so ProvisionVoiceAccountRequest
  // includes parcel_local_id on the very first attempt (matching C++ llvoicewebrtc.cpp).
  // Without it, parcels with PF_USE_ESTATE_VOICE_CHAN off split viewers into parcel vs estate rooms.
  if (!forceNow && currentParcelLocalId <= 0) {
    if (!voiceAutoWaitTimer) {
      voiceAutoWaitTimer = setTimeout(() => {
        voiceAutoWaitTimer = null;
        maybeAutoStartVoice(true);
      }, 1500);
    }
    return;
  }
  if (voiceAutoWaitTimer) { clearTimeout(voiceAutoWaitTimer); voiceAutoWaitTimer = null; }
  voiceAutoTried = true;   // once per page: a failure shows "retry", no loop
  if (!voiceClient) voiceClient = makeVoiceClient();
  if (voiceClient.state === 'on' || voiceClient.state === 'joining') return;
  voiceClient.start().then(refreshVoiceUI, refreshVoiceUI);
  refreshVoiceUI();
}
// Started without a click, the audio context may come up suspended (browser
// autoplay policy): no sound, and a mic meter stuck at zero. The first click
// or key anywhere resumes it.
for (const ev of ['pointerdown', 'keydown']) {
  window.addEventListener(ev, () => {
    const ctx = voiceClient && voiceClient.audioCtx;
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    worldAudio.resume();
  }, { capture: true });
}

if (voiceBtn) {
  voiceBtn.addEventListener('click', async () => {
    if (!voiceClient) voiceClient = makeVoiceClient();
    if (voiceClient.state === 'on') {
      setVoiceAutoWanted(false);
      await voiceClient.stop();
    } else if (voiceClient.state !== 'joining') {
      setVoiceAutoWanted(true);
      if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        addChatLine('System', 'Voice needs microphone access: open the viewer over HTTPS (or localhost).');
        return;
      }
      await voiceClient.start();
    }
    refreshVoiceUI();
  });
}

if (micBtn) {
  micBtn.addEventListener('click', () => voiceClient?.toggleMic());
}

// Wire the sexy bottom quick-action bar (#quick-bar) for normal operations.
document.getElementById('qb-chat')?.addEventListener('click', () => {
  if (window.craftWindows && !window.craftWindows.isOpen('chatlog')) window.craftWindows.toggle('chatlog');
  chatInput.focus();
});
document.getElementById('qb-speak')?.addEventListener('click', async () => {
  if (!loggedIn) return;
  if (!voiceClient) voiceClient = makeVoiceClient();
  if (voiceClient.state === 'on') {
    voiceClient.toggleMic();
    refreshVoiceUI();
    return;
  }
  if (voiceClient.state === 'joining') return;
  setVoiceAutoWanted(true);
  if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    addChatLine('System', 'Voice needs microphone access: open the viewer over HTTPS (or localhost).');
    return;
  }
  await voiceClient.start({ unmute: true });
  refreshVoiceUI();
});
document.getElementById('qb-voice-list')?.addEventListener('click', () => {
  window.craftWindows?.toggle('voice-roster');
  renderVoiceRoster();
});
document.getElementById('qb-map')?.addEventListener('click', () => window.craftMap?.toggle());
document.getElementById('qb-tp')?.addEventListener('click', () => showTpPrompt());
document.getElementById('qb-people')?.addEventListener('click', () => window.craftWindows?.toggle('nearby-av'));
document.getElementById('qb-friends')?.addEventListener('click', () => window.craftWindows?.toggle('friends-panel'));
document.getElementById('qb-rear')?.addEventListener('click', () => {
  resetCameraView();
  camPad.yaw = 0;
  camPad.pitch = 0;
  flashNotice('Camera: rear view');
});
document.getElementById('qb-fly')?.addEventListener('click', () => setFlying(!flying));
document.getElementById('qb-inv')?.addEventListener('click', () => window.craftWindows?.toggle('inventory'));
document.getElementById('qb-edit')?.addEventListener('click', () => window.craftEditor?.open(selectedLocalId));

// Mic level: the bar along the Mic button, driven per frame from
// updateVoiceVisualizers (see updateMicMeter).

// Named places in this world (sim coordinates, spawn-safe heights). Bare /tp
// lists them. Matching is case-insensitive: exact name/alias first, then
// substring; live avatars and NPCs in view resolve the same way by any of
// their known names, nearest match wins.
const LANDMARKS = [
  // Story NPC home spots, mirrored from the Nexus server's NPC database
  // (database_gradio_context_sim/NPCs/*.json "teleport", +1m spawn height).
  // Lets /tp reach every NPC by name even when they are not rezzed in view
  // (the live-avatar branch below only sees what is already around you).
  { name: 'syra', aka: ['syra.ancient ruins', 'ancient ruins', 'ancient', 'rovine'], pos: [153.0, 78.0, 27.0] },
  { name: 'theron', aka: ['theron.city', 'alto giudice theron', 'giudice'], pos: [390.0, 165.0, 25.0] },
  { name: 'cassian', aka: ['cassian.city'], pos: [363.0, 162.0, 25.0] },
  { name: 'irenna', aka: ['irenna.city'], pos: [385.0, 191.0, 24.0] },
  { name: 'city', aka: ['city.citta', 'citta'], pos: [390.0, 165.0, 25.0], place: true },
  { name: 'elira', aka: ['elira.forest', 'forest', 'foresta'], pos: [259.0, 182.0, 23.0] },
  { name: 'erasmus', aka: ['erasmus.liminal void', 'liminal void', 'liminal', 'oblio'], pos: [2.0, 3.0, 28.0] },
  { name: 'boros', aka: ['boros.mountain', 'mountain', 'montagna'], pos: [437.0, 395.0, 61.0] },
  { name: 'meridia', aka: ['meridia.nexus of paths', 'nexus of paths', 'nexus'], pos: [300.0, 257.0, 25.0] },
  { name: 'lyra', aka: ['lyra.sanctum of whispers', 'sanctum', 'sanctum of whispers'], pos: [411.0, 281.0, 42.0] },
  { name: 'jorin', aka: ['jorin.tavern', 'tavern', 'taverna'], pos: [108.0, 228.0, 30.0] },
  { name: 'garin', aka: ['garin.village', 'village', 'villaggio', 'fabbro'], pos: [213.0, 303.0, 28.0] },
  { name: 'mara', aka: ['mara.village', 'erborista'], pos: [265.0, 294.0, 23.0] },
];

// One TP button per story NPC (LANDMARKS minus plain places), in the toolbar's
// NPC panel. Same path as /tp <name>: a TeleportLocal to the NPC's home spot.
function teleportToLandmark(lm) {
  const hx = Math.min(regionSize[0] - 0.5, Math.max(0.5, lm.pos[0]));
  const hy = Math.min(regionSize[1] - 0.5, Math.max(0.5, lm.pos[1]));
  send({ type: 'teleport', x: hx, y: hy, z: lm.pos[2] });
  addChatLine('System', `Teleporting to ${lm.name} (${hx.toFixed(1)}, ${hy.toFixed(1)}, ${lm.pos[2].toFixed(1)})`);
}
const npcBtn = document.getElementById('npc-btn');
const npcPanel = document.getElementById('npc-panel');
if (npcBtn && npcPanel) {
  const title = document.createElement('div');
  title.className = 'npc-title';
  title.textContent = 'Teleport to an NPC';
  npcPanel.appendChild(title);
  for (const lm of LANDMARKS) {
    if (lm.place) continue;
    const where = (lm.aka.find((a) => a.startsWith(lm.name + '.')) || '').slice(lm.name.length + 1);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tbtn npc-tp';
    const nm = document.createElement('b');
    nm.textContent = lm.name.charAt(0).toUpperCase() + lm.name.slice(1);
    b.appendChild(nm);
    if (where) {
      const w = document.createElement('span');
      w.textContent = where;
      b.appendChild(w);
    }
    b.title = `TP to ${lm.name} (${lm.pos[0]}, ${lm.pos[1]}, ${lm.pos[2]})`;
    b.addEventListener('click', () => { teleportToLandmark(lm); npcPanel.style.display = 'none'; });
    npcPanel.appendChild(b);
  }
  npcBtn.addEventListener('click', () => {
    npcPanel.style.display = npcPanel.style.display === 'block' ? 'none' : 'block';
    if (npcPanel.style.display === 'block' && audioPanel) audioPanel.style.display = 'none';   // same corner
  });
}

function resolveTpName(q) {
  const cands = [];
  for (const lm of LANDMARKS) {
    const names = [lm.name, ...lm.aka];
    const d = Math.hypot(lm.pos[0] - playerPos.x, lm.pos[1] + playerPos.z);
    if (names.some(n => n === q)) cands.push({ score: 0, dist: d, label: lm.name, pos: lm.pos });
    else if (names.some(n => n.includes(q) || q.includes(n))) cands.push({ score: 1, dist: d, label: lm.name, pos: lm.pos });
  }
  for (const [lid, st] of objectState) {
    if (!st?.isAvatar) continue;
    const mesh = objectMeshes.get(lid);
    if (!mesh) continue;
    const shown = [displayNames.get(st.fullId), `${st.firstName || ''} ${st.lastName || ''}`.trim()].filter(Boolean);
    if (!shown.length) continue;
    const lower = shown.map(n => n.toLowerCase());
    const p = mesh.position;
    const entry = { score: 1, dist: p.distanceTo(playerPos), label: shown[0], pos: [p.x, -p.z, p.y + 0.5] };
    if (lower.some(n => n === q)) { entry.score = 0; cands.push(entry); }
    else if (lower.some(n => n.includes(q))) cands.push(entry);
  }
  cands.sort((a, b) => (a.score - b.score) || (a.dist - b.dist));
  return cands.length ? cands[0] : null;
}

// ---- /att: what the viewer thinks the own avatar is wearing ---------------
// Worn attachments are not pickable (I passes through them), so this is the
// way to inspect them: one line per attachment linkset part, flags anything
// rigged that is NOT skinned to the avatar (that renders as a floating copy),
// and copies the full JSON to the clipboard.
function reportAttachments() {
  const rows = [];
  for (const [id, st] of objectState.entries()) {
    if (st.isAvatar) continue;
    let p = st.parentId, depth = 0;
    while (p && depth < 8) {
      const ps = objectState.get(p);
      if (!ps || ps.isAvatar) break;
      p = ps.parentId;
      depth++;
    }
    if (!p || p !== selfLocalId) continue;
    const m = objectMeshes.get(id);
    const meshId = m?.userData?._meshId || null;
    const data = meshId ? meshAssetCache.get(meshId) : null;
    const rigged = !!(data && data.skin);
    const skinned = !!m?.userData?._riggedMesh;
    const wp = m ? m.getWorldPosition(new THREE.Vector3()) : null;
    // Transparency as the sim sent it (per-face alpha) vs. what is actually
    // drawn (material opacity/visibility): a part the outfit hides with
    // alpha 0 but that still draws shows up as a stray copy.
    const faceAlpha = (m?.userData?._faceColors || []).map(c => (c ? +(+c[3]).toFixed(2) : null));
    const mats = m?.userData?._riggedMesh?.material || m?.material;
    const matList = Array.isArray(mats) ? mats : (mats ? [mats] : []);
    const drawnOpacity = matList.map(mt => (mt.visible === false ? 0 : +(mt.opacity ?? 1).toFixed(2)));
    const hiddenButDrawn = faceAlpha.length > 0 && faceAlpha.every(a => a === 0) && drawnOpacity.some(o => o > 0);
    rows.push({
      faceAlpha, drawnOpacity, hiddenButDrawn,
      localId: id, parentId: st.parentId, name: st.name || null,
      attachPoint: st.attachPoint ?? null, meshId,
      rigged, skinned, host: !!m?.userData?._riggedHost,
      inScene: !!m?.parent, visible: m ? m.visible : null,
      worldPos: wp ? wp.toArray().map(v => +v.toFixed(2)) : null,
    });
    // Names come from ObjectProperties; ask for any still unknown.
    if (!st.name && st.fullId) send({ type: 'request_object_properties', fullId: st.fullId });
  }
  const self = avatarMeshForLocalId(selfLocalId);
  const bad = rows.filter(r => r.rigged && !r.skinned);
  const byMesh = new Map();
  for (const r of rows) if (r.meshId) byMesh.set(r.meshId, (byMesh.get(r.meshId) || 0) + 1);
  const dupes = [...byMesh.entries()].filter(([, n]) => n > 1).map(([k, n]) => `${k.slice(0, 8)}x${n}`);
  const ghosts = rows.filter(r => r.hiddenButDrawn);
  for (const r of ghosts) addChatLine('System', `  hidden (alpha 0) but DRAWN: #${r.localId} point ${r.attachPoint} mesh ${String(r.meshId).slice(0, 8)}`);
  addChatLine('System', `Worn: ${rows.length} parts, ${rows.filter(r => r.rigged).length} rigged, ${ghosts.length} hidden-but-drawn, ` +
    `${bad.length} rigged but NOT fitted to the skeleton` +
    (dupes.length ? `, same mesh worn twice: ${dupes.join(', ')}` : '') +
    `. Avatar bones ready: ${!!(self && self.userData.ready && self.userData.bones)}. Full list copied.`);
  for (const r of bad) addChatLine('System', `  not fitted: ${r.name || '(name pending)'} #${r.localId} point ${r.attachPoint} mesh ${String(r.meshId).slice(0, 8)}`);
  copyText(JSON.stringify({ selfLocalId, selfReady: !!(self && self.userData.ready), rows }, null, 1));
}

// ---- /near [radius]: everything around the aim point, drawn or not --------
// For "it is in the desktop viewer but missing here": lists every object the
// viewer knows within `radius` metres of where you aim (crosshair/pointer, or
// the avatar if nothing is hit), with the reason it may not be drawn. An
// object absent from the list never reached the viewer at all.
const _nearV = new THREE.Vector3();
// /flex: every flexible (flexi) prim the viewer holds, region-wide -- flags,
// banners, hair, cloth. Answers "are flexi prims arriving at all?" directly.
function reportFlex() {
  const rows = [];
  for (const [id, st] of objectState.entries()) {
    if (st.isAvatar || !st.flexible) continue;
    const m = objectMeshes.get(id);
    if (m) m.getWorldPosition(_nearV);
    let geoSize = null, mats = null;
    if (m && m.geometry) {
      try {
        if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
        const bb = m.geometry.boundingBox;
        geoSize = [bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z].map(v => +v.toFixed(2));
      } catch {}
      const ml = Array.isArray(m.material) ? m.material : [m.material];
      mats = ml.map(mt => mt ? {
        tex: mt.map && mt.map.userData ? String(mt.map.userData.texId || '').slice(0, 8) : null,
        visible: mt.visible !== false, opacity: +(mt.opacity ?? 1).toFixed(2),
        transparent: !!mt.transparent, alphaTest: mt.alphaTest || 0,
      } : null);
    }
    rows.push({
      localId: id, name: st.name || null, shape: st.shape || null,
      dist: m ? +_nearV.distanceTo(playerPos).toFixed(1) : null,
      worldPos: m ? _nearV.toArray().map(v => +v.toFixed(1)) : null,
      inScene: !!(m && m.parent), visible: m ? m.visible !== false : false,
      instanced: !!(m && m.userData._instanceKey), volume: !!(m && m.userData._volume),
      size: m && m.userData._scale ? m.userData._scale.map(v => +(+v).toFixed(2)) : null,
      geoSize, groups: m && m.geometry ? m.geometry.groups.length : null,
      vp: (m && m.userData._vp) || null,
      faceTextures: (st.textureIds || [st.textureId]).slice(0, 8),
      faceColors: ((m && m.userData._primTex && m.userData._primTex.faceColors) || []).slice(0, 8),
      mats,
      flexible: st.flexible,
    });
    if (!st.name && st.fullId) send({ type: 'request_object_properties', fullId: st.fullId });
  }
  rows.sort((a, b) => (a.dist ?? 1e9) - (b.dist ?? 1e9));
  addChatLine('System', `Flexible prims known: ${rows.length}. Full list copied.`);
  for (const x of rows.slice(0, 6)) addChatLine('System', `  #${x.localId} ${x.name || '(name pending)'} ${x.dist ?? '?'}m ${x.inScene ? (x.visible ? 'drawn' : 'hidden') : 'NOT in scene'}`);
  copyText(JSON.stringify({ count: rows.length, nearest: rows.slice(0, 6) }, null, 1));
}

function reportNear(radius) {
  const r = Math.max(1, Math.min(radius || 6, 60));
  let center = null;
  try { center = pickFocusPoint(); } catch {}
  if (!center) center = playerPos.clone();
  const rows = [];
  for (const [id, st] of objectState.entries()) {
    if (st.isAvatar) continue;
    const m = objectMeshes.get(id);
    if (!m) { rows.push({ localId: id, name: st.name || null, why: ['no mesh built'] }); continue; }
    m.getWorldPosition(_nearV);
    const d = _nearV.distanceTo(center);
    if (d > r) continue;
    const why = [];
    if (!m.parent) why.push('not in scene');
    if (m.visible === false) why.push('hidden (culled)');
    if (m.userData._tinyVisible === false) why.push('too small on screen');
    if (_nearV.distanceTo(playerPos) > DRAW_DISTANCE) why.push(`beyond draw distance ${DRAW_DISTANCE}m`);
    if (isGhostObject(m)) why.push('fully transparent (alpha 0)');
    if (m.userData._deferredMeshAsset) why.push('mesh not downloaded yet');
    if (m.userData._meshId && !m.userData._isMeshAsset) why.push('mesh pending');
    if (m.userData._volumePending) why.push('shape still building');
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    if (mats.length && mats.every(mt => mt && (mt.visible === false || mt.opacity === 0))) why.push('all materials invisible');
    rows.push({
      localId: id, name: st.name || null, shape: m.userData._shape || st.shape || null,
      dist: +d.toFixed(1), flexible: !!st.flexible, mesh: !!m.userData._meshId,
      size: m.userData._scale ? m.userData._scale.map(v => +(+v).toFixed(2)) : null,
      textures: [...new Set(st.textureIds || [st.textureId])].filter(Boolean).map(t => t.slice(0, 8)),
      why,
    });
    if (!st.name && st.fullId) send({ type: 'request_object_properties', fullId: st.fullId });
  }
  rows.sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0));
  const issues = rows.filter(x => x.why.length);
  addChatLine('System', `Near (${r}m around aim): ${rows.length} objects, ${issues.length} not drawn normally. Full list copied.`);
  for (const x of issues.slice(0, 8)) {
    addChatLine('System', `  #${x.localId} ${x.name || '(name pending)'} ${x.shape || ''} ${x.dist ?? ''}m: ${x.why.join(', ')}`);
  }
  copyText(JSON.stringify({ center: center.toArray().map(v => +v.toFixed(1)), radius: r, drawDistance: DRAW_DISTANCE, rows }, null, 1));
}

// ---- /r and /t: grid regions -------------------------------------------
// The grid only answers name searches of 3+ characters (prefix match), so
// there is no "list everything" request. Regions seen in earlier answers are
// remembered here so a bare /r can still list them.
const REGION_CACHE_KEY = 'craftstorm.knownRegions';
const knownRegions = new Map();   // lowercase name -> { name, x, y }
try {
  for (const r of JSON.parse(localStorage.getItem(REGION_CACHE_KEY) || '[]')) knownRegions.set(r.name.toLowerCase(), r);
} catch {}
// Seed: Craft-World regions found by name search, so bare /r is useful on a fresh browser.
for (const r of [{ name: 'Medieval Castle', x: 9997, y: 10002 }, { name: 'Medieval Gdr', x: 9980, y: 10014 }]) {
  if (!knownRegions.has(r.name.toLowerCase())) knownRegions.set(r.name.toLowerCase(), r);
}
let regionSearchTimer = null;

function rememberRegions(list) {
  const curGrid = lastLoginRequest?.loginUri || (loginUriEl ? loginUriEl.value : '');
  for (const r of list) {
    knownRegions.set(r.name.toLowerCase(), r);
    if (r?.name) rememberGridRegion(curGrid, r.name);
  }
  try { localStorage.setItem(REGION_CACHE_KEY, JSON.stringify([...knownRegions.values()])); } catch {}
  refreshRegionDatalist(curGrid);
}

// A chat line whose region names are links: click one to go there (same as
// /t <name>). Built with DOM nodes, never innerHTML, since names come from the grid.
function addRegionLine(prefix, list) {
  const div = document.createElement('div');
  const nameSpan = document.createElement('span');
  nameSpan.className = 'name';
  nameSpan.textContent = 'System: ';
  div.appendChild(nameSpan);
  div.appendChild(document.createTextNode(prefix + ' '));
  list.forEach((r, i) => {
    const a = document.createElement('a');
    a.textContent = r.name;
    a.title = `Teleport to ${r.name} (${r.x},${r.y})`;
    a.style.cssText = 'color:#6cb6ff;text-decoration:underline;cursor:pointer;';
    a.addEventListener('click', () => handleRegionTeleport({ region: r.name, x: null, y: null, z: null }));
    div.appendChild(a);
    div.appendChild(document.createTextNode(i < list.length - 1 ? ', ' : ''));
  });
  div.appendChild(document.createTextNode(' — click a name to go'));
  chatlog.appendChild(div);
  chatlog.scrollTop = chatlog.scrollHeight;
}

function handleRegionList(query) {
  const q = query.toLowerCase();
  const cached = [...knownRegions.values()].filter(r => !q || r.name.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (cached.length) addRegionLine('Known regions:', cached);
  if (query.length >= 3) {
    send({ type: 'map_search', name: query });
    clearTimeout(regionSearchTimer);
    regionSearchTimer = setTimeout(() => {
      addChatLine('System', `No answer from the grid for '${query}' (it matches region names that start with the text).`);
    }, 4000);
  } else if (!cached.length) {
    addChatLine('System', 'No regions known yet. Use /r <3+ letters> to ask the grid, e.g. /r medieval');
  } else if (query) {
    addChatLine('System', 'The grid only searches names of 3+ letters. Use /r <more letters>.');
  }
}

function handleRegionTeleport(cmd) {
  if (!lastLoginRequest) { addChatLine('System', 'Not logged in.'); return; }
  const known = knownRegions.get(cmd.region.toLowerCase());
  const region = known ? known.name : cmd.region;
  const x = cmd.x ?? 128, y = cmd.y ?? 128, z = cmd.z ?? 30;
  addChatLine('System', `Teleporting to ${region} (${x}, ${y}, ${z}) — reconnecting…`);
  // The bridge keeps a single UDP circuit, so a region change is a relogin:
  // drop the socket (the bridge logs the agent out) and run the reconnect path,
  // which logs in at the new start. BridgeClient.close() detaches the socket
  // before its close event fires, so onClose will not do this for us; start
  // the reconnect explicitly. Attempts are set so it fires once, after ~3 s,
  // giving the grid time to release the old session.
  pendingRegionHop = { region, startType: 'custom', startX: x, startY: y, startZ: z };
  loggedIn = false;
  touchControls?.setActive(false);
  reconnectAttempts = MAX_RECONNECT_ATTEMPTS - 1;
  bridge.close();
  scheduleBridgeReconnect();
}

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && chatInput.value.trim()) {
    const text = chatInput.value.trim();
    const command = parseChatCommand(text);
    if (command.type === 'hide-part') {
      // Debug aid: toggle one object (and its skinned body) on/off locally,
      // to find which attachment part is the stray copy.
      const m = objectMeshes.get(command.localId);
      if (m) {
        m.visible = !m.visible;
        addChatLine('System', `#${command.localId} ${m.visible ? 'shown' : 'hidden'} (local only).`);
      } else {
        addChatLine('System', `No object #${command.localId}.`);
      }
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'flex') {
      reportFlex();
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'near') {
      reportNear(command.radius);
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'attachments') {
      reportAttachments();
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'tp-hint') {
      setTpHint(command.on === null ? !tpHintEnabled : command.on);
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'click-tp') {
      setClickTeleport(command.on === null ? !clickTeleport : command.on);
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'region-list' || command.type === 'region-teleport') {
      if (command.type === 'region-list') handleRegionList(command.query);
      else handleRegionTeleport(command);
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'teleport-list') {
      addChatLine('System', `Places: ${LANDMARKS.map(l => l.name).join(', ')} — /tp <name> or /tp X Y [Z]`);
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'teleport-coordinates') {
      const targetSimX = Math.min(regionSize[0] - 0.5, Math.max(0.5, command.x));
      const targetSimY = Math.min(regionSize[1] - 0.5, Math.max(0.5, command.y));
      const targetSimZ = command.z ?? (terrainHeightAt(targetSimX, targetSimY) + 1.5);
      // Via the sim (TeleportLocal), never by setting playerPos directly: a
      // local jump is just snapped back to wherever the sim still has the
      // agent -- same rule as double-click teleport below.
      send({ type: 'teleport', x: targetSimX, y: targetSimY, z: targetSimZ });
      addChatLine('System', `Teleporting to (${targetSimX.toFixed(1)}, ${targetSimY.toFixed(1)}, ${targetSimZ.toFixed(1)})`);
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    if (command.type === 'teleport-name') {
      // Not coordinates: a place, NPC or avatar name.
      const nameQ = command.query;
      if (nameQ) {
        const hit = resolveTpName(nameQ);
        if (hit) {
          const hx = Math.min(regionSize[0] - 0.5, Math.max(0.5, hit.pos[0]));
          const hy = Math.min(regionSize[1] - 0.5, Math.max(0.5, hit.pos[1]));
          send({ type: 'teleport', x: hx, y: hy, z: hit.pos[2] });
          addChatLine('System', `Teleporting to ${hit.label} (${hx.toFixed(1)}, ${hy.toFixed(1)}, ${hit.pos[2].toFixed(1)})`);
        } else {
          addChatLine('System', `Unknown place or person '${nameQ}'. Bare /tp lists places; avatars resolve when in view.`);
        }
        chatInput.value = '';
        chatInput.blur();
        return;
      }
    }
    if (command.type === 'im') {
      const rest = command.args;
      if (rest.length < 2) {
        addChatLine('System', 'Usage: /im <name> <message>');
      } else {
        // Two-token names first ("Guest User7"), then single ("Syra").
        let target = null, message = '';
        if (rest.length >= 3) {
          target = resolveImTarget((rest[0] + ' ' + rest[1]).toLowerCase());
          if (target) message = rest.slice(2).join(' ');
        }
        if (!target) {
          target = resolveImTarget(rest[0].toLowerCase());
          if (target) message = rest.slice(1).join(' ');
        }
        if (!target) {
          addChatLine('System', `Nobody called '${rest[0]}' in view.`);
        } else if (target.label === selfChatName) {
          addChatLine('System', "That's you -- message not sent.");
        } else if (target.isNPC) {
          addChatLine('System', `${target.label} is an NPC and can't receive IMs -- walk close and talk instead.`);
        } else if (!message.trim()) {
          addChatLine('System', 'Usage: /im <name> <message>');
        } else {
          const known = imSessions.get(target.uuid);
          if (known) send({ type: 'im', targetId: target.uuid, message, sessionId: known.sessionId, dialog: 17 });
          else send({ type: 'im', targetId: target.uuid, message });
          addImLine(null, message, true, target.label);
        }
      }
      chatInput.value = '';
      chatInput.blur();
      return;
    }
    send({ type: 'chat', message: command.message, channel: 0 });
    chatInput.value = '';
    chatInput.blur();
  }
});

// --------------------------------------------------------------------
// Mouse look (pointer lock) + WASD/arrows + touch/sit
// --------------------------------------------------------------------
const CTRL_AT_POS = 0x1, CTRL_AT_NEG = 0x2;
const CTRL_UP_POS = 0x10, CTRL_UP_NEG = 0x20;
// indra/llcommon/indra_constants.h AGENT_CONTROL_FAST_AT/FLY -- FAST_AT is a
// modifier bit sent alongside AT_POS/AT_NEG (not a separate fast-backward flag).
const CTRL_FAST_AT = 0x400, CTRL_FLY = 0x2000;
// VR slow gear: a nudge marked with FAST_LEFT. The CraftSim sim moves at half speed for that pair;
// any other sim moves at its normal speed.
const CTRL_NUDGE_AT_POS = 0x80000, CTRL_NUDGE_AT_NEG = 0x100000, CTRL_FAST_LEFT = 0x800;
// Keyboard turning, as the desktop viewer does it: 90 deg/s
// (llagent.cpp YAW_RATE), ramping in from 5% over the first 0.25s a key is
// held (LLFloaterMove::getYawRate) so a tap is a small, precise nudge.
// The old flat 2.2 rad/s (126 deg/s) spun past what you aimed at.
const TURN_RATE = Math.PI / 2;
const YAW_NUDGE_RATE = 0.05, NUDGE_TIME = 0.25;
let turnHeldT = 0;

const keyState = { w: false, a: false, s: false, d: false, space: false, shift: false, pgdn: false };
// Held mouse buttons drive movement while pointer-locked, SL-style: left
// alone walks forward, right alone walks backward, and (matching SL's own
// convention) both held together always means forward, overriding the lone
// right-button backward.
const mouseState = { left: false, right: false };
let flying = false;
let yawEuler = 0, pitchEuler = 0;
// View tilt: straight up to straight down (180 degrees), never over the pole,
// where the view would flip.
const MAX_PITCH = Math.PI / 2;
const clampPitch = (p) => Math.max(-MAX_PITCH, Math.min(MAX_PITCH, p));
// Looking up, the camera stops sinking here and only turns: further down it
// would hit the floor and end up inside our own avatar, hiding the sky.
const MAX_BOOM_UP = 0.35;
// Damped camera anchor (see the lookTarget smoothing at the camera block).
const smoothLook = new THREE.Vector3(0, 20, 0);
let smoothLookInit = false;
// Damped self-avatar display position. playerPos carries 10Hz server-Y steps
// (self_pos handler) fighting 60fps local gravity, plus cm-level hunting
// between terrain/collision/server floor sources -- copied raw, the avatar
// visibly bobs while standing even though the smoothed camera doesn't.
// Render the damped position instead; gameplay (playerPos, collision,
// camera) is untouched. Teleports snap, grounded steps absorb.
const selfDisplayPos = new THREE.Vector3(0, 20, 0);
const AIRBORNE_SPEED = 1.5;      // m/s, vertical: above this the height tracks faster
const AIRBORNE_DAMP_RATE = 30;   // jumps and falls: quick, but never a one-frame snap
const HEIGHT_DAMP_RATE = 12;
let selfDisplayInit = false;

// On-screen camera pad. Mouse-look requires pointer lock, which is awkward on a
// trackpad and unavailable on touch, so these drive yaw/pitch directly. The
// held direction is applied per frame in the main loop rather than per click,
// so panning is smooth and frame-rate independent.
const camPad = { yaw: 0, pitch: 0 };
const CAM_PAD_RATE = 1.6;   // radians per second

function bindCamButton(id, axis, dir) {
  const el = document.getElementById(id);
  if (!el) return;
  const start = (e) => { e.preventDefault(); camPad[axis] = dir; };
  const stop = () => { camPad[axis] = 0; };
  el.addEventListener('pointerdown', start);
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointerleave', stop);
  el.addEventListener('pointercancel', stop);
}
bindCamButton('cam-left', 'yaw', 1);
bindCamButton('cam-right', 'yaw', -1);
bindCamButton('cam-up', 'pitch', 1);
bindCamButton('cam-down', 'pitch', -1);
document.getElementById('cam-center')?.addEventListener('click', () => { pitchEuler = 0; });
let jumpRequested = false;
let verticalVel = 0;
let cameraMode = 'rear'; // 'rear' (default over-the-shoulder) | 'front' (selfie view)

function setFlying(on) {
  if (on === flying) return;
  flying = on;
  const qbFly = document.getElementById('qb-fly');
  if (qbFly) qbFly.classList.toggle('on', flying);
  addChatLine('System', flying ? 'Flying on.' : 'Flying off.');
}

renderer.domElement.addEventListener('click', () => {
  if (document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
});
// double-click to touch pointed object without needing T
// Its own raycaster rather than the shared `raycaster`: pickObject() runs every
// frame and depends on that one's `far` and layer mask, and teleporting has to
// reach past TOUCH_RANGE.
const tpRaycaster = new THREE.Raycaster();
// Instanced and batched objects live on PROXY_LAYER (their source meshes are
// not drawn); without it teleport aim and the landing probe went straight
// through them.
tpRaycaster.layers.enable(PROXY_LAYER);

// Optional single-click teleport on bare terrain (/click on|off). Off by default:
// the normal way is the SL-style double-click on land.
let clickTeleport = false;
try { clickTeleport = localStorage.getItem('craftstorm.clickTeleport') === 'on'; } catch {}
function setClickTeleport(on) {
  clickTeleport = on;
  try { localStorage.setItem('craftstorm.clickTeleport', on ? 'on' : 'off'); } catch {}
  addChatLine('System', on ? 'Single click on the ground now teleports you there (/click off to disable).'
                           : 'Single-click teleport off; double-click the ground to teleport.');
}
// Whether the pointer was already captured when the press began: the press that
// *enters* the 3D view must not count as a teleport click.
let mouseDownWasLocked = false;

// Where a teleport aimed along `aim` (NDC) would land: the nearest of the
// terrain and (with includeObjects) any visible object surface. A wall or
// other steep face is not somewhere to stand: step back off it towards the
// camera and drop onto whatever floor is below that spot instead.
// Returns {point, onObject} or null.
const _tpNormal = new THREE.Vector3();
const _tpNormalMat = new THREE.Matrix3();
const _tpDown = new THREE.Vector3(0, -1, 0);
const tpDownRay = new THREE.Raycaster();
function tpSurfaceHits(raycaster, includeObjects) {
  raycaster.camera = camera;   // sprites (name labels) cannot raycast without it
  // Real terrain chunks only -- deliberately *not* the flat placeholder: that
  // plane is unbounded by the region, so a horizon click produced a spot
  // outside the sim and the teleport was rejected.
  const t = raycaster.intersectObjects(terrainGroup.children, false);
  let best = t.length ? { point: t[0].point.clone(), dist: t[0].distance, hit: t[0], onObject: false } : null;
  if (includeObjects) {
    try {
      for (const h of intersectObjectsAccelerated(raycaster, pickRoots, true)) {
        let o = h.object;
        while (o && !pickLocalId.has(o)) o = o.parent;
        if (!o || o.visible === false || isGhostObject(o)) continue;
        if (!best || h.distance < best.dist) best = { point: h.point.clone(), dist: h.distance, hit: h, onObject: true };
        break;
      }
    } catch {}
  }
  return best;
}
function computeTpTarget(aim, includeObjects, maxDist = Infinity) {
  if (aim.origin) tpRaycaster.set(aim.origin, aim.direction);   // a VR controller's ray
  else tpRaycaster.setFromCamera(aim, camera);
  tpRaycaster.far = maxDist;
  const best = tpSurfaceHits(tpRaycaster, includeObjects);
  if (!best) return null;
  let { point, onObject, hit } = best;
  let upright = true;
  if (hit && hit.face) {
    _tpNormal.copy(hit.face.normal);
    _tpNormalMat.getNormalMatrix(hit.object.matrixWorld);
    _tpNormal.applyMatrix3(_tpNormalMat).normalize();
    upright = _tpNormal.y >= 0.6;
  }
  if (!upright) {
    // Back off 0.6m along the ray, then look down for a floor (<= 30m).
    const from = point.clone().addScaledVector(tpRaycaster.ray.direction, -0.6);
    from.y += 1.0;
    tpDownRay.set(from, _tpDown);
    tpDownRay.far = 31;
    tpDownRay.layers.mask = tpRaycaster.layers.mask;
    const floor = tpSurfaceHits(tpDownRay, includeObjects);
    if (floor) { point = floor.point; onObject = floor.onObject; }
    else point = from;
  }
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) return null;
  return { point, onObject };
}

// Double-click to teleport, as in SL's "Double-Click on land" preference.
// Lands on whatever surface is under the cursor -- terrain or an object's
// floor/roof (the exact intersection, see computeTpTarget).
let freeClick = null;   // last left press made with the pointer not captured
function tpAimFromEvent(ev) {
  // Aim with the pointer position of the click itself, not the tracked
  // mouseUV, which can lag behind or be stale. With the mouse captured there
  // is no pointer: aim at the crosshair (screen centre).
  // A double-click that started with a free pointer: its first click captured
  // the mouse, but it still means the spot pointed at, not the crosshair.
  const free = ev && ev.type === 'dblclick' && freeClick && performance.now() - freeClick.t < 1000 ? freeClick : null;
  if (!free && document.pointerLockElement === renderer.domElement) return new THREE.Vector2(0, 0);
  if (ev) {
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width && rect.height) {
      const { x, y } = free || { x: ev.clientX, y: ev.clientY };
      return new THREE.Vector2(((x - rect.left) / rect.width) * 2 - 1,
                               -((y - rect.top) / rect.height) * 2 + 1);
    }
  }
  return mouseUV;
}
function teleportToCursor(includeObjects = false, ev = null) {
  const target = computeTpTarget(tpAimFromEvent(ev), includeObjects);
  if (!target) {
    addChatLine('System', 'Teleport: no ground under the cursor (sky, water or terrain not loaded yet).');
    flashNotice('Teleport: no ground under the cursor');
    worldAudio.uiSound('fail');
    return false;
  }
  const p = target.point;
  try {
    const aim = tpAimFromEvent(ev), rect = renderer.domElement.getBoundingClientRect();
    const back = p.clone().project(camera);
    dbg(`[tp] aim ndc=(${aim.x.toFixed(3)},${aim.y.toFixed(3)}) hit reprojects to ndc=(${back.x.toFixed(3)},${back.y.toFixed(3)}) ` +
      `canvas rect=${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)} window=${window.innerWidth}x${window.innerHeight} ` +
      `aspect=${camera.aspect.toFixed(3)} ev=${ev ? ev.clientX + ',' + ev.clientY : 'none'} locked=${document.pointerLockElement === renderer.domElement} ` +
      `hit=(${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}) self=(${playerPos.x.toFixed(2)},${playerPos.y.toFixed(2)},${playerPos.z.toFixed(2)})`);
  } catch {}
  // The sim has to be the one to move us -- see send_teleport_local in
  // bridge.py. Setting playerPos here would just be snapped back to wherever
  // the sim still thinks the agent is. threeToSim, plus clearance so we land
  // standing on the surface rather than inside it.
  send({ type: 'teleport', x: p.x, y: -p.z, z: p.y + 0.5 });
  addChatLine('System', `Teleporting to (${p.x.toFixed(1)}, ${(-p.z).toFixed(1)}, ${p.y.toFixed(1)})${target.onObject ? ' on an object' : ''}`);
  worldAudio.uiSound('send');   // arrival / failure sounds come with teleport_result
  if (tpHint) tpHint.flash = performance.now();
  return true;
}

// "TP here" hint: a ring on the exact landing spot under the cursor (or the
// crosshair in mouselook) with a label saying how to go there. Follows the
// pointer at 10Hz; hidden over sky, while typing, and when /tphint off.
const TP_HINT_RANGE = 150;
// The ring is off until Z toggles it on (Z again hides it); Y only teleports.
let tpHintShown = false;
let tpHintEnabled = true;
try { tpHintEnabled = localStorage.getItem('craftstorm.tpHint') !== 'off'; } catch {}
let tpHint = null;
let tpHintNextAt = 0;
let pointerOverCanvas = false;
renderer.domElement.addEventListener('pointerenter', () => { pointerOverCanvas = true; });
renderer.domElement.addEventListener('pointerleave', () => { pointerOverCanvas = false; });
function makeTpHint() {
  const g = new THREE.Group();
  const ringMat = new THREE.MeshBasicMaterial({ color: 0x7fe0a8, transparent: true, opacity: 0.45,
                                                depthTest: false, depthWrite: false, side: THREE.DoubleSide, fog: false });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.32, 0.42, 40), ringMat);
  ring.rotation.x = -Math.PI / 2;
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.07, 16), ringMat);
  dot.rotation.x = -Math.PI / 2;
  const disc = new THREE.Mesh(new THREE.CircleGeometry(0.32, 40),
    new THREE.MeshBasicMaterial({ color: 0x7fe0a8, transparent: true, opacity: 0.07, depthTest: false, depthWrite: false, side: THREE.DoubleSide, fog: false }));
  disc.rotation.x = -Math.PI / 2;
  g.add(disc, ring, dot);
  for (const m of [disc, ring, dot]) { m.renderOrder = 998; m.raycast = () => {}; }
  const opts = { fontPx: 22, bg: 'rgba(10, 20, 16, 0.72)', border: 'rgba(127, 224, 168, 0.75)', borderWidth: 2, color: '#d8ffe8' };
  const label = makeTpKeyLabel();
  const labelShift = label;
  label.renderOrder = 999; label.raycast = () => {}; label.visible = false; scene.add(label);
  g.visible = false;
  scene.add(g);
  return { g, ring, label, labelShift, flash: 0 };
}
// The hint's label: a drawn keycap [Y] followed by "teleport here", so which
// key to press reads at a glance (plain "Y: TP here" text did not).
function makeTpKeyLabel() {
  const fontPx = 26, ss = 4;
  const font = `bold ${fontPx}px system-ui, sans-serif`;
  _labelMeasureCtx.font = font;
  const text = 'teleport here';
  const textW = _labelMeasureCtx.measureText(text).width;
  const keyW = Math.round(fontPx * 1.55), keyH = Math.round(fontPx * 1.55);
  const pad = Math.round(fontPx * 0.45), gap = Math.round(fontPx * 0.45);
  const W = Math.ceil(pad + keyW + gap + textW + pad), H = keyH + pad * 2;
  const canvas = document.createElement('canvas');
  canvas.width = W * ss; canvas.height = H * ss;
  const c = canvas.getContext('2d');
  c.scale(ss, ss);
  // Plate
  c.fillStyle = 'rgba(10, 20, 16, 0.78)';
  c.strokeStyle = 'rgba(127, 224, 168, 0.8)';
  c.lineWidth = 2;
  c.beginPath(); c.roundRect(1, 1, W - 2, H - 2, Math.min(14, H * 0.3)); c.fill(); c.stroke();
  // Keycap: light key with a darker bottom edge, like a real key
  const kx = pad, ky = pad;
  c.fillStyle = '#4c8f6a';
  c.beginPath(); c.roundRect(kx, ky + 3, keyW, keyH - 3, 7); c.fill();
  c.fillStyle = '#eafff2';
  c.beginPath(); c.roundRect(kx, ky, keyW, keyH - 5, 7); c.fill();
  c.fillStyle = '#0d2a1b';
  c.font = `bold ${Math.round(fontPx * 1.05)}px system-ui, sans-serif`;
  c.textAlign = 'center'; c.textBaseline = 'middle';
  c.fillText('Y', kx + keyW / 2, ky + (keyH - 5) / 2 + 1);
  // Caption
  c.font = font;
  c.textAlign = 'left';
  c.lineJoin = 'round'; c.lineWidth = 4; c.strokeStyle = 'rgba(0,0,0,0.85)';
  c.strokeText(text, kx + keyW + gap, H / 2);
  c.fillStyle = '#d8ffe8';
  c.fillText(text, kx + keyW + gap, H / 2);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.anisotropy = 4;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  const w = W / LABEL_PX_PER_UNIT, h = H / LABEL_PX_PER_UNIT;
  sprite.scale.set(w, h, 1);
  sprite.userData.baseScale = { x: w, y: h };
  return sprite;
}

function hideTpHint() {
  if (!tpHint) return;
  tpHint.last = null;   // re-aim as soon as it may show again
  tpHint.g.visible = false;
  tpHint.label.visible = false;
  tpHint.labelShift.visible = false;
}
function updateTpHint(nowMs) {
  const locked = document.pointerLockElement === renderer.domElement;
  if (!tpHintEnabled || !tpHintShown || !loggedIn || (!locked && !pointerOverCanvas) || isTypingTarget(document.activeElement)) { hideTpHint(); return; }
  if (!tpHint) tpHint = makeTpHint();
  const ax = locked ? 0 : mouseUV.x, ay = locked ? 0 : mouseUV.y;
  const cp = camera.position, cq = camera.quaternion;
  const still = tpHint.last && tpHint.last[0] === ax && tpHint.last[1] === ay &&
    tpHint.last[2] === cp.x && tpHint.last[3] === cp.y && tpHint.last[4] === cp.z &&
    tpHint.last[5] === cq.x && tpHint.last[6] === cq.y && tpHint.last[7] === cq.z && tpHint.last[8] === cq.w;
  // Re-aim only when the pointer or camera moved: the cast walks every pick
  // root out to TP_HINT_RANGE. 10Hz normally, 4Hz while load is being shed.
  if (!still && nowMs >= tpHintNextAt) {
    tpHintNextAt = nowMs + (shedLevel >= 1 ? 250 : 100);
    tpHint.last = [ax, ay, cp.x, cp.y, cp.z, cq.x, cq.y, cq.z, cq.w];
    const target = computeTpTarget(new THREE.Vector2(ax, ay), true, TP_HINT_RANGE);
    if (!target) { hideTpHint(); tpHint.last = [ax, ay, cp.x, cp.y, cp.z, cq.x, cq.y, cq.z, cq.w]; return; }
    tpHint.g.position.copy(target.point);
    tpHint.g.position.y += 0.03;
    // Y teleports onto any surface, touchable objects included: one label.
    tpHint.showShift = false;
    tpHint.g.visible = true;
  }
  if (!tpHint.g.visible) return;
  const dist = tpHint.g.position.distanceTo(camera.position);
  // Constant-ish on-screen size: grows with distance, never below 1m across.
  const s = Math.max(0.6, dist * 0.028);
  // Pulse briefly right after a teleport was sent from it.
  const since = nowMs - (tpHint.flash || 0);
  const pulse = since < 500 ? 1 + 0.6 * Math.sin((since / 500) * Math.PI) : 1;
  tpHint.g.scale.setScalar(s * pulse);
  const show = tpHint.showShift ? tpHint.labelShift : tpHint.label;
  const other = tpHint.showShift ? tpHint.label : tpHint.labelShift;
  other.visible = false;
  // The caption is only for someone who has paused on a spot; while the
  // pointer sweeps around, the faint ring alone marks the target.
  if (!still) tpHint.restSince = nowMs;
  const resting = nowMs - (tpHint.restSince || nowMs) > 700;
  show.visible = resting;
  if (show.material) show.material.opacity = 0.7;
  if (!resting) return;
  show.position.set(tpHint.g.position.x, tpHint.g.position.y + 0.35 * s + 0.25, tpHint.g.position.z);
  updateLabelScale(show, dist);
}
function setTpHint(on) {
  tpHintEnabled = on;
  try { localStorage.setItem('craftstorm.tpHint', on ? 'on' : 'off'); } catch {}
  if (!on) hideTpHint();
  addChatLine('System', on ? 'Teleport hint on: the ring shows where Y teleports you (/tphint off to hide).'
                           : 'Teleport hint off (/tphint on to show it again).');
}

renderer.domElement.addEventListener('dblclick', (e) => {
  hideObjectMenu();
  if (!loggedIn) return;
  // Always teleport: touching is in the click menu (and on the right button).
  // Single-click teleport (/click on) has already moved us, except onto objects.
  const sent = clickTeleport && selectedLocalId == null && !e.shiftKey ? null : teleportToCursor(true, e);
  send({ type: 'diag', text: JSON.stringify({ dblclick: { sent, locked: document.pointerLockElement === renderer.domElement, selected: selectedLocalId } }) });
  e.preventDefault();
});
// While playing (pointer locked) the right mouse button drives backward
// walk instead of touching, so suppress both the touch-on-right-click and
// the browser's own context menu; the un-locked inspection flow (mouse-pick
// before clicking into the view) still uses right-click to touch.
renderer.domElement.addEventListener('contextmenu', (e) => {
  if (document.pointerLockElement === renderer.domElement) {
    e.preventDefault();
    return;
  }
  if (selectedLocalId != null && loggedIn) {
    touchObject(selectedLocalId);
    e.preventDefault();
  }
});
let mouseDragStartRot = null;
// Alt focus point (world): Alt+mousedown focuses the pointed object and the
// drag orbits around it instead of the avatar — SL-style. Null = avatar.
// Cleared on release so the view always comes home by itself.
let altFocus = null;
function pickFocusPoint() {
  try {
    tpRaycaster.setFromCamera(mouseUV, camera);
    tpRaycaster.far = Infinity;
    const hits = intersectObjectsAccelerated(tpRaycaster, pickRoots, true);
    for (const h of hits) {
      let o = h.object;
      while (o && !pickLocalId.has(o)) o = o.parent;
      if (o && o.visible !== false && !isGhostObject(o)) return h.point.clone();
    }
    // Earth itself is not a pick root (only object meshes register), so the
    // set above never hits terrain or water. Test the ground explicitly and
    // take whichever is nearer, exactly like teleport targeting does.
    let best = hits.length ? hits[0].point.clone() : null;
    let bestDist = hits.length ? hits[0].distance : Infinity;
    try {
      const ground = tpRaycaster.intersectObjects(terrainGroup.children, false);
      if (ground.length && ground[0].distance < bestDist) {
        best = ground[0].point.clone();
        bestDist = ground[0].distance;
      }
    } catch {}
    // Sea: the water plane is scene dressing, not a pick root either.
    try {
      if (typeof water !== 'undefined' && water) {
        const wet = tpRaycaster.intersectObject(water, false);
        if (wet.length && wet[0].distance < bestDist) {
          best = wet[0].point.clone();
          bestDist = wet[0].distance;
        }
      }
    } catch {}
    // Sky: nothing to hit at all. Focus a point along the ray (a few boom
    // lengths out) so the drag still orbits something predictable instead of
    // falling back to the avatar behind your back.
    if (!best) {
      try {
        const d = Math.max(10, Math.min(150, camDistance * 3));
        best = tpRaycaster.ray.at(d, new THREE.Vector3());
      } catch {}
    }
    if (best) return best;
  } catch {}
  return null;
}
renderer.domElement.addEventListener('mousedown', (e) => {
  hideObjectMenu();
  if (e.button === 0) { mouseState.left = true; e.preventDefault(); }
  else if (e.button === 2) { mouseState.right = true; e.preventDefault(); }
  mouseDragStartRot = { yaw: yawEuler, pitch: pitchEuler, alt: e.altKey };
  mouseDownWasLocked = document.pointerLockElement === renderer.domElement;
  if (e.button === 0 && !mouseDownWasLocked) freeClick = { x: e.clientX, y: e.clientY, t: performance.now() };
  // Alt-drive is free camera (orbit/zoom below): it must not move the avatar,
  // touch anything, or take pointer lock. Alt+press also focuses the pointed
  // object so the drag orbits around it; empty sky = orbit the avatar.
  if (e.altKey) altFocus = pickFocusPoint();
  if (loggedIn && !e.altKey) renderer.domElement.requestPointerLock();
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 0) mouseState.left = false;
  else if (e.button === 2) mouseState.right = false;
  // Focus was only ever for the Alt-drive in progress: come home to the avatar.
  altFocus = null;

  const rotDist = mouseDragStartRot ? Math.abs(yawEuler - mouseDragStartRot.yaw) + Math.abs(pitchEuler - mouseDragStartRot.pitch) : 100;
  const altDrive = (mouseDragStartRot && mouseDragStartRot.alt) || e.altKey;
  if (clickTeleport && e.button === 0 && !altDrive && rotDist < 0.02 && e.target === renderer.domElement
      && selectedLocalId == null && loggedIn && !mouseDownWasLocked) {
    teleportToCursor(false, e);
  }
  // A click straight on a web picture (MOAP snapshot) shows it full screen,
  // provided nothing solid is in front of it.
  let pictureOpened = false;
  if (e.button === 0 && !altDrive && rotDist < 0.02 && e.target === renderer.domElement && loggedIn) {
    // Aim with the click's own position: mouseUV is only refreshed by mousemove and sits at
    // screen centre in look mode, which put the ray nowhere near what was clicked.
    const _r = renderer.domElement.getBoundingClientRect();
    if (!mouseDownWasLocked && _r.width && _r.height) {
      raycaster.setFromCamera({ x: ((e.clientX - _r.left) / _r.width) * 2 - 1, y: -((e.clientY - _r.top) / _r.height) * 2 + 1 }, camera);
    } else {
      raycaster.setFromCamera(mouseUV, camera);
    }
    raycaster.far = 200;
    const ph = mediaLayer.pictureHit(raycaster);
    if (ph) {
      const solid = raycaster.intersectObjects(pickRoots, true)[0];
      // 0.5 m: a wall or frame sitting a few cm proud of the screen must not eat the click.
      if (!solid || ph.distance <= solid.distance + 0.5) pictureOpened = mediaLayer.openPicture(ph.lid);
    }
  }
  // Left click on an object: ask what to do with it.
  if (!pictureOpened && e.button === 0 && !altDrive && rotDist < 0.02 && e.target === renderer.domElement && loggedIn) {
    try {
      if (selectedLocalId != null && mediaLayer.openPicture(selectedLocalId)) pictureOpened = true;
      else offerObjectMenu(e);
    } catch (err) { console.warn('[menu] object menu failed', err); }
  }
  if (!pictureOpened && e.button !== 0 && !altDrive && rotDist < 0.02 && e.target === renderer.domElement && selectedLocalId != null && loggedIn) {
    raycaster.setFromCamera(mouseUV, camera);
    raycaster.far = TOUCH_RANGE;
    const hits = raycaster.intersectObjects(pickRoots, true);
    if (hits.length && hits[0].distance < TOUCH_RANGE) {
      touchObject(selectedLocalId);
    }
  }
  mouseDragStartRot = null;

  if (!mouseState.left && !mouseState.right && document.pointerLockElement === renderer.domElement) {
    document.exitPointerLock();
  }
});

document.addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== renderer.domElement && !mouseState.left && !mouseState.right) return;
  // SL-style free camera: Alt+Ctrl+drag dollies (vertical), Alt+drag orbits.
  // Alt-drive never touches movement keys or touch state by construction.
  if (e.altKey && e.ctrlKey && (mouseState.left || mouseState.right)) {
    camDistance *= Math.exp(e.movementY * 0.003);
    camDistance = Math.max(2.0, Math.min(30, camDistance));
    pickDirty = true;
    return;
  }
  yawEuler -= e.movementX * 0.0025;
  pitchEuler = clampPitch(pitchEuler - e.movementY * 0.0025);
  pickDirty = true;
});

// True whenever focus is on any editable field -- login form inputs, chat,
// the name prompt, region/position boxes, the sex/start-type dropdowns, etc.
// A hardcoded chatInput/namePromptInput-only check here used to let game
// shortcuts (W/A/S/D/Space and others call e.preventDefault()) swallow those
// keystrokes while typing in, say, the login form's First/Last name fields.
function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  // A range slider is an INPUT but not a text field. Leaving one focused
  // after dragging the draw-distance control sent every
  // subsequent arrow key to the slider instead of to the avatar, which reads
  // as "the arrows stopped working" until you click back on the view.
  if (tag === 'INPUT' && (el.type === 'range' || el.type === 'checkbox' || el.type === 'radio')) return false;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

// Input-lag probe: how long from the key event being created by the browser to
// the first frame that actually moves the avatar, and how long the event sat
// in the queue before our handler ran (main thread busy). Reported to the
// bridge log as `inputLag` whenever it exceeds 150ms, plus any long task
// (>150ms) the page itself sees, so a "moves after 5s" report has numbers.
let _inputLagT0 = 0, _inputQueueMs = 0;
try {
  new PerformanceObserver((list) => {
    for (const en of list.getEntries()) {
      if (en.duration > 150) send({ type: 'diag', text: JSON.stringify({ longTask: Math.round(en.duration), at: Math.round(en.startTime) }) });
    }
  }).observe({ entryTypes: ['longtask'] });
} catch {}
function noteMoveKeyDown(e) {
  if (_inputLagT0 && performance.now() - _inputLagT0 < 10000) return;
  if (['ArrowUp', 'ArrowDown', 'KeyW', 'KeyS'].includes(e.code)) {
    _inputLagT0 = e.timeStamp || performance.now();
    _inputQueueMs = performance.now() - _inputLagT0;
  }
}
let lastEscTime = 0;
window.addEventListener('keydown', (e) => {
  // A focused window owns the keys: no walking, no one-letter shortcuts.
  // Ctrl/Alt combos and F-keys still work; Escape hands the keys back.
  if (window.craftWindows?.hasFocus() && !isTypingTarget(document.activeElement)) {
    if (e.code === 'Escape') { window.craftWindows.blur(); e.preventDefault(); return; }
    if (!e.ctrlKey && !e.altKey && !e.metaKey && !/^F\d+$/.test(e.code)) return;
  }
  if (!isTypingTarget(document.activeElement)) noteMoveKeyDown(e);
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === 'KeyE') {
    window.craftEditor?.open(selectedLocalId);   // ui/editor.js: edit the hovered object
    e.preventDefault();
    return;
  }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === 'KeyI') {
    window.craftWindows?.toggle('inventory');   // see ui/windows.js, ui/inventory.js
    e.preventDefault();
    return;
  }
  // Ctrl+H: chat / IM / notice history (Firestorm's conversation log).
  // The touchable highlight moved to Ctrl+Shift+H.
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyH') {
    if (e.shiftKey) setClickableSilhouetteEnabled(!clickableSilhouetteEnabled, true);
    else if (loggedIn && !e.repeat) {
      if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
      window.craftWindows?.toggle('history-win');
      if (window.craftWindows?.isOpen('history-win')) histFindEl?.focus();
    }
    e.preventDefault();
    return;
  }
  if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.code === 'KeyM' && !e.repeat) {
    if (loggedIn) {
      window.craftMap?.toggle();   // ui/map.js: current grid map (10 sims/page)
      e.preventDefault();
      return;
    }
  }
  // As in Firestorm: Ctrl+F friends, Ctrl+P nearby people (instead of the
  // browser's find / print). Both open with the find box focused.
  if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && (e.code === 'KeyF' || e.code === 'KeyP') && !e.repeat) {
    if (loggedIn) {
      if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
      if (e.code === 'KeyF') togglePeopleWindow('friends-panel', frFindEl);
      else togglePeopleWindow('nearby-av', avFindEl);
      e.preventDefault();
      return;
    }
  }
  if (isTypingTarget(document.activeElement)) {
    if (e.code === 'Escape') {
      document.activeElement.blur();
      e.preventDefault();
    }
    return;
  }
  // Ctrl+C (when nothing is selected): open chat log and focus chat input to speak.
  // Keep standard browser copy whenever text is highlighted.
  if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.code === 'KeyC') {
    const sel = window.getSelection ? window.getSelection().toString() : '';
    if (!sel && loggedIn) {
      e.preventDefault();
      if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
      if (window.craftWindows && !window.craftWindows.isOpen('chatlog')) window.craftWindows.toggle('chatlog');
      chatInput.focus();
      return;
    }
    return;
  }
  // Ctrl+B: standard SL rear third-person view behind the avatar.
  if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.code === 'KeyB') {
    if (loggedIn) {
      e.preventDefault();
      resetCameraView();
      camPad.yaw = 0;
      camPad.pitch = 0;
      flashNotice('Camera: rear view');
      return;
    }
  }
  // Alt+T: quick same-sim teleport prompt (X Y [Z] or landmark/avatar name).
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyT' && !e.repeat) {
    if (loggedIn) {
      e.preventDefault();
      showTpPrompt();
      return;
    }
  }
  // Alt+U: send /tut in public chat.
  // F1 opens the tutorial (as Alt+U); Shift+F1 the shortcut list.
  if (((e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyU') || (e.code === 'F1' && !e.shiftKey && !e.ctrlKey && !e.altKey)) && !e.repeat) {
    if (loggedIn) {
      e.preventDefault();
      send({ type: 'chat', message: '/tut', channel: 0 });
      flashNotice('Sent /tut');
      return;
    }
  }
  // Plain M (not while typing) opens and closes the map: find a region (Hypergrid too) and teleport.
  if (e.code === 'KeyM' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && !e.repeat) {
    window.craftMap?.toggle();   // ui/map.js
    e.preventDefault();
    return;
  }
  // Ctrl/Cmd+C/X/V/A belong to the browser (copy chat text, etc.): the plain
  // C (wireframe) and X (cycle appearance) hotkeys must not swallow them.
  if ((e.ctrlKey || e.metaKey) && !e.altKey && ['KeyC', 'KeyX', 'KeyV', 'KeyA'].includes(e.code)) return;
  const k = (e.key || '').toLowerCase();
  if (e.code === 'KeyX' || k === 'x') {
    cycleSex();
    e.preventDefault();
    return;
  }
  if (e.shiftKey && e.code === 'KeyA') { inspectSelfAvatar(); e.preventDefault(); return; }
  switch (e.code) {
    case 'Enter': chatInput.focus(); e.preventDefault(); break;
    case 'KeyW': case 'Numpad8': case 'ArrowUp': setMoveKey('w', true); e.preventDefault(); break;
    case 'KeyS': case 'Numpad2': case 'ArrowDown': setMoveKey('s', true); e.preventDefault(); break;
    case 'KeyA': case 'Numpad4': case 'ArrowLeft': setMoveKey('a', true); e.preventDefault(); break;
    case 'KeyD': case 'Numpad6': case 'ArrowRight': setMoveKey('d', true); e.preventDefault(); break;
    // jumpRequested/setFlying stay outside the transition check so a held
    // Space still hops on each landing, exactly as before; only the latch
    // and the send are transition-gated, so auto-repeat cannot spam the wire.
    case 'Space': setMoveKey('space', true); if (!flying) jumpRequested = true; e.preventDefault(); break;
    case 'PageUp': case 'Numpad9': setMoveKey('space', true); if (!flying) setFlying(true); e.preventDefault(); break;
    case 'ShiftLeft': case 'ShiftRight': setMoveKey('shift', true); e.preventDefault(); break;
    case 'AltLeft': case 'AltRight': if (followAvatarLocalId == null) altFocus = null; break;
    case 'PageDown': case 'Numpad3': setMoveKey('pgdn', true); e.preventDefault(); break;
    case 'KeyF': setFlying(!flying); break;
    case 'KeyR': if (!e.ctrlKey && !e.metaKey) { refreshObjectTextures(); e.preventDefault(); } break;
    case 'KeyC': if (!e.ctrlKey && !e.metaKey) { toggleWireframe(scene); e.preventDefault(); } break;
    case 'KeyH': if (!e.ctrlKey && !e.metaKey && !e.altKey) { if (!hintKeyHeld) { hintKeyHeld = true; pickDirty = true; lastPickAt = -Infinity; } e.preventDefault(); } break;
    case 'F1': if (e.shiftKey || !loggedIn) toggleHudHelp(); e.preventDefault(); break;
    case 'KeyI': if (!e.ctrlKey) { copyHintReport(); e.preventDefault(); } break;
    case 'KeyN': showNamePrompt(); e.preventDefault(); break;
    case 'KeyT': touchUnderPointer(); break;
    case 'KeyG': if (selectedFullId) send({ type: 'sit', fullId: selectedFullId }); break;
    // Y: teleport to the surface under the pointer (crosshair in mouselook),
    // objects included -- the spot the "TP here" ring marks. Needs no
    // double-click timing, and works over touchable objects too.
    case 'KeyY': if (loggedIn && !e.repeat && !e.ctrlKey && !e.metaKey) { teleportToCursor(true, null); e.preventDefault(); } break;
    case 'KeyZ': if (!e.ctrlKey && !e.metaKey && !e.altKey) { tpHintShown = !tpHintShown; if (!tpHintShown) hideTpHint(); e.preventDefault(); } break;
    case 'KeyE': touchUnderPointer(); break;
    case 'Escape':
      // Stand up, release the mouse and bring the camera back to a sane
      // third-person view of the avatar (behind it, slightly looking up).
      send({ type: 'stand' });
      document.exitPointerLock();
      resetToDefaults();
      break;
    // Home toggles flying as in Firestorm (key_bindings.xml: HOME toggle_fly);
    // End does nothing there. Front/rear views stay on Numpad7/Numpad1.
    case 'Home': if (!e.repeat) setFlying(!flying); e.preventDefault(); break;
    case 'Numpad7': cameraMode = 'front'; break;
    case 'Numpad1': cameraMode = 'rear'; break;
    case 'F9': toggleBenchmark(); e.preventDefault(); break;
    case 'KeyP': if (!e.ctrlKey && !e.metaKey) { if (e.shiftKey) copyLastPerfProbe(); else runPerfProbe(); e.preventDefault(); } break;
  }
});
window.addEventListener('blur', () => { if (hintKeyHeld) { hintKeyHeld = false; hideTargetHint(); } });
window.addEventListener('keyup', (e) => {
  switch (e.code) {
    case 'KeyW': case 'Numpad8': case 'ArrowUp': setMoveKey('w', false); break;
    case 'KeyS': case 'Numpad2': case 'ArrowDown': setMoveKey('s', false); break;
    case 'KeyA': case 'Numpad4': case 'ArrowLeft': setMoveKey('a', false); break;
    case 'KeyD': case 'Numpad6': case 'ArrowRight': setMoveKey('d', false); break;
    case 'Space': case 'PageUp': case 'Numpad9': setMoveKey('space', false); break;
    case 'ShiftLeft': case 'ShiftRight': setMoveKey('shift', false); break;
    case 'AltLeft': case 'AltRight': if (followAvatarLocalId == null) altFocus = null; break;
    case 'PageDown': case 'Numpad3': setMoveKey('pgdn', false); break;
    case 'KeyH': hintKeyHeld = false; hideTargetHint(); break;
  }
});
window.addEventListener('blur', () => {
  keyState.w = keyState.a = keyState.s = keyState.d = false;
  keyState.space = keyState.shift = keyState.pgdn = false;
  tapRun = false;
  mouseState.left = mouseState.right = false;
  // Clear the minimum-press latches too, or a key released by losing focus
  // keeps the avatar walking for another MIN_PRESS_MS, and tell the sim now
  // rather than waiting for the next heartbeat.
  for (const k in keyLatchUntil) keyLatchUntil[k] = 0;
  sendMoveState();
});
// requestAnimationFrame is suspended while the tab is hidden, so the first
// frame back measures the entire time away as one frame: the bridge log has
// samples reporting a 5,608,338ms frame and a 280,438ms average. That is not
// a stall, but it poisoned the load average for minutes -- pinning shedLevel
// at 2, tripping the shadow rescue, and holding the diagnostics in their
// cut-down "hot" mode, so switching tabs degraded the session and hid the
// evidence. Drop that one gap instead of believing it. Clearing
// lastFrameStamp makes the next frame skip load accounting entirely; the
// clock read discards the accumulated wall time so dt does not jump with it.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  lastFrameStamp = 0;
  clock.reset();
});
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement === renderer.domElement) {
    // Captured mouse: there is no free cursor, so everything that aims with
    // the "cursor" (hover pick, touch, double-click teleport) must use the
    // crosshair at screen centre. Mousemove stops updating mouseUV while
    // locked, so without this it stays at wherever the mouse was before.
    mouseUV.set(0, 0);
  } else {
    mouseState.left = mouseState.right = false;
    // Released: go back to the real pointer position.
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width && rect.height && Number.isFinite(lastMouseClientX)) {
      mouseUV.x = ((lastMouseClientX - rect.left) / rect.width) * 2 - 1;
      mouseUV.y = -((lastMouseClientY - rect.top) / rect.height) * 2 + 1;
    }
  }
  pickDirty = true;
});
document.getElementById('stand-btn').addEventListener('click', () => send({ type: 'stand' }));
document.getElementById('dl-pause-btn')?.addEventListener('click', () => setDownloadsPaused(!downloadsPaused));
document.getElementById('dl-resume-btn')?.addEventListener('click', () => setDownloadsPaused(false));
// 📋 Diag: snapshot every parameter and measure into one JSON blob on the
// clipboard, so a pasted report carries the full picture (build, load,
// phases, GPU, caches, queues, scene, camera, settings) with no screenshots.
function collectDiagJson() {
  const q = (name) => { try { return new URLSearchParams(location.search).get(name); } catch { return null; } };
  const phaseAvg = {};
  try { for (const k of Object.keys(perfStats)) phaseAvg[k] = +Number(perfStats[k]).toFixed(2); } catch {}
  const gpu = { ms: null, disjoint: 0, supported: false };
  try { Object.assign(gpu, gpuDiagSnapshot()); } catch {}
  let draws = 0, tris = 0;
  try { draws = renderer.info.render.calls; tris = renderer.info.render.triangles; } catch {}
  let workerQueues = {};
  try {
    const oldest = (m) => {
      let o = 0;
      const now = performance.now();
      for (const [, job] of m) if (job && typeof job.enqueuedAt === 'number') o = Math.max(o, now - job.enqueuedAt);
      return +o.toFixed(0);
    };
    workerQueues = {
      mesh: { depth: meshWorkerPending.size, oldestMs: oldest(meshWorkerPending) },
      sculpt: { depth: sculptWorkerPending.size, oldestMs: oldest(sculptWorkerPending) },
      volume: { depth: volumeWorkerPending.size, oldestMs: oldest(volumeWorkerPending) },
    };
  } catch {}
  return {
    build: APP_BUILD,
    url: String(location.href).split('?')[0],
    query: { noaa: q('noaa'), texBudgetMiB: q('texBudgetMiB'), geoBudgetMiB: q('geoBudgetMiB'), safe: q('safe'), shadows: q('shadows'), noinstancing: q('noinstancing'), novolume: q('novolume') },
    load: { avgMs: +loadAvgMs.toFixed(1), peakMs: +loadPeakMs.toFixed(0), fps: loadAvgMs > 0 ? Math.round(1000 / loadAvgMs) : 0, shedLevel, shadowsShed },
    phases: phaseAvg,
    render: { draws, tris, pixelRatio: +renderPixelRatio.toFixed(2), gpu },
    tex: { issued: texIssued, settled: texSettled, cacheHits: texCacheHits, idbHits: texIdbHits, queue: textureFetchQueue.length, inFlight: activeTextureFetches, uploadsPending: pendingTextureUploads.length - drainTextureUploadHead, estBytes: Math.round(cacheStats.texBytes), budgetBytes: TEX_BUDGET_BYTES, evicted: cacheStats.texEvict, failedEvict: cacheStats.texFailedEvict, hit: cacheStats.texHit, miss: cacheStats.texMiss },
    geo: { meshIssued, meshSettled, sculptPending: pendingSculptFetches.size, estBytes: Math.round(cacheStats.geoBytes), budgetBytes: GEO_BUDGET_BYTES, evicted: cacheStats.geoEvict, failedEvict: cacheStats.geoFailedEvict, bvhBuildMs: Math.round((bvhBuildStats && bvhBuildStats.buildMs) || 0), bvhFallback: (bvhBuildStats && bvhBuildStats.fallback) || 0, bvhWorkerMs: Math.round((bvhBuildStats && bvhBuildStats.workerMs) || 0), batch: STATIC_BATCHING_ENABLED ? staticBatcher.info() : null },
    workers: workerQueues,
    scene: { objects: objectMeshes.size, objCount: _objCount, avatars: _avatarCount, region: currentRegionName, drawDistance: DRAW_DISTANCE, particles: particleSystems.size },
    player: { pos: playerPos.toArray().map((n) => +n.toFixed(2)), yaw: +yawEuler.toFixed(2), pitch: +pitchEuler.toFixed(2), flying, sitting: selfSitting, camDistance: +camDistance.toFixed(2), cameraMode, camPos: camera.position.toArray().map((n) => +n.toFixed(2)), drift: haveServerPos ? +playerPos.distanceTo(serverPlayerPos).toFixed(2) : null, exposure: +renderer.toneMappingExposure.toFixed(2),
      // Measured from the sim (assets/fly_speed.js). Still at MOVE_SPEED with
      // samples 0 means no flight has been observed yet; a horizontal well
      // above it means the estimate took and flight should feel right.
      flySpeed: { h: +flySpeed.horizontal.toFixed(2), v: +flySpeed.vertical.toFixed(2), samples: flySpeed.samples } },
    downloadsPaused,
    // Backlogs and interaction state: a red frame with deep queues is a
    // different animal from one with empty queues (download/CPU vs GPU).
    queues: { msg: msgQueue.length, deferred: deferredFrameWork.length - deferredFrameHead, propReqs: requestedObjectProperties.size },
    voice: (() => { try { return voiceClient ? { state: voiceClient.state, peers: voiceClient.getPeers().length } : null; } catch { return null; } })(),
    selected: selectedLocalId,
    collision: { disabled: collisionDisabled },
  };
}
async function copyDiagToClipboard() {
  const text = JSON.stringify(collectDiagJson(), null, 1);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard API needs a secure context + permission: fall back to the
    // classic hidden-textarea execCommand path.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
  }
  try { addChatLine('System', 'Diag copied to clipboard — paste it back for analysis.'); } catch {}
}
document.getElementById('diag-copy-btn')?.addEventListener('click', copyDiagToClipboard);
// Initial paint: green/flowing from the first frame, not after the first click.
try { paintDownloadsButton(false); } catch {}
document.getElementById('clear-cache-btn').addEventListener('click', async () => {
  if (confirm('Clear all downloaded geometry and reload the page?')) {
    try {
      const dbs = await indexedDB.databases();
      for (const dbInfo of dbs) {
        indexedDB.deleteDatabase(dbInfo.name);
      }
    } catch (e) {
      // Fallback for browsers that don't support indexedDB.databases()
      indexedDB.deleteDatabase('craftstorm-geo');
    }
    window.location.reload();
  }
});
{
  const resSel = document.getElementById('res-select');
  if (resSel) {
    resSel.value = resolutionChoice;
    resSel.addEventListener('change', () => {
      resolutionChoice = resSel.value;
      try { localStorage.setItem('craftstorm_resolution_v2', resolutionChoice); } catch {}
      if (resolutionChoice === 'auto') { renderScaleGoodT = 0; renderScaleCooldown = 0; }
      else applyResolutionChoice();
    });
    applyResolutionChoice();
  }
}
// Esc: one key back to a known-good state, whatever was fiddled with.
const RESET_RESOLUTION = '1';
const RESET_DRAW_DISTANCE = 128;
function resetToDefaults() {
  // a) camera: rear boom behind the avatar, default distance, slight upward
  // tilt; also drop any held on-screen camera buttons.
  resetCameraView();
  camPad.yaw = 0;
  camPad.pitch = 0;
  // b) resolution 1x (fixed pixel ratio, same as picking it in the HUD).
  resolutionChoice = RESET_RESOLUTION;
  try { localStorage.setItem('craftstorm_resolution_v2', resolutionChoice); } catch {}
  const resSel = document.getElementById('res-select');
  if (resSel) resSel.value = resolutionChoice;
  applyResolutionChoice();
  // c) draw distance 128m, pushed to the bridge like a slider release.
  drawDistanceInput.value = String(RESET_DRAW_DISTANCE);
  sendDrawDistance();
  // d) other view toggles back to normal.
  if (isWireframe()) toggleWireframe(scene);
  if (downloadsPaused) setDownloadsPaused(false);
  const msg = `View reset: camera behind avatar, resolution ${RESET_RESOLUTION}x, draw distance ${RESET_DRAW_DISTANCE}m, wireframe off, downloads on.`;
  flashNotice(msg);
  addChatLine('System', msg);
}

// toolbar touch/sit buttons (added dynamically if not exist)
let touchBtn = document.getElementById('touch-btn');
if (!touchBtn) {
  touchBtn = document.createElement('button');
  touchBtn.id = 'touch-btn';
  touchBtn.className = 'tbtn';
  touchBtn.textContent = 'Touch';
  touchBtn.title = 'Touch the object you are aiming at (same as T or E): triggers its script, e.g. opens a menu or a door';
  touchBtn.addEventListener('click', () => { if (selectedLocalId!=null) touchObject(selectedLocalId); });
  document.getElementById('toolbar').prepend(touchBtn);
}
let sitBtn = document.getElementById('sit-btn');
if (!sitBtn) {
  sitBtn = document.createElement('button');
  sitBtn.id = 'sit-btn';
  sitBtn.className = 'tbtn';
  sitBtn.textContent = 'Sit';
  sitBtn.title = 'Sit on the object you are aiming at (same as G)';
  sitBtn.addEventListener('click', () => { if (selectedFullId) send({ type:'sit', fullId:selectedFullId}); });
  document.getElementById('toolbar').prepend(sitBtn);
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const requestedObjectProperties = new Set();
const objectPropertiesCache = new Map();
let lastPointingDist = 0;
let lastMouseClientX = window.innerWidth / 2;
let lastMouseClientY = window.innerHeight / 2;

function getObjectName(st) {
  if (!st) return 'Object';
  if (st.isAvatar) {
    if (st.isSelf) return 'You';
    const fullName = `${st.firstName || ''} ${st.lastName || ''}`.trim();
    return fullName || 'Avatar';
  }
  if (st.name && st.name !== 'Primitive' && st.name !== 'Object') return st.name;
  if (st.title) return st.title;
  if (st.text) return st.text;
  if (st.name) return st.name;
  if (st.shape) return `${st.shape.charAt(0).toUpperCase() + st.shape.slice(1)}`;
  return 'Object';
}

// Land Impact estimate for the hover hint. This grid's GetObjectCost
// capability answers a flat 1, so work it out here the way the desktop viewer
// does: each prim is 1; a mesh costs its streaming cost, i.e. its triangle
// counts weighted by how much screen area each level of detail covers at the
// object's radius, scaled to a 250k-triangle budget. Only the highest LOD is
// loaded here, so the lower ones are assumed to halve each step. The linkset
// total is rounded up. It is an estimate and is marked with a ~.
const _liCache = new Map(); // root localId -> { t, li, prims }
function _linksetRootOf(id) {
  let root = id;
  for (let i = 0; i < 12; i++) {
    const p = objectState.get(root)?.parentId;
    if (!p || isAvatarLocalId(p) || !objectState.has(p)) break;
    root = p;
  }
  return root;
}
function _meshStreamingCost(mesh) {
  let tris = 0;
  mesh.traverse((o) => {
    const g = o.geometry;
    if (g && o.isMesh) tris += (g.index ? g.index.count : (g.attributes.position?.count || 0)) / 3;
  });
  if (tris <= 0) return 1;
  const size = new THREE.Box3().setFromObject(mesh).getSize(new THREE.Vector3());
  const radius = Math.max(size.length() * 0.5, 0.01);
  const maxD = 512;
  const dLowest = Math.min(radius / 0.03, maxD), dLow = Math.min(radius / 0.06, maxD), dMid = Math.min(radius / 0.24, maxD);
  const maxArea = 102944, clampA = (a) => Math.min(Math.max(a, 1), maxArea);
  let high = Math.min(Math.PI * dMid * dMid, maxArea), mid = Math.min(Math.PI * dLow * dLow, maxArea), low = Math.min(Math.PI * dLowest * dLowest, maxArea), lowest = maxArea;
  lowest -= low; low -= mid; mid -= high;
  high = clampA(high); mid = clampA(mid); low = clampA(low); lowest = clampA(lowest);
  const tot = high + mid + low + lowest;
  const weighted = (tris * high + tris / 2 * mid + tris / 4 * low + tris / 8 * lowest) / tot;
  return Math.max(1, weighted / 250000 * 15000);
}
function estimateLandImpact(localId) {
  const root = _linksetRootOf(localId);
  const now = performance.now();
  const hit = _liCache.get(root);
  if (hit && now - hit.t < 2000) return hit;
  let total = 0, prims = 0;
  for (const [id, s] of objectState) {
    if (s.isAvatar) continue;
    if (id !== root && _linksetRootOf(id) !== root) continue;
    prims++;
    const m = objectMeshes.get(id);
    total += (m && m.userData._isMeshAsset) ? _meshStreamingCost(m) : 1;
  }
  const res = { t: now, li: Math.max(1, Math.ceil(total)), prims: Math.max(1, prims) };
  _liCache.set(root, res);
  if (_liCache.size > 200) _liCache.delete(_liCache.keys().next().value);
  return res;
}

function updateTargetHint(st, dist) {
  const objName = getObjectName(st);
  const distStr = typeof dist === 'number' ? dist.toFixed(1) : dist;
  const isAv = st?.isAvatar;
  let actionText = '';
  if (isAv) {
    actionText = 'Avatar';
  } else {
    const actions = [];
    if (st.clickAction === 1) actions.push(`Click to ${st.sitName || 'Sit'}`);
    else if (st.clickAction === 2) actions.push(`Click to Buy`);
    else if (st.clickAction === 3) actions.push(`Click to Pay`);
    else if (st.clickAction === 4) actions.push(`Click to Open`);
    else if (st.touchName) actions.push(`Click to ${st.touchName}`);
    actions.push('G to sit');
    actionText = actions.join(' · ');
  }
  let liLine = '';
  if (!isAv && selectedLocalId != null) {
    try {
      const li = estimateLandImpact(selectedLocalId);
      liLine = `<div class="obj-li" title="Estimated Land Impact of the whole linked object (prims count 1 each, meshes by their triangle cost)">Land Impact ~${li.li} · ${li.prims} ${li.prims === 1 ? 'prim' : 'prims'}</div>`;
    } catch {}
  }
  let infoLine = '';
  if (!isAv && selectedLocalId != null) {
    try { infoLine = objectInfoLine(selectedLocalId, st); } catch {}
  }
  targetHint.innerHTML = `<span class="obj-name">${escapeHtml(objName)}</span> <span class="obj-dist">${distStr}m</span>${liLine}${infoLine}<div class="obj-actions">${actionText}${isAv ? '' : ' · I to copy details'}</div>`;
}

// I: copy the hovered object's hint plus everything behind it -- the
// craftInspect() data (prim parameters, scale, rotation, geometry) and where
// the frame time is going right now (% of the frame per CPU phase, the rest
// being GPU/browser wait) -- as one JSON blob to paste into a bug report.
function perfBreakdown() {
  const frame = Math.max(loadAvgMs, 0.001);
  const cpu = {};
  let cpuSum = 0;
  for (const [k, v] of Object.entries(perfStats)) {
    if (v > 0.005) { cpu[k] = +(v / frame * 100).toFixed(1); cpuSum += v; }
  }
  return {
    frameMs: +frame.toFixed(1), fps: +(1000 / frame).toFixed(1),
    cpuPct: cpu, cpuTotalPct: +(cpuSum / frame * 100).toFixed(1),
    gpuOrWaitPct: +Math.max(0, 100 - cpuSum / frame * 100).toFixed(1),
    draws: renderer.info.render.calls, ktris: Math.round(renderer.info.render.triangles / 1000),
    pixelRatio: renderPixelRatio, shedLevel,
  };
}
// Short on-screen notice; the chat window may be closed, so it can't go there.
function flashNotice(text) {
  let el = document.getElementById('flash-notice');
  if (!el) { el = document.createElement('div'); el.id = 'flash-notice'; document.body.appendChild(el); }
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(flashNotice._t);
  flashNotice._t = setTimeout(() => el.classList.remove('show'), 2200);
}
// R: re-download every texture of the object under the cursor (whole
// linkset), bypassing the persistent cache, and say what happened.
function refreshObjectTextures() {
  const lid = selectedLocalId;
  if (lid == null) { flashNotice('Refresh textures: point at an object first'); return; }
  const roots = [lid];
  for (const [cid, cst] of objectState) if (cst.parentId === lid && !cst.isAvatar) roots.push(cid);
  const ids = new Set();
  const addId = (id) => { if (id && id !== '00000000-0000-0000-0000-000000000000') ids.add(id); };
  for (const id of roots) {
    const m = objectMeshes.get(id);
    if (!m) continue;
    m.traverse((o) => {
      for (const tid of (o.userData && o.userData._textureIds) || []) addId(tid);
      const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
      for (const mt of mats) { const t = mt && mt.map; if (t && t.userData && t.userData.texId) addId(t.userData.texId); }
    });
  }
  if (!ids.size) { flashNotice('Refresh textures: object has no textures'); return; }
  const mesh = objectMeshes.get(lid);
  const edge = Math.max(textureEdgeForPriority(2), 512);
  let refetch = 0, requeue = 0, missing = 0;
  for (const id of ids) {
    const tex = textureCache.get(id);
    if (!tex) {
      // Never requested (or evicted): loadTexture builds it; the mesh picks it
      // up on its next material pass / poke.
      loadTexture(id, null, 1); missing++; continue;
    }
    if (tex.userData.upgrading) continue;
    tex.userData.failed = false;
    if (tex.userData.ready) {
      tex.userData.upgrading = true;
      activeTextureFetches++; texIssued++;
      fetchTextureImage(id, tex, 0, Math.max(edge, tex.userData.edge || 0), true, true);
      refetch++;
    } else if (tex.userData.reqState !== 'inFlight') {
      tex.userData.priority = 0;
      tex.userData.reqState = 'queued';
      enqueueTextureFetch(id, tex, 0, 0, edge);
      requeue++;
    }
  }
  if (mesh) pokeMeshTextureUpgrades(mesh);
  const name = (objectState.get(lid) || {}).name || `object ${lid}`;
  flashNotice(`Refreshing ${ids.size} texture${ids.size === 1 ? '' : 's'} of "${name}": ${refetch} reloading, ${requeue + missing} fetching`);
}
// Shift+A: snapshot of the player's own avatar -- why it might not be drawn.
// Copies JSON to the clipboard, logs it, and flashes a one-line verdict.
function inspectSelfAvatar() {
  const m = selfAvatarMesh;
  const ud = m.userData || {};
  const fin = (v) => Number.isFinite(v);
  const r2 = (v) => +Number(v).toFixed(2);
  const wp = new THREE.Vector3(); m.getWorldPosition(wp);
  const ws = new THREE.Vector3(); m.getWorldScale(ws);
  const parts = [];
  m.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    parts.push({
      type: o.type, vis: o.visible, frustumCulled: o.frustumCulled,
      layer: o.layers.mask,
      mats: mats.map((mt) => mt ? { vis: mt.visible, op: r2(mt.opacity), transp: !!mt.transparent,
        map: mt.map ? (mt.map.userData?.ready ? 'ready' : (mt.map.userData?.failed ? 'failed' : 'pending')) : null } : null),
    });
  });
  const anc = []; for (let o = m; o; o = o.parent) if (o.visible === false) anc.push(o.type);
  const rep = {
    visible: m.visible, hiddenAncestors: anc, inScene: m.parent === scene, ready: !!ud.ready,
    bodyError: ud.bodyError || null, isRealAvatar: !!ud.isRealAvatar,
    worldPos: wp.toArray().map(r2), worldScale: ws.toArray().map(r2),
    posFinite: fin(wp.x) && fin(wp.y) && fin(wp.z) && fin(ws.x),
    playerPos: playerPos.toArray().map(r2), displayPos: selfDisplayPos.toArray().map(r2),
    camPos: camera.position.toArray().map(r2), camDist: r2(camera.position.distanceTo(wp)),
    camMask: camera.layers.mask, inFrustum: _cullFrustum.intersectsSphere(new THREE.Sphere(wp.clone().setY(wp.y + 0.9), 1.2)),
    flying, sitting: selfSitting, cameraMode, shedLevel,
    sysParts: { head: ud.headMat?.visible, upper: ud.upperMat?.visible, lower: ud.lowerMat?.visible, hair: ud.hairMesh?.visible },
    nameTag: selfNameSprite.visible, children: m.children.length, parts,
  };
  const bad = [];
  if (!rep.visible) bad.push('mesh.visible=false');
  if (anc.length) bad.push('hidden ancestor');
  if (!rep.inScene) bad.push('not in scene');
  if (!rep.ready) bad.push('body not ready');
  if (rep.bodyError) bad.push('bodyError');
  if (!rep.posFinite) bad.push('NaN position/scale');
  if (rep.camDist < 0.3) bad.push('camera inside avatar');
  if (!rep.inFrustum) bad.push('outside view frustum');
  if (parts.length && parts.every((p) => !p.vis || p.mats.every((mt) => mt && !mt.vis))) bad.push('all parts hidden');
  rep.verdict = bad.length ? bad.join(', ') : 'looks drawable';
  console.log('[craftstorm] self avatar', rep);
  copyText(JSON.stringify(rep, null, 1));
  flashNotice(`Avatar: ${rep.verdict} (copied)`);
}
// P: performance probe. Measures the frame three ways -- as is, at a lower
// resolution, and with every scene object hidden -- and names the bottleneck
// from the differences: a big gain from fewer pixels means the GPU is
// fill-bound; a big gain from no objects means the scene itself, split into
// GPU geometry vs CPU draw-call cost by the GPU timer and the render phase.
// The adaptive resolution and draw-distance guards pause meanwhile so they
// cannot change the workload between runs.
let perfProbeRunning = false;
async function runPerfProbe() {
  if (perfProbeRunning) return;
  perfProbeRunning = true;
  const WARM_MS = 600, SAMPLE_MS = 2500;
  const r1 = (v) => (v == null ? null : +Number(v).toFixed(1));
  const measure = (label) => new Promise((resolve) => {
    const gaps = [];
    let last = 0, off0 = null, ph0 = null;
    const t0 = performance.now();
    const step = (t) => {
      if (t - t0 >= WARM_MS) {
        if (last) gaps.push(t - last);
        else { off0 = offFrameTotals(); ph0 = { ...perfTotals }; }
        last = t;
      }
      if (t - t0 < WARM_MS + SAMPLE_MS) { requestAnimationFrame(step); return; }
      // Main-thread work between frames, per frame: names the "other" bucket.
      // Whatever is still unnamed after this is the browser waiting -- on the
      // GPU or on vsync (a 17ms frame on a 60Hz screen waits to 33ms).
      const offPerFrame = {};
      let offSum = 0;
      if (off0 && gaps.length) {
        const off1 = offFrameTotals();
        for (const k in off1) {
          const v = (off1[k] - (off0[k] || 0)) / gaps.length;
          offSum += v;
          if (v >= 0.1) offPerFrame[k] = r1(v);
        }
      }
      gaps.sort((a, b) => a - b);
      const ms = gaps.length ? gaps.reduce((s, g) => s + g, 0) / gaps.length : 0;
      // Per-frame cost of each phase over the window (total / frames), so
      // phases add up against the frame time and "other" is what is left.
      let phaseSum = 0;
      const phases = {};
      const perFrame = {};
      for (const k in perfTotals) {
        const v = gaps.length && ph0 ? (perfTotals[k] - (ph0[k] || 0)) / gaps.length : 0;
        perFrame[k] = v;
        phaseSum += v;
        if (v >= 0.5) phases[k] = r1(v);
      }
      // A phase that runs in bursts (cull) can be cheap per frame yet still
      // hitch the frames it lands on; report the worst single call too.
      const peaks = {};
      for (const k in perfStats) if (perfStats[k] >= 2 && perfStats[k] > (perFrame[k] || 0) * 1.5) peaks[k] = r1(perfStats[k]);
      const g = gpuDiagSnapshot();
      resolve({ label, fps: ms ? r1(1000 / ms) : 0, ms: r1(ms),
                p95: r1(gaps[Math.floor(gaps.length * 0.95)] || 0),
                renderMs: r1(perFrame.render ?? perfStats.render), otherMs: r1(Math.max(0, ms - phaseSum)), phases, perCall: peaks,
                offFrame: offPerFrame, waitMs: r1(Math.max(0, ms - phaseSum - offSum)),
                minGapMs: r1(gaps[0] || 0), slowFrames: gaps.filter((g) => g > 20).length, frames: gaps.length,
                gpuMs: g.exact ? g.ms : null, draws: renderer.info.render.calls,
                ktris: Math.round(renderer.info.render.triangles / 1000),
                pixelRatio: +renderPixelRatio.toFixed(2) });
    };
    requestAnimationFrame(step);
  });
  const setRatio = (r) => {
    renderPixelRatio = r;
    renderer.setPixelRatio(r);
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  };
  let gpuName = '';
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    gpuName = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  } catch {}
  const software = /swiftshader|llvmpipe|softpipe|basic render|software/i.test(gpuName);
  // Everything that is not the world itself: kept drawn in the no-objects run.
  const keep = new Set([ground, water, skyDome, terrainGroup, selfAvatarMesh]);
  for (const lid of avatarLids) { const m = objectMeshes.get(lid); if (m) keep.add(m); }
  const hidden = [];
  const rep = { build: APP_BUILD.split(' - ')[0], gpu: gpuName, software, shedLevel,
                drawDistance: DRAW_DISTANCE, objects: objectMeshes.size,
                weakGpu: WEAK_GPU, msaa: renderer.getContext().getContextAttributes().antialias,
                // 'auto' = the adaptive scaler; anything else is the HUD
                // Resolution menu pinning the ratio, which disables it.
                resolution: resolutionChoice,
                primLights: primLightMeshes.size, lightSlots: PRIM_LIGHT_SLOTS,
                screen: [window.innerWidth, window.innerHeight] };
  const startRatio = renderPixelRatio;
  try {
    addChatLine('System', `Perf probe 1/3: measuring as is${gpuName ? ` on ${gpuName}` : ''} (≈3s, keep the view still)…`);
    rep.base = await measure('base');
    rep.draws = drawCallCensus();
    const lowRatio = Math.max(0.25, Math.round(startRatio * 0.6 * 20) / 20);
    addChatLine('System', `Perf probe 2/3: resolution ${startRatio} → ${lowRatio}…`);
    setRatio(lowRatio);
    rep.lowRes = await measure('lowRes');
    setRatio(startRatio);
    addChatLine('System', 'Perf probe 3/3: all objects hidden…');
    // Layers, not .visible: the culling pass rewrites .visible every tick.
    for (const o of scene.children) {
      if (o.isLight || o.isSprite || keep.has(o)) continue;
      o.traverse((c) => { hidden.push([c, c.layers.mask]); c.layers.set(31); });
    }
    rep.noObjects = await measure('noObjects');
  } finally {
    for (const [c, mask] of hidden) c.layers.mask = mask;
    if (renderPixelRatio !== startRatio) setRatio(startRatio);
    perfProbeRunning = false;
  }
  const { base, lowRes, noObjects } = rep;
  const resGain = lowRes.ms ? base.ms / lowRes.ms : 1;
  const objGain = noObjects.ms ? base.ms / noObjects.ms : 1;
  rep.resGain = r1(resGain); rep.objGain = r1(objGain);
  let verdict;
  const pinned = fixedPixelRatio() != null;
  const autoHint = pinned ? ` Resolution is pinned at "${resolutionChoice}" in the HUD; Auto would lower it under load by itself.` : '';
  if (software) {
    verdict = `SOFTWARE rendering (${gpuName}): the GPU is not used. Turn on hardware acceleration in the browser / check chrome://gpu.`;
  } else if (base.fps >= 30 && base.p95 <= 40 && !shedLevel) {
    // "At target" alone hid a scene that only just made it: 34 fps with
    // 2 frames in 3 over 20ms is one heavy parcel away from dropping under.
    const slowShare = base.frames ? base.slowFrames / base.frames : 0;
    verdict = `${base.fps} fps here — at target`;
    if (base.fps < 45 && slowShare > 0.5) verdict += `, but only just: ${Math.round(slowShare * 100)}% of frames take over 20ms`;
    verdict += '.';
    if (resGain >= 1.25) verdict += ` ${r1(resGain)}x faster at lower resolution.${autoHint}`;
  } else if (resGain >= 1.25) {
    verdict = `GPU pixel-bound: ${r1(resGain)}x faster at lower resolution. Pick a lower Resolution, or reload with ?noaa.${autoHint}`;
  } else if (objGain >= 1.4) {
    if (base.gpuMs != null && base.gpuMs > base.ms * 0.7) {
      verdict = `GPU geometry-bound: objects cost ${r1(base.ms - noObjects.ms)}ms, GPU ${base.gpuMs}ms for ${base.ktris}k tris. Lower draw distance or ?triBudget=0.8.`;
    } else {
      verdict = `CPU draw-call bound: ${base.draws} draws, render ${base.renderMs}ms of ${base.ms}ms, objects cost ${r1(base.ms - noObjects.ms)}ms. Lower draw distance helps now; batching is the real fix.`;
    }
  } else {
    let top = null;
    for (const k in base.phases) if (k !== 'render' && (!top || base.phases[k] > base.phases[top])) top = k;
    if (top && base.phases[top] > base.ms * 0.25) verdict = `CPU-bound in "${top}": ${base.phases[top]}ms of ${base.ms}ms per frame.`;
    else verdict = `Main thread busy outside the frame phases: ${base.otherMs}ms of ${base.ms}ms unaccounted (GC, network messages, decoding).`;
  }
  // Shedding skips animation, picking and culling work, so the measured frame
  // is lighter than the scene really is; say so instead of a clean bill.
  if (shedLevel) verdict += ` (load shedding ${shedLevel} active — the full scene costs more than this)`;
  if (base.p95 > 40) verdict += ` Stutter: 1 frame in 20 takes ${base.p95}ms.`;
  rep.verdict = verdict;
  const summary = `Perf: ${base.fps} fps (${base.ms}ms, p95 ${base.p95}) | low-res ${lowRes.fps} | no objects ${noObjects.fps} | `
    + `draws ${base.draws}, ${base.ktris}k tris, render ${base.renderMs}ms, gpu ${base.gpuMs ?? 'n/a'}ms, other ${base.otherMs}ms`;
  const d = rep.draws;
  const census = d ? `Draws: ${d.instanced} instanced, ${d.batched} batched, ${d.single.prim} prim, ${d.single.sculpt} sculpt, ${d.single.mesh} mesh, `
    + `${d.avatar + d.skinned} avatar, ${d.single.other} other; ${d.multiMaterialDraws} from ${d.multiMaterialObjs} multi-texture objects, `
    + `${d.transparent} transparent. Still unbatched static ${d.staticDraws} → ${d.staticMaterials} materials.` : '';
  console.log('[craftstorm] perf probe', rep);
  lastPerfProbe = rep;
  send({ type: 'diag', text: JSON.stringify({ perfProbe: rep }) });
  // The clipboard may refuse a write this long after the keypress (the user
  // activation has expired); Shift+P copies the kept report on a fresh one.
  const copied = await copyText(JSON.stringify(rep, null, 1));
  addChatLine('System', summary);
  if (census) addChatLine('System', census);
  addChatLine('System', `Verdict: ${verdict} ${copied ? '(full report copied to clipboard)' : '(clipboard blocked — press Shift+P to copy the report)'}`);
}
// What the draw calls of the current view are made of, and how many would be
// left if everything static that shares a material were drawn together (a
// BatchedMesh per material). If `batchable` is close to `staticDraws`, the
// materials are mostly unique and batching would not help much.
function drawCallCensus() {
  const out = { total: 0, instanced: 0, batched: 0, avatar: 0, skinned: 0, transparent: 0,
                multiMaterialObjs: 0, multiMaterialDraws: 0, single: { prim: 0, sculpt: 0, mesh: 0, other: 0 },
                staticDraws: 0, staticMaterials: 0 };
  const staticMats = new Set();
  // Draws per top-level scene child, so a blow-up names its owner.
  const byTop = new Map();
  const topOf = (o) => { let t = o; while (t.parent && t.parent !== scene) t = t.parent; return t; };
  const shown = (o) => {
    for (let p = o; p; p = p.parent) if (!p.visible) return false;
    return o.layers.test(camera.layers);
  };
  scene.traverse((o) => {
    if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite) || !shown(o)) return;
    if (o.frustumCulled && !o.isInstancedMesh && o.geometry && !_cullFrustum.intersectsObject(o)) return;
    if (o.isInstancedMesh) {
      if (o.count > 0) { out.instanced++; out.total++; }
      return;
    }
    if (o.isBatchedMesh) {   // one multi-draw call per static batch
      out.batched++; out.total++;
      return;
    }
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    let n = 1;
    if (Array.isArray(o.material)) {
      const groups = (o.geometry && o.geometry.groups) || [];
      n = groups.filter((g) => { const m = o.material[g.materialIndex]; return m && m.visible; }).length || 1;
      out.multiMaterialObjs++; out.multiMaterialDraws += n;
    }
    out.total += n;
    const top = topOf(o);
    const rec = byTop.get(top) || { draws: 0, ktris: 0 };
    rec.draws += n;
    const gi = o.geometry && (o.geometry.index ? o.geometry.index.count : (o.geometry.attributes.position ? o.geometry.attributes.position.count : 0));
    rec.ktris += (gi || 0) / 3000;
    byTop.set(top, rec);
    if (mats.some((m) => m && m.transparent)) out.transparent += n;
    let owner = o; while (owner && owner.userData._localId == null && owner.parent && owner.parent !== scene) owner = owner.parent;
    const st = owner && objectState.get(owner.userData._localId);
    if (o.isSkinnedMesh) { out.skinned += n; return; }
    if (st && (st.isAvatar || (st.attachPoint || 0) > 0 || isAvatarLocalId(st.parentId))) { out.avatar += n; return; }
    if (!st) { out.single.other += n; return; }
    const kind = st.sculptType === 5 ? 'mesh' : (st.sculptType ? 'sculpt' : 'prim');
    out.single[kind] += n;
    out.staticDraws += n;
    if (Array.isArray(o.material)) for (const g of o.geometry.groups || []) { const m = o.material[g.materialIndex]; if (m && m.visible) staticMats.add(m.uuid); }
    else if (o.material) staticMats.add(o.material.uuid);
  });
  out.staticMaterials = staticMats.size;
  out.batching = STATIC_BATCHING_ENABLED ? staticBatcher.info() : 'off (?nobatch)';
  out.top = [...byTop].sort((a, b) => b[1].draws - a[1].draws).slice(0, 12).map(([o, r]) => {
    const lid = o.userData && o.userData._localId;
    const st = lid != null ? objectState.get(lid) : null;
    return { draws: r.draws, ktris: Math.round(r.ktris), lid: lid ?? null,
             what: o === selfAvatarMesh ? 'self' : st ? (st.isAvatar ? 'avatar' : (st.name || st.pcode)) : (o.name || o.type),
             kids: o.children.length };
  });
  return out;
}
let lastPerfProbe = null;
async function copyLastPerfProbe() {
  if (!lastPerfProbe) { flashNotice('No perf report yet — press P first'); return; }
  const ok = await copyText(JSON.stringify(lastPerfProbe, null, 1));
  flashNotice(ok ? 'Perf report copied to clipboard' : 'Copy failed (browser refused the clipboard)');
}
function copyHintReport() {
  const report = {
    hint: (targetHint && targetHint.style.display !== 'none') ? targetHint.innerText : null,
    object: selectedLocalId != null ? JSON.parse(window.craftInspect(selectedLocalId) || 'null') : null,
    perf: perfBreakdown(),
    build: APP_BUILD.split(' - ')[0],
  };
  const json = JSON.stringify(report, null, 1);
  const done = (ok) => flashNotice(ok ? 'Copied: hint, object data and CPU breakdown' : 'Copy failed (browser refused the clipboard)');
  copyText(json).then(done);
}

// What the object is made of, for the hover hint -- the same facts
// craftInspect() prints, so nobody has to open the console to find out why
// something looks or moves wrong: kind (prim shape / mesh / sculpt / animesh),
// size in metres, and the things that make it move.
function objectInfoLine(lid, st) {
  const m = objectMeshes.get(lid);
  const sc = m && m.userData._scale;
  let kind = st.shape || 'prim';
  if (st.sculptType === 5) kind = st.animated ? 'animesh' : 'mesh';
  else if (st.sculptType) kind = 'sculpt';
  if (m && m.userData._volume) kind += ' (cut/hollow)';
  const parts = [kind];
  if (sc && sc.length === 3) parts.push(sc.map(v => (+v).toFixed(2)).join(' × ') + ' m');
  const moves = [];
  if (st.moveCount) moves.push(`moving (${st.moveCount} updates)`);
  if (isSpinning(st.omega)) moves.push('spinning');
  if (st.flexible) moves.push('flexible');
  if (texAnimSet.has(lid)) moves.push('animated texture');
  if (st.parentId && !isAvatarLocalId(st.parentId)) moves.push('linked part');
  if ((st.attachPoint || 0) > 0) moves.push(`worn (point ${st.attachPoint})`);
  if (moves.length) parts.push(moves.join(', '));
  return `<div class="obj-info">${escapeHtml(parts.join(' · '))}</div>`;
}

// Clickable object silhouette: a thin cyan rim shown when aiming at / hovering
// an interactive (touch-handler, sit, buy, pay, open, or scripted) object,
// mirroring CraftStorm desktop's clickable object highlight.
// Inverted hull expanded along the vertex normal, drawn back-faces-only with
// depthWrite:false so the front faces cover the body, leaving a crisp hairline.
const CLICKABLE_SILHOUETTE_COLOR = 0x00e5ff; // electric cyan
const CLICKABLE_SILHOUETTE_WIDTH = 0.008;    // 8mm (thin outline, vs animesh's 25mm)

function isClickableObject(st, localId) {
  if (!st || st.isAvatar) return false;
  if ((typeof st.clickAction === 'number' && st.clickAction > 0) ||
      (st.touchName && typeof st.touchName === 'string' && st.touchName.trim().length > 0) ||
      st.handleTouch) {
    return true;
  }
  if (localId != null) {
    const rootId = _linksetRootOf(localId);
    if (rootId && rootId !== localId) {
      const rootSt = objectState.get(rootId);
      if (rootSt && !rootSt.isAvatar) {
        if ((typeof rootSt.clickAction === 'number' && rootSt.clickAction > 0) ||
            (rootSt.touchName && typeof rootSt.touchName === 'string' && rootSt.touchName.trim().length > 0) ||
            rootSt.handleTouch) {
          return true;
        }
      }
    }
  }
  return false;
}

function makeClickableSilhouetteMaterial() {
  const mat = new THREE.MeshBasicMaterial({
    color: CLICKABLE_SILHOUETTE_COLOR,
    side: THREE.BackSide,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    fog: true,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uOutline = { value: CLICKABLE_SILHOUETTE_WIDTH };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uOutline;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed += normalize(normal) * uOutline;');
  };
  return mat;
}

let _clickableSilhouetteMat = null;
function getClickableSilhouetteMaterial() {
  if (!_clickableSilhouetteMat) _clickableSilhouetteMat = makeClickableSilhouetteMaterial();
  return _clickableSilhouetteMat;
}

let _clickableSilhouetteMesh = null;
let _currentSilhouettedMesh = null;

function clearClickableSilhouette() {
  if (_clickableSilhouetteMesh && _clickableSilhouetteMesh.parent) {
    _clickableSilhouetteMesh.parent.remove(_clickableSilhouetteMesh);
  }
  _currentSilhouettedMesh = null;
}

// The cyan rim on touchable objects is hidden by default (the frame around the
// view stays). Opt in with the "Highlight touchable objects" login checkbox, or
// toggle live with Ctrl+H; the choice is kept in localStorage.
const CLICKABLE_SILHOUETTE_KEY = 'craftstorm.touchSilhouette';
let clickableSilhouetteEnabled = false;
try { clickableSilhouetteEnabled = localStorage.getItem(CLICKABLE_SILHOUETTE_KEY) === 'on'; } catch {}
const silhouetteBoxEl = document.getElementById('touch-silhouette');
if (silhouetteBoxEl) {
  silhouetteBoxEl.checked = clickableSilhouetteEnabled;
  silhouetteBoxEl.addEventListener('change', () => setClickableSilhouetteEnabled(silhouetteBoxEl.checked));
}
function setClickableSilhouetteEnabled(on, announce) {
  clickableSilhouetteEnabled = !!on;
  try { localStorage.setItem(CLICKABLE_SILHOUETTE_KEY, on ? 'on' : 'off'); } catch {}
  if (silhouetteBoxEl) silhouetteBoxEl.checked = clickableSilhouetteEnabled;
  _currentSilhouettedMesh = null;               // force a rebuild on the next hover
  clearClickableSilhouette();
  if (on) updateClickableSilhouette(selectedLocalId);
  if (announce) flashNotice(on ? 'Touchable highlight on (Ctrl+Shift+H)' : 'Touchable highlight off (Ctrl+Shift+H)');
}

function updateClickableSilhouette(localId) {
  if (!clickableSilhouetteEnabled) { clearClickableSilhouette(); return; }
  const st = localId != null ? objectState.get(localId) : null;
  const isClickable = isClickableObject(st, localId);
  const targetMesh = (isClickable && localId != null) ? objectMeshes.get(localId) : null;
  const effectiveMesh = (targetMesh && targetMesh.userData._riggedMesh) ? targetMesh.userData._riggedMesh : targetMesh;

  if (_currentSilhouettedMesh === effectiveMesh) return;

  clearClickableSilhouette();

  if (effectiveMesh && effectiveMesh.geometry && effectiveMesh.geometry.attributes &&
      effectiveMesh.geometry.attributes.position && effectiveMesh.geometry.attributes.position.count > 0) {
    const mat = getClickableSilhouetteMaterial();
    if (!effectiveMesh.geometry.attributes.normal) {
      try { effectiveMesh.geometry.computeVertexNormals(); } catch {}
    }
    if (effectiveMesh.isSkinnedMesh) {
      if (!_clickableSilhouetteMesh || !_clickableSilhouetteMesh.isSkinnedMesh) {
        _clickableSilhouetteMesh = new THREE.SkinnedMesh(effectiveMesh.geometry, mat);
      } else {
        _clickableSilhouetteMesh.geometry = effectiveMesh.geometry;
      }
      _clickableSilhouetteMesh.bind(effectiveMesh.skeleton, effectiveMesh.bindMatrix || new THREE.Matrix4());
    } else {
      if (!_clickableSilhouetteMesh || _clickableSilhouetteMesh.isSkinnedMesh) {
        _clickableSilhouetteMesh = new THREE.Mesh(effectiveMesh.geometry, mat);
      } else {
        _clickableSilhouetteMesh.geometry = effectiveMesh.geometry;
      }
    }
    _clickableSilhouetteMesh.castShadow = false;
    _clickableSilhouetteMesh.receiveShadow = false;
    _clickableSilhouetteMesh.raycast = () => {};
    _clickableSilhouetteMesh.renderOrder = (effectiveMesh.renderOrder || 0) - 1;
    _clickableSilhouetteMesh.layers.set(0);
    effectiveMesh.add(_clickableSilhouetteMesh);
    _currentSilhouettedMesh = effectiveMesh;
  }
}

// object picking for touch/sit — center of screen + optional mouse position when not locked
const raycaster = new THREE.Raycaster();
let selectedLocalId = null, selectedFullId = null;
const TOUCH_RANGE = 40;
const PICK_INTERVAL_MS = 66; // 15Hz while aiming; immediate on click/action.
let pickDirty = true;
let lastPickAt = -Infinity;
const targetHint = document.getElementById('target-hint');
// The hint used to stay up for as long as the object stayed under the cursor,
// which reads as stuck. Show it, then forget it after a couple of seconds --
// looking at something else re-arms it.
const TARGET_HINT_MS = 1200;
let targetHintTimer = 0;
let targetHintFor = null;

// The hint only shows while H is held (it was too intrusive popping up on
// everything the pointer crossed); it stays up as long as H is down.
let hintKeyHeld = false;
function showTargetHint() {
  if (!hintKeyHeld) { targetHint.style.display = 'none'; return; }
  targetHint.style.display = 'block';
  clearTimeout(targetHintTimer); targetHintTimer = 0; targetHintFor = selectedLocalId;
  return;
  if (targetHintFor === selectedLocalId && targetHintTimer) return;  // already counting
  targetHintFor = selectedLocalId;
  clearTimeout(targetHintTimer);
  targetHintTimer = setTimeout(() => {
    targetHint.style.display = 'none';
    targetHintTimer = 0;
  }, TARGET_HINT_MS);
}

function hideTargetHint() {
  clearTimeout(targetHintTimer);
  targetHintTimer = 0;
  targetHintFor = null;
  targetHint.style.display = 'none';
}
const crosshairEl = document.getElementById('crosshair');
let mouseUV = new THREE.Vector2(0,0);
// Window-level, capture phase: HUD panels and labels sit over the canvas, and a
// canvas-only listener left mouseUV (and so the TP ring and Y-key target) stuck
// at wherever the pointer last crossed the canvas.
window.addEventListener('mousemove', (e) => {
  lastMouseClientX = e.clientX;
  lastMouseClientY = e.clientY;
  if (document.pointerLockElement !== renderer.domElement) {
    const rect = renderer.domElement.getBoundingClientRect();
    mouseUV.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    mouseUV.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }
  pickDirty = true;
});

// T / E: touch whatever is under the pointer (the crosshair in mouselook)
// right now. The hover pick is throttled (15Hz, every 3rd frame under load)
// and can bail on its budget, so the selection it left may be stale or empty;
// re-pick synchronously at the moment of the key press instead.
function touchUnderPointer() {
  pickObject(true);
  if (selectedLocalId != null) touchObject(selectedLocalId);
  else flashNotice('Nothing touchable under the pointer');
}

function pickObject(force = false) {
  const now = performance.now();
  if (!force && (!pickDirty || now - lastPickAt < PICK_INTERVAL_MS)) return;
  pickDirty = false;
  lastPickAt = now;
  if (xrMode?.active) {
    if (!xrRay) return;            // pointing at a VR panel: keep the selection
    raycaster.camera = camera;     // sprites need one to be raycast
    raycaster.set(xrRay.origin, xrRay.direction);
  } else {
    raycaster.setFromCamera(mouseUV, camera);
  }
  raycaster.layers.enable(PROXY_LAYER);  // instanced prims pick via their proxy
  raycaster.far = TOUCH_RANGE;
  // Reach pre-filter: raycasting thousands of roots when only a handful are
  // within touch range wastes the whole picking budget in bounding-sphere
  // tests. Drop roots whose cached sphere is out of reach first (pure
  // distance check, no allocation when nothing is out of range).
  let pickSet = pickRoots;
  if (pickRoots.length > 32) {
    const entries = [];
    const pickT0 = performance.now();
    for (let i = 0; i < pickRoots.length; i++) {
      // Budget abort: building the prefilter list over 11k roots is itself a
      // hitch. Bail out and keep the old selection rather than freezing the
      // frame; the next throttled pass retries. Check every 256 roots so the
      // check costs nothing normally.
      if ((i & 255) === 0 && i > 0 && performance.now() - pickT0 > PICK_BUDGET_MS) {
        return;
      }
      const root = pickRoots[i];
      const lid = pickLocalId.get(root);
      const st = (lid !== undefined) ? objectState.get(lid) : null;
      // Sphere center: root position; radius: cached LOD radius or AABB half
      // diagonal fallback. Missing data keeps the root (safe side).
      let r = root.userData._lodRadius;
      if (!(r > 0)) {
        const s = st;
        if (s && s.maxX !== undefined) {
          const dx = s.maxX - s.minX, dy = s.maxY - s.minY, dz = s.maxZ - s.minZ;
          r = Math.sqrt(dx * dx + dy * dy + dz * dz) / 2;
        } else r = 1;
      }
      const p = root.position;
      entries.push({ mesh: root, x: p.x, y: p.y, z: p.z, radius: r });
    }
    const cp = camera.position;
    const narrowed = filterPickRoots(entries, cp, TOUCH_RANGE);
    if (narrowed !== null) pickSet = narrowed;
  }
  // Heavy meshes traverse their BVH; result shape matches three.js.
  const hit = intersectObjectsAccelerated(raycaster, pickSet, true);
  if (hit.length) {
    // Culled roots stay raycastable for collision, but picking must not see
    // through the cone gate: take the nearest hit whose top-level root is on.
      let obj = null, pickDist = 0;
      for (const h of hit) {
        let o = h.object;
        while (o && !pickLocalId.has(o)) o = o.parent;
        if (o && o.visible !== false && !isGhostObject(o)) { obj = o; pickDist = h.distance; break; }
      }
    if (obj) {
      const localId = pickLocalId.get(obj);
      if (localId !== undefined) {
          selectedLocalId = localId;
          const st = objectState.get(localId);
          selectedFullId = st ? st.fullId : null;
          lastPointingDist = pickDist;

          if (st && !st.isAvatar && st.fullId) {
            if (objectPropertiesCache.has(st.fullId)) {
              const cached = objectPropertiesCache.get(st.fullId);
              if (cached.name && !st.name) st.name = cached.name;
              if (cached.desc && !st.desc) st.desc = cached.desc;
            } else if (!requestedObjectProperties.has(st.fullId)) {
              requestedObjectProperties.add(st.fullId);
              send({ type: 'request_object_properties', fullId: st.fullId });
            }
          }

          updateTargetHint(st, pickDist);

          // Mouselook aims at the screen centre (the crosshair), so the hint
          // goes there; a free cursor gets it right under the pointer.
          const locked = document.pointerLockElement === renderer.domElement;
          const hx = locked ? window.innerWidth / 2 : lastMouseClientX;
          const hy = locked ? window.innerHeight / 2 : lastMouseClientY;
          targetHint.style.top = `${hy + 16}px`;
          targetHint.style.left = `${hx}px`;
          targetHint.style.transform = 'translate(-50%, 0)';

          showTargetHint();
          crosshairEl.classList.add('target');
          if (touchBtn) touchBtn.disabled = false;
          if (sitBtn) sitBtn.disabled = false;
          updateClickableSilhouette(localId);
          return;
      }
    }
  }
  selectedLocalId = null;
  selectedFullId = null;
  updateClickableSilhouette(null);
  hideTargetHint();
  crosshairEl.classList.remove('target');
  if (touchBtn) touchBtn.disabled = true;
  if (sitBtn) sitBtn.disabled = true;
}

// --------------------------------------------------------------------
// Movement + third-person camera + render loop + animations
// --------------------------------------------------------------------
const MOVE_SPEED = 2.4576; // walk: must equal the sim's AgentControlMidVel
// (ScenePresence.cs: 0.6 * 4.096). The client predicts locally while the sim
// is authoritative past SERVER_SNAP_DISTANCE of drift, so predicting faster
// than the sim walks into a rubber-band back on every key release.
const EYE_HEIGHT = 1.62;
// Camera focus above the agent centre: roughly the head (centre + 0.75 m).
const CAMERA_FOCUS_ABOVE_CENTER = 0.75;
// Flight speed is measured from the sim, not hardcoded: see assets/fly_speed.js.
// Seeded with MOVE_SPEED so flight before the first measurement behaves exactly
// as it did, then converging within a few 10Hz ticks of actually flying.
const flySpeed = createFlySpeedEstimator(MOVE_SPEED);
// Whether a horizontal / vertical fly key was held across the interval that
// the next self_pos closes. Set by the frame loop, consumed by that handler:
// a tick with no key held says nothing about how fast the sim flies.
let flyHeldH = false, flyHeldV = false;
let lastFlySampleT = 0;
const _flyPrevServer = new THREE.Vector3();
let haveFlyPrevServer = false;
// Fold one server position into the flight-speed estimate. Called from the
// self_pos path BEFORE serverPlayerPos is overwritten, so the delta is the
// distance the SIM moved us since the previous tick.
function sampleFlySpeed(p) {
  const now = performance.now();
  if (!flying) {
    haveFlyPrevServer = false;
    flyHeldH = flyHeldV = false;
    return;
  }
  if (haveFlyPrevServer) {
    observeFlySample(flySpeed, {
      dt: now - lastFlySampleT,
      dh: Math.hypot(p.x - _flyPrevServer.x, p.z - _flyPrevServer.z),
      dv: Math.abs(p.y - _flyPrevServer.y),
      movingH: flyHeldH,
      movingV: flyHeldV,
    });
  }
  _flyPrevServer.copy(p);
  haveFlyPrevServer = true;
  lastFlySampleT = now;
  flyHeldH = flyHeldV = false;
}
// Matches the real viewer's default rear-view third-person distance:
// app_settings/camera/TPP.xml CameraOffsetRearView (-3, -0.4, -0.2) magnitude
// (~3.03) * CameraOffsetScale (1.1) = ~3.34m. The web viewer previously sat
// noticeably further back (4.8m), which alongside the too-wide FOV made the
// world read as smaller/more distant than in the real client.
let camDistance = 3.34;
const CAM_DISTANCE_DEFAULT = 3.34;
// Restore the default third-person view: rear boom, default distance, a slight
// upward tilt (positive pitch = looking up, same sign as mouse-up). Yaw is
// deliberately kept — it's the direction of travel, and resetting it would
// face the avatar somewhere arbitrary.
const CAM_RESET_PITCH = 0.12;   // radians, ~7 degrees
function resetCameraView() {
  cameraMode = 'rear';
  pitchEuler = CAM_RESET_PITCH;
  camDistance = CAM_DISTANCE_DEFAULT;
  followAvatarLocalId = null;
  altFocus = null;
  pickDirty = true;
}
document.addEventListener('wheel', (e) => {
  // Only the 3D view zooms: the wheel over a window scrolls that window.
  if (e.target !== renderer.domElement && document.pointerLockElement !== renderer.domElement) return;
  if (cameraMode !== 'rear') return;
  camDistance += e.deltaY * 0.005;
  camDistance = Math.max(2.0, Math.min(30, camDistance));
  pickDirty = true;
});
// Front View preset (indra/newview/app_settings/camera/Front.xml
// CameraOffsetRearView (2.2, 0, 0) * CameraOffsetScale 1 -- avatar-local +X is
// "in front of the avatar", so this puts the camera facing back at them.
const FRONT_DISTANCE = 2.2;
const NEAR_FLOOR_EPS = 0.15;
// playerPos is the agent's centre; its feet are this far below (the sim's
// standing height is centre-over-floor, and so is groundY).
const AVATAR_HALF_HEIGHT = 0.8;
// Feet position handed to collision.js each frame (reused, no per-frame alloc).
const _collFeet = new THREE.Vector3();
const GRAVITY = 20;
const JUMP_SPEED = 6;
// Holding a movement key past this long switches to a run pace, matching the
// "hold to run" convention (distinct from SL's own double-tap Always Run).
const RUN_HOLD_MS = 300;
const RUN_MULTIPLIER = 2.5; // run lands exactly on the sim's AgentControlRunVel
// (1.5 * AgentControlNormalVel = 6.144, sent with FAST_AT) -- same rubber-band
// reason. Keep in step with ScenePresence.cs in craftsim.
// ...but that is CraftSim's own run speed. Stock OpenSim (Craft-World's
// regions, SynthSim, OSgrid) runs at AgentControlNormalVel = 4.096: predicting
// 6.144 there put us 2 m/s ahead of the sim and every few seconds it pulled us
// back -- a steady stutter while running. The real value is learned from the
// sim's own position updates (sampleRunSpeed) and is one of these two.
const RUN_SPEED_CRAFTSIM = MOVE_SPEED * RUN_MULTIPLIER;   // 6.144
const RUN_SPEED_STOCK = 4.096;
let runSpeed = RUN_SPEED_CRAFTSIM;
// Measure the sim's ground run speed from consecutive positions of our own
// avatar while we have been running straight for a while, and predict at the
// median of the recent readings. Builds differ: CraftSim 6.144, stock 4.096,
// and SynthSim measured 5.08 -- a fixed guess rubber-bands on all but one.
// Slow samples (a wall, a slope, the ramp-up) are dropped.
let _runSample = null;   // { t, x, z }
const _runReadings = [];
function sampleRunSpeed(p) {
  const now = performance.now();
  const steady = selfRunning && !flying && moveHoldStart && now - moveHoldStart > RUN_HOLD_MS + 1200;
  if (!steady) { _runSample = null; return; }
  if (!_runSample) { _runSample = { t: now, x: p.x, z: p.z }; return; }
  const dt = (now - _runSample.t) / 1000;
  if (dt < 0.5) return;
  const v = Math.hypot(p.x - _runSample.x, p.z - _runSample.z) / dt;
  _runSample = { t: now, x: p.x, z: p.z };
  if (v < MOVE_SPEED * 1.3 || v > RUN_SPEED_CRAFTSIM * 1.3) return;   // blocked, sloped, or a jump in the data
  _runReadings.push(v);
  if (_runReadings.length > 7) _runReadings.shift();
  if (_runReadings.length < 2) return;
  const sorted = [..._runReadings].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  if (Math.abs(med - runSpeed) > 0.15) {
    runSpeed = med;
    dbg(`[run] sim run speed measured ${v.toFixed(2)} m/s -> predicting ${runSpeed.toFixed(2)} m/s`);
  }
}
// Frame clock, driven by the requestAnimationFrame timestamp. Reading performance.now()
// instead tied time to whenever the main thread got round to it, so poses and movement
// were sampled at uneven moments while frames reach the screen at even ones: on-screen
// tremble in proportion to speed, worst at the feet (measured with craftJitter). The old
// getElapsedTime also restarted the delta mid-frame, so each dt lost part of the frame.
const clock = {
  frame: 0, old: 0, elapsed: 0, started: false,
  tick(ts) { this.frame = ts; },
  reset() { this.started = false; },
  getDelta() {
    const now = this.frame || performance.now();
    if (!this.started) { this.started = true; this.old = now; return 0; }
    const d = Math.max(0, (now - this.old) / 1000);
    this.old = now;
    this.elapsed += d;
    return d;
  },
  getElapsedTime() { return this.elapsed; },
};
let lastHudT = 0;
let walkPhase = 0;
const RUN_ACCEL = 14;   // m/s^2 ramp of the predicted ground speed
let groundSpeedCur = 0, lastRunLogged = false;
let selfRunning = false;   // ground run this frame (picks the run pose)
let isMoving = false;
// ?recordheights: on-screen recorder that explains vertical stutter (assets/height_recorder.js).
let HEIGHT_REC = null;
if (new URLSearchParams(location.search).has('recordheights')) {
  HEIGHT_REC = createHeightRecorder({
    secs: 8,
    nameOf: (lid) => { const st = lid == null ? null : objectState.get(lid); return st ? (st.name || null) : null; },
    copyText,
  });
}
let moveHoldStart = 0;

// --------------------------------------------------------------------
// Draw distance, frustum culling, and a lightweight LOD.
//
// Frustum culling: THREE already skips the GPU draw call for any mesh whose
// bounding sphere falls outside the camera frustum -- Object3D.frustumCulled
// defaults to true and nothing here turns it off, so that half is already
// free. What THREE does *not* do on its own is distance-based draw distance,
// or stop paying the CPU cost of animating something the GPU is about to
// throw away anyway -- both handled below.
// --------------------------------------------------------------------
// Matches AgentUpdate's Far value sent to the sim (bridge.py send_agent_update)
// -- whole sims want 512m so entire cities are visible across the region.
// LIVE from the draw-distance slider (see sendDrawDistance), which also
// persists across reloads: heavy-region default is 20m. The slider used to
// only tell the bridge to hold back far objects while this local gate stayed
// at 512 -- dragging to 20m restreamed the scene but kept DRAWING everything
// already here. Now the slider drives both: local visibility applies on the
// next cull pass (~0.25s, no restream, no round trip), the bridge message
// follows on release to trim streaming too.
let DRAW_DISTANCE = Number(drawDistanceInput?.value) || 128;
// Beyond this, avatars still render (bone pose is a one-time-per-update cost,
// not worth hiding someone over) but stop re-posing every single frame --
// the walk-cycle refresh rate drops instead of the geometry itself, since
// every prim/avatar here is already low-poly with no separate LOD meshes to
// swap between.
const LOD_DISTANCE = 40;
const LOD_SKIP_FRAMES = 4;
const SHADOW_DISTANCE = 48;
const _cullFrustum = new THREE.Frustum();
const _cullMatrix = new THREE.Matrix4();
// Avatars are THREE.Group containers (bone rig, not a single Mesh), so
// Frustum.intersectsObject -- which reads object.geometry.boundingSphere --
// throws on them. Test a hand-rolled sphere against the frustum instead.
const _cullSphere = new THREE.Sphere();
const AVATAR_CULL_RADIUS = 1.2;
let cullTimer = 0;
// Detail changed: run the cull/LOD pass on the very next frame.
function requestLodRefresh() { cullTimer = 1e9; }
const CULL_INTERVAL = 0.25; // prim visibility doesn't need per-frame precision
let frameCount = 0;
// Active-render set accounting for the HUD: roots currently drawn / managed,
// plus cumulative enter/quit churn since login.
let renderManaged = 0, renderVisible = 0, renderEntered = 0, renderExited = 0;
let tinyCulledLastTick = 0;
let lastTickIn = 0, lastTickOut = 0;
const prevRenderSet = new Set(), curRenderSet = new Set();
// Main-thread responsiveness signal for the HUD load light: uncapped rAF gap
// (clock.getDelta in animate is clamped at 50ms and would hide real hitches).
let loadAvgMs = 16, loadPeakMs = 0, lastFrameStamp = 0;
// GPU-bound estimate for contexts without disjoint-timer support: frame gap
// minus measured CPU. It folds in present-wait, GC and anything
// uninstrumented, so it is shown with a ~ and never mixed into the exact
// disjoint number — but on a red frame with small CPU phases it is the only
// number that explains the gap, which is exactly when it matters.
let gpuBoundEmaMs = 0;

// One GPU snapshot shape for HUD, hitch diag and clipboard diag: exact
// disjoint milliseconds when the extension serves, otherwise the bound EMA
// (frame gap minus CPU, marked ~ downstream).
function gpuDiagSnapshot() {
  try {
    const gm = gpuTimer && gpuTimer.state.gpuMs;
    if (typeof gm === 'number') {
      return { ms: +gm.toFixed(1), exact: true, disjoint: gpuTimer.state.disjoint | 0,
               supported: true, boundMs: +gpuBoundEmaMs.toFixed(1) };
    }
    return { ms: null, exact: false, disjoint: gpuTimer ? gpuTimer.state.disjoint | 0 : 0,
             supported: !!(gpuTimer && gpuTimer.state.supported), boundMs: +gpuBoundEmaMs.toFixed(1) };
  } catch {
    return { ms: null, exact: false, disjoint: 0, supported: false, boundMs: 0 };
  }
}
// Rolling hot-path timings and renderer counters. Exposed in the HUD and
// diagnostic stream so optimization is driven by a real bottleneck rather
// than an overall FPS guess.
const perfStats = { message: 0, deferred: 0, collision: 0, cull: 0, pick: 0, spin: 0, texanim: 0,
                    anim: 0, upload: 0, render: 0, probe: 0, hud: 0 };
// Peaks alongside the averages, and a name for the time no phase claimed.
// The EMA above smooths one multi-second stall away to nothing, which is
// exactly why every phase read under 80ms on the 57-second frames in the
// bridge log -- and the phases that were never instrumented at all (deferred
// work, texture uploads, the readPixels probes, the HUD rebuild) could not
// show up under any statistic. Peaks reset each HUD tick and ride along on
// the red-frame report, so the next stall says where the time went instead
// of only that it happened.
const perfPeak = {};
for (const k in perfStats) perfPeak[k] = 0;
let perfPeakOther = 0;
let framePhaseMs = 0;   // measured phases in the frame now running
// Running totals per phase, never reset. perfStats is an EMA over the calls
// themselves, so for a phase that does not run every frame (cull: one pass
// per CULL_INTERVAL) it is the cost of ONE call, not the cost per frame; the
// perf probe diffs these totals over its sample window instead.
const perfTotals = {};
function recordPerf(name, started) {
  const ms = performance.now() - started;
  perfTotals[name] = (perfTotals[name] || 0) + ms;
  perfStats[name] += (ms - perfStats[name]) * 0.15;
  if (ms > perfPeak[name]) perfPeak[name] = ms;
  framePhaseMs += ms;
}
function resetPerfPeaks() {
  for (const k in perfPeak) perfPeak[k] = 0;
  perfPeakOther = 0;
  takeOffFrameMs();   // start the next HUD tick's off-frame ledger from zero
}
// Off-frame ledger: main-thread work that runs BETWEEN animation frames
// (socket parsing, fetch/worker callbacks building geometry, idle BVH
// builds) and so lands in "other" instead of any phase. Summed per HUD tick
// and reported next to `other` on red frames, so that bucket has names.
const offFrameMs = { ws: 0, meshDress: 0, meshWorker: 0, sculptWorker: 0, bvh: 0 };
let _offBvhBase = 0, _offWsBase = 0;
// Never reset: the perf probe diffs these over its own sample window.
const offFrameTotalMs = { meshDress: 0, meshWorker: 0, sculptWorker: 0 };
function offFrame(name, fn) {
  const t0 = performance.now();
  try { return fn(); } finally {
    const ms = performance.now() - t0;
    offFrameMs[name] += ms;
    if (name in offFrameTotalMs) offFrameTotalMs[name] += ms;
  }
}
function offFrameTotals() {
  const out = Object.assign({}, offFrameTotalMs);
  try { out.ws = bridge.recvMs || 0; } catch { out.ws = 0; }
  try { out.bvh = bvhBuildStats.buildMs || 0; } catch { out.bvh = 0; }
  return out;
}
function takeOffFrameMs() {
  try {
    offFrameMs.bvh = (bvhBuildStats.buildMs || 0) - _offBvhBase; _offBvhBase = bvhBuildStats.buildMs || 0;
    const ws = bridge.recvMs || 0; offFrameMs.ws = ws - _offWsBase; _offWsBase = ws;
  } catch {}
  const out = {};
  for (const k in offFrameMs) { if (offFrameMs[k] >= 1) out[k] = Math.round(offFrameMs[k]); offFrameMs[k] = 0; }
  return out;
}
// Adaptive shed: when frames run hot, deferrable work is skipped to protect
// input responsiveness (mouse look, keys) -- the load light must stay out of
// the red. Engages fast, releases only after a sustained cool-down so it
// doesn't flap at the boundary. Levels: 0 full detail, 1 trim (far posing,
// hover picking and cull cadence relax), 2 severe (particles, flex and all
// other-avatar posing pause; self avatar, movement and collision untouched).
let shedLevel = 0, shedCooldown = 0;
// Draw calls from the last rendered frame. Thousands of draws mean the GPU is
// the bottleneck no CPU budget can fix -- shed CPU-side animation/posing work
// anyway to leave the frame everything it has for the draw.
let lastDrawCalls = 0;
// Severe-load safeguard for the two settings that cost the most and that
// shedding never touched: render resolution and draw distance. A long session
// with a big draw distance (174 m loaded ~9k objects / 10M triangles at Hydra)
// at Native resolution sank to 1 fps and could not drain its message queue.
// After 5 s below ~4 fps: first drop a >1x resolution to 1x, then shrink the
// draw distance by a quarter per step (10 s apart) down to AUTO_DD_FLOOR.
// Never raises anything back -- the user stays in charge of that.
const AUTO_DD_FLOOR = 32;
let autoGuardLowT = 0, autoGuardCooldown = 0;
function autoReduceLoad(dt) {
  if (!loggedIn) { autoGuardLowT = 0; return; }
  if (perfProbeRunning || xrMode?.active) return;
  autoGuardCooldown = Math.max(0, autoGuardCooldown - dt);
  if (loadAvgMs > 100) autoGuardLowT += dt; else autoGuardLowT = 0;
  if (autoGuardLowT < 3 || autoGuardCooldown > 0) return;
  const fixed = fixedPixelRatio();
  if (fixed != null && fixed > 1) {
    resolutionChoice = '1';
    try { localStorage.setItem('craftstorm_resolution_v2', resolutionChoice); } catch {}
    const resSel = document.getElementById('res-select');
    if (resSel) resSel.value = resolutionChoice;
    applyResolutionChoice();
    addChatLine('System', 'Very slow frames: resolution lowered to 1x.');
  } else if (DRAW_DISTANCE > AUTO_DD_FLOOR) {
    const next = Math.max(AUTO_DD_FLOOR, Math.round(DRAW_DISTANCE * 0.7));
    drawDistanceInput.value = String(next);
    sendDrawDistance();
    addChatLine('System', `Very slow frames: draw distance lowered to ${next}m (raise it again in the HUD if you want).`);
  } else {
    return;
  }
  autoGuardLowT = 0;
  autoGuardCooldown = 6;
}

function updateShedLevel(dt) {
  if (loadAvgMs > 80 || loadPeakMs > 300 || lastDrawCalls > 2500) { shedLevel = 2; shedCooldown = 2.0; }
  else if (loadAvgMs > 40 || loadPeakMs > 150) {
    if (shedLevel < 1) shedLevel = 1;
    shedCooldown = 2.0;
  } else {
    shedCooldown -= dt;
    if (shedCooldown <= 0) shedLevel = 0;
  }
  // Severe rescue, fully automatic (no clicks needed -- a tab doing seconds
  // per frame cannot be expected to press a button). Frames deep in the red
  // are render-bound, never download-bound: pausing downloads cannot fix a
  // 3600ms frame, only less pixels and no shadow pass can. Recovery needs
  // 10s of genuinely healthy frames so it doesn't flap at the boundary;
  // safe mode never auto-recovers (reload without ?safe=1 for full quality).
  if (!shadowsShed && loadAvgMs > 250) {
    shadowsShed = true; shadowRecoverT = 0; sun.castShadow = false;
  } else if (shadowsShed && SHADOWS_ON_START && shedLevel === 0 && loadAvgMs < 30) {
    shadowRecoverT += dt;
    if (shadowRecoverT > 10) { shadowsShed = false; sun.castShadow = true; shadowRecoverT = 0; }
  } else {
    shadowRecoverT = 0;
  }
  // Adaptive anisotropy: 4x filtering is pure GPU fill cost per textured
  // pixel. Under shed the scene is fill-bound, so drop live textures to 1x
  // (bilinear) and restore on recovery. Re-uploads are chunked through the
  // deferred queue so the transition itself never hitches; new textures are
  // created at the current target (see loadTexture).
  try {
    const wantAniso = shedLevel >= 2 ? 1 : 4;
    if (wantAniso !== appliedAnisotropy) {
      appliedAnisotropy = wantAniso;
      for (const [, tex] of textureCache) {
        if (!tex || tex.anisotropy === wantAniso) continue;
        const t = tex;
        deferFrameWork(() => {
          try {
            if (t.anisotropy === wantAniso) return;
            t.anisotropy = wantAniso;
            t.needsUpdate = true;
          } catch {}
        });
      }
    }
  } catch {}
}

// Non-avatar prims aren't otherwise touched every frame (they just sit where
// they were last placed), so their distance culling runs as its own
// throttled pass instead of piggybacking on the avatar loop below. Frustum
// culling isn't done manually here -- THREE's renderer already does the
// equivalent per-object bounding-sphere/frustum test for free every draw
// call, so duplicating it here would only cost CPU without changing what
// actually gets drawn.
let cullKeys = null, cullCursor = 0, _cullManaged = 0, _cullTiny = 0;
const _lodWorldPos = new THREE.Vector3();
// Triangle budget: past TRI_BUDGET drawn triangles the screen-size gate below
// tightens (tinyPxScale up to 24x: hide anything under ~48px across) until the
// frame fits again, and relaxes slowly once well under. Smallest-on-screen
// first, so it trims clutter, not the building you are looking at.
// ?triBudget=<millions> overrides; 0 disables.
const TRI_BUDGET = (() => {
  const v = parseFloat(new URLSearchParams(location.search).get('triBudget'));
  return Number.isFinite(v) ? v * 1e6 : 1.5e6;
})();
let tinyPxScale = 1;
function updateTriBudget(tris) {
  // In VR the count covers both eyes.
  const limit = xrMode?.active && !XR_FULL ? XR_TRI_BUDGET * 2 : TRI_BUDGET;
  if (!(limit > 0)) { tinyPxScale = 1; return; }
  if (tris > limit) tinyPxScale = Math.min(24, tinyPxScale * 1.12);
  else if (tris < limit * 0.7) tinyPxScale = Math.max(1, tinyPxScale / 1.03);
}
function updatePrimCulling() {
  // Chunked pass state lives outside: a full sweep over 11k+ objects must
  // never hold the main thread past UI_YIELD_MS. Keys are snapshotted at pass
  // start (new arrivals wait for the next pass, 0.25s later); stale entries
  // are skipped by liveness check below. The animate loop keeps calling until
  // the cursor clears (see the cullTimer site).
  const t0 = performance.now();
  staticBatcher.setDeadline(t0 + CULL_BUDGET_MS);   // new batch parts only within the slice
  if (!cullKeys) {
    cullKeys = [...objectMeshes.keys()];
    cullCursor = 0;
    _cullManaged = 0; _cullTiny = 0;
    syncInstanceMatrices();
    if (performance.now() - _bomCheckAt > 1500) {
      hideSystemPartsForBom();   // outfit changed / detached
      syncJointOverrides();      // a detached head/hands releases its joints
    }
  // Cone gate: only roots inside the camera frustum stay rendered. three.js
  // would skip them at draw anyway, but that still pays matrix updates,
  // LOD rebuilds and (for skinned meshes) bone uploads -- hiding them here
  // removes the whole subtree up front. Culled !== non-solid: the collision
  // raycasts ignore .visible, so walls still stop you when unseen.
  camera.updateMatrixWorld();
  _cullMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  _cullFrustum.setFromProjectionMatrix(_cullMatrix);
  curRenderSet.clear();
  // A spatial instance group represents one 64m cell. Reset its caster bit
  // once per cull pass, then enable only cells near the player below.
  for (const group of instanceGroups.values()) if (group.mesh) group.mesh.castShadow = false;
  } // end one-time pass setup; resumes below skip straight to the cursor
  let managed = _cullManaged, tinyCulled = _cullTiny;
  for (; cullCursor < cullKeys.length; cullCursor++) {
    // 50ms rule: yield immediately, resume next frame with the cursor.
    // The check itself runs once per 32 roots so it costs nothing on the
    // normal path, where the whole pass finishes in milliseconds. (Was every
    // 128 roots at 200ms: 128 LOD rebuilds / texture pokes back-to-back is
    // itself a >100ms block on dense regions.)
    // Uses CULL_BUDGET_MS (3ms), not the global 50ms: cull runs ahead of
    // render in the same frame, so the full 50ms here + a heavy draw = a
    // 500ms+ frame. The cursor resumes next frame.
    if ((cullCursor & 31) === 0 && cullCursor > 0 && performance.now() - t0 > CULL_BUDGET_MS) {
      _cullManaged = managed; _cullTiny = tinyCulled;
      staticBatcher.flush();
      return;
    }
    const lid = cullKeys[cullCursor];
    const mesh = objectMeshes.get(lid);
    // Static batching follows whatever this iteration decided (visibility,
    // LOD geometry, materials) -- including on every `continue` below.
    try {
      if (!mesh) continue;
      const st = objectState.get(lid);
      if (st?.isAvatar) continue;
      if (mesh.userData._hud) { mesh.visible = false; continue; }
      // For child prims in a linkset, visibility is governed by the root prim
      if (st?.parentId && st.parentId !== 0) {
        mesh.visible = true;
        pokeMeshTextureUpgrades(mesh);
        // Linkset children are most of a build's mesh (walls, roofs, props).
        if (mesh.userData._isMeshAsset) updateMeshAssetLod(mesh, mesh.getWorldPosition(_lodWorldPos).distanceTo(playerPos));
        continue;
      }
      managed++;
      const dist = mesh.position.distanceTo(playerPos);
      // Anything near the avatar re-ranks its textures every pass, even when
      // it is behind the camera or frustum/size-culled below: a boat beside
      // you but off-screen otherwise keeps the stale far-away priority it was
      // queued with and waits behind the whole scenery backlog.
      const nearTex = dist <= NEAR_TEXTURE_POKE_DIST * lodFactor && !mesh.userData._instanceKey;
      if (nearTex) pokeMeshTextureUpgrades(mesh);
      if (mesh.userData._instanceKey) {
        // The proxy is never drawn (it is off the camera's layer) and the
        // instance is not hidden by it, so .visible must stay true here: turning
        // it off would stop projectObject recursing and take any non-instanced
        // mesh/sculpt child prims down with it. Distance is already gated by the
        // bridge, and shared unit geometry has no LOD to swap. The shared
        // InstancedMesh itself is still frustum-culled per group by three.js.
        mesh.visible = true;
        const rec = instanceOf.get(lid);
        if (rec?.group.mesh && dist <= SHADOW_DISTANCE) rec.group.mesh.castShadow = true;
        curRenderSet.add(lid);
        continue;
      }
      let vis = dist <= DRAW_DISTANCE;
      // A root's geometry bounds exclude its children. Keep roots with children
      // traversable and let the renderer frustum-cull each mesh independently;
      // hiding the root would also hide children that are still in view.
      if (vis && mesh.isMesh && mesh.children.length === 0) {
        mesh.updateWorldMatrix(true, false);
        vis = _cullFrustum.intersectsObject(mesh);
      }
      // Screen-size gate: a distant speck that covers <2px costs a full draw
      // (matrix, bounds, program state) for nothing. Estimate projected diameter
      // from the cached bounding sphere; hysteresis (show again only above 4px)
      // stops flicker on the boundary. Lights/text/particles/flex are markers,
      // not geometry -- they stay. Collision ignores .visible, so gating never
      // makes anything walk-through.
      if (vis && mesh.isMesh && mesh.children.length === 0 &&
          !mesh.userData._light && !mesh.userData._text && !mesh.userData._particle &&
          !mesh.userData._flexible && selectedLocalId !== lid) {
        const geo = mesh.geometry;
        let radius = (mesh.userData._lodRadiusGeo === geo) ? mesh.userData._lodRadius : 0;
        if (!(radius > 0)) {
          if (!geo.boundingSphere) { try { geo.computeBoundingSphere(); } catch {} }
          radius = geo.boundingSphere ? geo.boundingSphere.radius : 0;
          const sc = mesh.userData._scale;
          if (radius > 0 && Array.isArray(sc)) {
            radius *= Math.max(Math.abs(sc[0]) || 0, Math.abs(sc[1]) || 0, Math.abs(sc[2]) || 0, 0.001);
          }
          if (radius > 0) { mesh.userData._lodRadius = radius; mesh.userData._lodRadiusGeo = geo; }
        }
        if (radius > 0 && dist > 1) {
          const px = estimateScreenPx(radius, dist, window.innerHeight, camera.fov);
          const prev = mesh.userData._tinyVisible !== false;
          const now = tinyVisibility(prev, px, tinyPxScale / lodFactor);
          mesh.userData._tinyVisible = now;
          if (!now) { tinyCulled++; vis = false; }
        }
      }
      mesh.visible = vis;
      // Shadow-map rendering is a second full scene pass. Small/far prims add
      // most of its draw calls but barely affect the image.
      mesh.castShadow = vis && dist <= SHADOW_DISTANCE && !mesh.userData._flexible;
      if (!vis) continue;   // no LOD rebuilds for what isn't drawn
      if (!nearTex) pokeMeshTextureUpgrades(mesh);
      curRenderSet.add(lid);
      const deferredAsset = mesh.userData._deferredMeshAsset;
      if (deferredAsset && dist <= MESH_ASSET_LOAD_DISTANCE) {
        applyMeshAssetToMesh(mesh, deferredAsset.meshId, deferredAsset.scale,
                             deferredAsset.textureIds, mesh.position, false);
      }
      if (mesh.userData._isMeshAsset || mesh.userData._meshId) {
        if (mesh.userData._isMeshAsset) updateMeshAssetLod(mesh, dist);
        continue;
      }
      if (mesh.userData._volume) continue;   // swept geometry, not a stock shape
      const shape = mesh.userData._shape;
      const wantDetail = dist <= LOD_DISTANCE * lodFactor * lodSizeScale(mesh.userData._lodRadius) ? 'high' : 'low';
      if (mesh.userData._detail === wantDetail) continue;

      const scale = mesh.userData._scale || [1, 1, 1];
      if (mesh.userData._sculptId && mesh.userData._sculptType && mesh.userData._sculptType !== 5 && mesh.userData._sculptType !== 6) {
        applySculptToMesh(mesh, mesh.userData._sculptId, mesh.userData._sculptType, mesh.userData._sculptFlags, scale, wantDetail === 'low');
        mesh.userData._detail = wantDetail;
        continue;
      }

      if (shape !== 'cylinder' && shape !== 'sphere' && shape !== 'tree' && shape !== 'rock' && shape !== 'cone' && shape !== 'torus' && shape !== 'tube' && shape !== 'ring') continue;
      const geom = makePrimGeometry(shape, scale, wantDetail, mesh.userData._treeSpecies);
      disposeGeometry(mesh.geometry);
      mesh.geometry = geom;
      mesh.userData._detail = wantDetail;
      mesh.userData._scaleKey = `${shape}:${scale[0].toFixed(3)},${scale[1].toFixed(3)},${scale[2].toFixed(3)}:${wantDetail}`;
    } finally {
      syncStaticBatch(lid, mesh);
    }
  }
  // Entering/quitting the active render set, cumulative since login.
  lastTickIn = 0; lastTickOut = 0;
  for (const lid of curRenderSet) if (!prevRenderSet.has(lid)) { renderEntered++; lastTickIn++; }
  for (const lid of prevRenderSet) if (!curRenderSet.has(lid)) { renderExited++; lastTickOut++; }
  prevRenderSet.clear();
  for (const lid of curRenderSet) prevRenderSet.add(lid);
  renderManaged = managed;
  renderVisible = curRenderSet.size;
  tinyCulledLastTick = tinyCulled;
  staticBatcher.flush();
  cullKeys = null; cullCursor = 0; // pass complete; next call starts a new sweep
  cullTimer = 0; // a chunked pass must not chain straight into the next one
}

// --------------------------------------------------------------------
// Client-side scene diagnostic (temporary).
//
// A rendering fault -- "my avatar is gone", "there is a giant X here" --
// cannot be read off the bridge log, which only ever sees what was *sent*,
// and the browser console isn't reachable from a session working on the
// server. This ships a compact snapshot of what the browser actually built
// back over the same websocket, so it lands in /tmp/bridge.log right next to
// the object traffic that produced it.
// --------------------------------------------------------------------
// Everything worn by one avatar, straight from objectState, with what the
// viewer did with each piece: whether it is a mesh asset, whether that asset
// turned out to be rigged and got bound to this avatar's skeleton, and how
// big the thing actually came out. `size` is the geometry's own extent in
// metres (a mesh bakes its scale into the geometry, so a too-big attachment
// shows up here and nowhere else); for a skinned piece it is the extent of
// the bind-pose geometry, which is what the skeleton then drives.
const _diagBox = new THREE.Box3();
const _diagSize = new THREE.Vector3();
function geoSize(g) {
  if (!g || !g.attributes || !g.attributes.position || !g.attributes.position.count) return null;
  _diagBox.setFromBufferAttribute(g.attributes.position);
  return _diagBox.getSize(_diagSize).toArray().map(n => +n.toFixed(2));
}
function wornReport(avatarLocalId) {
  const out = [];
  for (const [lid, st] of objectState) {
    if (st.isAvatar || st.parentId !== avatarLocalId) continue;
    const m = objectMeshes.get(lid);
    const rig = m && m.userData._riggedMesh;
    out.push({
      lid,
      ap: st.attachPoint || 0,
      mesh: m ? (m.userData._meshId ? m.userData._meshId.slice(0, 8) : null) : null,
      // Did the asset carry a skin block, and did we bind it to this avatar?
      skin: m && m.userData._meshId ? !!(meshAssetCache.get(m.userData._meshId) || {}).skin : null,
      rigged: !!rig,
      hud: m ? !!m.userData._hud : null,
      scale: m && m.userData._scale ? m.userData._scale.map(n => +n.toFixed(2)) : null,
      size: m ? geoSize(rig ? rig.geometry : m.geometry) : null,
      ws: m ? meshWorldScale(m) : null,
      // How far down the tree it hung: scene means it never reached the body.
      par: m ? (!m.parent ? 'none' : m.parent === scene ? 'scene' : (m.parent.type || 'obj')) : 'no-mesh',
    });
  }
  return out;
}

const _diagVec = new THREE.Vector3();
const _diagQ = new THREE.Quaternion();
const _diagE = new THREE.Euler();
function meshWorldScale(m) {
  m.updateWorldMatrix(true, false);
  return m.getWorldScale(_diagVec).toArray().map(n => +n.toFixed(2));
}
// Live rig pose for an animesh target: local (what the sampler wrote) and
// world (what the hierarchy composed) orientation of the spine chain, plus
// the head's world position. Settles "rolled by sampling vs rolled by rig"
// without a screenshot: a sideways WORLD with sane LOCALS is a hierarchy
// (parent/bind) fault; sideways LOCALS is a sampling/conversion fault.
const RIG_DIAG_JOINTS = ['mPelvis', 'PELVIS', 'mTorso', 'mChest', 'mNeck', 'mHead'];
function rigRootRotDiag(rig) {
  try {
    const e = _diagE.setFromQuaternion(rig.root.quaternion, 'XYZ');
    return [e.x, e.y, e.z].map((v) => +(v * 180 / Math.PI).toFixed(1));
  } catch { return null; }
}
function rigPoseDiag(mesh) {
  try {
    const rig = mesh && mesh.userData._animRig;
    if (!rig || !rig.byName) return null;
    const out = {};
    for (const j of RIG_DIAG_JOINTS) {
      const b = rig.byName.get(j);
      if (!b) continue;
      b.updateWorldMatrix(true, false);
      const l = _diagE.setFromQuaternion(b.quaternion, 'XYZ');
      const wq = b.getWorldQuaternion(_diagQ);
      const w = _diagE.setFromQuaternion(wq, 'XYZ');
      out[j] = {
        l: [l.x, l.y, l.z].map((v) => +((v * 180) / Math.PI).toFixed(1)),
        w: [w.x, w.y, w.z].map((v) => +((v * 180) / Math.PI).toFixed(1)),
      };
    }
    const head = rig.byName.get('mHead');
    if (head) {
      head.updateWorldMatrix(true, false);
      head.getWorldPosition(_diagVec);
      out.headPos = _diagVec.toArray().map((n) => +n.toFixed(2));
    }
    return out;
  } catch {
    return null;
  }
}
// Where an attachment ends up relative to our avatar (box centre offset and
// size in metres), and how many of its materials have no texture / are fully
// transparent / are hidden -- the things that make a worn item "missing".
function attachGeomInfo(m) {
  if (!m) return {};
  try {
    const box = new THREE.Box3().setFromObject(m);
    if (box.isEmpty()) return { box: 'empty' };
    const c = box.getCenter(new THREE.Vector3()), sz = box.getSize(new THREE.Vector3());
    const base = selfAvatarMesh.position;
    let mats = 0, noMap = 0, clear = 0, hidden = 0;
    m.traverse((n) => {
      if (!n.isMesh) return;
      if (!n.visible) hidden++;
      for (const mt of (Array.isArray(n.material) ? n.material : [n.material])) {
        if (!mt) continue;
        mats++;
        if (!mt.map) noMap++;
        if (mt.visible === false || (mt.transparent && mt.opacity < 0.05)) clear++;
      }
    });
    const r = (v) => +v.toFixed(2);
    return { off: [r(c.x - base.x), r(c.y - base.y), r(c.z - base.z)], size: [r(sz.x), r(sz.y), r(sz.z)],
             mats, noMap, clear, hiddenNodes: hidden };
  } catch (e) { return { box: String(e) }; }
}
function sendSceneDiag() {
  if (!loggedIn) return;
  // The diagnostic must never BE the hitch (50ms rule): under load send
  // counters only -- no scene walks (meshWorldScale over 11k), no vertex
  // walks (bounding boxes over worn meshes), no pipeline stalls (readPixels
  // probe, full-frame thumbnail). Full detail resumes by itself once frames
  // are healthy, so a hot tab still reports that it is hot.
  // Scene-size gate: this fires every 3s from setInterval, OUTSIDE every frame
  // budget, so on an 11k-object region the "full detail" walk alone was a
  // multi-second main-thread block -- a self-inflicted red 4000ms frame on a
  // healthy tab. Huge scenes always report light.
  const hot = loadAvgMs > 120 || objectMeshes.size > 1500;
  const round1 = (v) => v.toArray().map(n => +n.toFixed(1));
  const avatars = [];
  for (const [lid, st] of objectState) {
    if (!st.isAvatar) continue;
    const m = objectMeshes.get(lid);
    // Mesh/visibility/readiness are map lookups only (no scene or vertex
    // walks), so they report even when hot: an invisible or bodiless avatar
    // must never hide behind the lightness gate. The geometry walks below
    // (children sizes, worn skinning state) stay gated.
    const base = {
      lid, name: `${st.firstName || ''} ${st.lastName || ''}`.trim() || null,
      mesh: !!m, vis: m ? m.visible : null, rdy: m ? !!m.userData.ready : null,
      kids: m ? m.children.length : 0,
      err: m ? (m.userData.bodyError || null) : null,
      inScene: m ? m.parent === scene : null,
      // Sit/facing triage: what the sim says (parent seat, raw rot) next to
      // what we render (yaw), and which clips are playing with data loaded.
      parentId: st.parentId || 0,
      rot: st.rot ? st.rot.map((n) => +(+n).toFixed(3)) : null,
      yawDeg: m ? Math.round(new THREE.Euler().setFromQuaternion(m.quaternion, 'YXZ').y * 180 / Math.PI) : null,
      anims: (() => {
        const t = findAnimTargetForLid(lid, st.fullId);
        if (!t) return [];
        return [...t.tracks].map(([id, tr]) => ({ id: id.slice(0, 8), clip: !!tr.clip,
          pri: tr.clip ? tr.clip.priority : null, joints: tr.clip ? Object.keys(tr.clip.joints).length : 0 }));
      })(),
    };
    avatars.push(hot ? base : Object.assign(base, {
      // Attachments hang off the avatar group; a giant one is the usual
      // culprit behind "there's a huge hair wrapped around everything".
      children: m ? m.children.map(c => ({
        t: c.type, ws: meshWorldScale(c), geo: c.geometry ? c.geometry.type : null,
        n: c.geometry && c.geometry.attributes.position ? c.geometry.attributes.position.count : 0,
        // Size in metres, not scale: a mesh asset bakes its scale into the
        // geometry, so a giant attachment shows up here and nowhere else.
        size: c.geometry ? (c.geometry.computeBoundingBox(), c.geometry.boundingBox
              ? c.geometry.boundingBox.getSize(new THREE.Vector3()).toArray().map(n => +n.toFixed(2)) : null) : null,
      })) : null,
      wscale: m ? meshWorldScale(m) : null,
      parent: m && m.parent ? (m.parent === scene ? 'scene' : `mesh#${m.parent.id}`) : null,
      pos: m ? round1(m.position) : null,
      isGroup: m ? !!m.isGroup : null,
      // `kids` above only counts *direct* children, and a worn object is
      // parented onto a bone pivot several levels down, so it can never show
      // up there. Enumerate what this avatar wears from objectState instead,
      // which is the only view that says whether an attachment arrived at
      // all, and separately whether the viewer managed to skin it.
      worn: wornReport(lid),
    }));
  }
  // Whatever is physically biggest -- the thing that would swallow the view.
  // Skipped when hot (full meshWorldScale walk over the scene).
  let biggest = null;
  if (!hot) {
  for (const [lid, m] of objectMeshes) {
    const ws = meshWorldScale(m);
    const mag = Math.max(ws[0], ws[1], ws[2]);
    if (!biggest || mag > biggest.mag) {
      const st = objectState.get(lid);
      biggest = { lid, mag: +mag.toFixed(1), wscale: ws, isAvatar: !!st?.isAvatar,
                  shape: st?.shape || null, pos: round1(m.position) };
    }
  }
  }
  send({ type: 'diag', text: JSON.stringify({
    build: APP_BUILD,
    voice: voiceClient ? voiceClient.getDiag() : null,
    self: { pos: round1(selfAvatarMesh.position), wscale: meshWorldScale(selfAvatarMesh),
            vis: selfAvatarMesh.visible, rdy: !!selfAvatarMesh.userData.ready,
            err: selfAvatarMesh.userData.bodyError || null,
            kids: selfAvatarMesh.children.length, inScene: selfAvatarMesh.parent === scene },
    cam: round1(camera.position), camDist: +camDistance.toFixed(1), mode: cameraMode,
    objs: objectMeshes.size, avatars, biggest,
    drift: haveServerPos ? +playerPos.distanceTo(serverPlayerPos).toFixed(2) : null,
    // Sunk-avatar debugging: sim height of the agent centre vs the ground the
    // viewer drew there. The viewer assumes the centre is AVATAR_HALF_HEIGHT
    // (0.8) above the ground; `above` far from that explains sunk/floating.
    feet: (() => {
      const g = terrainHeightAt(playerPos.x, -playerPos.z);
      // Height of the terrain mesh actually drawn under the player (raycast
      // straight down); if it differs from `ground`, the height lookup and the
      // drawn terrain disagree.
      let rendered = null;
      try {
        const rc = new THREE.Raycaster(new THREE.Vector3(playerPos.x, 2000, playerPos.z), new THREE.Vector3(0, -1, 0));
        const hit = rc.intersectObjects([...terrainMeshes.values()], false)[0];
        if (hit) rendered = +hit.point.y.toFixed(2);
      } catch {}
      const worn = [];
      if (selfLocalId) for (const [lid, st] of objectState) {
        if (st.isAvatar || st.parentId !== selfLocalId) continue;
        const m = objectMeshes.get(lid);
        let verts = 0, kids = 0;
        if (m) m.traverse((n) => { kids++; if (n.geometry?.attributes?.position) verts += n.geometry.attributes.position.count; });
        worn.push({ lid, ap: st.attachPoint || 0, name: st.name || null, shape: st.shape || null,
                    meshAsset: !!(m && m.userData._meshId), vis: m ? m.visible : null, nodes: kids, verts,
                    scale: m ? +m.scale.x.toFixed(2) : null, ...attachGeomInfo(m) });
      }
      return { simZ: +playerPos.y.toFixed(2), ground: +g.toFixed(2), rendered, above: +(playerPos.y - g).toFixed(2),
               patches: terrainPatches.size, region: regionSize, worn };
    })(),
    // System body parts and the Bakes-on-Mesh slots our attachments claim: a
    // worn BOM placeholder hides the matching system part (hideSystemPartsForBom).
    body: (() => {
      const ud = selfAvatarMesh.userData || {};
      const vis = (k) => (ud[k] ? ud[k].visible !== false : null);
      const bom = [];
      for (const [ph, slot] of BOM_PLACEHOLDERS) if (selfWearsPlaceholder(ph)) bom.push(slot);
      return { head: vis('headMat'), upper: vis('upperMat'), lower: vis('lowerMat'), bom };
    })(),
    // Baked textures the sim announced for us, and what the viewer got of them.
    baked: (() => {
      const t = avatarTexByFullId.get(selfAgentId) || avatarTexByFullId.get('self');
      if (!t) return null;
      const o = {};
      for (const k of ['head', 'upper', 'lower', 'eyes', 'skirt', 'hair']) o[k] = t[k] ? String(t[k]).slice(0, 8) : null;
      return o;
    })(),
    // Animesh debugging: per target, whether the rig exists, whether any
    // track actually has clip data, and whether the mesh carries a mesh id.
    // A target with tracks but no rig (or no mesh id) explains a frozen pet.
    animesh: [...animTargets.values()].filter(t => t.kind === 'animesh').slice(0, 40).map(t => {
      const mesh = t.lid != null ? objectMeshes.get(t.lid) : null;
      const tracks = t.tracks ? [...t.tracks.values()] : [];
      const parts = (t._parts || []).map(p => ({
        lid: p ? p.userData._localId : null,
        meshId: p && p.userData._meshId ? p.userData._meshId.slice(0, 8) : null,
        rig: !!(p && p.userData._animRig), pend: !!(p && p.userData._animRigPending),
        skinned: !!(p && p.userData._riggedMesh),
        inScene: !!(p && p.parent), defer: !!(p && p.userData._deferredMeshAsset),
        err: p ? (p.userData._animRigError || null) : null,
        // Root bind rotation actually applied (deg, three frame) and which
        // linkset mesh the rig is mounted on -- a cow lying on its side with
        // rootRot [0,0,0] means the root's asset never cached or has no skin.
        rootRot: p && p.userData._animRig ? rigRootRotDiag(p.userData._animRig) : null,
        mount: p && p.userData._animRigMount ? p.userData._animRigMount.userData._localId : null,
        mountMesh: p && p.userData._animRigMount && p.userData._animRigMount.userData._meshId
          ? p.userData._animRigMount.userData._meshId.slice(0, 8) : null }));
      return { lid: t.lid, tracks: tracks.length,
        withClip: tracks.filter(tr => tr && tr.clip).length,
        mesh: !!mesh, meshId: mesh && mesh.userData._meshId ? mesh.userData._meshId.slice(0, 8) : null,
        rig: !!(mesh && mesh.userData._animRig), rigPending: !!(mesh && mesh.userData._animRigPending),
        skinned: !!(mesh && mesh.userData._riggedMesh),
        vis: mesh ? !!mesh.visible : null,
        pose: mesh && mesh.userData._meshId ? rigPoseDiag(mesh) : null, parts };
    }),
    perf: { ...perfStats, pixelRatio: renderPixelRatio, draws: renderer.info.render.calls,
            triangles: renderer.info.render.triangles,
            loadAvg: +loadAvgMs.toFixed(1), loadPeak: +loadPeakMs.toFixed(0), shed: shedLevel },
    // Diagnosing "textures turn white mid-session" needs to see whether GPU
    // resources are climbing unbounded (textureCache has no eviction -- see
    // its own declaration) toward a driver-side memory limit. renderer.info
    // counts what's currently allocated; textureCache.size is every texture
    // ever fetched this page load, since none are ever released.
    gpu: { textures: renderer.info.memory.textures, geometries: renderer.info.memory.geometries,
           programs: renderer.info.programs ? renderer.info.programs.length : null,
           textureCacheSize: textureCache.size },
    tex: hot ? { cache: textureCache.size } : textureStateDiag(),
    probe: hot ? null : (wantPixelProbe = true, pixelProbe),
    // Every 4th tick only: a thumbnail is a few KB of base64 and the point
    // is to see one good frame, not to stream video into the log.
    // Never while hot: readPixels stalls the pipeline we are trying to drain.
    shot: hot ? null : nextFrameShot(),
  }) });
}

// Which of the several ways a surface can end up white is actually
// happening. Guessing between them has now cost two wrong fixes, and the
// states are only distinguishable from inside the running page:
//   loaded/failed/pending  -- did the fetch pipeline ever settle the texture
//   noImage                -- settled "ready" but Source.data is empty, the
//                             one state that samples as flat white
//   mapNoImage             -- materials actually on screen whose .map has no
//                             image behind it (white surface, textured shader)
//   noMap                  -- materials with no .map at all, rendering their
//                             bare color (0xffffff on a prim = also white,
//                             but for a completely different reason)
// A scene that looks white with mapNoImage=0 and noMap=0 is not a texture
// problem at all and rules the whole load pipeline out.
// Every layer above the framebuffer now measures clean -- correct images on
// the wire, all textures loaded with pixel data, all 2700+ drawn surfaces
// carrying one -- while the screen still reads white. So read the actual
// output: gl.readPixels on a centre block straight after render (same frame,
// so no preserveDrawingBuffer needed). Pure white here means the renderer
// really is producing white and the cause is lighting/tone-mapping/shader;
// a correct average here means the 3D output is fine and something above it
// (a DOM/CSS layer over the canvas) is what's actually white.
let pixelProbe = null, wantPixelProbe = false;
// Numbers have now cleared every layer in turn while the screen still looks
// wrong, so send back the frame itself: read the drawing buffer, shrink it
// to a thumbnail and ship it as a data URL the bridge log can carry. If the
// thumbnail looks correct while the screen looks white, the 3D output is
// fine and something above the canvas is the problem -- a distinction no
// amount of scene-graph inspection can make.
let frameShot = null, wantFrameShot = false, frameShotCanvas = null, frameShotTick = 0;
function nextFrameShot() {
  const out = (frameShotTick++ % 4 === 0) ? frameShot : null;
  if (out) frameShot = null;   // send each capture once
  wantFrameShot = true;        // ask the render loop for the next one
  return out;
}
function captureFrameShot() {
  if (!wantFrameShot) return;
  wantFrameShot = false;
  try {
    const gl = renderer.getContext();
    const bw = gl.drawingBufferWidth, bh = gl.drawingBufferHeight;
    const tw = 128, th = Math.max(1, Math.round(tw * bh / bw));
    if (!frameShotCanvas) {
      frameShotCanvas = document.createElement('canvas');
      frameShotCanvas.width = tw; frameShotCanvas.height = th;
    }
    const full = new Uint8Array(bw * bh * 4);
    gl.readPixels(0, 0, bw, bh, gl.RGBA, gl.UNSIGNED_BYTE, full);
    const ctx = frameShotCanvas.getContext('2d');
    const img = ctx.createImageData(tw, th);
    for (let y = 0; y < th; y++) {
      // readPixels is bottom-up; flip into normal top-down image order.
      const sy = Math.min(bh - 1, Math.round((th - 1 - y) * bh / th));
      for (let x = 0; x < tw; x++) {
        const sx = Math.min(bw - 1, Math.round(x * bw / tw));
        const s = (sy * bw + sx) * 4, d = (y * tw + x) * 4;
        img.data[d] = full[s]; img.data[d + 1] = full[s + 1];
        img.data[d + 2] = full[s + 2]; img.data[d + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    frameShot = frameShotCanvas.toDataURL('image/jpeg', 0.6);
  } catch (e) {
    frameShot = null;
  }
}
function runPixelProbe() {
  if (!wantPixelProbe) return;
  wantPixelProbe = false;
  try {
    const gl = renderer.getContext();
    const bw = gl.drawingBufferWidth, bh = gl.drawingBufferHeight;
    // A 6x4 map of the whole frame, not just the centre: the centre block
    // alone cannot distinguish "the scene is uniformly dark" from "the top
    // is blown out and the middle happens to face something dark". Each
    // cell is a small read so the total pixels moved stay trivial.
    const cols = 6, rows = 4, cw = 10, ch = 10;
    const grid = [];
    const buf = new Uint8Array(cw * ch * 4);
    let allR = 0, allG = 0, allB = 0, white = 0, cells = 0;
    for (let ry = 0; ry < rows; ry++) {
      const row = [];
      for (let cx = 0; cx < cols; cx++) {
        const px = Math.min(bw - cw, Math.max(0, Math.round((cx + 0.5) * bw / cols - cw / 2)));
        // readPixels origin is bottom-left; build the grid top-row-first so
        // it reads the way the screen looks.
        const py = Math.min(bh - ch, Math.max(0, Math.round((rows - 0.5 - ry) * bh / rows - ch / 2)));
        gl.readPixels(px, py, cw, ch, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        let r = 0, g = 0, b = 0;
        const n = cw * ch;
        for (let i = 0; i < n; i++) { r += buf[i * 4]; g += buf[i * 4 + 1]; b += buf[i * 4 + 2]; }
        r = Math.round(r / n); g = Math.round(g / n); b = Math.round(b / n);
        row.push([r, g, b]);
        allR += r; allG += g; allB += b; cells++;
        if (r > 245 && g > 245 && b > 245) white++;
      }
      grid.push(row);
    }
    pixelProbe = {
      avg: [Math.round(allR / cells), Math.round(allG / cells), Math.round(allB / cells)],
      whiteCells: white, cells,
      grid,
      size: [bw, bh],
      exposure: +renderer.toneMappingExposure.toFixed(2),
      toneMapping: renderer.toneMapping,
      clear: renderer.getClearColor(new THREE.Color()).getHexString(),
      bg: scene.background && scene.background.getHexString ? scene.background.getHexString() : null,
      fog: scene.fog ? scene.fog.color.getHexString() : null,
      // Both are toneMapped:false, so if either were wrongly visible it
      // would show as a bright patch scene exposure cannot touch --
      // worth confirming rather than assuming the visibility gate holds.
      sky: { sun: sunSprite.visible, moon: moonSprite.visible,
             sunDir: sunDirThree ? sunDirThree.toArray().map(n => +n.toFixed(2)) : null,
             domeVisible: skyDome.visible },
    };
  } catch (e) {
    pixelProbe = { err: String(e && e.message || e).slice(0, 80) };
  }
}

function textureStateDiag() {
  let loaded = 0, failed = 0, pending = 0, noImage = 0;
  for (const t of textureCache.values()) {
    if (t.userData.failed) failed++;
    else if (t.userData.ready) { loaded++; if (!t.image) noImage++; }
    else pending++;
  }
  // Walk the scene graph, not objectMeshes: an avatar is a Group whose real
  // geometry hangs off children (a top-level-only pass counts no avatar
  // material at all), and an instanced prim's visible pixels come from the
  // InstancedMesh's material while objectMeshes holds only its hidden proxy.
  // Both of those are exactly the surfaces reported as white, so the earlier
  // pass measured everything except the things in question.
  const cls = { mesh: 0, instanced: 0, skinned: 0 };
  let mapped = 0, mapNoImage = 0, noMap = 0, whiteNoMap = 0, hiddenLayer = 0;
  const sample = [];
  const camLayers = camera.layers;
  scene.traverse((o) => {
    if (!o.isMesh || !o.visible) return;
    // Layer-excluded objects (instanced proxies live here) are never drawn,
    // so their material state says nothing about what is on screen.
    if (!camLayers.test(o.layers)) { hiddenLayer++; return; }
    if (o.isInstancedMesh) cls.instanced++;
    else if (o.isSkinnedMesh) cls.skinned++;
    else cls.mesh++;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      if (!m.map) {
        noMap++;
        if (m.color && m.color.getHex() === 0xffffff) {
          whiteNoMap++;
          if (sample.length < 4) {
            sample.push({ why: 'noMap', kind: o.isInstancedMesh ? 'inst' : (o.isSkinnedMesh ? 'skin' : 'mesh'),
                          name: o.name || null, mat: m.type });
          }
        }
      } else if (!m.map.image) {
        mapNoImage++;
        if (sample.length < 4) {
          sample.push({ why: 'noImage', kind: o.isInstancedMesh ? 'inst' : (o.isSkinnedMesh ? 'skin' : 'mesh'),
                        texId: m.map.userData ? m.map.userData.texId || null : null });
        }
      } else {
        mapped++;
      }
    }
  });
  return { loaded, failed, pending, noImage, mapped, mapNoImage, noMap, whiteNoMap, hiddenLayer, cls, sample };
}

// --------------------------------------------------------------------
// Frame benchmark (F9): orbits the camera 360 degrees over ~10s from the
// current spot and reports averaged frame/stage/draw stats. Protocol for a
// before/after comparison: same region, same login spot, stand still, press
// F9, wait for the chat report, repeat on the other build.
// --------------------------------------------------------------------
let bench = null, benchBaseYaw = 0, benchMoved = false;
function toggleBenchmark(seconds = BENCH_DEFAULT_SECONDS) {
  if (bench && bench.running) {
    addChatLine('System', 'Benchmark cancelled.');
    bench = null;
    return;
  }
  bench = new BenchRecorder({ seconds });
  bench.start();
  benchBaseYaw = yawEuler;
  benchMoved = false;
  addChatLine('System', `Benchmark running: 360° orbit over ${seconds}s, stand still (F9 cancels).`);
  console.log(`[bench] started ${seconds}s orbit from yaw ${benchBaseYaw.toFixed(2)}`);
}
function finishBenchmark() {
  if (!bench) return;
  const summary = bench.finish();
  bench = null;
  summary.moved = benchMoved;
  summary.build = APP_BUILD;
  summary.pixelRatio = +renderPixelRatio.toFixed(2);
  const line = formatBenchSummary(summary) + (benchMoved ? ' (avatar moved during run)' : ' (stationary)');
  console.log(line);
  addChatLine('System', line);
  send({ type: 'diag', text: JSON.stringify({ bench: summary }) });
}

// Reused per-frame temporaries: animate() used to `new THREE.Vector3()` /
// `new THREE.Euler()` / `.clone()` several times per frame (forward, move,
// camOffset, lookTarget). Those die young every 16ms and keep the GC busy --
// minor GC pauses are exactly the "random >100ms hitch while loading"
// signature on dense regions. Reuse module-level temps instead.
const _animFwd = new THREE.Vector3();
const _animMove = new THREE.Vector3();
const _animCamOff = new THREE.Vector3();
const _animLook = new THREE.Vector3();
const _animEuler = new THREE.Euler(0, 0, 0, 'YXZ');
const _animEulerYaw = new THREE.Euler(0, 0, 0);

// ---- movement state to the simulator ------------------------------------
// Control flags reach the sim on a wall-clock timer, deliberately not from
// the frame loop: a stalled frame must not also stall the avatar. The sim
// holds the last flags it was given until told otherwise, so this is a
// heartbeat -- and a press or a release also sends immediately, so starting
// and stopping stay responsive even when frames run seconds long.
const MOVE_SEND_MS = 100;
// Presses shorter than this still reach the sim. When the main thread blocks,
// the queued keydown and keyup both run in the same gap, so a flag would go
// up and back down between two sends and the tap would do nothing at all.
// Holding it briefly turns a swallowed tap into one small step, and bounds
// the overshoot to this long rather than to the frame time.
const MIN_PRESS_MS = 150;
const keyLatchUntil = { w: 0, s: 0, space: 0, shift: 0, pgdn: 0 };
// Double-tap W: a second press within DOUBLE_TAP_RUN_MS of the previous one
// runs for as long as that second press stays held.
const DOUBLE_TAP_RUN_MS = 450;   // down-to-down; a natural double-tap is 200-400 ms
let lastWDownAt = 0, tapRun = false;
let xrGear = null;               // VR speed gear: -1 slow, 0 normal, 1 fast; null outside VR
function keyHeld(name) {
  return keyState[name] || performance.now() < (keyLatchUntil[name] || 0);
}
// Returns true only on a real press/release transition. Auto-repeat fires
// keydown continuously while a key is held, and must not re-latch, re-send,
// or re-trigger a jump.
function setMoveKey(name, down) {
  if (keyState[name] === down) return false;
  keyState[name] = down;
  if (down && name in keyLatchUntil) keyLatchUntil[name] = performance.now() + MIN_PRESS_MS;
  if (name === 'w') {
    if (down) {
      const now = performance.now();
      const gap = now - lastWDownAt;
      tapRun = gap < DOUBLE_TAP_RUN_MS;
      lastWDownAt = now;
      dbg(`[run] W down: gap since previous press ${Math.round(gap)}ms (window ${DOUBLE_TAP_RUN_MS}ms) -> tapRun=${tapRun}, flying=${flying}`);
    } else {
      if (tapRun) dbg('[run] W up: tapRun cleared');
      tapRun = false;
    }
  }
  sendMoveState();
  return true;
}
function currentMoveKeys() {
  // Both buttons held together always means forward, matching SL's own
  // convention, so it overrides a lone right-button backward.
  const mouseForward = mouseState.left && mouseState.right;
  const mouseBackward = mouseState.right && !mouseState.left;
  const fwd = keyHeld('w') || mouseForward;
  const back = keyHeld('s') || mouseBackward;
  // Shift already means descend while flying, so it only means run on ground.
  const shiftRun = keyHeld('shift') && !flying;
  // In VR the speed gear decides, not Shift or a double-tap.
  const running = (fwd || back) &&
    (xrGear === null ? shiftRun || tapRun : xrGear > 0);
  let keys = 0;
  if (fwd) keys |= xrGear < 0 ? CTRL_NUDGE_AT_POS : CTRL_AT_POS;
  if (back) keys |= xrGear < 0 ? CTRL_NUDGE_AT_NEG : CTRL_AT_NEG;
  if (running) keys |= CTRL_FAST_AT;
  if (xrGear < 0 && (fwd || back)) keys |= CTRL_FAST_LEFT;
  // AGENT_CONTROL_UP_POS serves double duty in the real protocol: ascend
  // while flying, jump/pre-jump while grounded -- so it is sent for Space
  // regardless of flying, not just while airborne.
  if (keyHeld('space')) keys |= CTRL_UP_POS;
  if (flying) {
    keys |= CTRL_FLY;
    if (keyHeld('shift') || keyHeld('pgdn')) keys |= CTRL_UP_NEG;
  }
  return keys;
}
function sendMoveState() {
  if (!loggedIn) return;
  const keys = currentMoveKeys();
  // VR fast gear in flight also asks the sim to "always run": the fast flag alone only flies 1.7x.
  send({ type: 'move', keys, yaw: yawEuler, run: xrGear > 0 && flying && !!(keys & CTRL_FAST_AT),
         cameraPos: [camera.position.x, -camera.position.z, camera.position.y] });
}
setInterval(sendMoveState, MOVE_SEND_MS);

// On-screen controls for touch devices (input/touch_controls.js). They call the
// same setMoveKey/setFlying the keyboard does; shown only on a coarse-pointer
// device (or ?touchui=1) and only while logged in.
const touchControls = wantsTouchUI(window) ? createTouchControls({
  document,
  setMoveKey,
  setFlying,
  isFlying: () => flying,
  jump: () => { jumpRequested = true; },
  look: (dx, dy) => {
    yawEuler -= dx * LOOK_RATE;
    pitchEuler = clampPitch(pitchEuler - dy * LOOK_RATE);
    pickDirty = true;
  },
}) : null;

function animate(rafStamp, xrFrame) {
  // Same clock as performance.now(), but even from frame to frame.
  const animStamp = typeof rafStamp === 'number' ? rafStamp : performance.now();
  clock.tick(animStamp);
  if (_clickableSilhouetteMesh && _currentSilhouettedMesh && _clickableSilhouetteMesh.geometry !== _currentSilhouettedMesh.geometry) {
    _clickableSilhouetteMesh.geometry = _currentSilhouettedMesh.geometry;
  }
  const frameStamp = performance.now();
  let frameGap = 16;
  if (lastFrameStamp) {
    frameGap = frameStamp - lastFrameStamp;
    loadAvgMs += (frameGap - loadAvgMs) * 0.05;
    if (frameGap > loadPeakMs) loadPeakMs = frameGap;
    // framePhaseMs still holds the phases measured during the frame this gap
    // covers, so whatever is left is time nothing accounted for. If `other`
    // dominates a red frame the cost is in something still uninstrumented --
    // garbage collection being the prime suspect -- and not in any phase.
    const other = frameGap - framePhaseMs;
    if (other > perfPeakOther) perfPeakOther = other;
    // Feed the GPU-bound fallback (tab-hidden gaps clamped out: a 5s gap is
    // throttling, not graphics).
    try {
      const sample = Math.max(0, Math.min(1000, other));
      gpuBoundEmaMs += (sample - gpuBoundEmaMs) * 0.05;
    } catch {}
  }
  framePhaseMs = 0;
  lastFrameStamp = frameStamp;
  // Cap at 0.1s (10 fps), not 0.05: below 20 fps the old cap made every
  // frame advance less time than really passed, so local walking ran slower
  // than the sim's (70% speed at 14 fps), fell behind and got yanked forward
  // by the drift snap, then back -- the "keeps pushing me back" walk. 0.1
  // still guards against a long hitch teleporting through walls.
  // 0.25 not 0.1: at 4-8 fps a 0.1 cap made local movement run in slow motion
  // (a third of the speed the sim moves us), so the prediction fell behind and
  // the sim kept snapping us back.
  const dt = Math.min(clock.getDelta(), 0.25);
  // Sea state: the shader animates its normals off this clock.
  waterTime += dt;
  waterUniforms.uTime.value = waterTime;
  // Benchmark drive: fixed 360-degree yaw orbit from a stored base so every
  // run covers the same culling/picking/shadow directions. Translation stays
  // user-controlled (a run where you walk is still valid -- it just measures
  // a different workload, noted in the report).
  if (bench && bench.running) {
    yawEuler = benchBaseYaw + bench.orbitAngle();
    pickDirty = true;
  }
  updateRenderScale(dt, frameGap);
  updateShedLevel(dt);
  autoReduceLoad(dt);
  if (xrMode?.active) {
    if (!XR_FULL) {
      shedLevel = Math.max(shedLevel, 1);
      sun.castShadow = false;
    }
    xrMode.update(xrFrame);        // controllers: movement keys, heading, buttons
  }
  let perfStarted = performance.now();
  drainMsgQueue();
  recordPerf('message', perfStarted);
  perfStarted = performance.now();
  drainDeferredWork();
  recordPerf('deferred', perfStarted);

  if (loggedIn) {
    // Flexible prims wind animation -- purely decorative, first to go.
    // Membership-tracked (flexSet): O(flexibles), not O(objects) per frame.
    if (shedLevel < 2 && flexSet.size) {
    const elapsedTime = clock.getElapsedTime();
    for (const lid of flexSet) {
      const mesh = objectMeshes.get(lid);
      if (!mesh || !mesh.userData._flexible || !mesh.visible) continue;
      const flex = mesh.userData._flexible;
      // Sway is an offset around the orientation the sim gave the prim, not
      // an increment: `rotation.z += sway * dt` accumulated, and with uneven
      // frame steps (3 fps) the sum never cancelled -- plants slowly tilted,
      // twisted and wandered, then snapped back on the next sim update.
      // Bend from the base, top moving sideways along the wind -- a flexible
      // prim is anchored at its bottom. Swinging it about its own centre made
      // grass bob up and down instead.
      const ud = mesh.userData;
      if (!ud._flexBase) { ud._flexBase = mesh.quaternion.clone(); ud._flexBasePos = mesh.position.clone(); }
      const half = ((ud._scale && ud._scale[2]) || 1) / 2;          // SL height -> three local +Y
      _flexUp.set(0, half, 0).applyQuaternion(ud._flexBase);       // centre minus this = base
      _flexPivot.copy(ud._flexBasePos).sub(_flexUp);
      // The wind axis is horizontal in world space; express it in the frame
      // the mesh's own quaternion lives in (its parent's, for linked prims).
      _flexAxis.copy(_flexWindAxis);
      if (mesh.parent && mesh.parent !== scene) {
        mesh.parent.getWorldQuaternion(_flexParentQ);
        _flexAxis.applyQuaternion(_flexParentQ.invert());
      }
      const phase = (lid % 97) * 0.37;   // neighbours must not sway in lockstep
      const angle = Math.sin(elapsedTime * (1.8 + (flex.wind || 0.4)) + phase) * 0.05 * Math.min(flex.tension || 1.0, 2);
      _flexSwayQ.setFromAxisAngle(_flexAxis, angle);
      mesh.quaternion.copy(_flexSwayQ).multiply(ud._flexBase);
      _flexUp.set(0, half, 0).applyQuaternion(mesh.quaternion);
      mesh.position.copy(_flexPivot).add(_flexUp);
    }
    }
    // llTargetOmega spins: integrate each spinning object's sim angular
    // velocity (object-local frame) into its render quaternion, like
    // LLViewerObject::applyAngularVelocity. Membership-tracked (spinSet), so
    // the common no-spinners case costs one size check per frame. Deliberately
    // NOT shed-gated like flex below: cost scales with spinner count (usually
    // a handful of quaternion multiplies), not scene size, so pausing it
    // under load would freeze visible motion for no meaningful saving.
    if (spinSet.size) {
      perfStarted = performance.now();
      for (const lid of spinSet) {
        const mesh = objectMeshes.get(lid);
        const st = objectState.get(lid);
        if (!mesh || !st || st.isAvatar || !isSpinning(st.omega)) { spinSet.delete(lid); continue; }
        // omega arrives in the sim's frame (X east, Y north, Z up); the mesh's
        // local frame is the viewer's Y-up one (see simToThree / the box
        // builder's (x, z, -y)). Applying it raw spun a turntable about a
        // horizontal axis, tumbling the object instead of turning it.
        const w = st.omega;
        if (!spinStep(mesh.quaternion, [w[0], w[2], -w[1]], dt)) continue;
        // Keep collision, picking roots and instance matrices in step with
        // the spun orientation. updateSpatialHash refreshes world matrices
        // and the collision AABB; instanced proxies only dirty their slot.
        if (mesh.userData._instanceKey) dirtyInstanceIds.add(lid);
        updateSpatialHash(lid);
      }
      recordPerf('spin', perfStarted);
    }
    // llSetTextureAnim UV scroll/rotate/scale. Same cost argument as spin:
    // a few uniform writes per animated face, ungated.
    if (texAnimSet.size) {
      perfStarted = performance.now();
      stepTextureAnims(clock.getElapsedTime());
      recordPerf('texanim', perfStarted);
    }
    // Animesh skeletal sampling (horses, birds, animated builds). Rigs build
    // on demand; sampling costs joints, not scene size, so this is ungated
    // like spin (culled objects skip themselves inside).
    if (animTargets.size) {
      perfStarted = performance.now();
      stepAnimeshTargets(animStamp);
      recordPerf('anim', perfStarted);
    }
    if (animRigMeshes.size) syncIdleAnimRigs();

    if (keyState.a !== keyState.d) {
      const ramp = turnHeldT < NUDGE_TIME ? YAW_NUDGE_RATE + turnHeldT * (1 - YAW_NUDGE_RATE) / NUDGE_TIME : 1;
      turnHeldT += dt;
      yawEuler += (keyState.a ? 1 : -1) * TURN_RATE * ramp * dt;
    } else {
      turnHeldT = 0;
    }
    if (camPad.yaw) yawEuler += camPad.yaw * CAM_PAD_RATE * dt;
    if (camPad.pitch) {
      pitchEuler = clampPitch(pitchEuler + camPad.pitch * CAM_PAD_RATE * dt);
    }
    // Keep yaw wrapped to (-PI, PI]. It's sent to the bridge as the z
    // component of a compressed quaternion (see bridge.py send_agent_update),
    // which reconstructs w = sqrt(1-x^2-y^2-z^2) — always non-negative. If
    // yaw (accumulated from mouse-look + turning, unbounded otherwise) ever
    // drifts past +-PI, cos(yaw/2) goes negative and the sim reconstructs
    // the wrong rotation, silently desyncing server-side movement direction
    // from what's shown locally.
    yawEuler = ((yawEuler + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

    const forward = flying
      ? _animFwd.set(0, 0, -1).applyEuler(_animEuler.set(pitchEuler, yawEuler, 0, 'YXZ'))
      : _animFwd.set(0, 0, -1).applyEuler(_animEulerYaw.set(0, yawEuler, 0));
    const move = _animMove.set(0, 0, 0);
    // both mouse buttons held together always means forward (matches SL's
    // own both-buttons-down convention), so it overrides a lone right-button
    // backward rather than the two canceling out.
    const mouseForward = mouseState.left && mouseState.right;
    const mouseBackward = mouseState.right && !mouseState.left;
    // keyHeld, not keyState: the minimum-press latch has to apply to local
    // prediction too, or a tap swallowed by a long frame moves the avatar
    // server-side while the local copy stands still and then gets snapped.
    if (keyHeld('w') || mouseForward) move.add(forward);
    if (keyHeld('s') || mouseBackward) move.sub(forward);
    isMoving = move.lengthSq() > 0;
    if (bench && bench.running && isMoving) benchMoved = true;
    if (isMoving || keyState.a || keyState.d || camPad.yaw || camPad.pitch) pickDirty = true;
    if (isMoving) {
      if (!moveHoldStart) moveHoldStart = performance.now();
    } else {
      moveHoldStart = 0;
      groundSpeedCur = 0;
      lastRunLogged = false;
    }
    // Shift or a double-tap runs; holding a direction walks, as on the desktop
    // viewer. Shift already means "descend" while flying, so it only means "run"
    // with both feet on the ground.
    const shiftRun = keyHeld('shift') && !flying;
    const running = isMoving && (xrGear === null ? shiftRun || tapRun : xrGear > 0);
    if (isMoving) {
      // Flying: predict at the speed the sim is actually flying us (measured,
      // see flySpeed). The run multiplier is a ground concept -- the sim's fly
      // speed already accounts for AGENT_CONTROL_FAST_AT, which the key sender
      // includes while flying too.
      const target = (flying ? flySpeed.horizontal : (running ? runSpeed : MOVE_SPEED)) * (xrGear < 0 ? 0.5 : 1);
      // Ease the ground speed up instead of stepping it: the sim accelerates
      // its avatar, and a walk->run jump here showed as a lurch plus a pull-back.
      if (flying || groundSpeedCur <= 0) groundSpeedCur = flying ? target : Math.min(target, MOVE_SPEED);
      else groundSpeedCur = Math.min(target, groundSpeedCur + RUN_ACCEL * dt);
      const speed = flying ? target : groundSpeedCur;
      if (running !== lastRunLogged) {
        lastRunLogged = running;
        dbg(`[run] ${running ? 'RUN' : 'walk'}: tapRun=${tapRun} shift=${keyHeld('shift')} hold=${moveHoldStart ? Math.round(performance.now() - moveHoldStart) : 0}ms sentFAST=${!!(currentMoveKeys() & CTRL_FAST_AT)} flying=${flying}`);
      }
      move.normalize();
      const hlen = Math.hypot(move.x, move.z);
      if (hlen > 1e-6) { moveDirX = move.x / hlen; moveDirZ = move.z / hlen; moveSpeedNow = speed * hlen; lastMoveT = performance.now(); }
      else moveSpeedNow = 0;
      move.multiplyScalar(speed * dt);
      selfRunning = running && !flying;
      walkPhase += dt * (flying ? 4 : (running ? 15 : 8));
      if (flying) flyHeldH = true;
    }

    // Collision must never be able to take the frame loop down with it.
    // requestAnimationFrame is the first line of animate(), so a throw here
    // reschedules and throws again forever: the scene stops rendering and the
    // avatar stops moving, while timer-driven work (the diag heartbeat) carries
    // on and makes it look like the client is still alive. Report the fault
    // once, then keep playing without collision.
    // playerPos is the avatar's centre (feet + AVATAR_HALF_HEIGHT; see groundY
    // below), but collision.js measures every probe from the feet: floor ray from
    // feet + STEP_UP, wall ray at waist height, the 1.8 m height slab. Passing the
    // centre ran all of them 0.8 m high -- any upward face up to 1.3 m above the
    // feet became floor, so walking past a counter or sign lifted the avatar 0.8 m
    // and each server tick pulled it back (a vertical sawtooth), and the wall ray
    // at 1.7 m let low walls and railings through.
    let coll = null;
    if (!collisionDisabled) {
      try {
        perfStarted = performance.now();
        _collFeet.set(playerPos.x, playerPos.y - AVATAR_HALF_HEIGHT, playerPos.z);
        coll = checkCollision(_collFeet, move, {
          // Probe static contact at 5Hz; movement/gravity always gets a fresh
          // floor. A ceiling ray only matters while ascending.
          probeFloor: isMoving || verticalVel !== 0 || jumpRequested || frameCount % 12 === 0,
          checkCeiling: verticalVel > 0 || jumpRequested,
        });
        recordPerf('collision', perfStarted);
      } catch (err) {
        collisionDisabled = true;
        console.error('[craftstorm] collision disabled after error:', err);
        send({ type: 'diag', text: JSON.stringify({
          collisionError: String((err && err.message) || err),
          stack: String((err && err.stack) || '').slice(0, 600),
        }) });
      }
    }
    if (!coll) {
      // Walk unobstructed rather than not at all -- being frozen in place is a
      // worse failure than passing through a wall.
      UNCOLLIDED.move = move;
      coll = UNCOLLIDED;
    }
    playerPos.add(coll.move);
    // The sim is holding us against something we walk through: stop here
    // rather than walk on and be pulled back (assets/server_stall.js).
    if (haveServerPos && !selfSitting &&
        stepServerStall(serverStall, serverPlayerPos, playerPos, isMoving, performance.now(), serverPosSeq)) {
      send({ type: 'diag', text: JSON.stringify({ serverStall: serverPlayerPos.toArray().map(n => +n.toFixed(1)) }) });
    }
    if (_inputLagT0 && coll.move.lengthSq() > 0) {
      const total = performance.now() - _inputLagT0;
      if (total > 150) send({ type: 'diag', text: JSON.stringify({ inputLag: { totalMs: Math.round(total), queueMs: Math.round(_inputQueueMs), frameDt: +dt.toFixed(3), shed: shedLevel, blockedRecently: performance.now() - lastCollisionBlockT < 2000 } }) });
      _inputLagT0 = 0;
    }
    // Blocked-push detection for the server snap below: when the wall slide
    // eats most of the requested move we are pushing into a wall, and the
    // sim's differently-slid copy must not yank us back through the approach.
    // Glancing contact keeps most of its magnitude (slide preserves the
    // tangential part), so only a real head-on block trips this.
    {
      const want = Math.hypot(move.x, move.z);
      const got = Math.hypot(coll.move.x, coll.move.z);
      if (want > 1e-4 && got < want * 0.35) {
        lastCollisionBlockT = performance.now();
        lastBlockLid = coll.blockerLid ?? null;
        askPhysicsShape(lastBlockLid);
        lastBlockDirX = move.x / want; lastBlockDirZ = move.z / want;
      }
    }
    let groundY = terrainHeightAt(playerPos.x, -playerPos.z) + AVATAR_HALF_HEIGHT;
    if (coll.floorY !== null && coll.floorY + AVATAR_HALF_HEIGHT > groundY) {
      groundY = coll.floorY + AVATAR_HALF_HEIGHT;
    }
    // If the sim is holding us above every floor we know about, believe it --
    // but only while we're still roughly where it thinks we are, so stepping
    // off a ledge falls instead of hovering on a stale height.
    // When idle, we trust the server unconditionally so we don't bounce off 
    // high unloaded platforms. When walking, we cap the lift so we can fall off cliffs.
    const maxLift = isMoving ? SERVER_FLOOR_MAX_LIFT : 10000;
    // While moving, the sim's copy trails us by speed x latency (several metres
    // at a run), so a fixed 2 m window switched this rule off exactly when it
    // was needed: on a floor the viewer does not model (a high platform over low
    // terrain) we fell toward the terrain, the sim pulled us back, and the walk
    // stuttered. Widen the window by the distance we can have travelled meanwhile.
    // Moving: the same along-track lag window maybeSnapToServer allows.
    // Standing: always -- after a run the sim's copy can sit metres behind
    // (the glide below closes that), and refusing its height meanwhile let
    // gravity pull us toward terrain far below, only for the sim to lift us
    // back: the upward stutter.
    const floorDrift = isMoving ? SERVER_FLOOR_MAX_DRIFT + Math.max(moveSpeedNow, 4) * 2.4 : Infinity;
    if (haveServerPos && !flying && serverPlayerPos.y > groundY &&
        serverPlayerPos.y - groundY < maxLift &&
        Math.hypot(playerPos.x - serverPlayerPos.x, playerPos.z - serverPlayerPos.z) < floorDrift) {
      groundY = serverPlayerPos.y;
    }

    // Standing still: the along-track lag tolerance in maybeSnapToServer can
    // leave us metres ahead of the sim when we stop, and a standing avatar gets
    // no more position updates to correct it -- we stayed 6 m off for good (and
    // started the next walk from the wrong spot). Glide to the sim's position.
    if (haveServerPos && !isMoving && !flying && !selfSitting && performance.now() - lastMoveT > 1500) {
      const ex = serverPlayerPos.x - playerPos.x, ez = serverPlayerPos.z - playerPos.z;
      if (ex * ex + ez * ez > 0.09) {
        if (ex * ex + ez * ez > 0.25 && performance.now() - pushbackLogT > 1500) {
          pushbackLogT = performance.now();
          send({ type: 'diag', text: JSON.stringify({ pushback: {
            kind: 'glide-after-stop', back: +Math.hypot(ex, ez).toFixed(2),
            at: [+playerPos.x.toFixed(1), +(-playerPos.z).toFixed(1), +playerPos.y.toFixed(1)],
            sim: [+serverPlayerPos.x.toFixed(1), +(-serverPlayerPos.z).toFixed(1)] } }) });
        }
        const k = Math.min(1, dt * 5);
        playerPos.x += ex * k;
        playerPos.z += ez * k;
      }
    }
    if (flying && keyHeld('pgdn')) {
      if (playerPos.y <= groundY + NEAR_FLOOR_EPS) {
        setFlying(false);
      } else {
        playerPos.y -= flySpeed.vertical * dt;
        flyHeldV = true;
      }
    }
    // Seated: the sim owns our position entirely (we're parented to the seat
    // prim server-side). Freeze prediction here or gravity, floor clamps and
    // drift snaps fight the seat every frame -- the camera anchor follows the
    // resolved server position instead. Real viewers lock movement the same
    // way; Escape (stand) clears selfSitting on the next self update.
    if (selfSitting && haveServerPos) {
      playerPos.copy(serverPlayerPos);
      verticalVel = 0;
    } else if (flying) {
      verticalVel = 0;
      if (keyHeld('space')) { playerPos.y += flySpeed.vertical * dt; flyHeldV = true; }
      if (keyHeld('shift')) { playerPos.y -= flySpeed.vertical * dt; flyHeldV = true; }
      if (flyHeldV) { flyVertSpeedNow = flySpeed.vertical; lastFlyVertT = performance.now(); }
    } else {
      if (coll.hitCeiling && verticalVel > 0) {
        verticalVel = 0;
      }
      if (jumpRequested && playerPos.y <= groundY + NEAR_FLOOR_EPS) {
        verticalVel = JUMP_SPEED;
      }
      jumpRequested = false;
      
      const idleGrounded = !isMoving && !flying && !selfSitting && verticalVel === 0 && Math.abs(groundY - playerPos.y) < 1.0;
      if (idleGrounded) {
        // Completely freeze vertical physics to absorb server Y-jitter.
        // No gravity, no snapping, zero bobbing.
      } else {
        verticalVel -= GRAVITY * dt;
        playerPos.y += verticalVel * dt;
        if (playerPos.y <= groundY) {
          playerPos.y = groundY;
          verticalVel = 0;
        }
      }
    }

    // Display damping: absorb 10Hz server-Y steps and cm floor hunting so
    // the standing avatar doesn't bob. Grounded tracks fast (~80ms lag);
    // airborne/flying copies raw so jumps never trail. Teleports snap.
    if (!selfDisplayInit || playerPos.distanceToSquared(selfDisplayPos) > 25) {
      selfDisplayPos.copy(playerPos);
      selfDisplayInit = true;
    } else if (flying) {
      selfDisplayPos.copy(playerPos);
    } else {
      // Horizontal follows input exactly (any smoothing there reads as input
      // lag); only height is damped, which is where the server jitter lives.
      selfDisplayPos.x = playerPos.x; selfDisplayPos.z = playerPos.z;
      const rate = Math.abs(verticalVel) > AIRBORNE_SPEED ? AIRBORNE_DAMP_RATE : HEIGHT_DAMP_RATE;
      selfDisplayPos.y += (playerPos.y - selfDisplayPos.y) * (1 - Math.exp(-dt * rate));
    }
    // While seated the sim owns our facing (sit rotation); rendering the
    // stale walk yaw instead is the 90°-off sit. Standing/flying keep yaw.
    if (selfSitting && haveSelfSitQuat) selfAvatarMesh.quaternion.copy(selfSitQuat);
    else selfAvatarMesh.rotation.y = yawEuler;
    // The mesh and tag follow the smoothed position so 10Hz server steps
    // never read as bobbing.
    selfAvatarMesh.position.copy(selfDisplayPos);
    if (flying || moveSpeedNow > 0) {
      // Log only on change: the per-frame stream drowned the signal.
      const ud = selfAvatarMesh.userData;
      let worn = 0, wornVis = 0;
      for (const [lid, st] of objectState) {
        if (st.parentId !== selfLocalId || st.isAvatar) continue;
        worn++;
        const m = objectMeshes.get(lid);
        if (m && m.visible && m.parent) wornVis++;
      }
      let avs = 0;
      scene.traverse(o => { if (o.userData?.isRealAvatar && o.visible) avs++; });
      // Hair vs skinned-head gap (world Y): the video shows hair hovering over a bald head.
      let hairDy = '-';
      if (ud.hairMesh && ud.headMat && performance.now() - (ud._hairDyAt || 0) > 100) {
        ud._hairDyAt = performance.now();
        if (!ud._headSkin) selfAvatarMesh.traverse(o => { if (o.isSkinnedMesh && o.material === ud.headMat) ud._headSkin = o; });
        if (ud._headSkin) {
          selfAvatarMesh.updateMatrixWorld(true);
          const box = new THREE.Box3().setFromObject(ud._headSkin, true);
          const hb = new THREE.Box3().setFromObject(ud.hairMesh, true);
          ud._hairDy = Math.round((hb.max.y - box.max.y) * 20) / 20;
        }
      }
      if (ud._hairDy !== undefined) hairDy = ud._hairDy;
      const sig = [flying ? 'fly' : 'move', 'hairDy', hairDy, 'hair', ud.hairMesh?.visible, 'head', ud.headMat?.visible, 'upper', ud.upperMat?.visible,
        'lower', ud.lowerMat?.visible, 'worn', wornVis + '/' + worn, 'avatars', avs].join(' ');
      if (sig !== window._drawSig) {
        window._drawSig = sig;
        console.log('[draw]', Math.round(performance.now()), sig);
      }
    }
    if (HEIGHT_REC && HEIGHT_REC.recording) {
      HEIGHT_REC.sample([performance.now(), selfDisplayPos.y, playerPos.y, haveServerPos ? serverPlayerPos.y : null,
        coll.floorY ?? null, groundY, coll.floorLid ?? null, isMoving ? 1 : 0, playerPos.x, playerPos.z]);
    }
    selfNameSprite.position.set(selfDisplayPos.x, nameTagY(selfAvatarMesh, selfDisplayPos.y), selfDisplayPos.z);
    updateLabelScale(selfNameSprite, selfNameSprite.position.distanceTo(camera.position));
    if (selfAvatarMesh.userData.ready) {
      const mode = flying ? 'fly' : (isMoving ? (selfRunning ? 'run' : 'walk') : 'idle');
      poseAvatar(selfAvatarMesh.userData.bones, walkPhase, mode);
      // Real sim animations overlay the procedural guess (dances, sits,
      // custom walks); without clip data this is a no-op.
      if (animTargets.size) {
        perfStarted = performance.now();
        applyAvatarAnims(selfAvatarMesh, selfLocalId, animStamp);
        recordPerf('anim', perfStarted);
      }
    }

    // Camera goes first so the frustum test right after it, used below to
    // skip posing off-screen avatars, reflects *this* frame's camera pose
    // rather than lagging a frame behind.
    // playerPos is the agent's CENTRE (~0.8 m above the feet, see
    // AVATAR_HALF_HEIGHT), not its feet: adding the full EYE_HEIGHT aimed the
    // boom ~0.7 m above the head, so on the ground the avatar was always seen
    // from above with the head at the bottom of the screen. Aim at head height.
    const lookTarget = _animLook.copy(playerPos);
    lookTarget.y += CAMERA_FOCUS_ABOVE_CENTER;
    // Anchor smoothing: playerPos carries sub-cm jitter (server-lift flicker
    // at probe boundaries, gravity sawtooth) that the eye reads as the whole
    // world vibrating -- table, chair and floor edges crawl. Flying looks
    // stable only because Y goes smooth there. Damp the anchor the boom is
    // hung from: deliberate moves track with ~100ms lag, 5-10Hz jitter never
    // reaches the eye. Teleports (>5m jump) snap, never glide. Gameplay
    // (playerPos itself) untouched.
    logPushback(performance.now());
    pushbackFrameT = performance.now();
    if (!smoothLookInit || lookTarget.distanceToSquared(smoothLook) > 25) {
      smoothLook.copy(lookTarget);
      smoothLookInit = true;
    } else {
      // X/Z track the avatar with no lag so the camera never trails a move
      // or stop; Y keeps its damping against sub-cm jitter.
      smoothLook.x = lookTarget.x; smoothLook.z = lookTarget.z;
      // Hung from the avatar's displayed height: two separate filters let the avatar
      // jump against the camera by up to 71 mm in one frame (measured with craftJitter).
      smoothLook.y = selfDisplayPos.y + (lookTarget.y - playerPos.y);
    }
    if (xrMode?.active) {
      // The headset is the camera: stand it on the avatar's feet and don't draw our own body around it.
      _xrFeet.copy(selfDisplayPos).y -= AVATAR_HALF_HEIGHT;
      xrMode.placeCamera(_xrFeet);
      updateXrTextureStill(_xrFeet);
      selfAvatarMesh.visible = false;
      selfNameSprite.visible = false;
    } else {
      if (cameraMode === 'front') {
        // Camera in front of the avatar looking back at their face -- fixed to
        // avatar yaw only (no mouse pitch), matching Front.xml's non-orbiting preset.
        const faceOffset = _animCamOff.set(0, 0, -1).applyEuler(_animEulerYaw.set(0, yawEuler, 0)).multiplyScalar(FRONT_DISTANCE);
        camera.position.copy(smoothLook).add(faceOffset);
      } else {
        if (followAvatarLocalId != null) {
          const avMesh = objectMeshes.get(followAvatarLocalId);
          if (avMesh) {
            if (!altFocus) altFocus = new THREE.Vector3();
            altFocus.copy(avMesh.position);
            altFocus.y += 0.6;
          } else {
            followAvatarLocalId = null;
            altFocus = null;
          }
        }
        // Alt focus: the boom hangs from the pointed object, not the avatar,
        // so Alt+drag orbits around it. Otherwise the avatar anchor as usual.
        const boomAnchor = altFocus || smoothLook;
        // Alt-orbit goes all the way round its focus; otherwise see MAX_BOOM_UP.
        const boomPitch = altFocus ? pitchEuler : Math.min(pitchEuler, MAX_BOOM_UP);
        const camOffset = _animCamOff.set(0, 0, camDistance).applyEuler(_animEuler.set(boomPitch, yawEuler, 0, 'YXZ'));
        camera.position.copy(boomAnchor).add(camOffset);
        // Boom/ground collision: SHORTEN the boom (dolly in toward the eyes),
        // never lift the camera. Lifting changes the view angle, so every
        // steep up-look snapped back toward level ("bouncing") as soon as the
        // boom swung under the floor -- shortening preserves the angle, the
        // same tradeoff reference viewers make.
        const floorY = worldFloorY + 0.4;
        if (camera.position.y < floorY) {
          const MIN_BOOM = 0.6; // never pull inside the head
          const t = camOffset.y < -1e-4 ? (floorY - boomAnchor.y) / camOffset.y : -1;
          if (t > 0 && t < 1) {
            camera.position.copy(boomAnchor).addScaledVector(
              camOffset, Math.max(t, Math.min(1, MIN_BOOM / camOffset.length())));
          } else {
            camera.position.y = floorY;
          }
        }
      }
      if (cameraMode === 'front') camera.position.y = Math.max(camera.position.y, worldFloorY + 0.4);
      if (cameraMode === 'front') camera.lookAt(smoothLook);
      else if (altFocus) camera.lookAt(altFocus);
      else camera.quaternion.setFromEuler(_animEuler.set(pitchEuler, yawEuler, 0, 'YXZ'));
      camera.updateMatrixWorld();
    }
    _cullMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _cullFrustum.setFromProjectionMatrix(_cullMatrix);
    updateSkyBodyPositions();

    // Other avatars: no server-side velocity is sent over this bridge, so
    // movement (for picking walk vs. idle pose) is inferred from how far
    // they've moved since the last frame. Draw distance hides them outright;
    // within range, posing (the real per-frame cost here, not the geometry
    // itself) is skipped for anyone off-screen, and throttled to a lower
    // refresh rate -- the LOD lever -- once they're far enough that a choppier
    // walk cycle won't be noticed.
    frameCount++;
    if (frameCount % 30 === 0) liftAvatarTrees();
    // One-time migration for sessions that loaded before these sets existed:
    // a single O(n) scan, then O(avatars)/O(flexibles) forever after.
    if (!window._memberSetsMigrated) {
      window._memberSetsMigrated = true;
      for (const [lid, st] of objectState) {
        if (st?.isAvatar) avatarLids.add(lid);
      }
      for (const [lid, mesh] of objectMeshes) {
        if (mesh?.userData?._flexible) flexSet.add(lid);
      }
    }
    // Membership-tracked (avatarLids): O(avatars), not O(objects) per frame.
    // Was a full objectMeshes scan (11k+ entries) every frame to find 1-2 avatars.
    for (const lid of avatarLids) {
      const mesh = objectMeshes.get(lid);
      if (!mesh) { avatarLids.delete(lid); continue; }
      const st = objectState.get(lid);
      if (!st?.isAvatar || !mesh.userData.ready) continue;
      const ns = avatarNameSprites.get(lid);
      const dist = mesh.position.distanceTo(playerPos);
      _cullSphere.center.copy(mesh.position);
      _cullSphere.center.y += EYE_HEIGHT * 0.5;
      _cullSphere.radius = AVATAR_CULL_RADIUS;
      const visible = dist <= DRAW_DISTANCE && _cullFrustum.intersectsSphere(_cullSphere);
      mesh.visible = visible;
      if (ns) ns.sprite.visible = visible;
      if (!visible) continue;
      // Above the shed/LOD `continue`s below: a tag that stops following its
      // avatar because posing was shed is worse than a stale walk cycle.
      if (ns) {
        ns.sprite.position.set(mesh.position.x, nameTagY(mesh, mesh.position.y), mesh.position.z);
        updateLabelScale(ns.sprite, ns.sprite.position.distanceTo(camera.position));
      }
      // Shed throttles other-avatar posing to every 12th frame (far ones at
      // level 1, everyone at 2) instead of skipping it outright: a skipped
      // avatar never left its bind pose, so under constant load every NPC
      // stood in a T-pose. Self avatar, movement and collision are never shed.
      const ud = mesh.userData;
      const isFar = dist > LOD_DISTANCE;
      const every = (shedLevel >= 2 || (shedLevel >= 1 && isFar)) ? 12 : (isFar ? LOD_SKIP_FRAMES : 1);
      if (ud._posedOnce && (frameCount + lid) % every !== 0) continue;
      _cullSphere.center.copy(mesh.position);
      _cullSphere.center.y += EYE_HEIGHT * 0.5;
      _cullSphere.radius = AVATAR_CULL_RADIUS;
      if (!_cullFrustum.intersectsSphere(_cullSphere)) continue;
      const moved = ud._lastPos ? mesh.position.distanceTo(ud._lastPos) : 0;
      ud._lastPos = (ud._lastPos || new THREE.Vector3()).copy(mesh.position);
      const otherMoving = moved > 0.005;
      ud._walkPhase = (ud._walkPhase || 0) + (otherMoving ? dt * 8 * every : 0);
      poseAvatar(ud.bones, ud._walkPhase, otherMoving ? 'walk' : 'idle');
      ud._posedOnce = true;
      if (animTargets.size) {
        perfStarted = performance.now();
        applyAvatarAnims(mesh, lid, animStamp);
        recordPerf('anim', perfStarted);
      }
    }
    updateObjectTextSprites();
    updateVoiceVisualizers(frameStamp);
    updateTpHint(frameStamp);
    camera.getWorldDirection(_audioFwd);
    _audioUp.set(0, 1, 0).applyQuaternion(camera.quaternion);
    worldAudio.update(frameStamp, camera.position, _audioFwd, _audioUp,
                      camera.position.y - terrainHeightAt(camera.position.x, -camera.position.z));

    cullTimer += dt;
    // A pass that yields early (see the UI_YIELD_MS checkpoint) leaves its
    // cursor set: keep calling every frame until it clears instead of waiting
    // for the next interval, or a heavy scene would never finish one sweep.
    if (cullKeys || cullTimer > (shedLevel >= 1 ? CULL_INTERVAL * 2 : CULL_INTERVAL)) {
      if (!cullKeys) cullTimer = 0;
      perfStarted = performance.now();
      updatePrimCulling();
      recordPerf('cull', perfStarted);
    }

    if (shedLevel < 1 || frameCount % 3 === 0) {
      perfStarted = performance.now();
      pickObject();
      recordPerf('pick', perfStarted);
    }
    if (shedLevel < 2 || frameCount % 2 === 0) {
      for (const ps of particleSystems.values()) ps.update(dt);
    }

    // The move send used to live here, accumulating the frame loop's dt --
    // which is clamped at 50ms. Crossing the 0.1s threshold therefore always
    // took three frames no matter how long a frame really lasted, so at 2s
    // frames the sim heard about the keyboard once every 6s and at 4s frames
    // once every 12s; `sendTimer = 0` then threw the remainder away instead
    // of carrying it. Movement now runs on its own wall-clock timer outside
    // the frame loop entirely (see sendMoveState), so a stalled frame can no
    // longer stall the avatar. Only the HUD is left on the frame cadence,
    // and on real time rather than dt so the red-frame report it carries
    // still goes out promptly while frames are long.
    if (frameStamp - lastHudT > 100) {
      lastHudT = frameStamp;
      perfStarted = performance.now();
      updateHudStats();
      recordPerf('hud', perfStarted);
      saveLastLocation(frameStamp);
    }
  } else {
    for (const ps of particleSystems.values()) ps.update(dt);
  }

  // Staged GPU uploads go here, right before the draw that needs them --
  // never inside a decode callback, so a burst can't upload all at once.
  perfStarted = performance.now();
  drainTextureUploads();
  recordPerf('upload', perfStarted);
  // Bracket the draw for the disjoint timer: poll() collects a previous
  // frame's result (async), begin/end stamp this one. GPU ms lands in the
  // HUD/diag separately from the CPU ms below.
  try { if (gpuTimer) gpuTimer.poll(); } catch {}
  try { if (gpuTimer) gpuTimer.beginFrame(); } catch {}
  perfStarted = performance.now();
  updatePrimLights(dt);
  if (sun.castShadow && frameCount % SHADOW_UPDATE_EVERY === 0) renderer.shadowMap.needsUpdate = true;
  // three r186 refreshes a skeleton once per info.render.frame, but bumps that number
  // between the main pass and the shadow pass: the frame after a shadow redraw skipped
  // the refresh and drew skinned bodies where they were one frame earlier. Invisible
  // walking away from the camera, a violent shake when flying up or down.
  renderer.info.render.frame++;
  mediaLayer.update();
  renderer.render(scene, xrMode?.active ? xrMode.camera : camera);
  xrMode?.afterRender(frameGap, renderer.info.render);
  lastDrawCalls = renderer.info.render.calls;
  updateTriBudget(renderer.info.render.triangles);
  recordPerf('render', perfStarted);
  try { if (gpuTimer) gpuTimer.endFrame(); } catch {}
  // Both of these call gl.readPixels, which stalls the pipeline until the GPU
  // has drained. captureFrameShot reads the *whole* drawing buffer. They are
  // skipped while hot, but ran 232 times in one session before that gate
  // engaged, and neither was ever measured.
  perfStarted = performance.now();
  if (!xrMode?.active) {           // in VR the picture is in the headset's buffer, and a stall is felt
    runPixelProbe();
    captureFrameShot();
  }
  recordPerf('probe', perfStarted);
  if (bench) {
    if (bench.running) {
      bench.sample({ frameGap, perf: perfStats,
        draws: renderer.info.render.calls, triangles: renderer.info.render.triangles });
    } else {
      finishBenchmark();
    }
  }
}
const _xrFeet = new THREE.Vector3();

// What VR mode asks of the viewer.
const xrApp = {
  isLoggedIn: () => loggedIn,
  getHeading: () => yawEuler,
  setHeading: (yaw) => { yawEuler = yaw; pitchEuler = 0; },
  setMoveKey,
  setFlying,
  isFlying: () => flying,
  jump: () => { jumpRequested = true; },
  stand: () => send({ type: 'stand' }),
  sitOrStand() {
    if (selfSitting) { send({ type: 'stand' }); return; }
    if (!xrRay) return;
    pickObject(true);
    if (selectedFullId) send({ type: 'sit', fullId: selectedFullId });
  },
  setPointerRay: (ray) => { xrRay = ray; if (ray) pickDirty = true; },
  pointedDistance: () => (selectedLocalId == null ? null : lastPointingDist),
  touchPointed() {
    if (!xrRay) return;
    pickObject(true);
    if (selectedLocalId != null) touchObject(selectedLocalId);
  },
  teleportPointed() {
    if (!xrRay) return;            // pointing at a panel
    const target = computeTpTarget(xrRay, true);
    if (!target) {
      addChatLine('System', 'Teleport: point at the ground or an object.');
      worldAudio.uiSound('fail');
      return;
    }
    const p = target.point;
    send({ type: 'teleport', x: p.x, y: -p.z, z: p.y + 0.5 });
    worldAudio.uiSound('send');
  },
  // Same path as typing in the chat box, so /commands work too.
  say(text) {
    chatInput.value = text;
    chatInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  },
  setGear(gear) {
    if (gear === xrGear) return;
    xrGear = gear;
    resetFlySpeed(flySpeed);       // what was measured belongs to the old gear
    sendMoveState();
  },
  chatLines: (n) => [...chatlog.children].slice(-n).map((line) => line.textContent),
  notify: (text) => addChatLine('System', text),
  report: (stats) => send({ type: 'diag', text: JSON.stringify({ xr: stats, lite: !XR_FULL, drawDistance: DRAW_DISTANCE }) }),
  enterVR() {
    if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
    xrSaved = { shadows: sun.castShadow, drawDistance: DRAW_DISTANCE, pitch: pitchEuler, nameTag: selfNameSprite.visible };
    if (!XR_FULL) {
      sun.castShadow = false;
    }
    if (DRAW_DISTANCE < XR_MIN_DRAW_DISTANCE) {
      DRAW_DISTANCE = XR_MIN_DRAW_DISTANCE;                        // the slider setting is not touched
      send({ type: 'set_draw_distance', meters: DRAW_DISTANCE });  // or nothing further out is streamed
    }
    xrTexStill = false;            // sharpen only after the first still second in the headset
    xrStillSince = 0;
    _xrLastFeetAt = 0;
    requestLodRefresh();
    for (const card of document.querySelectorAll('#script-dialogs > div')) xrMode.dialog(card);
  },
  leaveVR() {
    xrRay = null;
    xrGear = null;
    selfAvatarMesh.visible = true;
    if (xrSaved) {
      sun.castShadow = xrSaved.shadows && !shadowsShed;
      if (DRAW_DISTANCE !== xrSaved.drawDistance) {
        DRAW_DISTANCE = xrSaved.drawDistance;
        if (loggedIn) send({ type: 'set_draw_distance', meters: DRAW_DISTANCE });
      }
      pitchEuler = xrSaved.pitch;
      selfNameSprite.visible = xrSaved.nameTag;
      xrSaved = null;
    }
    smoothLookInit = false;
    xrTexStill = false;
    requestLodRefresh();
  },
};
xrMode = createXRMode({ THREE, renderer, scene, camera, button: document.getElementById('vr-btn'), app: xrApp });
xrMode.init();

// three's loop (it keeps running inside a headset session, where window.requestAnimationFrame stops).
// It does not reschedule after a throw, so a bad frame is caught here and the next one still runs.
renderer.setAnimationLoop((time, xrFrame) => {
  try {
    animate(time, xrFrame);
  } catch (err) {
    console.error('[craftstorm] frame failed:', err);
  }
});

function makeSLBoxGeometry(sx, sy, sz) {
  const geo = new THREE.BufferGeometry();
  const px = sx/2, py = sy/2, pz = sz/2;
  const nx = -px, ny = -py, nz = -pz;
  const pos = [], norm = [], uv = [], indices = [];
  // tl/tr/bl/br are the corners as the face is seen from *outside* the prim,
  // in SL's own frame; u runs 0 -> 1 left to right, v 0 -> 1 bottom to top,
  // with the picture's bottom row at v=0 (see loadTexture). Winding is
  // derived from the corners and the outward normal rather than hardcoded:
  // four of the six faces previously wound their triangles inward, hidden
  // only because these materials use DoubleSide.
  function addFace(tl, tr, bl, br, normal) {
    const start = pos.length / 3;
    const vts = [tl, tr, bl, br];
    const uvs = [[0,1], [1,1], [0,0], [1,0]];
    for (let i = 0; i < 4; i++) {
      const v = vts[i];
      pos.push(v[0], v[2], -v[1]);
      norm.push(normal[0], normal[2], -normal[1]);
      uv.push(uvs[i][0], uvs[i][1]);
    }
    // (bl - tl) x (tr - tl) points along the outward normal when tl, bl, tr
    // run counter-clockwise as seen from outside; flip the triangle order
    // when it doesn't, so this holds regardless of how a face is authored.
    const e1 = [bl[0]-tl[0], bl[1]-tl[1], bl[2]-tl[2]];
    const e2 = [tr[0]-tl[0], tr[1]-tl[1], tr[2]-tl[2]];
    const c = [e1[1]*e2[2]-e1[2]*e2[1], e1[2]*e2[0]-e1[0]*e2[2], e1[0]*e2[1]-e1[1]*e2[0]];
    const ccw = c[0]*normal[0] + c[1]*normal[1] + c[2]*normal[2] > 0;
    if (ccw) indices.push(start, start+2, start+1, start+1, start+2, start+3);
    else     indices.push(start, start+1, start+2, start+1, start+3, start+2);
  }
  // Face order and per-face UVs are SL's (indra/llmath/llvolume.cpp).
  // LLProfile::generate() emits addCap(LL_FACE_PATH_BEGIN) -- the top --
  // then the four outer sides, then addCap(LL_FACE_PATH_END) for the bottom,
  // so the caps are TE faces 0 and 5 with the sides between them. The sides
  // come off genNGon(square, offset -0.375), whose corners land at -135, -45,
  // +45 and +135 degrees: the profile runs (-X,-Y) -> (+X,-Y) -> (+X,+Y) ->
  // (-X,+Y) and back, and LLVolumeFace::createSide() takes u from the profile
  // (u=0 at each side's first corner, its left edge seen from outside) and v
  // from the path (v=0 at the bottom). createCap() maps the top cap as
  // u = x+0.5, v = y+0.5, and the bottom cap as u = x+0.5, v = 0.5-y
  // ("Mirror for underside").
  addFace([nx, py, pz], [px, py, pz], [nx, ny, pz], [px, ny, pz], [0, 0, 1]);   // 0: top  (+Z)
  addFace([nx, ny, pz], [px, ny, pz], [nx, ny, nz], [px, ny, nz], [0, -1, 0]);  // 1: side (-Y)
  addFace([px, ny, pz], [px, py, pz], [px, ny, nz], [px, py, nz], [1, 0, 0]);   // 2: side (+X)
  addFace([px, py, pz], [nx, py, pz], [px, py, nz], [nx, py, nz], [0, 1, 0]);   // 3: side (+Y)
  addFace([nx, py, pz], [nx, ny, pz], [nx, py, nz], [nx, ny, nz], [-1, 0, 0]);  // 4: side (-X)
  addFace([nx, ny, nz], [px, ny, nz], [nx, py, nz], [px, py, nz], [0, 0, -1]);  // 5: bottom (-Z)
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(indices);
  for(let i=0; i<6; i++) geo.addGroup(i*6, 6, i);
  return geo;
}
