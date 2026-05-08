/**
 * exercises/tricep_pushdown.js
 * ============================
 * Analyzer for the cable tricep pushdown (side-profile camera).
 *
 * PHASES
 * ------
 *   extended — starting position (arm pushed down, elbow > 165°)
 *   flexed   — top of movement (elbow < 100°)
 *   Rep completes on flexed → extended transition.
 *
 * STRICT REP GATES (to avoid false reps during normal standing)
 * ─────────────────────────────────────────────────────────────
 *   1. Elbow proximity to torso  — |elbow.x − hip.x| < 0.15 throughout rep;
 *                                   >3 violations invalidate rep immediately
 *   2. Upper arm vertical        — upperArmAngle (deviation from vertical) < 30°
 *                                   throughout rep; >3 violations invalidate rep
 *   3. Minimum angle range       — maxAngleDuringRep − minAngleDuringRep ≥ 40°
 *   4. Phase confirmation buffer — 5 consecutive frames required before phase change
 *
 * FORM CHECKS
 * -----------
 *   1. Elbow locked to torso — elbow.x within 20% of shoulder.x throughout rep
 *   2. Full extension        — max elbow angle reached ≥ 150°
 *   3. Torso upright         — hip-to-shoulder within 20° of vertical (live)
 *   4. Wrist neutral         — always null (not yet evaluable)
 *
 * RETURN
 * ------
 *   { score: number|null, repCompleted: boolean, checks, phase, invalidReps }
 */

// ── Module state ──────────────────────────────────────────────────────────
let phase        = 'extended'; // 'extended' | 'flexed'
let repCompleted = false;
let invalidReps  = 0;

// Phase confirmation buffer
let phaseConfirmCount = 0;  // consecutive frames the candidate phase condition has been true
let pendingPhase      = null; // which phase we are confirming toward

// Rep tracking
let repStartTime        = 0;
let shoulderXAtRepStart = null;
let minVisInRep         = 1;

// Form accumulation over current / last rep (reset at start of each rep)
let maxElbowXDev  = 0;   // max |elbow.x − shoulder.x|  → check < 0.20
let maxElbowAngle = 0;   // max elbow angle seen          → check ≥ 150

// Strict gate accumulators (reset at start of each rep)
let elbowHipViolations  = 0;  // frames where |elbow.x − hip.x| >= 0.15
let upperArmViolations  = 0;  // frames where upperArmAngle >= 30°
let repInvalidated      = false; // set when a gate violation forces invalidation mid-rep
let minAngleDuringRep   = 180; // track angle range for minimum-range gate
let maxAngleDuringRep   = 0;

// ── Public API ────────────────────────────────────────────────────────────

export function init() {
  phase               = 'extended';
  repCompleted        = false;
  invalidReps         = 0;
  phaseConfirmCount   = 0;
  pendingPhase        = null;
  repStartTime        = 0;
  shoulderXAtRepStart = null;
  minVisInRep         = 1;
  maxElbowXDev        = 0;
  maxElbowAngle       = 0;
  elbowHipViolations  = 0;
  upperArmViolations  = 0;
  repInvalidated      = false;
  minAngleDuringRep   = 180;
  maxAngleDuringRep   = 0;
}

/**
 * @param {object[]} landmarks — 33-element MediaPipe NormalizedLandmarkList
 * @returns {{ score: number|null, repCompleted: boolean,
 *             checks: {label:string, passed:boolean|null}[],
 *             phase: string, invalidReps: number }}
 */
