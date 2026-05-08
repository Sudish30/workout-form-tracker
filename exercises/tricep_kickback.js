/**
 * exercises/tricep_kickback.js
 * ============================
 * Analyzer for dumbbell tricep kickbacks (side-profile camera).
 *
 * MOVEMENT
 * --------
 * Hinged forward ~45-90° at the hips. Upper arm stays parallel to the torso
 * (elbow at hip height). Forearm kicks back from ~90° flexion to full
 * extension, then returns under control.
 *
 * REP LOGIC  (user spec)
 * ----------------------
 *   wrist rises above elbow height (wrist.y < elbow.y in MediaPipe coords,
 *   where y=0 is the top of the frame) → phase = 'extended'
 *   wrist drops back below elbow (wrist.y > elbow.y + 0.02) while
 *   phase === 'extended' → rep + 1, phase = 'flexed'
 *
 * FORM CHECKS
 * -----------
 *   1. Upper arm parallel to floor — |elbow.y - shoulder.y| < 0.10
 *      (elbow and shoulder at similar image-y ≈ upper arm horizontal)
 *   2. Full extension              — elbowAngle > 155°  (live; green when kicked back)
 *   3. Elbow stays high            — elbow.y < hip.y   (elbow above hip in frame)
 *   4. Hinge forward               — torso lean from vertical > 30°
 *      (person must be bent over; this is the setup requirement for kickbacks)
 */

// ── Module state ──────────────────────────────────────────────────────────
let phase                = 'flexed'; // 'flexed' | 'extended'
let repCompleted         = false;    // true for exactly one frame when a rep cycle ends
let phaseStartTime       = 0;        // Date.now() when 'extended' phase begins
let shoulderXAtRepStart  = null;     // shoulder.x when 'extended' phase begins
let phaseFrameCount      = 0;        // consecutive frames toward a pending phase change
let pendingPhase         = null;     // phase we are accumulating stability frames toward
let lastLandmarkLostTime = 0;        // Date.now() when visibility last dropped below 0.7

// ── Public API ────────────────────────────────────────────────────────────

export function init() {
  phase                = 'flexed';
  repCompleted         = false;
  phaseStartTime       = 0;
  shoulderXAtRepStart  = null;
  phaseFrameCount      = 0;
  pendingPhase         = null;
  lastLandmarkLostTime = 0;
}

/**
 * @param {object[]} landmarks
 * @returns {{ score: number, reps: number, checks: {label:string, passed:boolean|null}[] }}
 */
export function analyze(landmarks) {
  const { shoulder, elbow, wrist, hip } = pickSide(landmarks);

  // Explicitly false every frame; set true only on the transition frame below
  repCompleted = false;

  // ── Visibility gate: reset and record loss time on drop below 0.7
  if (minVis(shoulder, elbow, wrist) < 0.7) {
    lastLandmarkLostTime = Date.now();
    phase                = 'flexed'; // reset to neutral starting phase
    phaseFrameCount      = 0;
    pendingPhase         = null;
    phaseStartTime       = 0;
    shoulderXAtRepStart  = null;
    return { score: 0, repCompleted: false, checks: [] };
  }

  const elbowAngle = angle(shoulder, elbow, wrist);
  const leanDeg    = torsoLean(shoulder, hip);

  // ── Phase stability: accumulate frames before committing a phase change
  // wrist.y < elbow.y  →  wrist is higher in the image (kicked back)
  let candidatePhase = null;
  if (phase === 'flexed'   && wrist.y < elbow.y)           candidatePhase = 'extended';
  if (phase === 'extended' && wrist.y > elbow.y + 0.02)    candidatePhase = 'flexed';

  if (candidatePhase !== null) {
    if (candidatePhase === pendingPhase) {
      phaseFrameCount++;
    } else {
      pendingPhase    = candidatePhase;
      phaseFrameCount = 1;
    }
  } else {
    pendingPhase    = null;
    phaseFrameCount = 0;
  }

  // ── Commit phase change only after 5 consecutive stable frames
  if (phaseFrameCount >= 5 && pendingPhase !== null) {
    const newPhase  = pendingPhase;
    pendingPhase    = null;
    phaseFrameCount = 0;

    if (newPhase === 'extended') {
      // Entering active phase — record rep start
      phaseStartTime      = Date.now();
      shoulderXAtRepStart = shoulder.x;
      phase               = 'extended';
    } else if (newPhase === 'flexed') {
      // Rep completion candidate
      const elapsed       = Date.now() - phaseStartTime;
      const shoulderDrift = Math.abs(shoulder.x - shoulderXAtRepStart);
      const inGrace       = Date.now() - lastLandmarkLostTime < 1500;
      phase               = 'flexed';
      if (elapsed >= 800 && shoulderDrift < 0.15 && !inGrace) {
        repCompleted = true;
      }
      phaseStartTime      = 0;
      shoulderXAtRepStart = null;
    }
  }

  // ── Form checks
  const checks = [
    {
      label:  'Upper arm parallel to floor',
      // Elbow and shoulder should be at similar heights in the image
      passed: Math.abs(elbow.y - shoulder.y) < 0.10,
    },
    {
      label:  'Full extension',
      // Only meaningful in the extended phase; show as pass/fail live
      passed: elbowAngle > 155,
    },
    {
      label:  'Elbow stays high',
      // Elbow above the hip (smaller y = higher in image)
      passed: elbow.y < hip.y,
    },
    {
      label:  'Hinge forward',
      // Kickback requires a significant forward lean (> 30°)
      passed: leanDeg > 30,
    },
  ];

  return { score: calcScore(checks), repCompleted, checks };
}

// ── Helpers ───────────────────────────────────────────────────────────────

function angle(a, b, c) {
  const ab  = { x: a.x - b.x, y: a.y - b.y };
  const cb  = { x: c.x - b.x, y: c.y - b.y };
  const dot = ab.x * cb.x + ab.y * cb.y;
  const mag = Math.sqrt(ab.x ** 2 + ab.y ** 2) * Math.sqrt(cb.x ** 2 + cb.y ** 2);
  return Math.acos(Math.max(-1, Math.min(1, dot / mag))) * (180 / Math.PI);
}

function pickSide(lm) {
  const lv = vis(lm, 11) + vis(lm, 13) + vis(lm, 15);
  const rv = vis(lm, 12) + vis(lm, 14) + vis(lm, 16);
  return lv >= rv
    ? { shoulder: lm[11], elbow: lm[13], wrist: lm[15], hip: lm[23] }
    : { shoulder: lm[12], elbow: lm[14], wrist: lm[16], hip: lm[24] };
}

function vis(lm, i)     { return lm[i]?.visibility ?? 0; }
function minVis(...pts) { return Math.min(...pts.map(p => p?.visibility ?? 0)); }

function torsoLean(shoulder, hip) {
  const dx = hip.x - shoulder.x;
  const dy = hip.y - shoulder.y;
  if (dy <= 0) return 90;
  return Math.atan2(Math.abs(dx), dy) * (180 / Math.PI);
}

function calcScore(checks) {
  const fails = checks.filter(c => c.passed === false).length;
  return Math.max(0, 100 - fails * 25);
}
