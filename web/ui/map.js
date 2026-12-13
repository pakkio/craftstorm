// World map window (M): find a region by name and teleport to it.
//
// "Grid" is the Hypergrid address the search and the jump go to; it defaults to
// the grid below. Find sends the viewer's MapNameRequest as "host:port:name",
// which a Hypergrid-enabled simulator answers by linking that region. Teleport
// is a region hop (relogin at "host:port:Region", see handleRegionTeleport in
// app.js). A grid equal to the one you logged in to is searched by plain name.

const DEFAULT_GRID = 'craft.edu3d.it:9203/';
const GRID_KEY = 'craftstorm.mapGrid';

let root, gridBox, findBox, list, status, coordBox;
let lastSearchGrid = '';
const nearby = new Map();   // "x,y" -> region, this grid's picture list
let showingNearby = false;
let autoJump = false;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// "http://Host:9203/" -> "host:9203"
function normGrid(v) {
  return (v || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
}
function loginGrid() {
  const li = document.getElementById('login-uri');
  return li ? normGrid(li.value) : '';
}
function currentGrid() { return normGrid(gridBox.value); }
function qualify(grid, name) {
  return !grid || grid === loginGrid() ? name : `${grid}:${name}`;
}

function setStatus(t) { status.textContent = t; }

// One card per region: its map tile, large, and the whole card teleports.
// Click the picture to land on that spot; click the name for the typed X Y Z
// (or the middle of the region).
function card(r) {
  const sx = r.sizeX || 256, sy = r.sizeY || 256;
  const c = el('div', 'map-card');
  c.style.cssText = 'display:flex;flex-direction:column;overflow:hidden;' +
    'background:#0a1014;color:#eee;border:1px solid #354;border-radius:8px;font:13px sans-serif;';
  const pic = el('div');
  pic.style.cssText = `position:relative;width:100%;aspect-ratio:${sx}/${sy};display:flex;align-items:center;` +
    'justify-content:center;color:#567;background:#12202a;cursor:crosshair;overflow:hidden;';
  // Map pictures are north-up: sim Y grows towards the top.
  const spot = (e) => {
    const b = pic.getBoundingClientRect();
    const unit = (v) => Math.min(0.999, Math.max(0.001, v));
    return [Math.round(unit((e.clientX - b.left) / b.width) * sx),
            Math.round(unit(1 - (e.clientY - b.top) / b.height) * sy)];
  };
  const mark = el('div');
  mark.style.cssText = 'position:absolute;z-index:1;display:none;pointer-events:none;transform:translate(-50%,-50%);' +
    'padding:2px 6px;border:2px solid #7f7;border-radius:10px;background:#000a;color:#7f7;white-space:nowrap;font-size:12px;';
  pic.appendChild(mark);
  pic.addEventListener('mousemove', (e) => {
    const b = pic.getBoundingClientRect(), [x, y] = spot(e);
    mark.textContent = `${x}, ${y}`;
    mark.style.left = `${e.clientX - b.left}px`;
    mark.style.top = `${e.clientY - b.top}px`;
    mark.style.display = 'block';
  });
  pic.addEventListener('mouseleave', () => { mark.style.display = 'none'; });
  pic.addEventListener('click', (e) => jump(r, spot(e)));
  // The grid's map service draws each 256 m cell from above, objects and all:
  // a large region is several of those side by side, north row first.
  const nx = Math.min(16, Math.max(1, Math.round(sx / 256))), ny = Math.min(16, Math.max(1, Math.round(sy / 256)));
  const note = el('span', null, 'no picture');
  pic.appendChild(note);
  for (let row = 0; row < ny; row++) {
    for (let col = 0; col < nx; col++) {
      const img = el('img');
      img.alt = '';
      img.loading = 'lazy';
      img.style.cssText = `position:absolute;left:${col * 100 / nx}%;top:${row * 100 / ny}%;width:${100 / nx}%;height:${100 / ny}%;`;
      img.addEventListener('load', () => note.remove());
      img.addEventListener('error', () => img.remove());
      img.src = `/maptile/${r.x + col}/${r.y + ny - 1 - row}?grid=${encodeURIComponent(loginGrid())}`;
      pic.appendChild(img);
    }
  }
  const name = el('button', 'tbtn map-name', r.agents ? `${r.name}  (${r.agents} here)` : r.name);
  name.title = `Teleport to ${r.name} (${sx} x ${sy} m, grid ${r.x},${r.y})`;
  name.style.cssText = 'padding:6px 8px;font-weight:bold;text-align:left;';
  c.append(pic, name);
  name.addEventListener('click', () => jump(r));
  return c;
}

function showResults(regions) {
  list.innerHTML = '';
  for (const r of [...regions].sort((a, b) => a.name.localeCompare(b.name))) list.appendChild(card(r));
}

function browse() {
  nearby.clear();
  showingNearby = true;
  list.innerHTML = '';
  setStatus('Loading regions…');
  window.craftSend?.({ type: 'map_browse' });
}

function find() {
  const q = findBox.value.trim();
  const grid = currentGrid();
  try { localStorage.setItem(GRID_KEY, gridBox.value.trim()); } catch {}
  lastSearchGrid = grid;
  if (!q && (!grid || grid === loginGrid())) { browse(); return; }
  showingNearby = false;
  // A bare grid with no name asks that grid for its default region.
  const query = q ? qualify(grid, q) : grid;
  if (query.length < 3) { setStatus('The grid only searches names of 3+ letters.'); return; }
  setStatus(`Searching ${grid || 'this grid'}…`);
  list.innerHTML = '';
  window.craftSend?.({ type: 'map_search', name: query });
  clearTimeout(find.t);
  find.t = setTimeout(() => setStatus('No answer from the grid (it matches names that start with the text).'), 5000);
}

function jump(r, point) {
  const c = point || coordBox.value.trim().split(/[\s,/]+/).filter(Boolean).map(Number);
  const ok = c.length >= 2 && c.every(Number.isFinite);
  setStatus(`Teleporting to ${r.name}…`);
  window.craftTeleportRegion?.(r.name, r.x, r.y, ok ? c[0] : (r.sizeX || 256) / 2,
                              ok ? c[1] : (r.sizeY || 256) / 2, ok && c[2] != null ? c[2] : null);
  close();
}

function open() {
  root.style.display = 'flex';
  findBox.focus();
  findBox.select();
  browse();
}
function close() { root.style.display = 'none'; if (document.activeElement) document.activeElement.blur(); }
function toggle() { root.style.display === 'flex' ? close() : open(); }

function build() {
  root = el('div');
  root.id = 'worldmap';
  root.setAttribute('aria-label', 'World map');
  root.style.cssText = 'display:none;position:fixed;top:60px;left:50%;transform:translateX(-50%);width:min(900px,94vw);' +
    'max-height:82vh;flex-direction:column;gap:6px;padding:10px;z-index:60;background:#0e1418ee;color:#ddd;' +
    'border:1px solid #354;border-radius:8px;font:13px sans-serif;';
  const head = el('div', null, 'Map — find a region and teleport (M or Esc closes)');
  head.style.cssText = 'font-weight:bold;display:flex;justify-content:space-between;';
  const x = el('button', 'tbtn', '✕'); x.addEventListener('click', close); head.appendChild(x);

  const inputCss = 'width:100%;box-sizing:border-box;padding:6px;border-radius:6px;border:1px solid #354;background:#0a1014;color:#eee;';
  gridBox = el('input'); gridBox.style.cssText = inputCss; gridBox.title = 'Hypergrid address, host:port';
  let saved = null; try { saved = localStorage.getItem(GRID_KEY); } catch {}
  gridBox.value = saved || DEFAULT_GRID;
  findBox = el('input'); findBox.style.cssText = inputCss; findBox.placeholder = 'Region name (3+ letters), Enter to find';
  coordBox = el('input'); coordBox.style.cssText = inputCss; coordBox.placeholder = 'Optional landing X Y Z (default 128 128 30)';
  const find_btn = el('button', 'tbtn', 'Find'); find_btn.addEventListener('click', find);
  const go_btn = el('button', 'tbtn', 'Find and go');
  go_btn.title = 'Search, and teleport to the first match';
  go_btn.addEventListener('click', () => { autoJump = true; find(); });
  const btns = el('div'); btns.style.cssText = 'display:flex;gap:6px;'; btns.append(find_btn, go_btn);
  list = el('div'); list.style.cssText = 'overflow:auto;min-height:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px;';
  status = el('div', null, ''); status.style.cssText = 'color:#9ab;font-size:12px;min-height:1em;';

  for (const box of [gridBox, findBox, coordBox]) {
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();   // typing must not trigger the game's hotkeys
      if (e.key === 'Enter') find();
      else if (e.key === 'Escape') close();
    });
  }
  root.append(head, el('label', null, 'Grid'), gridBox, el('label', null, 'Find'), findBox, coordBox, btns, status, list);
  document.body.appendChild(root);
}

function init() {
  build();
  // app.js forwards the grid's answer to a MapNameRequest.
  window.addEventListener('craft-mapblocks', (e) => {
    clearTimeout(find.t);
    const found = (e.detail || []).filter((r) => r.x || r.y);
    if (root.style.display !== 'flex') return;
    const go = autoJump; autoJump = false;
    if (found.length) {
      showResults(found);
      if (go) { jump(found[0]); return; }
      setStatus(`${found.length} region(s) — click a spot on a picture to land there.`);
    } else setStatus('No matching region.');
  });
  window.addEventListener('craft-mapbrowse', (e) => {
    if (!showingNearby || root.style.display !== 'flex') return;
    for (const r of e.detail || []) if (r.x || r.y) nearby.set(`${r.x},${r.y}`, r);
    showResults(nearby.values());
    setStatus(`${nearby.size} region(s) — click a spot on a picture to land there.`);
  });
  window.craftMap = { open, close, toggle };
  document.getElementById('map-btn')?.addEventListener('click', toggle);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