export function analyze(landmarks) {
  const { shoulder, elbow, wrist, hip } = pickSide(landmarks);
  repCompleted = false;

  const vis3 = minVis(shoulder, elbow, wrist);

  // ── Visibility gate: reset on lost tracking
  if (vis3 < 0.6) {
    phase               = 'extended';
    repStartTime        = 0;
    shoulderXAtRepStart = null;
    minVisInRep         = 1;
    phaseConfirmCount   = 0;
    pendingPhase        = null;
    elbowHipViolations  = 0;
    upperArmViolations  = 0;
    repInvalidated      = false;
    minAngleDuringRep   = 180;
    maxAngleDuringRep   = 0;
    return { score: null, repCompleted: false, checks: [], phase: 'extended', invalidReps };
  }

  const elbowAngle  = angle(shoulder, elbow, wrist);
  const leanDeg     = torsoLean(shoulder, hip);
  const upperArmAng = Math.abs(Math.atan2(elbow.x - shoulder.x, elbow.y - shoulder.y) * 180 / Math.PI);

  // ── Accumulate form + strict-gate metrics while a rep is in progress
  const inRep = repStartTime > 0;
  if (inRep && !repInvalidated) {
    if (vis3 < minVisInRep) minVisInRep = vis3;

    // Form accumulation
    const eXDev = Math.abs(elbow.x - shoulder.x);
    if (eXDev > maxElbowXDev)       maxElbowXDev  = eXDev;
    if (elbowAngle > maxElbowAngle) maxElbowAngle  = elbowAngle;

    // Angle range tracking
    if (elbowAngle < minAngleDuringRep) minAngleDuringRep = elbowAngle;
    if (elbowAngle > maxAngleDuringRep) maxAngleDuringRep = elbowAngle;

    // Gate 1: Elbow proximity to hip
    if (Math.abs(elbow.x - hip.x) >= 0.15) {
      elbowHipViolations++;
      if (elbowHipViolations > 3) repInvalidated = true;
    } else {
      elbowHipViolations = 0; // reset on good frame
    }

    // Gate 2: Upper arm vertical
    if (upperArmAng >= 30) {
      upperArmViolations++;
      if (upperArmViolations > 3) repInvalidated = true;
    } else {
      upperArmViolations = 0; // reset on good frame
    }
  }

  // ── Phase confirmation buffer
  // Determine which phase transition we are building toward
  let candidatePhase = null;
  if (phase === 'extended' && elbowAngle < 100) candidatePhase = 'flexed';
  if (phase === 'flexed'   && elbowAngle > 165) candidatePhase = 'extended';

  if (candidatePhase !== null) {
    if (candidatePhase === pendingPhase) {
      phaseConfirmCount++;
    } else {
      pendingPhase      = candidatePhase;
      phaseConfirmCount = 1;
    }
  } else {
    pendingPhase      = null;
    phaseConfirmCount = 0;
  }

  // ── Phase transitions (only after 5 consecutive confirming frames)
  if (phaseConfirmCount >= 5 && pendingPhase !== null) {
    const confirmedPhase = pendingPhase;
    pendingPhase      = null;
    phaseConfirmCount = 0;

    if (confirmedPhase === 'flexed') {
      // Start tracking the rep when we enter the flexed phase
      phase               = 'flexed';
      repStartTime        = Date.now();
      shoulderXAtRepStart = shoulder.x;
      minVisInRep         = vis3;
      maxElbowXDev        = 0;
      maxElbowAngle       = 0;
      elbowHipViolations  = 0;
      upperArmViolations  = 0;
      repInvalidated      = false;
      minAngleDuringRep   = elbowAngle;
      maxAngleDuringRep   = elbowAngle;

    } else if (confirmedPhase === 'extended') {
      // Rep complete — evaluate validity
      const elapsed        = Date.now() - repStartTime;
      const shoulderDrift  = Math.abs(shoulder.x - shoulderXAtRepStart);
      const angleRange     = maxAngleDuringRep - minAngleDuringRep;

      const valid =
        !repInvalidated    &&
        elapsed       >= 800  &&
        shoulderDrift <  0.15 &&
        minVisInRep   >= 0.6  &&
        angleRange    >= 40;   // Gate 3: minimum range

      if (valid) {
        repCompleted = true;
      } else {
        invalidReps++;
      }

      phase               = 'extended';
      repStartTime        = 0;
      shoulderXAtRepStart = null;
      repInvalidated      = false;
      elbowHipViolations  = 0;
      upperArmViolations  = 0;
      minAngleDuringRep   = 180;
      maxAngleDuringRep   = 0;
      // Keep maxElbowXDev / maxElbowAngle for form display after the rep
    }
  }

  // ── Form checks
  const checks = [
    {
      label:  'Elbow locked to torso',
      passed: maxElbowXDev > 0
        ? maxElbowXDev < 0.20
        : Math.abs(elbow.x - shoulder.x) < 0.20,
    },
    {
      label:  'Full extension',
      passed: maxElbowAngle > 0 ? maxElbowAngle >= 150 : null,
    },
    {
      label:  'Torso upright',
      passed: leanDeg < 20,
    },
    {
      label:  'Wrist neutral',
      passed: null,
    },
  ];

  return {
    score:        calcScore(checks),
    repCompleted,
    checks,
    phase,
    invalidReps,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────

function angle(a, b, c) {
  const ab  = { x: a.x - b.x, y: a.y - b.y };
  const cb  = { x: c.x - b.x, y: c.y - b.y };
  const dot = ab.x * cb.x + ab.y * cb.y;
  const mag = Math.sqrt(ab.x**2 + ab.y**2) * Math.sqrt(cb.x**2 + cb.y**2);
  return Math.acos(Math.max(-1, Math.min(1, dot / mag))) * (180 / Math.PI);
}

function pickSide(lm) {
  const lv = vis(lm, 11) + vis(lm, 13) + vis(lm, 15);
  const rv  = vis(lm, 12) + vis(lm, 14) + vis(lm, 16);
  return lv >= rv
    ? { shoulder: lm[11], elbow: lm[13], wrist: lm[15], hip: lm[23] }
    : { shoulder: lm[12], elbow: lm[14], wrist: lm[16], hip: lm[24] };
}

function vis(lm, i)     { return lm[i]?.visibility ?? 0; }
function minVis(...pts) { return Math.min(...pts.map(p => p?.visibility ?? 0)); }

/** Angle of the shoulder-hip segment from vertical (degrees). */
function torsoLean(shoulder, hip) {
  const dx = hip.x - shoulder.x;
  const dy = hip.y - shoulder.y;
  if (dy <= 0) return 90;
  return Math.atan2(Math.abs(dx), dy) * (180 / Math.PI);
}

/**
 * Score = 100 minus 25 per failed check.
 * null checks (not yet evaluable) do not deduct.
 */
function calcScore(checks) {
  const fails = checks.filter(c => c.passed === false).length;
  return Math.max(0, 100 - fails * 25);
}
