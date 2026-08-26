import * as THREE from './vendor/three.module.js';

// --- coordinate mapping between OpenSim (X east, Y north, Z up) and
// three.js (X right, Y up, Z toward viewer). Keep both directions of this
// mapping consistent with each other; exact handedness doesn't matter for
// a minimal viewer, only that reading and writing agree.
function simToThree(p) { return new THREE.Vector3(p[0], p[2], -p[1]); }

// --------------------------------------------------------------------
// Scene setup
// --------------------------------------------------------------------
const wrap = document.getElementById('canvas-wrap');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fc7e8);
scene.fog = new THREE.Fog(0x9fc7e8, 40, 220);

const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 1000);
// Placeholder height until the sim tells us our real spawn point (via
// self_pos, moments after login) -- regions here spawn avatars around
// 15-25m up, so starting near ground level would put the camera's face
// pressed up against the ground plane for that first stretch.
camera.position.set(0, 20, 0);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
wrap.appendChild(renderer.domElement);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

scene.add(new THREE.HemisphereLight(0xffffff, 0x445544, 1.0));
const sun = new THREE.DirectionalLight(0xffffff, 1.2);
sun.position.set(100, 150, 50);
scene.add(sun);

// Real terrain (heightmap + painted ground textures) is out of scope for
// this minimal viewer -- there's no live heightmap feed implemented -- so
// this is a flat placeholder. It's given a tiled procedural texture rather
// than a flat fill so it doesn't read as an untextured, featureless wall
// of green filling the view.
function makeGroundTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#4a7c3f';
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = '#43703a';
  for (let i = 0; i < 400; i++) {
    const x = Math.random() * 256, y = Math.random() * 256;
    ctx.fillRect(x, y, 2, 2);
  }
  ctx.strokeStyle = 'rgba(0,0,0,0.15)';
  ctx.strokeRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(200, 200);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(2000, 2000),
  new THREE.MeshLambertMaterial({ map: makeGroundTexture() })
);
ground.rotation.x = -Math.PI / 2;
scene.add(ground);

const water = new THREE.Mesh(
  new THREE.PlaneGeometry(2000, 2000),
  new THREE.MeshStandardMaterial({ color: 0x2f6fa3, transparent: true, opacity: 0.75, roughness: 0.3 })
);
water.rotation.x = -Math.PI / 2;
scene.add(water);

// There's no live heightmap feed, so "the ground" is a flat placeholder at
// a single height. That height matters a lot for how the scene reads: get
// it wrong and the ground renders far below (or above) everything else,
// which looks like objects floating in an empty sky. Best source is the
// sim's real water height (from RegionHandshake); until that arrives, fall
// back to just under our own spawn point.
let worldFloorY = 20;
let haveRealWaterHeight = false;
function repositionGroundWater() {
  water.position.y = worldFloorY;
  ground.position.y = worldFloorY - 0.3;
}
repositionGroundWater();

// Our own avatar is driven client-side every frame from playerPos/yawEuler
// (immediate response to input) rather than from the server's delayed
// ObjectUpdate echo of it, so it's a separate mesh from the objectMeshes
// map used for other avatars/prims.
const playerPos = new THREE.Vector3(0, 20, 0);

// --------------------------------------------------------------------
// Object / avatar rendering
// --------------------------------------------------------------------
const objectMeshes = new Map(); // localId -> THREE.Object3D
const objectState = new Map();  // localId -> {fullId, pcode, isAvatar, textureId}
const boxMat = () => new THREE.MeshStandardMaterial({ color: 0xcccccc });

const textureLoader = new THREE.TextureLoader();
const textureCache = new Map(); // textureId -> THREE.Texture
function loadTexture(textureId) {
  let tex = textureCache.get(textureId);
  if (!tex) {
    tex = textureLoader.load(`/texture/${textureId}`);
    tex.colorSpace = THREE.SRGBColorSpace;
    textureCache.set(textureId, tex);
  }
  return tex;
}

