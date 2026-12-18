// Stop the local prediction when the sim has stopped moving us.
//
// The sim owns movement. When its physics holds the avatar against something
// the viewer walks through (a mesh whose sim-side shape is fatter than its
// triangles), prediction ran several metres ahead, was pulled back, ran ahead
// again. Once the sim's position has not moved for STALL_MS while a key was
// held, hold the prediction within STALL_LEAD of it until the sim moves again.
//
// Pure logic (no THREE, no DOM) so Node tests cover it.

// Longer than the worst self_pos lag seen on a busy sim (~2 s).
export const STALL_MS = 2500;
// Only a lead this large means we ran ahead; less is ordinary prediction.
export const STALL_TRIGGER = 2;
// How far ahead of the held position we may still push.
export const STALL_LEAD = 1;
// Sim movement smaller than this is jitter against the obstacle.
export const PROGRESS = 0.3;
// A stall is only believed when the sim keeps reporting us in the same place:
// at least this many position reports since it last moved, the newest no
// older than FRESH_MS. Reports that simply stop coming (busy sim, slow
// browser) are lag, not a wall -- clamping then pulled the avatar 4-5 m back
// on open streets and dragged it forward again when the reports resumed.
export const STALL_TICKS = 2;
export const FRESH_MS = 1000;

export function createServerStall() {
  return { x: 0, y: 0, z: 0, refT: 0, moveT: null, stalled: false, seen: false, seq: null, ticks: 0, tickT: 0 };
}

// Call once per frame after the local move. `server` and `player` are {x,y,z}
// with y up; `player` is clamped in place. Returns true on the frame the stall
// is first detected. `seq` counts the sim's position reports (it changes on
// every report); without it every frame counts as a fresh report.
export function stepServerStall(st, server, player, moving, now, seq = now) {
  const tick = seq !== st.seq;
  st.seq = seq;
  if (tick) st.tickT = now;
  if (!st.seen || Math.hypot(server.x - st.x, server.y - st.y, server.z - st.z) > PROGRESS) {
    st.x = server.x; st.y = server.y; st.z = server.z;
    st.refT = now;
    st.seen = true;
    st.stalled = false;
    st.ticks = 0;
  } else if (tick) {
    st.ticks++;
  }
  if (!moving) { st.moveT = null; return false; }
  if (st.moveT === null) st.moveT = now;
  const dx = player.x - server.x, dz = player.z - server.z;
  const lead = Math.hypot(dx, dz);
  let began = false;
  if (!st.stalled && lead > STALL_TRIGGER && now - Math.max(st.refT, st.moveT) > STALL_MS &&
      st.ticks >= STALL_TICKS && now - st.tickT <= FRESH_MS) {
    st.stalled = began = true;
  }
  if (st.stalled && lead > STALL_LEAD) {
    player.x = server.x + dx * STALL_LEAD / lead;
    player.z = server.z + dz * STALL_LEAD / lead;
  }
  return began;
}
