// Media on a prim: web pages shown on prim faces as live iframes.
//
// The bridge sends `object_media` messages (one per prim: which faces show
// which URL, and whether the site allows being framed). A browser cannot draw a
// cross-origin page into a WebGL texture, so each visible media face gets a
// real <iframe> laid over the canvas and warped onto the face's four projected
// corners with a CSS matrix3d (a 2D projective transform), updated every frame.
//
// Kept cheap and honest:
//  * only the nearest MEDIA_MAX faces within MEDIA_RANGE metres that face the
//    camera get an element; the rest are removed (stops video, frees memory);
//  * a face hidden behind another object is hidden, tested by a ray from the
//    camera to the face centre every RESCAN_MS (the overlay is drawn on top of
//    the canvas, so without this a page would show through walls);
//  * a site that refuses framing (X-Frame-Options / CSP frame-ancestors, checked
//    by the bridge) is shown as a picture the bridge renders with a headless
//    browser, drawn on the face as a real texture and refreshed every few minutes;
//    clicking it opens the page in a new tab. If no picture can be had, it gets a
//    placeholder with its address that opens a new tab.

export const MEDIA_RANGE = 30;
export const MEDIA_MAX = 6;
export const RESCAN_MS = 400;
export const PICTURE_RANGE = 60;
export const PICTURE_MAX = 8;
export const PICTURE_REFRESH_MS = 5 * 60 * 1000;
export const PICTURE_BRIGHTNESS = 0.45;   // a screen, so unlit, but not brighter than daylight on white
const PICTURE_OFFSET = 0.01;  // metres off the face, so it never fights the prim for depth
const ELEMENT_WIDTH = 1024;

// Geometry for a picture on a face: corners tl, tr, br, bl in world space, pushed
// slightly along the outward normal, front-facing from outside, top of the image
// at tl-tr.
export function pictureQuadGeometry(THREE, corners) {
  const [tl, tr, br, bl] = corners;
  const right = new THREE.Vector3().subVectors(tr, tl);
  const down = new THREE.Vector3().subVectors(bl, tl);
  const n = new THREE.Vector3().crossVectors(down, right).normalize().multiplyScalar(PICTURE_OFFSET);
  const geo = new THREE.BufferGeometry();
  const pos = [];
  for (const c of [tl, tr, br, bl]) pos.push(c.x + n.x, c.y + n.y, c.z + n.z);
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 1, 0, 0, 0], 2));
  geo.setIndex([0, 3, 2, 0, 2, 1]);
  return geo;
}

// Projective map of the unit square onto a quad: (0,0)->p0, (1,0)->p1,
// (1,1)->p2, (0,1)->p3 (Heckbert's square-to-quad). Returns {a..h} with
//   x = (a u + b v + c) / (g u + h v + 1),  y = (d u + e v + f) / (g u + h v + 1)
export function quadHomography(p0, p1, p2, p3) {
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y, dy3 = p0.y - p1.y + p2.y - p3.y;
  if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
    const a = p1.x - p0.x, b = p3.x - p0.x, d = p1.y - p0.y, e = p3.y - p0.y;
    if (Math.abs(a * e - b * d) < 1e-9) return null;   // zero-area quad
    return { a, b, c: p0.x, d, e, f: p0.y, g: 0, h: 0 };
  }
  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < 1e-12) return null;
  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const h = (dx1 * dy3 - dx3 * dy1) / det;
  return {
    a: p1.x - p0.x + g * p1.x, b: p3.x - p0.x + h * p3.x, c: p0.x,
    d: p1.y - p0.y + g * p1.y, e: p3.y - p0.y + h * p3.y, f: p0.y, g, h,
  };
}

// CSS matrix3d placing a w x h element (transform-origin 0 0) on the quad
// tl, tr, br, bl (screen pixels).
export function quadMatrix3d(w, h, tl, tr, br, bl) {
  const H = quadHomography(tl, tr, br, bl);
  if (!H) return null;
  const v = [H.a / w, H.d / w, 0, H.g / w, H.b / h, H.e / h, 0, H.h / h, 0, 0, 1, 0, H.c, H.f, 0, 1];
  if (!v.every(Number.isFinite)) return null;
  // Full precision: the perspective terms are ~1e-4 and rounding them to a few
  // decimals visibly bends the page off its face at 1024 px.
  return `matrix3d(${v.map((n) => Number(n.toPrecision(10))).join(',')})`;
}