function makeAvatarMesh(skinColor) {
  const group = new THREE.Group();
  // Separate materials per part (not shared) so a baked head/body texture
  // on one avatar never bleeds onto another, or onto its own other part.
  const headMat = new THREE.MeshStandardMaterial({ color: skinColor });
  const bodyMat = new THREE.MeshStandardMaterial({ color: skinColor });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 0.9, 4, 8), bodyMat);
  body.position.y = 0.65;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.18, 12, 10), headMat);
  head.position.y = 1.35;
  group.add(body, head);
  group.userData.headMesh = head;
  group.userData.bodyMesh = body;
  return group;
}

// Real baked avatar appearance (head/upper/lower composite textures) comes
// from a separate AvatarAppearance message, not from the ObjectUpdate the
// avatar's position/rotation arrive on -- so texture data and mesh
// creation can each arrive first, in either order. Cache both sides by
// avatar (full) UUID and apply whenever both are available.
const avatarMeshByFullId = new Map();
const avatarTexByFullId = new Map();

function applyBakedTextures(mesh, tex) {
  if (tex.head) {
    mesh.userData.headMesh.material.map = loadTexture(tex.head);
    mesh.userData.headMesh.material.needsUpdate = true;
  }
  if (tex.upper) {
    mesh.userData.bodyMesh.material.map = loadTexture(tex.upper);
    mesh.userData.bodyMesh.material.needsUpdate = true;
  }
}

const selfAvatarMesh = makeAvatarMesh(0x4a90d9);
scene.add(selfAvatarMesh);

function upsertObject(msg) {
  if (msg.isSelf) {
    // There's no live heightmap feed, so the sim's own terrain-following
    // simulation of our avatar's height is the best "where's the ground
    // here" signal available -- but only while we're not flying, since
    // while flying that same field reports our altitude, not the terrain.
    if (!flying) {
      worldFloorY = simToThree(msg.pos).y;
      repositionGroundWater();
    }
    return; // still don't render our own body; that's selfAvatarMesh
  }

  const isAvatar = !!msg.isAvatar;
  let mesh = objectMeshes.get(msg.localId);
  if (!mesh) {
    mesh = isAvatar ? makeAvatarMesh(0xe0a878) : new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), boxMat());
    objectMeshes.set(msg.localId, mesh);
    if (isAvatar) {
      avatarMeshByFullId.set(msg.fullId, mesh);
      const cachedTex = avatarTexByFullId.get(msg.fullId);
      if (cachedTex) applyBakedTextures(mesh, cachedTex);
    }
  }
  if (!isAvatar && msg.scale) {
    mesh.scale.set(Math.max(msg.scale[0], 0.05), Math.max(msg.scale[2], 0.05), Math.max(msg.scale[1], 0.05));
  }

  // Linked child prims and seated avatars carry pos/rot relative to their
  // ParentID, not absolute -- reparenting the mesh in the three.js scene
  // graph gets that composition (including rotation) for free, since
  // simToThree() is a fixed axis permutation that commutes with it. If the
  // parent's mesh doesn't exist yet, fall back to the scene root; the next
  // update for this object (terse updates arrive ~10/s) will self-correct
  // once the parent has been created.
  const desiredParent = msg.parentId ? (objectMeshes.get(msg.parentId) || scene) : scene;
  if (mesh.parent !== desiredParent) desiredParent.add(mesh);

  const pos = simToThree(msg.pos);
  mesh.position.copy(pos);
  if (msg.rot) {
    mesh.quaternion.set(msg.rot[0], msg.rot[2], -msg.rot[1], msg.rot[3]);
  }

  const prev = objectState.get(msg.localId);
  if (!isAvatar && msg.textureId && msg.textureId !== prev?.textureId) {
    mesh.material.map = loadTexture(msg.textureId);
    // Many SL/OpenSim textures carry a real alpha channel (cutouts, glow
    // sprites, etc.) -- render it rather than let it opaque-black-fill.
    mesh.material.transparent = true;
    mesh.material.needsUpdate = true;
  }
  objectState.set(msg.localId, { fullId: msg.fullId, pcode: msg.pcode, isAvatar, textureId: msg.textureId });
}

function applyAvatarTextures(msg) {
  avatarTexByFullId.set(msg.avatarId, msg);
  const mesh = msg.isSelf ? selfAvatarMesh : avatarMeshByFullId.get(msg.avatarId);
  if (mesh) applyBakedTextures(mesh, msg);
}

