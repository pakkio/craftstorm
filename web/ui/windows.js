// Window manager for the HUD panels: every panel is a window you can drag by
// its header, close with the x, and reopen from the dock at the top of the
// screen. All start closed; position and open/closed are remembered.
//
// It never touches the panels' content or app.js's own show/hide logic. A
// closed window gets `display: none !important`, an open one is forced visible
// with `!important` (so a window opened from the dock appears even before app.js
// has anything to put in it). The header is a CSS pseudo-element (see index.html),
// so app.js can keep rebuilding a panel with innerHTML without wiping it; drags
// are recognised by hit-testing the pointer against the panel's top strip.

const STORE_KEY = 'craftstorm_windows';

// kind 'bar'  : full-width header strip with a close x (text panels)
// kind 'row'  : grip on the left of a horizontal toolbar
// kind 'col'  : grip on top of a vertical pad
const WINDOWS = [
  { id: 'chatlog',      title: 'Chat',      kind: 'bar', dock: false },
  { id: 'implog',       title: 'IMs',       kind: 'bar', dock: true },
  { id: 'voice-roster', title: 'Voice',     kind: 'bar', dock: false },
  { id: 'nearby-av',    title: 'People',    kind: 'bar', dock: false },
  { id: 'friends-panel', title: 'Friends',  kind: 'bar', dock: false },
  { id: 'history-win',  title: 'History',  kind: 'bar', dock: false },
  { id: 'toolbar',      title: 'Tools',     kind: 'row', dock: true },
  { id: 'campad',       title: 'Camera',    kind: 'col', dock: true },
  { id: 'inventory',    title: 'Inventory', kind: 'bar', dock: false },
  { id: 'editor',       title: 'Edit',      kind: 'bar', dock: false },
];
const BAR_H = 26;   // keep in step with .win-bar::before in index.html
const GRIP = 18;

function load() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; }
}
function save(state) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch {}
}

