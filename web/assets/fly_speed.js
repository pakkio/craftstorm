// Server-measured flight speed.
//
// The simulator owns movement: the client sends only AgentUpdate ControlFlags
// and predicts locally, reconciling against the ~10Hz self_pos stream past
// SERVER_SNAP_DISTANCE. So the predicted speed has to equal the sim's actual
// speed. Walking has a constant we can hardcode (OpenSim ScenePresence's
// AgentControlMidVel / AgentControlNormalVel), but the fly speed is a region
// setting the viewer never receives -- and flying was predicting the WALK
// constant, so holding forward crawled at walking pace and then jerked
// forward each time drift crossed the snap threshold.
//
// Rather than guess a multiplier, measure it: while flying with a direction
// held, the distance the sim actually moved us between two self_pos updates
// IS the speed to predict. Horizontal and vertical are tracked separately
// (forward flight and ascend/descend are different sim speeds), each seeded
// with the walk constant so behaviour before the first measurement is exactly
// what it was, then converging within a few ticks of real flight.
//
// Pure logic (no THREE, no DOM) so Node tests cover it.

// Samples further apart than this are a stall, a tab wake or a dropped
// connection: the displacement no longer divides into a meaningful speed.
export const MAX_SAMPLE_MS = 600;
// Below this the tick is jitter around a standing hover, not travel.
export const MIN_SAMPLE_MS = 60;
// A jump no fly speed explains: teleport, region cross or a snap correction.
export const MAX_PLAUSIBLE_SPEED = 60;
// Weight of each new observation. Low enough to ride out one noisy tick,
// high enough to converge in well under a second at 10Hz.
export const EMA_ALPHA = 0.35;

export function createFlySpeedEstimator(baseSpeed) {
  return { horizontal: baseSpeed, vertical: baseSpeed, base: baseSpeed, samples: 0 };
}

// Fold one self_pos observation in. `dt` is milliseconds since the previous
// observation; `dh` / `dv` are the horizontal and vertical distances the SIM
// moved us over it. `movingH` / `movingV` say whether a direction key was
// held for that whole interval -- an axis with no key held is not evidence
// about its speed (the avatar was hovering), so it is left alone rather than
// being dragged toward zero. Returns the estimator.
export function observeFlySample(est, { dt, dh, dv, movingH, movingV }) {
  if (!(dt >= MIN_SAMPLE_MS && dt <= MAX_SAMPLE_MS)) return est;
  const secs = dt / 1000;
  if (movingH) {
    const v = dh / secs;
    if (v >= est.base && v <= MAX_PLAUSIBLE_SPEED) {
      est.horizontal += (v - est.horizontal) * EMA_ALPHA;
      est.samples++;
    }
  }
  if (movingV) {
    const v = dv / secs;
    if (v >= est.base && v <= MAX_PLAUSIBLE_SPEED) {
      est.vertical += (v - est.vertical) * EMA_ALPHA;
      est.samples++;
    }
  }
  return est;
}

// Forget what we measured: a region change (or landing and taking off in a
// different parcel) can change the sim's answer, and a stale high estimate
// overshoots into a rubber-band.
export function resetFlySpeed(est) {
  est.horizontal = est.base;
  est.vertical = est.base;
  est.samples = 0;
  return est;
}