function killObject(localId) {
  const mesh = objectMeshes.get(localId);
  if (mesh) {
    if (mesh.parent) mesh.parent.remove(mesh); // may be a parent mesh, not always scene
    mesh.traverse((n) => { if (n.geometry) n.geometry.dispose(); });
    objectMeshes.delete(localId);
  }
  const st = objectState.get(localId);
  if (st?.fullId) avatarMeshByFullId.delete(st.fullId);
  objectState.delete(localId);
}

// --------------------------------------------------------------------
// WebSocket bridge connection
// --------------------------------------------------------------------
let ws = null;
let loggedIn = false;

function connectBridge() {
  return new Promise((resolve, reject) => {
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${scheme}//${location.host}/`;
    ws = new WebSocket(url);
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(e);
    ws.onmessage = (ev) => handleBridgeMessage(JSON.parse(ev.data));
    ws.onclose = () => { loggedIn = false; };
  });
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function handleBridgeMessage(msg) {
  switch (msg.type) {
    case 'login_ok':
      loggedIn = true;
      onLoggedIn(msg);
      break;
    case 'error':
      setLoginStatus(msg.message || 'login failed');
      break;
    case 'self_pos': {
      const p = simToThree(msg.pos);
      playerPos.copy(p);
      if (!haveRealWaterHeight) {
        // best guess until RegionHandshake's real water height arrives
        worldFloorY = p.y - 2;
        repositionGroundWater();
      }
      break;
    }
    case 'region':
      worldFloorY = msg.waterHeight;
      haveRealWaterHeight = true;
      repositionGroundWater();
      addChatLine('System', `Region "${msg.simName}", water height ${msg.waterHeight.toFixed(1)}m.`);
      break;
    case 'object':
      upsertObject(msg);
      break;
    case 'avatar_tex':
      applyAvatarTextures(msg);
      break;
    case 'kill':
      killObject(msg.localId);
      break;
    case 'chat':
      addChatLine(msg.from, msg.message);
      break;
  }
}

// --------------------------------------------------------------------
// Login form
// --------------------------------------------------------------------
const loginDiv = document.getElementById('login');
const loginForm = document.getElementById('login-form');
const loginStatus = document.getElementById('login-status');
function setLoginStatus(text) { loginStatus.textContent = text; }

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (ws) {
    // A retry after a failed login (bad password, unreachable grid, etc.)
    // would otherwise orphan the previous socket -- and, once one login
    // succeeds, its UDP circuit on the bridge -- rather than replacing it.
    try { ws.close(); } catch { /* already closed */ }
    ws = null;
  }
  setLoginStatus('Connecting to bridge...');
  try {
    await connectBridge();
  } catch (err) {
    setLoginStatus('Could not reach the bridge at ' + location.host + '. Is bridge.py running?');
    return;
  }
  setLoginStatus('Logging in...');
  send({
    type: 'login',
    loginUri: document.getElementById('login-uri').value.trim(),
    first: document.getElementById('first').value.trim(),
    last: document.getElementById('last').value.trim(),
    passwd: document.getElementById('passwd').value,
  });
});

function onLoggedIn(msg) {
  loginDiv.style.display = 'none';
  document.getElementById('hud').style.display = 'block';
  document.getElementById('chatlog').style.display = 'block';
  document.getElementById('chatbar').style.display = 'flex';
  document.getElementById('toolbar').style.display = 'flex';
  document.getElementById('crosshair').style.display = 'block';
  addChatLine('System', `Logged in as ${msg.firstName} ${msg.lastName}. Click the 3D view to look around.`);
}

// --------------------------------------------------------------------
// Chat UI
// --------------------------------------------------------------------
const chatlog = document.getElementById('chatlog');
const chatInput = document.getElementById('chat-input');

function addChatLine(from, text) {
  const div = document.createElement('div');
  const nameSpan = document.createElement('span');
  nameSpan.className = 'name';
  nameSpan.textContent = from + ': ';
  div.appendChild(nameSpan);
  div.appendChild(document.createTextNode(text));
  chatlog.appendChild(div);
  chatlog.scrollTop = chatlog.scrollHeight;
}

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && chatInput.value.trim()) {
    send({ type: 'chat', message: chatInput.value.trim(), channel: 0 });
    chatInput.value = '';
    chatInput.blur();
  }
});

