// Animation track state: which clips play on which target, per-track ease
// weights, and per-joint contributor ordering.
//
// Modelled on LLMotionController + LLPoseBlender
// (indra/llcharacter/llmotioncontroller.cpp, llpose.cpp):
// - The sim sends the FULL playing set; entries carry a sequence id that
//   bumps on every (re)start. Vanished entries ease OUT over the asset's
//   easeOutDuration instead of vanishing (stopped motions keep blending
//   while fading); non-looping clips stop themselves so the tail eases out
//   exactly at duration.
// - Per joint, contributors run highest-priority-first (ties keep activation
//   order), each with its eased weight; the app blends them with the viewer's
//   takeover chain (first sets, later pull by oldSum/newSum), so at full
//   weights the strongest motion wins outright and weaker ones show only
//   across weight transitions.
// - A joint priority of USE_MOTION_PRIORITY (-1) inherits the motion's base
//   priority (llposeblender addMotion).
// - mFadeWeight (LOD fading) is always 1 here: this viewer sheds whole
//   systems instead, so there is nothing to fold in.
// Pure logic (no THREE, no DOM) so Node tests cover it.

export const USE_MOTION_PRIORITY = -1;

export function cubicStep(x) {
  x = Math.min(1, Math.max(0, x));
  return x * x * (3 - 2 * x);
}

export function createAnimTarget() {
  return { tracks: new Map() };
}

// Merge a fresh [{id, seq}] list into target.tracks. Returns ids that need a
// clip fetch (new, or failed long enough ago to deserve a retry). Tracks that
// vanish with a positive ease-out tail become ease-out contributors instead
// of disappearing; the applier prunes them via trackStatus.
export function reconcileTracks(target, anims, nowMs, failedAt) {
  const seen = new Set();
  const need = [];
  for (const { id, seq } of anims || []) {
    if (!id) continue;
    seen.add(id);
    const cur = target.tracks.get(id);
    if (!cur) {
      target.tracks.set(id, { seq, t0: nowMs, clip: null, stopping: null, lastW: 0 });
      need.push(id);
    } else {
      if (cur.seq !== seq) {
        // Restarted: clock, fade and any ease-out all start over.
        cur.seq = seq;
        cur.t0 = nowMs;
        cur.stopping = null;
        if (!cur.clip) need.push(id);
      } else {
        cur.stopping = null; // still listed: cancel a pending ease-out
        if (!cur.clip && (!failedAt || (failedAt.get(id) || 0) + 60000 < nowMs)) {
          need.push(id);
        }
      }
    }
  }
  for (const [id, tr] of [...target.tracks]) {
    if (seen.has(id)) {
      // Drop fully-eased contributors while here so dead tracks can't pile
      // up between messages.
      if (tr.stopping && trackStatus(tr, nowMs).phase === 'done') target.tracks.delete(id);
      continue;
    }
    const easeOut = tr.clip ? +tr.clip.easeOut || 0 : 0;
    if (tr.clip && easeOut > 0 && (tr.lastW || 0) > 0 && !tr.stopping) {
      tr.stopping = { stopT0: nowMs, residualW: tr.lastW };
    } else {
      target.tracks.delete(id);
    }
  }
  return need;
}

// Per-track, per-frame status: eased weight plus the animation clock.
// Mutates the track for the non-loop self-stop transition (like the viewer,
// whose motions request their own stop at duration - easeOut).
export function trackStatus(track, nowMs) {
  const clip = track.clip;
  const easeIn = clip ? +clip.easeIn || 0 : 0;
  const elapsed = (nowMs - track.t0) / 1000;
  if (track.stopping) {
    const easeOut = clip ? +clip.easeOut || 0 : 0;
    if (easeOut <= 0) return { phase: 'done', weight: 0, t: elapsed };
    const u = (nowMs - track.stopping.stopT0) / (easeOut * 1000);
    if (u >= 1) return { phase: 'done', weight: 0, t: elapsed };
    return {
      phase: 'easeout',
      weight: (track.stopping.residualW ?? 1) * cubicStep(1 - u),
      t: elapsed,
    };
  }
  let weight = 1;
  if (easeIn > 0) {
    const u = (nowMs - track.t0) / (easeIn * 1000);
    weight = u >= 1 ? 1 : cubicStep(u);
  }
  if (clip && !clip.loop) {
    const easeOut = +clip.easeOut || 0;
    const stopAt = Math.max((+clip.duration || 0) - easeOut, 0);
    if (elapsed >= stopAt) {
      track.stopping = { stopT0: track.t0 + stopAt * 1000, residualW: weight };
      return trackStatus(track, nowMs);
    }
  }
  return { phase: 'active', weight, t: elapsed };
}

// Contributors for one joint, highest-priority-first (ties keep activation
// order: Map iteration is insertion-ordered and sort is stable).
export function jointContributors(target, joint, nowMs) {
  const out = [];
  for (const [id, tr] of target.tracks) {
    const clip = tr.clip;
    const jt = clip && clip.joints && clip.joints[joint];
    if (!jt) continue;
    const st = trackStatus(tr, nowMs);
    if (st.phase === 'done' || st.weight <= 0) continue;
    const jp = jt.pr;
    const pr = (jp === USE_MOTION_PRIORITY || jp === undefined) ? (clip.priority || 0) : jp;
    out.push({ track: tr, id, weight: st.weight, t: st.t, pr, seq: tr.seq });
  }
  out.sort((a, b) => (b.pr - a.pr) || (a.seq - b.seq));
  return out;
}

// Union of joint names across the target's loaded clips (easing-out tracks
// included: they still contribute until pruned).
export function targetJoints(target) {
  const out = new Set();
  for (const tr of target.tracks.values()) {
    if (!tr.clip || !tr.clip.joints) continue;
    for (const j of Object.keys(tr.clip.joints)) out.add(j);
  }
  return out;
}
