import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from '../vendor/three.module.js';
import { createXRInput } from '../input/xr_controls.js';
import { layoutPanel, hitButton, wrapText, keyboardRows, PANEL_WIDTH, PANEL_HEIGHT } from '../ui/xr_panel.js';
import { createXRMode } from '../scene/xr_mode.js';

const pad = ({ x = 0, y = 0, trigger = 0, grip = false, click = false, one = false, two = false } = {}) => ({
  axes: [0, 0, x, y],
  buttons: [{ value: trigger, pressed: trigger > 0.5 }, { value: +grip, pressed: grip }, {}, { pressed: click },
    { pressed: one }, { pressed: two }],
});
const hands = (left, right) => [
  { handedness: 'left', targetRayMode: 'tracked-pointer', targetRaySpace: 'L', gamepad: pad(left) },
  { handedness: 'right', targetRayMode: 'tracked-pointer', targetRaySpace: 'R', gamepad: pad(right) },
];

test('left stick is W S A D, one direction at a time', () => {
  const input = createXRInput();
  let c = input.update(hands({ y: -0.7 }, {}));
  assert.deepEqual([c.w, c.s, c.a, c.d], [true, false, false, false]);
  c = input.update(hands({ x: -0.9, y: -0.3 }, {}));
  assert.deepEqual([c.w, c.a, c.d], [false, true, false]);
  c = input.update(hands({ x: 0.9 }, {}));
  assert.deepEqual([c.a, c.d], [false, true]);
});

test('double pushes change the speed gear, which stays', () => {
  const input = createXRInput();
  let t = 0;
  const push = (y) => { input.update(hands({ y }, {}), t); input.update(hands({}, {}), t + 100); t += 200; };
  const gear = () => input.update(hands({}, {}), t).gear;
  const double = (y) => { push(y); push(y); t += 1000; };
  push(-1); t += 1000; push(-1);                 // two slow pushes are not a double push
  assert.equal(gear(), 0);
  t += 1000; double(-1); assert.equal(gear(), 1);
  double(-1); assert.equal(gear(), 1);           // fast is the top
  double(1); assert.equal(gear(), 0);
  double(1); double(1); assert.equal(gear(), -1);
  input.reset();
  assert.equal(gear(), 0);
});

test('right stick turns once per push; buttons and triggers report presses, not holds', () => {
  const input = createXRInput();
  assert.equal(input.update(hands({}, { x: -0.9 })).snap, 1);
  assert.equal(input.update(hands({}, { x: -0.9 })).snap, 0);
  input.update(hands({}, {}));
  assert.equal(input.update(hands({}, { x: 0.9 })).snap, -1);
  let c = input.update(hands({ click: true }, { trigger: 0.9 }));
  assert.deepEqual([c.rightTrigger, c.leftTrigger, c.menu], [true, false, true]);
  c = input.update(hands({ click: true }, { trigger: 0.6 }));
  assert.deepEqual([c.rightTrigger, c.menu], [false, false]);
});

test('A teleports, B is chat, the grips fly, X or Y leaves', () => {
  const state = (left, right) => {
    const c = createXRInput().update(hands(left, right));
    return ['teleport', 'chat', 'flyUpHeld', 'flyDownHeld', 'leave'].filter((k) => c[k]);
  };
  assert.deepEqual(state({}, { one: true }), ['teleport']);
  assert.deepEqual(state({}, { two: true }), ['chat']);
  assert.deepEqual(state({ grip: true }, {}), ['flyUpHeld']);
  assert.deepEqual(state({}, { grip: true }), ['flyDownHeld']);
  assert.deepEqual(state({ one: true }, {}), ['leave']);
  assert.deepEqual(state({ two: true }, {}), ['leave']);
});

test('the chat keyboard fits the panel and types what is pressed', () => {
  let typed = '';
  const layout = layoutPanel({ title: 'Chat', lines: ['a', 'b'], input: 'x'.repeat(200),
    keys: keyboardRows(false, { type: (c) => { typed += c; } }) });
  for (const b of layout.buttons) assert.ok(b.x >= 0 && b.x + b.w <= PANEL_WIDTH + 0.01 && b.y + b.h <= PANEL_HEIGHT);
  assert.ok(layout.lines.at(-1).y + 40 <= layout.input.y);
  assert.ok(layout.input.y + layout.input.h <= layout.buttons[0].y);
  assert.ok(layout.input.text.length <= 52);
  for (const label of ['c', 'i', 'a', 'o', 'Space', '1']) layout.buttons.find((b) => b.label === label).press();
  assert.equal(typed, 'ciao 1');
  assert.ok(keyboardRows(true, {})[1][0].label === 'Q' && keyboardRows(true, {})[0][0].label === '!');
});