// --------------------------------------------------------------------
// Mouse look (pointer lock) + WASD/arrows + touch/sit
// --------------------------------------------------------------------
const CTRL_AT_POS = 0x1, CTRL_AT_NEG = 0x2;
const CTRL_UP_POS = 0x10, CTRL_UP_NEG = 0x20, CTRL_FLY = 0x2000;
const TURN_RATE = 2.2; // rad/s, for A/D and arrow-key steering

const keyState = { w: false, a: false, s: false, d: false, space: false, shift: false, pgdn: false };
let flying = false;
let yawEuler = 0, pitchEuler = 0;

function setFlying(on) {
  if (on === flying) return;
  flying = on;
  addChatLine('System', flying ? 'Flying on.' : 'Flying off.');
}

renderer.domElement.addEventListener('click', () => {
  if (loggedIn) renderer.domElement.requestPointerLock();
});

document.addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== renderer.domElement) return;
  yawEuler -= e.movementX * 0.0025;
  pitchEuler -= e.movementY * 0.0025;
  pitchEuler = Math.max(-1.4, Math.min(1.4, pitchEuler));
});

window.addEventListener('keydown', (e) => {
  if (document.activeElement === chatInput) return;
  switch (e.code) {
    case 'Enter': chatInput.focus(); e.preventDefault(); break;
    case 'KeyW': case 'ArrowUp': keyState.w = true; e.preventDefault(); break;
    case 'KeyS': case 'ArrowDown': keyState.s = true; e.preventDefault(); break;
    case 'KeyA': case 'ArrowLeft': keyState.a = true; e.preventDefault(); break;
    case 'KeyD': case 'ArrowRight': keyState.d = true; e.preventDefault(); break;
    case 'Space': case 'PageUp': keyState.space = true; if (!flying) setFlying(true); e.preventDefault(); break;
    // Shift only descends while already flying (see PageDown below); it
    // must not itself launch you into the air the way Space/PageUp do --
    // any shifted keypress elsewhere in the app would otherwise take off.
    case 'ShiftLeft': case 'ShiftRight': keyState.shift = true; e.preventDefault(); break;
    // PageDown is context-sensitive: descend while up in the air, but land
    // (stop flying) once you're already down at ground/water level -- it's
    // the "undo" of PageUp, not just a synonym for holding Shift.
    case 'PageDown': keyState.pgdn = true; e.preventDefault(); break;
    case 'KeyF': setFlying(!flying); break;
    case 'KeyT': if (selectedLocalId != null) send({ type: 'touch', localId: selectedLocalId }); break;
    case 'KeyG': if (selectedFullId) send({ type: 'sit', fullId: selectedFullId }); break;
    case 'Escape': send({ type: 'stand' }); document.exitPointerLock(); break;
  }
});
window.addEventListener('keyup', (e) => {
  switch (e.code) {
    case 'KeyW': case 'ArrowUp': keyState.w = false; break;
    case 'KeyS': case 'ArrowDown': keyState.s = false; break;
    case 'KeyA': case 'ArrowLeft': keyState.a = false; break;
    case 'KeyD': case 'ArrowRight': keyState.d = false; break;
    case 'Space': case 'PageUp': keyState.space = false; break;
    case 'ShiftLeft': case 'ShiftRight': keyState.shift = false; break;
    case 'PageDown': keyState.pgdn = false; break;
  }
});
// Alt-tabbing (or any other focus loss) while a movement key is held would
// otherwise leave it stuck "down" forever -- both locally and on the sim,
// since AgentUpdate keeps reporting the held control flag every 100ms.
window.addEventListener('blur', () => {
  keyState.w = keyState.a = keyState.s = keyState.d = false;
  keyState.space = keyState.shift = keyState.pgdn = false;
});
document.getElementById('stand-btn').addEventListener('click', () => send({ type: 'stand' }));

// object picking for touch/sit
const raycaster = new THREE.Raycaster();
let selectedLocalId = null, selectedFullId = null;
const TOUCH_RANGE = 32; // meters, roughly matching typical SL/OpenSim touch range
const targetHint = document.getElementById('target-hint');

