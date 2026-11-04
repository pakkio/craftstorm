// World map window (Ctrl+M): find a region by name and teleport to it.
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

function showResults(regions, grid) {
  list.innerHTML = '';
  for (const r of regions) {
    const row = el('div', 'map-row');
    const label = el('span', 'map-name', r.name);
    label.title = `grid position ${r.x},${r.y}`;
    const go = el('button', 'tbtn', 'Teleport');
    go.addEventListener('click', () => jump(r));
    row.append(label, el('span', 'map-pos', `${r.x},${r.y}`), go);
    list.appendChild(row);
  }
}

function find() {
  const q = findBox.value.trim();
  const grid = currentGrid();
  try { localStorage.setItem(GRID_KEY, gridBox.value.trim()); } catch {}
  lastSearchGrid = grid;
  if (!q && !grid) { setStatus('Type a region name.'); return; }
  // A bare grid with no name asks that grid for its default region.
  const query = q ? qualify(grid, q) : grid;
  if (query.length < 3) { setStatus('The grid only searches names of 3+ letters.'); return; }
  setStatus(`Searching ${grid || 'this grid'}…`);
  list.innerHTML = '';
  window.craftSend?.({ type: 'map_search', name: query });
  clearTimeout(find.t);
  find.t = setTimeout(() => setStatus('No answer from the grid (it matches names that start with the text).'), 5000);
}

function jump(r) {
  const c = coordBox.value.trim().split(/[\s,/]+/).filter(Boolean).map(Number);
  const ok = c.length >= 2 && c.every(Number.isFinite);
  setStatus(`Teleporting to ${r.name}…`);
  window.craftTeleportRegion?.(r.name, r.x, r.y, ok ? c[0] : null, ok ? c[1] : null, ok && c[2] != null ? c[2] : null);
  close();
}

function open() {
  root.style.display = 'flex';
  findBox.focus();
  findBox.select();
}
function close() { root.style.display = 'none'; if (document.activeElement) document.activeElement.blur(); }
function toggle() { root.style.display === 'flex' ? close() : open(); }

function build() {
  root = el('div');
  root.id = 'worldmap';
  root.setAttribute('aria-label', 'World map');
  root.style.cssText = 'display:none;position:fixed;top:60px;left:50%;transform:translateX(-50%);width:min(460px,92vw);' +
    'max-height:70vh;flex-direction:column;gap:6px;padding:10px;z-index:60;background:#0e1418ee;color:#ddd;' +
    'border:1px solid #354;border-radius:8px;font:13px sans-serif;';
  const head = el('div', null, 'Map — find a region and teleport (Ctrl+M closes)');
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
  list = el('div'); list.style.cssText = 'overflow:auto;display:flex;flex-direction:column;gap:3px;';
  status = el('div', null, ''); status.style.cssText = 'color:#9ab;font-size:12px;min-height:1em;';

  for (const box of [gridBox, findBox, coordBox]) {
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();   // typing must not trigger the game's hotkeys
      if (e.key === 'Enter') find();
      else if (e.key === 'Escape') close();
      else if (e.ctrlKey && e.code === 'KeyM') { e.preventDefault(); close(); }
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
      showResults(found, lastSearchGrid);
      if (go) { jump(found[0]); return; }
      setStatus(`${found.length} region(s) — click Teleport.`);
    } else setStatus('No matching region.');
  });
  window.craftMap = { open, close, toggle };
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