test('panel wraps text, keeps the newest chat lines and finds the pressed button', () => {
  assert.deepEqual(wrapText('aaa bbb ccc', 7), ['aaa bbb', 'ccc']);
  assert.deepEqual(wrapText('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`);
  const layout = layoutPanel({ title: 't', lines, tail: true, buttons: [{ label: 'a' }, { label: 'b' }] });
  assert.equal(layout.lines.at(-1).text, 'line 59');
  assert.ok(layout.lines.at(-1).y + 40 <= layout.buttons[0].y);
  const b = layout.buttons[1];
  assert.equal(hitButton(layout, (b.x + 5) / PANEL_WIDTH, 1 - (b.y + 5) / PANEL_HEIGHT), 1);
  assert.equal(hitButton(layout, 0.5, 0.9), -1);
});

// A headset made of plain objects, driving the real three.js math.
function rig({ head = [0.4, 1.7, -0.3] } = {}) {
  const calls = [];
  const state = { heading: 0, flying: false, loggedIn: true, ray: null, pointed: null };
  const app = {
    isLoggedIn: () => state.loggedIn,
    getHeading: () => state.heading,
    setHeading: (h) => { state.heading = h; },
    setMoveKey: (k, d) => calls.push(`key ${k} ${d}`),
    setFlying: (f) => { state.flying = f; },
    isFlying: () => state.flying,
    jump: () => calls.push('jump'),
    stand: () => calls.push('stand'),
    sitOrStand: () => calls.push('sit'),
    teleportPointed: () => calls.push('teleport'),
    setGear: () => {},
    say: (t) => calls.push(`say ${t}`),
    setPointerRay: (r) => { state.ray = r; },
    pointedDistance: () => state.pointed,
    touchPointed: () => calls.push('touch'),
    chatLines: () => ['Anna: hello'],
    notify: (t) => calls.push(t),
    report: () => {},
    enterVR: () => calls.push('enter'),
    leaveVR: () => calls.push('leave'),
  };
  const listeners = {};
  const session = {
    inputSources: hands({}, {}),
    addEventListener: (n, f) => { listeners[n] = f; },
    end: async () => { listeners.end(); },
  };
  const renderer = { xr: { setReferenceSpaceType() {}, setFramebufferScaleFactor() {}, setFoveation() {},
    setSession: async () => {}, getReferenceSpace: () => 'space' } };
  globalThis.document = { createElement: () => ({ getContext: () => new Proxy({}, { get: () => () => {} }) }) };
  const camera = new THREE.PerspectiveCamera(60, 1.5, 0.1, 100);
  const scene = new THREE.Scene();
  const mode = createXRMode({ THREE, renderer, scene, camera, app,
    navigator: { xr: { requestSession: async () => session, isSessionSupported: async () => true } } });
  const transform = (p) => ({ transform: { position: { x: p[0], y: p[1], z: p[2] }, orientation: { x: 0, y: 0, z: 0, w: 1 } } });
  const aim = { R: [0.2, 1.3, -0.2], L: [-0.2, 1.3, -0.2] };
  const frame = { getViewerPose: () => transform(head), getPose: (space) => transform(aim[space]) };
  const feet = new THREE.Vector3(100, 20, -50);
  const step = (left = {}, right = {}) => {
    session.inputSources = hands(left, right);
    mode.update(frame);
    mode.placeCamera(feet);
  };
  return { mode, session, camera, scene, state, calls, step, feet, aim, head };
}

test('entering puts the head over the avatar and leaving restores the camera', async () => {
  const r = rig();
  await r.mode.enter();
  r.step();
  assert.equal(r.mode.active, true);
  assert.equal(r.camera.fov, 120);
  assert.ok(Math.abs(r.camera.position.x - 100) < 1e-6 && Math.abs(r.camera.position.z + 50) < 1e-6);
  assert.ok(Math.abs(r.camera.position.y - 21.7) < 1e-6);
  r.mode.exit();
  assert.equal(r.mode.active, false);
  assert.equal(r.camera.fov, 60);
  assert.equal(r.scene.children.length, 0);
  assert.equal(r.calls.at(-1), 'leave');
});

test('sticks hold the movement keys and snap turns keep the head in place', async () => {
  const r = rig();
  await r.mode.enter();
  r.step();
  r.step({ y: -0.7 });
  assert.ok(r.calls.includes('key w true'));
  r.step();
  assert.ok(r.calls.includes('key w false'));
  const before = r.camera.position.clone();
  r.step({}, { x: -0.9 });
  assert.ok(Math.abs(r.state.heading - Math.PI / 6) < 1e-6);
  assert.ok(r.camera.position.distanceTo(before) < 1e-6);
  // A/D turn the viewer's heading between frames: the view turns with it, in place.
  r.state.heading += 0.2;
  r.step();
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(r.camera.quaternion);
  assert.ok(Math.abs(Math.atan2(-forward.x, -forward.z) - (Math.PI / 6 + 0.2)) < 1e-6);
  assert.ok(r.camera.position.distanceTo(before) < 1e-6);
});

test('left grip takes off and climbs, right grip descends, right stick click sits', async () => {
  const r = rig();
  await r.mode.enter();
  r.step();
  r.step({}, { grip: true });                   // on the ground: right grip does nothing
  assert.ok(!r.state.flying && !r.calls.includes('key pgdn true'));
  r.step({ grip: true });
  assert.ok(r.state.flying && r.calls.includes('key space true'));
  r.step();
  assert.ok(r.calls.includes('key space false'));
  r.step({}, { grip: true });
  assert.ok(r.calls.includes('key pgdn true'));
  assert.ok(!r.calls.includes('sit'));
  r.step({}, { click: true });
  assert.ok(r.calls.includes('sit'));
});

test('keys still held are released when the session ends', async () => {
  const r = rig();
  await r.mode.enter();
  r.step();
  r.step({ y: -0.7 });
  r.mode.exit();
  assert.ok(r.calls.includes('key w false'));
});

test('trigger presses the panel button it points at, and touches the world otherwise', async () => {
  const r = rig({ head: [0, 1.7, 0] });
  await r.mode.enter();
  r.step();                                     // the menu opens in front of the head
  // aim straight at the centre of the first button, "Close"
  const layout = layoutPanel({ buttons: Array(6).fill({}) });
  const b = layout.buttons[0];
  const width = 1.2, height = width * PANEL_HEIGHT / PANEL_WIDTH;
  r.aim.R = [((b.x + b.w / 2) / PANEL_WIDTH - 0.5) * width, 1.6 + (0.5 - (b.y + b.h / 2) / PANEL_HEIGHT) * height, 0];
  r.step();
  r.step({}, { trigger: 1 });
  assert.ok(!r.calls.includes('touch'));
  r.step();
  r.step({}, { trigger: 1 });                   // menu is gone: the same pull now touches
  assert.ok(r.calls.includes('touch'));
  assert.ok(r.state.ray && r.state.ray.direction.z < -0.99);
});

test('a script dialog is shown in VR and its panel button presses the card button', async () => {
  const r = rig({ head: [0, 1.7, 0] });
  await r.mode.enter();
  r.step();
  let pressed = 0;
  const button = { tagName: 'BUTTON', textContent: 'Yes', click: () => { pressed++; card.isConnected = false; } };
  const card = { isConnected: true, children: [{ tagName: 'DIV', textContent: 'Door' }, { tagName: 'DIV', textContent: 'Open?' }],
    querySelector: () => null, querySelectorAll: () => [button] };
  r.mode.dialog(card);
  const b = layoutPanel({ buttons: [{}] }).buttons[0];
  const width = 1.2, height = width * PANEL_HEIGHT / PANEL_WIDTH;
  r.aim.R = [((b.x + b.w / 2) / PANEL_WIDTH - 0.5) * width, 1.6 + (0.5 - (b.y + b.h / 2) / PANEL_HEIGHT) * height, 0];
  r.step();
  r.step({}, { trigger: 1 });
  assert.equal(pressed, 1);
});

test('B opens the keyboard and Send says what was typed; A teleports', async () => {
  const r = rig({ head: [0, 1.7, 0] });
  await r.mode.enter();
  r.step();
  r.step({ click: true });                      // close the greeting menu
  r.step({}, { two: true });
  const labels = keyboardRows(false, {}).flat();
  const layout = layoutPanel({ keys: keyboardRows(false, {}) });
  const width = 1.2, height = width * PANEL_HEIGHT / PANEL_WIDTH;
  for (const label of ['h', 'i', 'Send']) {
    const b = layout.buttons[labels.findIndex((k) => k.label === label)];
    r.aim.R = [((b.x + b.w / 2) / PANEL_WIDTH - 0.5) * width, 1.6 + (0.5 - (b.y + b.h / 2) / PANEL_HEIGHT) * height, 0];
    r.step();
    r.step({}, { trigger: 1 });
  }
  assert.ok(r.calls.includes('say hi'));
  assert.ok(!r.calls.includes('teleport'));
  r.step({}, { one: true });
  assert.ok(r.calls.includes('teleport'));
});

test('X leaves VR', async () => {
  const r = rig();
  await r.mode.enter();
  r.step();
  r.step({ one: true });
  assert.equal(r.mode.active, false);
  assert.equal(r.calls.at(-1), 'leave');
});

test('logging out ends the session', async () => {
  const r = rig();
  await r.mode.enter();
  r.state.loggedIn = false;
  r.step();
  assert.equal(r.mode.active, false);
});

test('app.js runs on the renderer loop and renders the headset camera in VR', () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(src.includes('renderer.setAnimationLoop('));
  assert.ok(!src.includes('requestAnimationFrame(animate)'));
  assert.ok(src.includes('renderer.render(scene, xrMode?.active ? xrMode.camera : camera)'));
  assert.ok(src.includes('xrMode.update(xrFrame)'));
});