// The four corners (tl, tr, br, bl, local space) of LL face `face` of a prim
// geometry. Prim geometries carry one group per LL face (makeSLBoxGeometry and
// the volume sweep both do), and the face's UVs run 0..1 with v=1 at the top
// edge, so each corner is the vertex nearest that UV corner. Null when the
// geometry has no group for the face.
export function faceCornersLocal(geometry, face) {
  const groups = geometry && geometry.groups;
  if (!groups || !groups.length) return null;
  const grp = groups.find((g) => g.materialIndex === face);
  const pos = geometry.attributes && geometry.attributes.position;
  const uv = geometry.attributes && geometry.attributes.uv;
  if (!grp || !pos || !uv) return null;
  const idx = geometry.index;
  const want = [[0, 1], [1, 1], [1, 0], [0, 0]];  // tl, tr, br, bl
  const best = want.map(() => ({ d: Infinity, i: -1 }));
  const end = Math.min(grp.start + grp.count, idx ? idx.count : pos.count);
  for (let k = grp.start; k < end; k++) {
    const vi = idx ? idx.getX(k) : k;
    const u = uv.getX(vi), v = uv.getY(vi);
    for (let c = 0; c < 4; c++) {
      const du = u - want[c][0], dv = v - want[c][1];
      const dd = du * du + dv * dv;
      if (dd < best[c].d) { best[c].d = dd; best[c].i = vi; }
    }
  }
  if (best.some((b) => b.i < 0)) return null;
  return best.map((b) => [pos.getX(b.i), pos.getY(b.i), pos.getZ(b.i)]);
}

