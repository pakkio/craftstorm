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
//    by the bridge) gets a placeholder with its address that opens a new tab.

export const MEDIA_RANGE = 30;
export const MEDIA_MAX = 6;
export const RESCAN_MS = 400;
const ELEMENT_WIDTH = 1024;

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
                                    pickRoots, pickLocalId, intersect, proxyLayer = 1 }) {
  const layer = document.createElement('div');
  layer.id = 'media-layer';
  layer.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;';
  container.appendChild(layer);

  const faces = new Map();   // localId -> [{face, url, frameable, ...}]
  const active = new Map();  // `${lid}:${face}` -> {lid, face, entry, el, w, h, corners}
  let lastScan = 0;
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
        if (dist > MEDIA_RANGE) continue;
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
    for (const c of cands) {
      if (keep.size >= MEDIA_MAX) break;
      if (occluded(c.lid, c.center, c.dist)) continue;
      const key = `${c.lid}:${c.entry.face}`;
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
      for (const [key, a] of active) if (a.lid === lid) { a.el.remove(); active.delete(key); }
      lastScan = 0;
    },
    remove(lid) {
      faces.delete(lid);
      for (const [key, a] of active) if (a.lid === lid) { a.el.remove(); active.delete(key); }
    },
    clear() {
      faces.clear();
      for (const a of active.values()) a.el.remove();
      active.clear();
    },
    update(now = performance.now()) {
      if (!faces.size && !active.size) return;
      if (now - lastScan >= RESCAN_MS) { lastScan = now; rescan(); }
      for (const a of active.values()) place(a);
    },
    get stats() { return { prims: faces.size, shown: active.size }; },
  };
}
