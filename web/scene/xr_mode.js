// WebXR (Meta Quest) mode for the viewer.
//
// The desktop camera keeps being what the rest of app.js reads (labels, audio, culling, picking, the
// camera position sent to the sim): each frame it is given the head's WORLD pose and a wide field of
// view. The picture itself is rendered with a second camera inside a "rig" that follows the avatar,
// which the headset moves. app.js supplies the viewer actions as `app`.

import { createXRInput } from '../input/xr_controls.js';
import { PANEL_WIDTH, PANEL_HEIGHT, layoutPanel, hitButton, drawPanel, keyboardRows } from '../ui/xr_panel.js';

const SNAP = Math.PI / 6;
const CULL_FOV = 120;            // wider than the headset, so nothing pops in at the edges between cull passes
const PANEL_DISTANCE = 1.3;      // metres
const PANEL_METRES = 1.2;        // width
const BEAM_REST = 2;
const REPORT_MS = 5000;

const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

export function createXRMode({ THREE, renderer, scene, camera, button, app, navigator: nav = globalThis.navigator }) {
  const rig = new THREE.Group();
  const eye = new THREE.PerspectiveCamera(camera.fov, camera.aspect, camera.near, camera.far);
  rig.add(eye);

  const input = createXRInput();
  const up = new THREE.Vector3(0, 1, 0);
  const headPos = new THREE.Vector3(0, 1.6, 0);   // in the rig's frame
  const headQuat = new THREE.Quaternion();
  const offset = new THREE.Vector3();             // rig origin relative to the avatar's feet
  const v = new THREE.Vector3(), w = new THREE.Vector3();
  const m = new THREE.Matrix4();
  const euler = new THREE.Euler();
  const raycaster = new THREE.Raycaster();

  let session = null, starting = false;
  let rigYaw = 0, sentHeading = 0, needsCentre = true;
  let hand = 'right';
  let saved = null;
  let sent = {};                  // movement keys we are holding down
  const beams = new Map();        // handedness -> { group, beam, dot }

  // ── panel ────────────────────────────────────────────────────────────────
  let panel = null;               // { mesh, ctx, texture }
  let screen = null;              // { kind, content(), element? }
  let layout = null, hover = -1, drawnAt = 0;
  const dialogs = [];             // script dialog cards waiting to be shown
  let greeted = false;
  let draft = '', shifted = false; // the chat message being typed; kept when the panel closes

  // ── statistics ───────────────────────────────────────────────────────────
  let frames = 0, worst = 0, since = 0, reportedAt = 0;
  let stats = { fps: 0, worstMs: 0, draws: 0, triangles: 0 };

  function headYaw() { return euler.setFromQuaternion(headQuat, 'YXZ').y; }

  // Turns the rig about the head, so the person stays where they are.
  function turn(delta) {
    v.set(headPos.x, 0, headPos.z).applyAxisAngle(up, rigYaw);
    rigYaw = wrapAngle(rigYaw + delta);
    w.set(headPos.x, 0, headPos.z).applyAxisAngle(up, rigYaw);
    offset.add(v).sub(w);
  }

  // Puts the head back over the avatar, looking where the avatar faces.
  function centre() {
    rigYaw = wrapAngle(app.getHeading() - headYaw());
    offset.set(-headPos.x, 0, -headPos.z).applyAxisAngle(up, rigYaw);
    sentHeading = app.getHeading();
  }

  function setKey(name, down) {
    if (!!sent[name] === down) return;
    sent[name] = down;
    app.setMoveKey(name, down);
  }

  function releaseKeys() {
    for (const name of Object.keys(sent)) setKey(name, false);
  }

  // ── panel screens ────────────────────────────────────────────────────────
  function ensurePanel() {
    if (panel) return panel;
    const canvas = document.createElement('canvas');
    canvas.width = PANEL_WIDTH;
    canvas.height = PANEL_HEIGHT;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false,
      depthWrite: false, toneMapped: false, fog: false });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(PANEL_METRES, PANEL_METRES * PANEL_HEIGHT / PANEL_WIDTH), material);
    mesh.renderOrder = 1000;
    mesh.visible = false;
    rig.add(mesh);
    panel = { mesh, ctx: canvas.getContext('2d'), texture };
    return panel;
  }

  function show(next) {
    const { mesh } = ensurePanel();
    if (!screen || !mesh.visible) {
      const yaw = headYaw();
      mesh.position.set(headPos.x - Math.sin(yaw) * PANEL_DISTANCE, headPos.y - 0.1, headPos.z - Math.cos(yaw) * PANEL_DISTANCE);
      mesh.rotation.set(0, yaw, 0);
    }
    screen = next;
    mesh.visible = true;
    hover = -1;
    redraw();
  }

  function close() {
    screen = null;
    layout = null;
    if (panel) panel.mesh.visible = false;
    nextDialog();
  }

  function redraw() {
    if (!screen) return;
    layout = layoutPanel(screen.content());
    drawPanel(panel.ctx, layout, hover);
    panel.texture.needsUpdate = true;
    drawnAt = performance.now();
  }

  function menuScreen() {
    return { kind: 'menu', content: () => ({
      title: 'VR menu',
      lines: [
        'Left stick: walk, turn (A/D). Right stick: turn in steps, fly up/down.',
        'Either trigger: touch or press. Right stick click: sit / stand.',
        'A: teleport where you point. B: chat. X or Y: leave VR.',
        'Left grip: fly up. Right grip: fly down. Left stick click: menu.',
        'Push forward twice: faster. Back twice: slower.',
        '',
        `${stats.fps} fps, worst ${stats.worstMs} ms, ${stats.draws} draws, ${Math.round(stats.triangles / 1000)}k triangles`,
      ],
      buttons: [
        { label: 'Close', press: close },
        { label: app.isFlying() ? 'Land' : 'Fly', press: () => { app.setFlying(!app.isFlying()); redraw(); } },
        { label: 'Stand up', press: () => app.stand() },
        { label: 'Recentre', press: centre },
        { label: 'Chat', press: () => show(chatScreen()) },
        { label: 'Exit VR', press: () => exit() },
      ],
    }) };
  }

  function chatScreen() {
    const keys = {
      type: (ch) => { if (draft.length < 250) draft += ch; shifted = false; redraw(); },
      erase: () => { draft = draft.slice(0, -1); redraw(); },
      shift: () => { shifted = !shifted; redraw(); },
      send: () => { if (draft.trim()) app.say(draft); draft = ''; redraw(); },
      close,
    };
    return { kind: 'chat', content: () => ({
      title: 'Chat', tail: true, lines: app.chatLines(20), input: draft, keys: keyboardRows(shifted, keys),
    }) };
  }

  // Mirrors a script-dialog card of ui/script_dialogs.js: same text, and its buttons press the card's.
  function dialogScreen(element) {
    return { kind: 'dialog', element, content: () => {
      const [title, ...rest] = [...element.children];
      const typed = !!element.querySelector('input');
      const lines = rest.filter((c) => c.tagName === 'DIV').map((c) => c.textContent);
      let cardButtons = [...element.querySelectorAll('button')];
      if (typed) {
        lines.push('', 'This needs typing: answer it after leaving VR.');
        cardButtons = [];
      }
      // A page cannot be opened from inside the session.
      const opensPage = cardButtons.some((b) => b.textContent === 'Open page');
      if (opensPage) {
        lines.push('', 'Open the page after leaving VR.');
        cardButtons = [];
      }
      const buttons = cardButtons.slice(0, 12).map((b) => ({ label: b.textContent, press: () => { b.click(); close(); } }));
      if (!buttons.length) buttons.push({ label: 'Later', press: close });
      return { title: title?.textContent ?? 'Object', lines, buttons };
    } };
  }

  // A script dialog replaces the menu or chat; further dialogs wait their turn.
  function nextDialog() {
    while (!needsCentre && screen?.kind !== 'dialog' && dialogs.length) {
      const element = dialogs.shift();
      if (element.isConnected) show(dialogScreen(element));
    }
  }

  function press() {
    if (hover >= 0 && layout?.buttons[hover]) layout.buttons[hover].press?.();
  }

  // ── beams ────────────────────────────────────────────────────────────────
  function beamFor(handedness) {
    let b = beams.get(handedness);
    if (b) return b;
    const material = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8,
      depthTest: false, depthWrite: false, toneMapped: false, fog: false });
    const geometry = new THREE.BoxGeometry(0.004, 0.004, 1);
    geometry.translate(0, 0, -0.5);
    const beam = new THREE.Mesh(geometry, material);
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.012, 10, 8), material);
    const group = new THREE.Group();
    beam.renderOrder = dot.renderOrder = 1001;
    group.add(beam, dot);
    rig.add(group);
    b = { group, beam, dot, material };
    beams.set(handedness, b);
    return b;
  }

  // Beams live in the rig's frame; the rays for picking are turned into world space.
  function pointers(frame, sources, space) {
    const present = new Set();
    let world = null;
    rig.updateMatrixWorld(true);
    for (const source of sources) {
      if (source.targetRayMode !== 'tracked-pointer') continue;
      const pose = frame.getPose(source.targetRaySpace, space);
      if (!pose) continue;
      present.add(source.handedness);
      const b = beamFor(source.handedness);
      b.group.visible = true;
      b.group.position.copy(pose.transform.position);
      b.group.quaternion.copy(pose.transform.orientation);
      let length = BEAM_REST;
      if (source.handedness === hand) {
        m.multiplyMatrices(rig.matrixWorld, b.group.matrix.compose(b.group.position, b.group.quaternion, b.group.scale));
        const origin = new THREE.Vector3().setFromMatrixPosition(m);
        const direction = new THREE.Vector3(0, 0, -1).transformDirection(m);
        let over = -1, onPanel = false;
        if (screen) {
          raycaster.set(origin, direction);
          panel.mesh.updateMatrixWorld(true);
          const [hit] = raycaster.intersectObject(panel.mesh);
          if (hit) {
            onPanel = true;
            length = hit.distance;
            over = hitButton(layout, hit.uv.x, hit.uv.y);
          }
        }
        if (over !== hover) { hover = over; if (screen) redraw(); }
        if (!onPanel) {
          world = { origin, direction };
          const distance = app.pointedDistance();
          if (distance != null) length = distance;
        }
        b.material.color.set(over >= 0 || (world && app.pointedDistance() != null) ? 0x4cc9f0 : 0xffffff);
      } else {
        b.material.color.set(0xffffff);
      }
      b.beam.scale.z = length;
      b.dot.position.z = -length;
    }
    for (const [name, b] of beams) if (!present.has(name)) b.group.visible = false;
    app.setPointerRay(world);
  }

  // ── session ──────────────────────────────────────────────────────────────
  async function enter() {
    if (session || starting || !app.isLoggedIn()) return;
    starting = true;
    try {
      const s = await nav.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor'] });
      renderer.xr.enabled = true;
      renderer.xr.setReferenceSpaceType('local-floor');
      renderer.xr.setFramebufferScaleFactor(0.85);
      renderer.xr.setFoveation(1);
      saved = { fov: camera.fov, aspect: camera.aspect };
      s.addEventListener('end', ended);
      await renderer.xr.setSession(s);
      session = s;
      eye.near = camera.near;
      eye.far = camera.far;
      camera.fov = CULL_FOV;
      camera.aspect = 1;
      camera.updateProjectionMatrix();
      input.reset();
      rigYaw = app.getHeading();
      sentHeading = rigYaw;
      needsCentre = true;
      since = reportedAt = performance.now();
      frames = worst = 0;
      scene.add(rig);
      app.enterVR();
    } catch (err) {
      app.notify(`Could not start VR: ${err?.message || err}`);
      saved = null;
    } finally {
      starting = false;
    }
  }

  function exit() {
    session?.end().catch(() => {});
  }

  function ended() {
    session = null;
    releaseKeys();
    app.setPointerRay(null);
    screen = null;
    layout = null;
    dialogs.length = 0;
    if (panel) panel.mesh.visible = false;
    scene.remove(rig);
    if (saved) {
      camera.fov = saved.fov;
      camera.aspect = saved.aspect;
      camera.updateProjectionMatrix();
      saved = null;
    }
    app.leaveVR();
  }

  return {
    get active() { return !!session; },
    camera: eye,
    enter,
    exit,
    stats: () => stats,

    // Shows the button where a headset can be used. WebXR needs https.
    async init() {
      if (!button) return;
      let supported = false;
      try { supported = !!(await nav.xr?.isSessionSupported('immersive-vr')); } catch {}
      button.style.display = supported ? '' : 'none';
      button.addEventListener('click', () => { button.blur(); enter(); });
    },

    // A script dialog card appeared (or was already open when VR started).
    dialog(element) {
      if (!session || !element) return;
      dialogs.push(element);
      nextDialog();
    },

    // Early in the frame, before the viewer reads the movement keys and the heading.
    update(frame) {
      if (!session || !frame) return;
      if (!app.isLoggedIn()) { exit(); return; }
      const space = renderer.xr.getReferenceSpace();
      const pose = frame.getViewerPose(space);
      if (pose) {
        headPos.copy(pose.transform.position);
        headQuat.copy(pose.transform.orientation);
        if (needsCentre) {
          needsCentre = false;
          centre();
          // The first time, show the controls and the way out.
          if (!greeted && !dialogs.length) show(menuScreen());
          greeted = true;
          nextDialog();
        }
      }

      const sources = [...session.inputSources];
      const c = input.update(sources);
      if (c.leave) { exit(); return; }

      // Something else changed the heading (A/D, a teleport, a seat): turn the rig by the same amount.
      const external = wrapAngle(app.getHeading() - sentHeading);
      if (Math.abs(external) > 1e-5) turn(external);
      if (c.snap) turn(c.snap * SNAP);

      if (c.flyUp && !app.isFlying()) app.setFlying(true);
      const flying = app.isFlying();
      app.setGear(c.gear);                      // before the keys, which send the movement
      setKey('w', c.w);
      setKey('s', c.s);
      setKey('a', c.a);
      setKey('d', c.d);
      setKey('space', flying && (c.up || c.flyUpHeld));
      setKey('pgdn', flying && (c.down || c.flyDownHeld));

      // Walk and fly where you look.
      sentHeading = wrapAngle(rigYaw + headYaw());
      app.setHeading(sentHeading);

      if (c.menu) screen?.kind === 'menu' ? close() : show(menuScreen());
      if (c.chat) screen?.kind === 'chat' ? close() : show(chatScreen());
      if (c.leftTrigger) hand = 'left';
      if (c.rightTrigger) hand = 'right';
      pointers(frame, sources, space);
      if (c.leftTrigger || c.rightTrigger) {
        if (hover >= 0) press();
        else app.touchPointed();
      }
      if (c.sit) app.sitOrStand();
      if (c.teleport) app.teleportPointed();

      if (screen?.element && !screen.element.isConnected) close();
      else if (screen && (screen.kind === 'chat' || screen.kind === 'menu') && performance.now() - drawnAt > 500) redraw();
    },

    // Where the viewer would place its third-person camera: put the rig at the avatar's feet instead,
    // and give the desktop camera the head's world pose.
    placeCamera(feet) {
      rig.position.set(feet.x + offset.x, feet.y, feet.z + offset.z);
      rig.quaternion.setFromAxisAngle(up, rigYaw);
      rig.updateMatrixWorld(true);
      m.compose(headPos, headQuat, v.set(1, 1, 1)).premultiply(rig.matrixWorld);
      m.decompose(camera.position, camera.quaternion, v);
      camera.updateMatrixWorld();
    },

    afterRender(frameGap, info) {
      if (!session) return;
      const now = performance.now();
      frames++;
      worst = Math.max(worst, frameGap);
      if (now - since >= 1000) {
        stats = { fps: Math.round(frames * 1000 / (now - since)), worstMs: Math.round(worst),
          draws: info.calls, triangles: info.triangles };
        frames = 0;
        worst = 0;
        since = now;
        if (now - reportedAt >= REPORT_MS) {
          reportedAt = now;
          app.report(stats);
        }
      }
    },
  };
}