export function createMediaLayer({ THREE, camera, renderer, container, objectMeshes, objectState,
                                    pickRoots, pickLocalId, intersect, proxyLayer = 1, scene = null,
                                    loadTexture = null, openUrl = null, now = () => performance.now() }) {
  const layer = document.createElement('div');
  layer.id = 'media-layer';
  layer.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;';
  container.appendChild(layer);

  const faces = new Map();   // localId -> [{face, url, frameable, ...}]
  const active = new Map();  // `${lid}:${face}` -> {lid, face, entry, el, w, h, corners}
  const pictures = new Map();  // `${lid}:${face}` -> {lid, entry, mesh, texture, loadedAt, loading}
  let lastScan = 0;

  const fetchTexture = loadTexture || ((url, done, failed) => new THREE.TextureLoader().load(url, done, undefined, failed));
  // Click on a picture: show it full screen over the viewer (click or Esc to
  // close, link to open the real page). An injected openUrl (tests) replaces it.
  let lightbox = null;
  function closeLightbox() {
    if (!lightbox) return;
    window.removeEventListener('keydown', lightbox.onKey, true);
    lightbox.el.remove();
    lightbox = null;
  }
  // Rotate / flip buttons for a texture shown full screen. They only turn the
  // picture on screen; the object in the world is not touched.
  function textureTools(img) {
    let turn = 0, flipX = 1, flipY = 1;
    const apply = () => {
      // Flip is written first, so it mirrors what is on screen after turning.
      img.style.transform = `scale(${flipX}, ${flipY}) rotate(${turn}deg)`;
      const sideways = turn % 180 !== 0;
      img.style.maxWidth = sideways ? '100vh' : '100vw';
      img.style.maxHeight = sideways ? '100vw' : '100vh';
    };
    const bar = document.createElement('div');
    Object.assign(bar.style, { position: 'absolute', bottom: '16px', left: '50%', transform: 'translateX(-50%)',
      display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center', width: 'max-content', maxWidth: '96vw', cursor: 'default' });
    bar.addEventListener('click', (e) => e.stopPropagation());   // the margin closes the view
    const button = (label, action) => {
      const b = document.createElement('button');
      b.textContent = label;
      Object.assign(b.style, { padding: '8px 14px', borderRadius: '6px', border: '1px solid rgba(150,195,235,.35)',
        background: 'rgba(20,24,32,0.9)', color: '#eee', font: '14px system-ui, sans-serif', cursor: 'pointer' });
      b.addEventListener('click', () => { action(); apply(); });
      bar.append(b);
    };
    button('\u27f2 Rotate left', () => { turn -= 90; });
    button('\u27f3 Rotate right', () => { turn += 90; });
    button('\u2194 Flip', () => { flipX = -flipX; });
    button('\u2195 Flip', () => { flipY = -flipY; });
    button('180\u00b0', () => { turn += 180; });
    button('Flip + 180\u00b0', () => { flipX = -flipX; turn += 180; });
    return bar;
  }
  function showFull(src, pageUrl, onClick) {
    closeLightbox();
    const armedAt = Date.now() + 400;
    const el = document.createElement('div');
    Object.assign(el.style, { position: 'fixed', inset: '0', zIndex: '100000', background: 'rgba(0,0,0,0.88)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'zoom-out' });
    const img = typeof src === 'string' ? document.createElement('img') : src;   // a canvas works as-is
    if (typeof src === 'string') img.src = src;
    Object.assign(img.style, { maxWidth: '100vw', maxHeight: '100vh', objectFit: 'contain', background: '#fff' });
    const link = document.createElement('a');
    link.href = pageUrl || '#'; link.target = '_blank'; link.rel = 'noopener';
    link.textContent = 'Click the page to open it ↗';
    Object.assign(link.style, { position: 'absolute', top: '12px', right: '16px', padding: '6px 12px', borderRadius: '6px',
      background: 'rgba(20,24,32,0.85)', color: '#9fd0ff', font: '14px system-ui, sans-serif', textDecoration: 'none', cursor: 'pointer' });
    link.addEventListener('click', (e) => e.stopPropagation());
    // The picture itself opens the real page (a normal, interactive tab: the site
    // refuses to be framed, so it cannot run inside the viewer); the dark margin closes.
    img.style.cursor = (pageUrl || onClick) ? 'pointer' : 'zoom-out';
    img.addEventListener('click', (e) => {
      e.stopPropagation();
      if (Date.now() < armedAt) return;
      if (onClick) { closeLightbox(); onClick(); }          // a panel: the click is a touch on the prim
      else if (pageUrl) window.open(pageUrl, '_blank', 'noopener');
    });
    // Ignore clicks for a moment: the click that opened this must not close it again.
    el.addEventListener('click', () => { if (Date.now() >= armedAt) closeLightbox(); });
    const onKey = (e) => { if (e.key === 'Escape' || e.code === 'Escape') { e.stopPropagation(); e.preventDefault(); closeLightbox(); } };
    window.addEventListener('keydown', onKey, true);
    if (pageUrl) el.append(img, link); else el.append(img);
    if (typeof src !== 'string') el.append(textureTools(img));
    // With the mouse captured (look mode) the browser eats the first Escape to release
    // it, so Escape would never reach us: release it ourselves.
    try { document.exitPointerLock && document.exitPointerLock(); } catch {}
    document.body.appendChild(el);
    lightbox = { el, onKey };
  }
  const open = openUrl || ((url) => window.open(url, '_blank', 'noopener'));
  const wantsPicture = (entry) => !entry.frameable && !!entry.snapshot && !entry.snapshotFailed && !!scene;

  function dropPicture(key, p) {
    p.dropped = true;
    if (p.mesh) {
      scene.remove(p.mesh);
      p.mesh.geometry.dispose();
      p.mesh.material.dispose();
    }
    if (p.texture) p.texture.dispose();
    pictures.delete(key);
  }

  function requestPicture(p, cacheBust) {
    p.loading = true;
    const url = cacheBust ? `${p.entry.snapshot}?t=${Math.round(now())}` : p.entry.snapshot;
    fetchTexture(url, (texture) => {
      p.loading = false;
      if (p.dropped) { texture.dispose(); return; }
      if (THREE.SRGBColorSpace) texture.colorSpace = THREE.SRGBColorSpace;
      if (renderer.capabilities) texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
      const old = p.texture;
      p.texture = texture;
      p.loadedAt = now();
      p.mesh.material.map = texture;
      p.mesh.material.needsUpdate = true;
      p.mesh.visible = true;
      if (old) old.dispose();
    }, () => {
      p.loading = false;
      p.loadedAt = now();
      if (p.dropped || p.texture) return;    // keep showing the last good picture
      p.entry.snapshotFailed = true;         // next rescan falls back to the placeholder
      lastScan = -Infinity;
    });
  }

  function showPicture(key, c) {
    let p = pictures.get(key);
    if (p && p.entry !== c.entry) { dropPicture(key, p); p = null; }
    if (!p) {
      // Tone mapped like the rest of the scene: skipping it drew a white page at full
      // pixel brightness next to surfaces that ACES compresses, and it glared.
      // A number given as `color` is read as a hex code (0.8 is black), so set it as a scalar.
      const material = new THREE.MeshBasicMaterial({ fog: false, side: THREE.FrontSide,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      material.color.setScalar(PICTURE_BRIGHTNESS);
      const mesh = new THREE.Mesh(pictureQuadGeometry(THREE, c.wc), material);
      mesh.visible = false;           // nothing to show until the picture arrives
      mesh.raycast = () => {};        // clicks go to the prim underneath
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.name = 'media-picture';
      scene.add(mesh);
      p = { lid: c.lid, entry: c.entry, mesh, texture: null, loadedAt: 0, loading: false };
      pictures.set(key, p);
      requestPicture(p, false);
    } else if (!p.loading && now() - p.loadedAt >= PICTURE_REFRESH_MS) {
      requestPicture(p, true);
    }
  }
  const _v = new THREE.Vector3(), _c = new THREE.Vector3(), _n = new THREE.Vector3();
  const _a = new THREE.Vector3(), _b = new THREE.Vector3();
  const rc = new THREE.Raycaster();
  rc.layers.enable(proxyLayer);

  function meshFor(lid) {
    const m = objectMeshes.get(lid);
    if (!m) return null;
    if (m.isMesh && m.geometry) return m;
    let found = null;
    m.traverse((o) => { if (!found && o.isMesh && o.geometry && o.geometry.groups && o.geometry.groups.length) found = o; });
    return found;
  }

  function rootLid(lid) {
    let id = lid;
    for (let i = 0; i < 8; i++) {
      const st = objectState.get(id);
      if (!st || !st.parentId || !objectState.has(st.parentId)) return id;
      id = st.parentId;
    }
    return id;
  }

  function makeElement(entry, w, h) {
    let el;
    if (entry.frameable) {
      el = document.createElement('iframe');
      el.src = entry.url;
      el.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
      el.referrerPolicy = 'no-referrer-when-downgrade';
      el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-presentation');
      el.style.border = '0';
      el.style.background = '#fff';
    } else {
      el = document.createElement('div');
      el.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;'
        + 'background:#14202c;color:#d8e8f4;font:600 42px/1.25 sans-serif;text-align:center;cursor:pointer;padding:40px;box-sizing:border-box;';
      const title = document.createElement('div');
      title.textContent = 'This page cannot be shown inside the world';
      const link = document.createElement('div');
      link.textContent = entry.originalUrl || entry.url;
      link.style.cssText = 'font-weight:400;font-size:34px;color:#8cc8ff;word-break:break-all;';
      const hint = document.createElement('div');
      hint.textContent = 'Click to open it in a new tab';
      hint.style.cssText = 'font-weight:400;font-size:30px;opacity:.75;';
      el.append(title, link, hint);
      el.addEventListener('click', () => window.open(entry.originalUrl || entry.url, '_blank', 'noopener'));
    }
    el.style.position = 'absolute';
    el.style.left = '0';
    el.style.top = '0';
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    el.style.transformOrigin = '0 0';
    el.style.pointerEvents = 'auto';
    el.style.display = 'none';
    // Keep clicks and keys on the page from reaching the 3D view's handlers.
    for (const ev of ['mousedown', 'pointerdown', 'click', 'wheel']) el.addEventListener(ev, (e) => e.stopPropagation());
    layer.appendChild(el);
    return el;
  }

  function worldCorners(mesh, local) {
    mesh.updateWorldMatrix(true, false);
    return local.map((p) => new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(mesh.matrixWorld));
  }

  function occluded(lid, center, dist) {
    const cam = camera.position;
    _v.copy(center).sub(cam).normalize();
    rc.set(cam, _v);
    rc.camera = camera;   // sprites (name tags) in the hit set need it to raycast
    rc.near = 0.05;
    rc.far = Math.max(0, dist - 0.15);
    const near = [];
    for (const root of pickRoots) {
      const r = root.userData && root.userData._lodRadius > 0 ? root.userData._lodRadius : 4;
      if (root.position.distanceTo(cam) <= dist + r) near.push(root);
    }
    if (!near.length) return false;
    const myRoot = rootLid(lid);
    for (const h of intersect(rc, near, true)) {
      let o = h.object;
      while (o && !pickLocalId.has(o)) o = o.parent;
      if (!o || o.visible === false) continue;
      const hitLid = pickLocalId.get(o);
      if (hitLid === lid || rootLid(hitLid) === myRoot) continue;  // the prim itself / its linkset
      return true;
    }
    return false;
  }

  function rescan() {
    const cam = camera.position;
    const cands = [];
    for (const [lid, list] of faces) {
      const mesh = meshFor(lid);
      if (!mesh) continue;
      for (const entry of list) {
        const local = faceCornersLocal(mesh.geometry, entry.face);
        if (!local) continue;
        const wc = worldCorners(mesh, local);
        _c.set(0, 0, 0); for (const p of wc) _c.add(p); _c.multiplyScalar(0.25);
        const dist = _c.distanceTo(cam);
        if (dist > (wantsPicture(entry) ? PICTURE_RANGE : MEDIA_RANGE)) continue;
        // Outward normal = down x right for tl, tr, br, bl seen from outside.
        _a.copy(wc[1]).sub(wc[0]);            // right
        _b.copy(wc[3]).sub(wc[0]);            // down
        _n.crossVectors(_b, _a);
        if (_n.dot(_v.copy(cam).sub(_c)) <= 0) continue;   // seen from behind
        cands.push({ lid, entry, local, wc, dist, center: _c.clone() });
      }
    }
    cands.sort((x, y) => x.dist - y.dist);
    const keep = new Set();
    const keepPictures = new Set();
    for (const c of cands) {
      const key = `${c.lid}:${c.entry.face}`;
      if (wantsPicture(c.entry)) {
        // A real texture in the scene: the depth buffer handles anything in front.
        if (keepPictures.size < PICTURE_MAX) { keepPictures.add(key); showPicture(key, c); }
        continue;
      }
      if (keep.size >= MEDIA_MAX) continue;
      if (occluded(c.lid, c.center, c.dist)) continue;
      keep.add(key);
      let a = active.get(key);
      if (!a || a.entry !== c.entry) {
        if (a) a.el.remove();
        const wWorld = c.wc[1].distanceTo(c.wc[0]) || 1;
        const hWorld = c.wc[3].distanceTo(c.wc[0]) || 1;
        const w = ELEMENT_WIDTH;
        const h = Math.max(64, Math.min(4096, Math.round(w * hWorld / wWorld)));
        a = { lid: c.lid, face: c.entry.face, entry: c.entry, el: makeElement(c.entry, w, h), w, h };
        active.set(key, a);
      }
      a.local = c.local;
    }
    for (const [key, a] of active) {
      if (!keep.has(key)) { a.el.remove(); active.delete(key); }
    }
    for (const [key, p] of pictures) {
      if (!keepPictures.has(key)) dropPicture(key, p);
    }
  }

  function dropAll(lid) {
    for (const [key, a] of active) if (a.lid === lid) { a.el.remove(); active.delete(key); }
    for (const [key, p] of pictures) if (p.lid === lid) dropPicture(key, p);
  }

  function place(a) {
    const mesh = meshFor(a.lid);
    if (!mesh || !a.local) { a.el.style.display = 'none'; return; }
    const W = renderer.domElement.clientWidth || window.innerWidth;
    const H = renderer.domElement.clientHeight || window.innerHeight;
    const wc = worldCorners(mesh, a.local);
    const pts = [];
    for (const p of wc) {
      _v.copy(p).applyMatrix4(camera.matrixWorldInverse);
      if (_v.z > -camera.near) { a.el.style.display = 'none'; return; }   // a corner behind the camera
      _v.copy(p).project(camera);
      pts.push({ x: (_v.x + 1) * 0.5 * W, y: (1 - _v.y) * 0.5 * H });
    }
    const m = quadMatrix3d(a.w, a.h, pts[0], pts[1], pts[2], pts[3]);
    if (!m) { a.el.style.display = 'none'; return; }
    a.el.style.transform = m;
    a.el.style.display = 'block';
  }

  return {
    setFaces(lid, list) {
      const clean = (list || []).filter((f) => f && Number.isInteger(f.face) && typeof f.url === 'string' && /^https?:\/\//i.test(f.url));
      if (clean.length) faces.set(lid, clean); else faces.delete(lid);
      dropAll(lid);
      lastScan = -Infinity;
    },
    remove(lid) {
      faces.delete(lid);
      dropAll(lid);
    },
    clear() {
      closeLightbox();
      faces.clear();
      for (const a of active.values()) a.el.remove();
      active.clear();
      for (const [key, p] of pictures) dropPicture(key, p);
    },
    // Show an already-loaded texture (a panel / poster in the world) full screen.
    viewTexture(texture, onClick) {
      const img = texture && texture.image;
      const w = img && (img.width || img.naturalWidth), h = img && (img.height || img.naturalHeight);
      if (!w || !h || w < 2) return false;
      // Draw it the way the face shows it: the bitmap is stored flipped (v=0 at its top) and
      // the face's repeat / offset / rotation (texture.matrix) maps geometry uv to texture uv.
      if (texture.matrixAutoUpdate) texture.updateMatrix();
      const m = texture.matrix.elements;   // column-major 3x3
      const n11 = m[0], n21 = m[1], n12 = m[3], n22 = m[4], n13 = m[6], n23 = m[7];
      let Wo = w * Math.hypot(n11, n21), Ho = h * Math.hypot(n12, n22);
      if (!(Wo >= 1) || !(Ho >= 1)) { Wo = w; Ho = h; }
      const k = Math.min(1, 2048 / Math.max(Wo, Ho));
      Wo = Math.max(1, Math.round(Wo * k)); Ho = Math.max(1, Math.round(Ho * k));
      const c = document.createElement('canvas');
      c.width = Wo; c.height = Ho;
      try {
        const ctx = c.getContext('2d');
        // output pixel (x, y) -> uv (x / Wo, 1 - y / Ho) -> texture uv -> bitmap pixel
        const toImage = new DOMMatrix([w * n11 / Wo, h * n21 / Wo, -w * n12 / Ho, -h * n22 / Ho,
          w * (n12 + n13), h * (n22 + n23)]);
        const pat = ctx.createPattern(img, 'repeat');
        pat.setTransform(toImage.inverse());
        ctx.fillStyle = pat;
        ctx.fillRect(0, 0, Wo, Ho);
      } catch { return false; }
      Object.assign(c.style, { maxWidth: '100vw', maxHeight: '100vh', objectFit: 'contain', background: '#fff' });
      showFull(c, null, onClick);
      return true;
    },
    // Nearest visible picture under a ready raycaster: {distance, lid} or null.
    // The quad sits just off the prim's face and is not in the pick roots, so
    // the selection (which is what openPicture goes by) can land on whatever
    // is behind it; this lets a click on the picture itself win.
    pictureHit(raycaster) {
      // The quads opt out of ordinary picking (mesh.raycast is a no-op), so test
      // them with the real Mesh raycast here.
      let best = null;
      for (const pic of pictures.values()) {
        if (!pic.mesh || !pic.mesh.visible || !pic.texture) continue;
        pic.mesh.updateMatrixWorld();
        const out = [];
        THREE.Mesh.prototype.raycast.call(pic.mesh, raycaster, out);
        if (out.length && (!best || out[0].distance < best.distance)) best = { distance: out[0].distance, lid: pic.lid };
      }
      return best;
    },
    // A click on a prim showing a picture opens the real page. True if it did.
    openPicture(lid) {
      for (const p of pictures.values()) {
        if (p.lid !== lid || !p.texture) continue;
        const pageUrl = p.entry.originalUrl || p.entry.url;
        if (openUrl) open(pageUrl); else showFull(p.entry.snapshot, pageUrl);
        return true;
      }
      return false;
    },
    update(t = now()) {
      if (!faces.size && !active.size && !pictures.size) return;
      if (t - lastScan >= RESCAN_MS) { lastScan = t; rescan(); }
      for (const a of active.values()) place(a);
    },
    get stats() { return { prims: faces.size, shown: active.size, pictures: pictures.size }; },
  };
}