function init() {
  const state = load();
  const wins = [];
  let zTop = 40;

  const dock = document.createElement('div');
  dock.id = 'win-dock';
  dock.setAttribute('role', 'toolbar');
  dock.setAttribute('aria-label', 'Windows');
  document.body.appendChild(dock);

  for (const def of WINDOWS) {
    const el = document.getElementById(def.id);
    if (!el) continue;
    const w = { def, el, open: false, btn: null };
    wins.push(w);

    el.classList.add('win', def.kind === 'bar' ? 'win-bar' : def.kind === 'row' ? 'win-grip-row' : 'win-grip-col');
    el.setAttribute('data-win-title', def.title);

    const saved = state[def.id] || {};
    if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) place(el, saved.x, saved.y);
    setOpen(w, !!saved.open, false);

    if (def.dock !== false) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dock-btn';
      btn.textContent = def.title;
      btn.title = `Show or hide the ${def.title} window`;
      btn.setAttribute('aria-pressed', 'false');
      btn.addEventListener('click', () => { setOpen(w, !w.open, true); if (w.open) raise(el); });
      dock.appendChild(btn);
      w.btn = btn;
    }

    el.addEventListener('pointerdown', (e) => onDown(e, w));
  }

  function persist() {
    const out = {};
    for (const w of wins) {
      const r = w.el.style;
      out[w.def.id] = {
        open: w.open,
        x: r.left ? parseFloat(r.left) : undefined,
        y: r.top ? parseFloat(r.top) : undefined,
      };
    }
    save(out);
  }

  function setOpen(w, open, doSave) {
    w.open = open;
    w.el.classList.toggle('win-closed', !open);
    w.el.classList.toggle('win-open', open);
    if (w.btn) {
      w.btn.classList.toggle('on', open);
      w.btn.setAttribute('aria-pressed', open ? 'true' : 'false');
    }
    if (open) clampIntoView(w.el);
    if (doSave) persist();
  }

  function place(el, x, y) {
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  }

  function raise(el) { el.style.zIndex = String(++zTop); }

  function clampIntoView(el) {
    if (!el.style.left) return;           // never moved: leave it where CSS put it
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    const x = Math.min(Math.max(0, r.left), Math.max(0, window.innerWidth - Math.min(r.width, 120)));
    const y = Math.min(Math.max(0, r.top), Math.max(0, window.innerHeight - 30));
    place(el, x, y);
  }

  // Which part of the panel did the pointer land on?
  function zone(e, w) {
    if (e.target !== w.el) return null;   // a child (button, input, text) got it
    const r = w.el.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    if (w.def.kind === 'bar') {
      if (dy > BAR_H) return null;
      return dx > r.width - 34 ? 'close' : 'drag';
    }
    if (w.def.kind === 'row') return dx <= GRIP ? 'drag' : null;
    return dy <= GRIP ? 'drag' : null;
  }

  function onDown(e, w) {
    if (e.button !== 0) return;
    raise(w.el);
    const z = zone(e, w);
    if (!z) return;
    e.preventDefault();
    e.stopPropagation();
    if (z === 'close') { setOpen(w, false, true); return; }

    const r = w.el.getBoundingClientRect();
    const offX = e.clientX - r.left, offY = e.clientY - r.top;
    place(w.el, r.left, r.top);
    w.el.classList.add('win-dragging');
    try { w.el.setPointerCapture(e.pointerId); } catch {}
    const move = (ev) => {
      const x = Math.min(Math.max(0, ev.clientX - offX), window.innerWidth - 40);
      const y = Math.min(Math.max(0, ev.clientY - offY), window.innerHeight - 24);
      place(w.el, x, y);
    };
    const up = () => {
      w.el.classList.remove('win-dragging');
      w.el.removeEventListener('pointermove', move);
      w.el.removeEventListener('pointerup', up);
      w.el.removeEventListener('pointercancel', up);
      persist();
    };
    w.el.addEventListener('pointermove', move);
    w.el.addEventListener('pointerup', up);
    w.el.addEventListener('pointercancel', up);
  }

  // Show the cursor hint only over the draggable strip.
  document.addEventListener('pointermove', (e) => {
    if (e.buttons) return;
    for (const w of wins) {
      if (!w.open) continue;
      w.el.classList.toggle('win-over-handle', zone(e, w) !== null);
    }
  }, { passive: true });

  window.addEventListener('resize', () => { for (const w of wins) if (w.open) clampIntoView(w.el); });

  // Programmatic open/close (Ctrl+I toggles the inventory, see app.js).
  // An 'open' event lets a window load its content lazily on first show.
  window.craftWindows = {
    toggle(id) {
      const w = wins.find((x) => x.def.id === id);
      if (!w) return;
      setOpen(w, !w.open, true);
      if (w.open) { raise(w.el); w.el.dispatchEvent(new CustomEvent('win-open')); }
    },
    isOpen(id) { return !!wins.find((x) => x.def.id === id && x.open); },
  };
  // Opening from the dock fires the same event.
  for (const w of wins) w.btn?.addEventListener('click', () => { if (w.open) w.el.dispatchEvent(new CustomEvent('win-open')); });

  // The dock stays out of the way of the login card.
  const login = document.getElementById('login');
  const syncDock = () => {
    const loggedIn = !login || getComputedStyle(login).display === 'none';
    document.body.classList.toggle('logged-in', loggedIn);
    dock.classList.toggle('show', loggedIn);
  };
  syncDock();
  if (login) new MutationObserver(syncDock).observe(login, { attributes: true, attributeFilter: ['style', 'class'] });
}

// Always-on frame-rate chip, independent of the Info window (which starts
// closed). Counts real animation frames of this page, so it reports what the
// user actually sees, including time lost to GPU waits.
function initFps() {
  const chip = document.createElement('div');
  chip.id = 'fps-chip';
  chip.title = 'Frames per second (real, measured in the browser)';
  chip.textContent = 'FPS --';
  document.body.appendChild(chip);
  let frames = 0, last = performance.now();
  const tick = (now) => {
    frames++;
    const dt = now - last;
    if (dt >= 500) {
      const fps = frames * 1000 / dt;
      chip.textContent = `FPS ${Math.round(fps)}`;
      chip.dataset.level = fps >= 30 ? 'good' : fps >= 15 ? 'ok' : 'bad';
      frames = 0; last = now;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { init(); initFps(); });
else { init(); initFps(); }
