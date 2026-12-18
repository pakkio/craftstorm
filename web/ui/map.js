// World map window (M): find a region by name and teleport to it.
//
// "Grid" is the Hypergrid address the search and the jump go to; it defaults to
// the grid below. Find sends the viewer's MapNameRequest as "host:port:name",
// which a Hypergrid-enabled simulator answers by linking that region. Teleport
// is a region hop (relogin at "host:port:Region", see handleRegionTeleport in
// app.js). A grid equal to the one you logged in to is searched by plain name.

const DEFAULT_GRID = 'craft.edu3d.it:9203/';
const GRID_KEY = 'craftstorm.mapGrid';
const PAGE_SIZE = 10;
const GRID_ALIASES = {
  craft: 'craft-world.org:8002',
  'craft-world': 'craft-world.org:8002',
  'craft-world:8002': 'craft-world.org:8002',
  craftsim: 'craft.edu3d.it:9203',
  edu3d: 'craft.edu3d.it:9203',
  osgrid: 'login.osgrid.org',
  kitely: 'grid.kitely.com:8002',
  wolf: 'grid.wolfterritories.org:8002',
};

let root, gridBox, findBox, findListEl, list, status, coordBox, pager, prevBtn, nextBtn, pageInfo;
let lastSearchGrid = '';
const nearby = new Map();   // "x,y" -> region, this grid's picture list
let allRegions = [];
let page = 0;
let lastSliceKey = '';
let showingNearby = false;
let autoJump = false;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// "http://Host:9203/" -> "host:9203" (also resolves aliases like "craft", "craftsim")
function normGrid(v) {
  const s = (v || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  return GRID_ALIASES[s] || s;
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

function renderPage(force = false) {
  const total = allRegions.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.max(0, Math.min(page, totalPages - 1));
  const start = page * PAGE_SIZE;
  const slice = allRegions.slice(start, start + PAGE_SIZE);
  const key = slice.map((r) => `${r.x},${r.y},${r.name},${r.agents || 0}`).join('|');

  if (force || key !== lastSliceKey) {
    lastSliceKey = key;
    list.innerHTML = '';
    for (const r of slice) list.appendChild(card(r));
    if (force) list.scrollTop = 0;
  }

  if (pager) {
    pager.style.display = total > PAGE_SIZE ? 'flex' : 'none';
    prevBtn.disabled = page <= 0;
    nextBtn.disabled = page >= totalPages - 1;
    pageInfo.textContent = total
      ? `Page ${page + 1} / ${totalPages} (${start + 1}–${start + slice.length} of ${total})`
      : '';
  }
}

function syncRegionAutocomplete(regions) {
  if (!findListEl) return;
  const seen = new Map();
  for (const r of regions || []) {
    const n = (typeof r === 'string' ? r : r?.name || '').trim();
    if (n && !seen.has(n.toLowerCase())) seen.set(n.toLowerCase(), n);
  }
  findListEl.innerHTML = '';
  for (const name of [...seen.values()].sort((a, b) => a.localeCompare(b))) {
    const opt = el('option');
    opt.value = name;
    findListEl.appendChild(opt);
  }
}

function showResults(regions, resetPage = true) {
  allRegions = [...regions].sort((a, b) => a.name.localeCompare(b.name));
  syncRegionAutocomplete(allRegions);
  if (resetPage) page = 0;
  renderPage(resetPage);
}

function clearResults() {
  allRegions = [];
  page = 0;
  lastSliceKey = '';
  list.innerHTML = '';
  if (pager) pager.style.display = 'none';
}

function browse() {
  nearby.clear();
  showingNearby = true;
  clearResults();
  setStatus('Loading regions on current grid…');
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
  clearResults();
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
  const lg = loginGrid();
  if (lg) gridBox.value = lg;
  root.style.display = 'flex';
  window.craftWindows?.raise?.(root);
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
  const head = el('div', null, 'Map — current grid (Ctrl+M, M or Esc closes)');
  head.style.cssText = 'font-weight:bold;display:flex;justify-content:space-between;cursor:grab;user-select:none;';
  const x = el('button', 'tbtn', '✕'); x.addEventListener('click', close); head.appendChild(x);

  const inputCss = 'width:100%;box-sizing:border-box;padding:6px;border-radius:6px;border:1px solid #354;background:#0a1014;color:#eee;';
  gridBox = el('input'); gridBox.style.cssText = inputCss; gridBox.title = 'Hypergrid address, host:port';
  let saved = null; try { saved = localStorage.getItem(GRID_KEY); } catch {}
  gridBox.value = loginGrid() || saved || DEFAULT_GRID;
  findBox = el('input'); findBox.style.cssText = inputCss; findBox.placeholder = 'Region name (3+ letters), Enter to find';
  findListEl = el('datalist'); findListEl.id = 'map-region-ac';
  findBox.setAttribute('list', 'map-region-ac');
  coordBox = el('input'); coordBox.style.cssText = inputCss; coordBox.placeholder = 'Optional landing X Y Z (default 128 128 30)';
  const find_btn = el('button', 'tbtn', 'Find'); find_btn.addEventListener('click', find);
  const go_btn = el('button', 'tbtn', 'Find and go');
  go_btn.title = 'Search, and teleport to the first match';
  go_btn.addEventListener('click', () => { autoJump = true; find(); });
  const btns = el('div'); btns.style.cssText = 'display:flex;gap:6px;'; btns.append(find_btn, go_btn);
  pager = el('div');
  pager.style.cssText = 'display:none;align-items:center;justify-content:space-between;gap:8px;';
  prevBtn = el('button', 'tbtn', '◀ Prev');
  prevBtn.type = 'button';
  prevBtn.addEventListener('click', () => { if (page > 0) { page--; renderPage(true); } });
  pageInfo = el('span');
  pageInfo.style.cssText = 'color:#9ab;font-size:12px;';
  nextBtn = el('button', 'tbtn', 'Next ▶');
  nextBtn.type = 'button';
  nextBtn.addEventListener('click', () => {
    const totalPages = Math.max(1, Math.ceil(allRegions.length / PAGE_SIZE));
    if (page < totalPages - 1) { page++; renderPage(true); }
  });
  pager.append(prevBtn, pageInfo, nextBtn);
  list = el('div'); list.style.cssText = 'overflow:auto;min-height:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px;';
  status = el('div', null, ''); status.style.cssText = 'color:#9ab;font-size:12px;min-height:1em;';

  for (const box of [gridBox, findBox, coordBox]) {
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();   // typing must not trigger the game's hotkeys
      if (e.key === 'Enter') find();
      else if (e.key === 'Escape') close();
      else if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.code === 'KeyM') { e.preventDefault(); close(); }
    });
  }
  root.append(head, el('label', null, 'Grid'), gridBox, el('label', null, 'Find'), findBox, findListEl, coordBox, btns, status, pager, list);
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
    showResults(nearby.values(), false);
    setStatus(`${nearby.size} region(s) — click a spot on a picture to land there.`);
  });
  window.craftMap = { open, close, toggle };
  // Join the window system (ui/windows.js): drag by the title, resize corner,
  // focus and z-order like the other windows.
  const adopt = () => window.craftWindows?.adopt?.(root, { title: 'Map', handle: root.firstChild });
  if (window.craftWindows) adopt(); else window.addEventListener('load', adopt, { once: true });
  document.getElementById('map-btn')?.addEventListener('click', toggle);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
