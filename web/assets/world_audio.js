// In-world audio: object sounds (llPlaySound / llLoopSound / llTriggerSound /
// llPreloadSound), the parcel music stream, ambient wind, and the volume mix
// shared with voice. Mirrors the desktop viewer:
//   - sources are 3D, inverse-distance rolloff, reference distance 1m,
//     rolloff factor 1 (OpenAL defaults the viewer leaves in place,
//     llaudioengine_openal.cpp) -- gain ~ 1/d;
//   - an object's sound radius (llSetSoundRadius) cuts it off beyond it;
//   - attached-sound flags follow LLViewerObject::setAttachedSound: LOOP keeps
//     playing until a null sound clears it, an identical loop is ignored,
//     QUEUE waits for the current sound to end, STOP silences it;
//   - "Ambient" is the desktop's synthesized wind (LLWindGen: filtered noise).
// Asset bytes come from the bridge at /sound/<uuid> (Ogg Vorbis as stored)
// and the parcel stream through /music?url=..., since an https page may not
// open the usual plain-http Icecast stream itself.

export const SOUND_FLAG_LOOP = 0x01;
export const SOUND_FLAG_QUEUE = 0x10;
export const SOUND_FLAG_STOP = 0x20;

// Desktop defaults (app_settings/settings.xml AudioLevel*).
export const DEFAULT_LEVELS = { master: 1.0, sfx: 0.5, ambient: 0.5, music: 0.3, voice: 0.7 };

const MAX_SOURCES = 48;         // concurrent object sounds; the rest wait
const TRIGGER_MAX_DIST = 100;   // one-shots farther than this are dropped