function pickObject() {
  raycaster.setFromCamera(new THREE.Vector2(0, 0), camera);
  raycaster.far = TOUCH_RANGE;
  const meshes = [...objectMeshes.entries()];
  // recursive:true because avatars are Groups (body+head submeshes), not
  // a single raycastable Mesh
  const hit = raycaster.intersectObjects(meshes.map(([, m]) => m), true);
  const topLevel = new Set(meshes.map(([, m]) => m));
  if (hit.length) {
    let obj = hit[0].object;
    while (obj && !topLevel.has(obj)) obj = obj.parent;
    if (obj) {
      for (const [localId, m] of meshes) {
        if (m === obj) {
          selectedLocalId = localId;
          const st = objectState.get(localId);
          selectedFullId = st ? st.fullId : null;
          targetHint.textContent = 'T touch · G sit';
          targetHint.style.display = 'block';
          return;
        }
      }
    }
  }
  selectedLocalId = null;
  selectedFullId = null;
  targetHint.style.display = 'none';
}

// --------------------------------------------------------------------
// Movement + third-person camera + render loop. The avatar is driven
// client-side (immediate response to input); the AgentUpdate control
// flags sent to the sim each tick separately drive the *authoritative*
// avatar on the grid, which is what other viewers/scripts see.
// --------------------------------------------------------------------
const MOVE_SPEED = 4.0;   // m/s
const EYE_HEIGHT = 1.5;   // camera look-at target, above playerPos (feet)
const CAM_DISTANCE = 4.5; // third-person boom length
const NEAR_FLOOR_EPS = 0.05; // how close to worldFloorY counts as "landed" for PageDown
const clock = new THREE.Clock();
let sendTimer = 0;

function animate() {
  requestAnimationFrame(animate);
  const dt = clock.getDelta();

  if (loggedIn) {
    if (keyState.a) yawEuler += TURN_RATE * dt;
    if (keyState.d) yawEuler -= TURN_RATE * dt;

    // Walking stays level regardless of camera pitch; flying follows
    // wherever you're looking, pitch included, like SL/Firestorm's fly mode.
    const forward = flying
      ? new THREE.Vector3(0, 0, -1).applyEuler(new THREE.Euler(pitchEuler, yawEuler, 0, 'YXZ'))
      : new THREE.Vector3(0, 0, -1).applyEuler(new THREE.Euler(0, yawEuler, 0));
    const move = new THREE.Vector3();
    if (keyState.w) move.add(forward);
    if (keyState.s) move.sub(forward);
    if (move.lengthSq() > 0) move.normalize().multiplyScalar(MOVE_SPEED * dt);
    playerPos.add(move);

    if (flying && keyState.pgdn) {
      if (playerPos.y <= worldFloorY + NEAR_FLOOR_EPS) {
        setFlying(false); // already down at ground/water level: land instead of digging in
      } else {
        playerPos.y -= MOVE_SPEED * dt;
      }
    }

    if (flying) {
      if (keyState.space) playerPos.y += MOVE_SPEED * dt;
      if (keyState.shift) playerPos.y -= MOVE_SPEED * dt;
    } else {
      playerPos.y = worldFloorY;
    }

    selfAvatarMesh.position.copy(playerPos);
    selfAvatarMesh.rotation.y = yawEuler;

    const lookTarget = playerPos.clone();
    lookTarget.y += EYE_HEIGHT;
    const camOffset = new THREE.Vector3(0, 0, CAM_DISTANCE).applyEuler(new THREE.Euler(pitchEuler, yawEuler, 0, 'YXZ'));
    camera.position.copy(lookTarget).add(camOffset);
    camera.position.y = Math.max(camera.position.y, worldFloorY + 0.3);
    camera.lookAt(lookTarget);

    pickObject();

    sendTimer += dt;
    if (sendTimer > 0.1) {
      sendTimer = 0;
      let keys = 0;
      if (keyState.w) keys |= CTRL_AT_POS;
      if (keyState.s) keys |= CTRL_AT_NEG;
      if (flying) {
        keys |= CTRL_FLY;
        if (keyState.space) keys |= CTRL_UP_POS;
        if (keyState.shift || keyState.pgdn) keys |= CTRL_UP_NEG;
      }
      send({ type: 'move', keys, yaw: yawEuler });
    }
  }

  renderer.render(scene, camera);
}
animate();
