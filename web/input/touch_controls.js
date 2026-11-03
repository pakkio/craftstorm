// On-screen controls for phones and tablets: a thumb-stick (left), a look pad
// (right half of the screen) and jump / fly / descend buttons.
//
// This module owns no game state. It drives the same functions the keyboard
// does (setMoveKey, setFlying, the yaw/pitch the mouse changes), handed in by
// app.js, so the key latches, double-tap run and the 100 ms move heartbeat all
// behave exactly as they do from a keyboard.

export const STICK_DEADZONE = 0.25;   // fraction of the stick radius that does nothing
export const STICK_RUN = 0.9;         // pushed this far forward = run
export const LOOK_RATE = 0.005;       // radians per CSS pixel dragged (the mouse uses 0.0025)

// Stick position (-1..1 each way, y positive = up on screen) -> held keys.
// Up/down are W/S, left/right are A/D (which turn, as on the keyboard). The
// deadzone is applied per axis so a thumb resting slightly off-centre does not
// start the avatar turning while it walks straight.
export function stickToKeys(x, y) {
  const len = Math.hypot(x, y);
  if (len < STICK_DEADZONE) return { w: false, s: false, a: false, d: false, shift: false };
  const k = { w: false, s: false, a: false, d: false, shift: false };
  if (y > STICK_DEADZONE) k.w = true;
  else if (y < -STICK_DEADZONE) k.s = true;
  if (x < -STICK_DEADZONE) k.a = true;
  else if (x > STICK_DEADZONE) k.d = true;
  k.shift = k.w && len >= STICK_RUN;
  return k;
}

// Is this a touch-first device? `?touchui=1` forces it on, `?touchui=0` off.
export function wantsTouchUI(win = globalThis.window) {
  try {
    const q = new URLSearchParams(win.location.search).get('touchui');
    if (q === '1') return true;
    if (q === '0') return false;
    return !!win.matchMedia?.('(pointer: coarse)').matches;
  } catch { return false; }
}

const CSS = `
#touch-ui { position: fixed; inset: 0; z-index: 40; pointer-events: none; display: none;
  -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
#touch-ui.on { display: block; }
#touch-ui * { touch-action: none; }
#touch-look { position: absolute; top: 0; right: 0; bottom: 0; width: 50%; pointer-events: auto; }
#touch-stick { position: absolute; left: max(24px, env(safe-area-inset-left)); bottom: max(28px, env(safe-area-inset-bottom));
  width: 140px; height: 140px; border-radius: 50%; pointer-events: auto;
  background: rgba(20,30,40,.35); border: 2px solid rgba(180,210,235,.35); }
#touch-knob { position: absolute; left: 50%; top: 50%; width: 56px; height: 56px; margin: -28px 0 0 -28px; border-radius: 50%;
  background: rgba(200,225,245,.55); border: 2px solid rgba(255,255,255,.5); }
#touch-buttons { position: absolute; right: max(18px, env(safe-area-inset-right)); bottom: max(28px, env(safe-area-inset-bottom));
  display: flex; flex-direction: column; gap: 12px; align-items: flex-end; pointer-events: none; }
#touch-buttons button { pointer-events: auto; width: 64px; height: 64px; border-radius: 50%; font: 600 12px system-ui, sans-serif;
  color: #eaf3fb; background: rgba(20,30,40,.5); border: 2px solid rgba(180,210,235,.4); }
#touch-buttons button.held, #touch-buttons button.active { background: rgba(70,160,109,.75); }
`;

function el(doc, tag, id, text) {
  const e = doc.createElement(tag);
  if (id) e.id = id;
  if (text) e.textContent = text;
  return e;
}

