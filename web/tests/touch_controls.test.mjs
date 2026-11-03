import assert from 'node:assert/strict';
import test from 'node:test';
import { stickToKeys, wantsTouchUI, createTouchControls, STICK_DEADZONE, LOOK_RATE } from '../input/touch_controls.js';

test('stick inside the deadzone holds nothing', () => {
  assert.deepEqual(stickToKeys(0, 0), { w: false, s: false, a: false, d: false, shift: false });
  assert.deepEqual(stickToKeys(STICK_DEADZONE * 0.5, STICK_DEADZONE * 0.5).w, false);
});

test('stick directions map to W/S/A/D', () => {
  assert.equal(stickToKeys(0, 0.6).w, true);
  assert.equal(stickToKeys(0, -0.6).s, true);
  assert.equal(stickToKeys(-0.6, 0).a, true);
  assert.equal(stickToKeys(0.6, 0).d, true);
});

test('a thumb slightly off-axis walks straight without turning', () => {
  const k = stickToKeys(0.1, 0.8);
  assert.equal(k.w, true);
  assert.equal(k.a, false);
  assert.equal(k.d, false);
});

test('only a full forward push runs; backward never does', () => {
  assert.equal(stickToKeys(0, 0.6).shift, false);
  assert.equal(stickToKeys(0, 1).shift, true);
  assert.equal(stickToKeys(0, -1).shift, false);
});

test('wantsTouchUI honours the query override and coarse pointer', () => {
  const win = (search, coarse) => ({ location: { search }, matchMedia: () => ({ matches: coarse }) });
  assert.equal(wantsTouchUI(win('', true)), true);
  assert.equal(wantsTouchUI(win('', false)), false);
  assert.equal(wantsTouchUI(win('?touchui=1', false)), true);
  assert.equal(wantsTouchUI(win('?touchui=0', true)), false);
  assert.equal(wantsTouchUI({}), false);
});

// --- minimal DOM -----------------------------------------------------------
class FakeEl {
  constructor(tag) {
    this.tag = tag; this.children = []; this.listeners = {}; this.style = {};
    this.textContent = ''; this.id = '';
    const set = new Set();
    this.classList = { add: (c) => set.add(c), remove: (c) => set.delete(c), has: (c) => set.has(c),
      toggle: (c, on) => (on ? set.add(c) : set.delete(c)) };
  }
  append(...c) { this.children.push(...c); }
  appendChild(c) { this.children.push(c); return c; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  setPointerCapture() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 140, height: 140 }; }
  fire(t, ev = {}) { for (const f of this.listeners[t] || []) f({ pointerId: 1, preventDefault() {}, ...ev }); }
}
function makeDoc() {
  const doc = { head: new FakeEl('head'), body: new FakeEl('body'), els: {} };
  doc.createElement = (tag) => {
    const e = new FakeEl(tag);
    return new Proxy(e, { set(t, k, v) { t[k] = v; if (k === 'id' && v) doc.els[v] = e; return true; } });
  };
  return doc;
}
function harness() {
  const doc = makeDoc();
  const log = [];
  let flying = false;
  const tc = createTouchControls({
    document: doc,
    setMoveKey: (n, d) => log.push([n, d]),
    setFlying: (on) => { flying = on; log.push(['fly', on]); },
    isFlying: () => flying,
    jump: () => log.push(['jump']),
    look: (dx, dy) => log.push(['look', dx, dy]),
  });
  return { doc, log, tc };
}

test('controls stay out of the DOM until activated', () => {
  const { doc, tc } = harness();
  assert.equal(doc.body.children.length, 0);
  tc.setActive(true);
  assert.equal(doc.body.children.length, 1);
  assert.ok(doc.els['touch-stick']);
});

test('dragging the stick forward holds W; releasing lets go', () => {
  const { doc, log, tc } = harness();
  tc.setActive(true);
  const stick = doc.els['touch-stick'];
  stick.fire('pointerdown', { clientX: 70, clientY: 20 });   // centre x, near the top
  assert.deepEqual(log.filter(([n]) => n === 'w'), [['w', true]]);
  stick.fire('pointerup');
  assert.deepEqual(log.filter(([n]) => n === 'w'), [['w', true], ['w', false]]);
});

test('moving within the same direction does not re-send the key', () => {
  const { doc, log, tc } = harness();
  tc.setActive(true);
  const stick = doc.els['touch-stick'];
  stick.fire('pointerdown', { clientX: 70, clientY: 30 });
  stick.fire('pointermove', { clientX: 72, clientY: 28 });
  stick.fire('pointermove', { clientX: 68, clientY: 31 });
  assert.equal(log.filter(([n]) => n === 'w').length, 1);
});

test('a second finger on the stick is ignored', () => {
  const { doc, log, tc } = harness();
  tc.setActive(true);
  const stick = doc.els['touch-stick'];
  stick.fire('pointerdown', { pointerId: 1, clientX: 70, clientY: 20 });
  stick.fire('pointermove', { pointerId: 2, clientX: 70, clientY: 130 });   // would be backward
  assert.equal(log.filter(([n]) => n === 's').length, 0);
});

test('look pad reports the drag delta', () => {
  const { doc, log, tc } = harness();
  tc.setActive(true);
  const pad = doc.els['touch-look'];
  pad.fire('pointerdown', { clientX: 300, clientY: 200 });
  pad.fire('pointermove', { clientX: 310, clientY: 195 });
  pad.fire('pointermove', { clientX: 312, clientY: 195 });
  assert.deepEqual(log.filter(([n]) => n === 'look'), [['look', 10, -5], ['look', 2, 0]]);
  assert.ok(LOOK_RATE > 0);
});

test('jump holds space and hops only when grounded', () => {
  const { doc, log, tc } = harness();
  tc.setActive(true);
  const jump = doc.els['touch-jump'];
  jump.fire('pointerdown');
  jump.fire('pointerup');
  assert.deepEqual(log, [['space', true], ['jump'], ['space', false]]);
  log.length = 0;
  doc.els['touch-fly'].fire('click');       // now flying
  log.length = 0;
  jump.fire('pointerdown');
  jump.fire('pointerup');
  assert.deepEqual(log, [['space', true], ['space', false]]);   // ascend, no hop
});

test('fly button toggles flight and shows the descend button only in flight', () => {
  const { doc, tc } = harness();
  tc.setActive(true);
  const fly = doc.els['touch-fly'], down = doc.els['touch-down'];
  assert.equal(fly.textContent, 'Fly');
  assert.equal(down.style.display, 'none');
  fly.fire('click');
  assert.equal(fly.textContent, 'Land');
  assert.equal(down.style.display, '');
  assert.equal(fly.classList.has('active'), true);
});

test('deactivating releases every held key', () => {
  const { doc, log, tc } = harness();
  tc.setActive(true);
  doc.els['touch-stick'].fire('pointerdown', { clientX: 70, clientY: 5 });   // forward + run
  doc.els['touch-down'].fire('pointerdown');
  log.length = 0;
  tc.setActive(false);
  const released = new Set(log.filter(([, d]) => d === false).map(([n]) => n));
  for (const k of ['w', 'shift', 'space', 'pgdn']) assert.ok(released.has(k), `${k} released`);
  assert.equal(log.some(([, d]) => d === true), false);
});

test('activating twice builds the controls once', () => {
  const { doc, tc } = harness();
  tc.setActive(true); tc.setActive(false); tc.setActive(true);
  assert.equal(doc.body.children.length, 1);
});