export function createWorldAudio(deps) {
  // deps: objectWorldPos(fullId, outVec3) -> bool, agentId() -> string,
  //       voiceGain() -> GainNode|null, log(msg)
  let ctx = null, master = null, sfx = null, ambientGain = null;
  const levels = Object.assign({}, DEFAULT_LEVELS);
  const muted = { master: false, sfx: false, ambient: false, music: false, voice: false };
  const buffers = new Map();     // soundId -> Promise<AudioBuffer|null>
  const objects = new Map();     // fullId -> attached source state
  const oneShots = new Set();    // live trigger nodes
  const pos = { x: 0, y: 0, z: 0 };
  let musicEl = null, musicUrl = '';
  let wind = null;

  const eff = (k) => (muted.master || muted[k] ? 0 : levels.master * levels[k]);

  function ensure() {
    if (ctx) return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.connect(ctx.destination);
    sfx = ctx.createGain();
    sfx.connect(master);
    ambientGain = ctx.createGain();
    ambientGain.connect(master);
    applyLevels();
    return ctx;
  }

  function resume() {
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (musicEl && musicUrl && musicEl.paused) musicEl.play().catch(() => {});
  }

  function applyLevels() {
    if (ctx) {
      // master stays 1: every bus already folds the master level in, which
      // keeps music (an <audio> element) and voice (its own context) on the
      // same law as the buses here.
      master.gain.value = 1;
      sfx.gain.value = eff('sfx');
      ambientGain.gain.value = eff('ambient');
    }
    if (musicEl) musicEl.volume = Math.max(0, Math.min(1, eff('music')));
    const vg = deps.voiceGain && deps.voiceGain();
    if (vg) vg.gain.value = eff('voice');
  }

  function loadBuffer(id) {
    let p = buffers.get(id);
    if (p) return p;
    const c = ensure();
    if (!c) return Promise.resolve(null);
    const aid = deps.agentId ? deps.agentId() : '';
    p = fetch(`/sound/${id}${aid ? `?agent_id=${encodeURIComponent(aid)}` : ''}`)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((ab) => c.decodeAudioData(ab))
      .catch((e) => { deps.log && deps.log(`sound ${id.slice(0, 8)}: ${e.message || e}`); buffers.delete(id); return null; });
    buffers.set(id, p);
    return p;
  }

  function makePanner() {
    const pn = ctx.createPanner();
    pn.panningModel = 'equalpower';
    pn.distanceModel = 'inverse';
    pn.refDistance = 1;
    pn.rolloffFactor = 1;
    pn.maxDistance = 10000;
    return pn;
  }

  function setPannerPos(pn, x, y, z) {
    if (pn.positionX) { pn.positionX.value = x; pn.positionY.value = y; pn.positionZ.value = z; }
    else pn.setPosition(x, y, z);
  }

  // ---- attached (object) sounds ------------------------------------------
  function stopNode(st) {
    if (st.node) {
      st.node.onended = null;
      try { st.node.stop(); } catch {}
      try { st.node.disconnect(); } catch {}
      st.node = null;
    }
    st.playing = null;
  }

  function startNode(st, soundId, loop) {
    const c = ensure();
    if (!c) return;
    const token = {};
    st.pending = token;
    loadBuffer(soundId).then((buf) => {
      if (st.pending !== token || st.dead) return;   // superseded meanwhile
      st.pending = null;
      if (!buf) { playNextQueued(st); return; }
      if (countPlaying() >= MAX_SOURCES) return;
      stopNode(st);
      const n = c.createBufferSource();
      n.buffer = buf;
      n.loop = loop;
      n.connect(st.gainNode);
      n.onended = () => { if (st.node === n) { st.node = null; st.playing = null; playNextQueued(st); } };
      n.start();
      st.node = n;
      st.playing = { id: soundId, loop };
    });
  }

  function playNextQueued(st) {
    const next = st.queue.shift();
    if (next) startNode(st, next.id, next.loop);
  }

  function countPlaying() {
    let n = oneShots.size;
    for (const st of objects.values()) if (st.node) n++;
    return n;
  }

  function objectState(fullId) {
    let st = objects.get(fullId);
    if (st) return st;
    const c = ensure();
    if (!c) return null;
    st = { fullId, node: null, playing: null, pending: null, queue: [], gain: 1, radius: 0, dead: false };
    st.gainNode = c.createGain();
    st.panner = makePanner();
    st.gainNode.connect(st.panner);
    st.panner.connect(sfx);
    objects.set(fullId, st);
    return st;
  }

  // AttachedSound message, or a looping sound carried in an object update.
  function attached(fullId, soundId, gain, flags) {
    if (!fullId) return;
    let st = objects.get(fullId);
    if (!soundId) {
      if (!st) return;
      if (st.playing && st.playing.loop) { st.queue.length = 0; stopNode(st); }
      else if (flags & SOUND_FLAG_STOP) { st.queue.length = 0; stopNode(st); }
      return;
    }
    st = st || objectState(fullId);
    if (!st) return;
    const loop = !!(flags & SOUND_FLAG_LOOP);
    st.gain = gain;
    st.gainNode.gain.value = gain;
    if (loop && st.playing && st.playing.loop && st.playing.id === soundId) return;
    if ((flags & SOUND_FLAG_QUEUE) && (st.node || st.pending)) {
      st.queue.push({ id: soundId, loop });
      return;
    }
    st.queue.length = 0;
    startNode(st, soundId, loop);
  }

  // Full/compressed object update: only loops are state (a one-shot there
  // would replay on every update); null clears a running loop.
  function objectSound(fullId, sound) {
    if (!fullId) return;
    if (sound && sound.id) {
      const st = objectState(fullId);
      if (!st) return;
      st.radius = sound.radius || 0;
      if (sound.flags & SOUND_FLAG_LOOP) attached(fullId, sound.id, sound.gain, sound.flags);
    } else if (objects.has(fullId)) {
      attached(fullId, null, 0, 0);
    }
  }

  function gainChange(fullId, gain) {
    const st = objects.get(fullId);
    if (st) { st.gain = gain; st.gainNode.gain.value = gain; }
  }

  function removeObject(fullId) {
    const st = objects.get(fullId);
    if (!st) return;
    st.dead = true;
    st.queue.length = 0;
    stopNode(st);
    try { st.panner.disconnect(); st.gainNode.disconnect(); } catch {}
    objects.delete(fullId);
  }

  // ---- one-shots (llTriggerSound / llTriggerSoundLimited) ------------------
  function trigger(soundId, wx, wy, wz, gain, listener) {
    const c = ensure();
    if (!c || !soundId) return;
    if (listener && Math.hypot(wx - listener.x, wy - listener.y, wz - listener.z) > TRIGGER_MAX_DIST) return;
    loadBuffer(soundId).then((buf) => {
      if (!buf || countPlaying() >= MAX_SOURCES) return;
      const n = c.createBufferSource();
      n.buffer = buf;
      const g = c.createGain();
      g.gain.value = gain;
      const pn = makePanner();
      setPannerPos(pn, wx, wy, wz);
      n.connect(g); g.connect(pn); pn.connect(sfx);
      const rec = { n, g, pn };
      oneShots.add(rec);
      n.onended = () => { oneShots.delete(rec); try { n.disconnect(); g.disconnect(); pn.disconnect(); } catch {} };
      n.start();
    });
  }

  function preload(ids) { for (const id of ids || []) if (id) loadBuffer(id); }

  // ---- parcel music ------------------------------------------------------
  function setMusic(url) {
    url = url || '';
    if (url === musicUrl) return;
    musicUrl = url;
    if (!musicEl) {
      musicEl = new Audio();
      musicEl.preload = 'none';
      musicEl.addEventListener('error', () => { deps.log && deps.log(`music stream failed: ${musicUrl}`); });
    }
    if (!url) { musicEl.pause(); musicEl.removeAttribute('src'); musicEl.load(); return; }
    const aid = deps.agentId ? deps.agentId() : '';
    musicEl.src = `/music?url=${encodeURIComponent(url)}${aid ? `&agent_id=${encodeURIComponent(aid)}` : ''}`;
    musicEl.volume = Math.max(0, Math.min(1, eff('music')));
    musicEl.play().catch(() => {});   // blocked until a click: resume() retries
  }

  // ---- ambient wind (LLWindGen-style filtered noise) ---------------------
  function ensureWind() {
    if (wind || !ensure()) return;
    const len = ctx.sampleRate * 4;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 0.8;
    bp.frequency.value = 300;
    const g = ctx.createGain();
    g.gain.value = 0;
    src.connect(bp); bp.connect(g); g.connect(ambientGain);
    src.start();
    wind = { src, bp, g, phase: Math.random() * 100 };
  }

  // Gentle gusts: no wind vector reaches the browser, so the desktop's
  // speed-driven pitch/level comes from two slow incommensurate LFOs, louder
  // the higher the listener is above the ground (as wind is in SL).
  function updateWind(dt, heightAboveGround) {
    if (!ctx || eff('ambient') <= 0) { if (wind) wind.g.gain.value = 0; return; }
    ensureWind();
    wind.phase += dt;
    const gust = 0.5 + 0.3 * Math.sin(wind.phase * 0.21) + 0.2 * Math.sin(wind.phase * 0.057 + 1.3);
    const lift = Math.min(1, Math.max(0, heightAboveGround / 40));
    const speed = gust * (0.35 + 0.65 * lift);
    wind.bp.frequency.value = 180 + speed * 520;
    wind.g.gain.value = 0.05 + speed * 0.12;
  }

  // ---- per frame -----------------------------------------------------------
  let lastT = 0;
  function update(nowMs, listenerPos, fwd, up, heightAboveGround) {
    if (!ctx) return;
    const dt = lastT ? Math.min(0.25, (nowMs - lastT) / 1000) : 0;
    lastT = nowMs;
    const L = ctx.listener;
    if (L.positionX) {
      L.positionX.value = listenerPos.x; L.positionY.value = listenerPos.y; L.positionZ.value = listenerPos.z;
      L.forwardX.value = fwd.x; L.forwardY.value = fwd.y; L.forwardZ.value = fwd.z;
      L.upX.value = up.x; L.upY.value = up.y; L.upZ.value = up.z;
    } else {
      L.setPosition(listenerPos.x, listenerPos.y, listenerPos.z);
      L.setOrientation(fwd.x, fwd.y, fwd.z, up.x, up.y, up.z);
    }
    for (const st of objects.values()) {
      if (!st.node) continue;
      if (!deps.objectWorldPos(st.fullId, pos)) continue;
      setPannerPos(st.panner, pos.x, pos.y, pos.z);
      // llSetSoundRadius: hard cut-off beyond the radius.
      const out = st.radius > 0 &&
        Math.hypot(pos.x - listenerPos.x, pos.y - listenerPos.y, pos.z - listenerPos.z) > st.radius;
      st.gainNode.gain.value = out ? 0 : st.gain;
    }
    updateWind(dt, heightAboveGround || 0);
  }

  // ---- UI feedback sounds (synthesized; on the master level) --------------
  // 'send': soft tick when a request goes out; 'tp': rising whoosh on
  // arrival; 'fail': two low blips.
  function uiSound(kind) {
    const c = ensure();
    if (!c) return;
    resume();
    const vol = eff('master') * 0.6;
    if (vol <= 0) return;
    const t0 = c.currentTime + 0.01;
    const out = c.createGain();
    out.gain.value = vol;
    out.connect(c.destination);
    if (kind === 'tp') {
      const len = Math.floor(c.sampleRate * 0.7);
      const buf = c.createBuffer(1, len, c.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      const n = c.createBufferSource(); n.buffer = buf;
      const bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 2.5;
      bp.frequency.setValueAtTime(250, t0);
      bp.frequency.exponentialRampToValueAtTime(2600, t0 + 0.55);
      const g = c.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.9, t0 + 0.12);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.68);
      n.connect(bp); bp.connect(g); g.connect(out);
      n.start(t0); n.stop(t0 + 0.7);
      n.onended = () => { try { out.disconnect(); } catch {} };
      return;
    }
    const blips = kind === 'fail' ? [[0, 196], [0.16, 147]] : [[0, 880]];
    const dur = kind === 'fail' ? 0.12 : 0.04;
    let last = null;
    for (const [dt, f] of blips) {
      const o = c.createOscillator();
      o.type = kind === 'fail' ? 'square' : 'sine';
      o.frequency.value = f;
      const g = c.createGain();
      g.gain.setValueAtTime(0.0001, t0 + dt);
      g.gain.exponentialRampToValueAtTime(kind === 'fail' ? 0.25 : 0.35, t0 + dt + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + dur);
      o.connect(g); g.connect(out);
      o.start(t0 + dt); o.stop(t0 + dt + dur + 0.02);
      last = o;
    }
    if (last) last.onended = () => { try { out.disconnect(); } catch {} };
  }

  function setLevel(k, v) { if (k in levels) { levels[k] = Math.max(0, Math.min(1, v)); applyLevels(); } }
  function setMuted(k, m) { if (k in muted) { muted[k] = !!m; applyLevels(); } }

  return {
    ensure, resume, applyLevels, setLevel, setMuted,
    getLevels: () => Object.assign({}, levels), getMuted: () => Object.assign({}, muted),
    attached, objectSound, gainChange, removeObject, trigger, preload, setMusic,
    getMusicUrl: () => musicUrl, update, uiSound,
    stats: () => ({ ctx: ctx ? ctx.state : 'none', objects: objects.size, playing: countPlaying(), buffers: buffers.size, music: musicUrl }),
  };
}