// createTouchControls({ document, setMoveKey, setFlying, isFlying, look, jump, onFirstTouch })
//   setMoveKey(name, down)  name: 'w'|'a'|'s'|'d'|'space'|'shift'|'pgdn'
//   look(dx, dy)            CSS pixels dragged since the last event
//   jump()                  one hop when grounded (same flag the Space key sets)
export function createTouchControls(opts) {
  const doc = opts.document || globalThis.document;
  const { setMoveKey, setFlying, isFlying, look, jump } = opts;
  const held = { w: false, s: false, a: false, d: false, shift: false };
  let root = null, stick, knob, lookPad, btnFly, btnDown, btnJump;
  let active = false;
  let stickPointer = null, lookPointer = null, lookLast = null;

  function applyKeys(next) {
    for (const name of Object.keys(held)) {
      if (held[name] !== next[name]) {
        held[name] = next[name];
        setMoveKey(name, next[name]);
      }
    }
  }
  function releaseAll() {
    applyKeys({ w: false, s: false, a: false, d: false, shift: false });
    setMoveKey('space', false);
    setMoveKey('pgdn', false);
    stickPointer = lookPointer = lookLast = null;
    if (knob) knob.style.transform = '';
  }

  function stickMove(e) {
    const r = stick.getBoundingClientRect();
    const radius = r.width / 2;
    let dx = (e.clientX - (r.left + radius)) / radius;
    let dy = -(e.clientY - (r.top + radius)) / radius;
    const len = Math.hypot(dx, dy);
    if (len > 1) { dx /= len; dy /= len; }
    knob.style.transform = `translate(${dx * radius * 0.6}px, ${-dy * radius * 0.6}px)`;
    applyKeys(stickToKeys(dx, dy));
  }

  function build() {
    if (root) return;
    const style = doc.createElement('style');
    style.textContent = CSS;
    doc.head.appendChild(style);
    root = el(doc, 'div', 'touch-ui');
    lookPad = el(doc, 'div', 'touch-look');
    stick = el(doc, 'div', 'touch-stick');
    knob = el(doc, 'div', 'touch-knob');
    stick.appendChild(knob);
    const buttons = el(doc, 'div', 'touch-buttons');
    btnFly = el(doc, 'button', 'touch-fly', 'Fly');
    btnDown = el(doc, 'button', 'touch-down', 'Down');
    btnJump = el(doc, 'button', 'touch-jump', 'Jump');
    buttons.append(btnFly, btnDown, btnJump);
    root.append(lookPad, stick, buttons);
    doc.body.appendChild(root);

    stick.addEventListener('pointerdown', (e) => {
      if (stickPointer !== null) return;
      stickPointer = e.pointerId;
      stick.setPointerCapture?.(e.pointerId);
      stickMove(e);
      e.preventDefault();
    });
    stick.addEventListener('pointermove', (e) => { if (e.pointerId === stickPointer) stickMove(e); });
    const stickEnd = (e) => {
      if (e.pointerId !== stickPointer) return;
      stickPointer = null;
      knob.style.transform = '';
      applyKeys({ w: false, s: false, a: false, d: false, shift: false });
    };
    stick.addEventListener('pointerup', stickEnd);
    stick.addEventListener('pointercancel', stickEnd);

    lookPad.addEventListener('pointerdown', (e) => {
      if (lookPointer !== null) return;
      lookPointer = e.pointerId;
      lookLast = [e.clientX, e.clientY];
      lookPad.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    lookPad.addEventListener('pointermove', (e) => {
      if (e.pointerId !== lookPointer || !lookLast) return;
      look(e.clientX - lookLast[0], e.clientY - lookLast[1]);
      lookLast = [e.clientX, e.clientY];
    });
    const lookEnd = (e) => { if (e.pointerId === lookPointer) { lookPointer = null; lookLast = null; } };
    lookPad.addEventListener('pointerup', lookEnd);
    lookPad.addEventListener('pointercancel', lookEnd);

    // Jump behaves like holding Space: a hop on the ground, ascend in flight.
    const jumpOn = (e) => { btnJump.classList.add('held'); setMoveKey('space', true); if (!isFlying()) jump(); e.preventDefault(); };
    const jumpOff = () => { btnJump.classList.remove('held'); setMoveKey('space', false); };
    btnJump.addEventListener('pointerdown', jumpOn);
    btnJump.addEventListener('pointerup', jumpOff);
    btnJump.addEventListener('pointercancel', jumpOff);
    btnJump.addEventListener('pointerleave', jumpOff);

    const downOn = (e) => { btnDown.classList.add('held'); setMoveKey('pgdn', true); e.preventDefault(); };
    const downOff = () => { btnDown.classList.remove('held'); setMoveKey('pgdn', false); };
    btnDown.addEventListener('pointerdown', downOn);
    btnDown.addEventListener('pointerup', downOff);
    btnDown.addEventListener('pointercancel', downOff);
    btnDown.addEventListener('pointerleave', downOff);

    btnFly.addEventListener('click', () => { setFlying(!isFlying()); refresh(); });
  }

  function refresh() {
    if (!root) return;
    const f = !!isFlying();
    btnFly.classList.toggle('active', f);
    btnFly.textContent = f ? 'Land' : 'Fly';
    btnDown.style.display = f ? '' : 'none';
  }

  return {
    // Show or hide the controls. Hiding releases every key they were holding,
    // so logging out mid-drag cannot leave the avatar walking.
    setActive(on) {
      on = !!on;
      if (on === active) return;
      active = on;
      if (on) { build(); root.classList.add('on'); refresh(); }
      else { releaseAll(); root?.classList.remove('on'); }
    },
    refresh,
    get active() { return active; },
  };
}
