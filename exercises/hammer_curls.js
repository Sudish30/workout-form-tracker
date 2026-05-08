/**
 * exercises/hammer_curls.js
 * =========================
 * Analyzer for dumbbell hammer curls (side-profile camera).
 *
 * MOVEMENT
 * --------
 * Standing upright, neutral grip. Forearm curls from natural hang up to
 * ~70° or below at the top, then lowers under control. Palm faces inward
 * throughout — no supination. Upper arm stays at the side.
 *
 * REP LOGIC
 * ---------
 *   elbow below 70°  → phase = 'up'   (fully curled near shoulder)
 *   elbow above 140° while phase === 'up' → rep + 1, phase = 'down'
 *   (Does not require full lockout — 140° is a natural hang.)
 *
 * FORM CHECKS
 * -----------
 *   1. Elbow stays at side  — |elbow.x − hip.x| < 0.08  (live)
 *   2. Full curl            — minElbowAngle this rep < 70°
 *                             (null until user starts curling)
 *   3. Wrist neutral        — |wrist.y − elbow.y| < 0.08
 *                             (wrist stays at same height as elbow — no wrist curl)
 *   4. No torso sway        — |shoulderX@top − shoulderX@bottom| < 0.08
 *                             (null until both reference positions are captured)
 */

// ── Module state ──────────────────────────────────────────────────────────
let phase                = 'down';  // 'down' (arm extended/hanging) | 'up' (fully curled)
let repCompleted         = false;   // true for exactly one frame when a rep cycle ends
let minElbowAngleThisRep = 180;     // lowest angle seen this rep — resets each rep
let shoulderXAtBottom    = null;    // shoulder.x captured when arm is at extension
let shoulderXAtTop       = null;    // shoulder.x captured when arm is fully curled
let phaseStartTime       = 0;       // Date.now() when 'up' phase begins
let shoulderXAtRepStart  = null;    // shoulder.x when 'up' phase begins
let phaseFrameCount      = 0;       // consecutive frames toward a pending phase change
let pendingPhase         = null;    // phase we are accumulating stability frames toward
let lastLandmarkLostTime = 0;       // Date.now() when visibility last dropped below 0.7

// ── Public API ────────────────────────────────────────────────────────────

export function init() {
  phase                = 'down';
  repCompleted         = false;
  minElbowAngleThisRep = 180;
  shoulderXAtBottom    = null;
  shoulderXAtTop       = null;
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
    phase                = 'down'; // reset to neutral starting phase
    phaseFrameCount      = 0;
    pendingPhase         = null;
    phaseStartTime       = 0;
    shoulderXAtRepStart  = null;
    minElbowAngleThisRep = 180;
    shoulderXAtBottom    = null;
    shoulderXAtTop       = null;
    return { score: 0, repCompleted: false, checks: [] };
  }

  const elbowAngle = angle(shoulder, elbow, wrist);

  // ── Track minimum elbow angle this rep (for Full curl check)
  if (elbowAngle < minElbowAngleThisRep) minElbowAngleThisRep = elbowAngle;

  // ── Capture reference shoulder positions for torso-sway check
  if (elbowAngle > 140) shoulderXAtBottom = shoulder.x; // arm near full hang
  if (elbowAngle < 70)  shoulderXAtTop    = shoulder.x; // arm fully curled

  // ── Phase stability: accumulate frames before committing a phase change
  let candidatePhase = null;
  if (phase === 'down' && elbowAngle < 70)  candidatePhase = 'up';
  if (phase === 'up'   && elbowAngle > 140) candidatePhase = 'down';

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

    if (newPhase === 'up') {
      // Entering active phase — record rep start
      phaseStartTime      = Date.now();
      shoulderXAtRepStart = shoulder.x;
      phase               = 'up';
    } else if (newPhase === 'down') {
      // Rep completion candidate
      const elapsed        = Date.now() - phaseStartTime;
      const shoulderDrift  = Math.abs(shoulder.x - shoulderXAtRepStart);
      const inGrace        = Date.now() - lastLandmarkLostTime < 1500;
      phase                = 'down';
      minElbowAngleThisRep = 180; // reset for next rep
      if (elapsed >= 800 && shoulderDrift < 0.15 && !inGrace) {
        repCompleted = true;
      }
      phaseStartTime      = 0;
      shoulderXAtRepStart = null;
    }
  }

  // ── Form checks

  // Check 2 — full curl: null until the user has started bending the elbow
  const fullCurl =
    minElbowAngleThisRep < 180 ? minElbowAngleThisRep < 70 : null;

  // Check 4 — no torso sway: null until we have both reference positions
  const noSway =
    shoulderXAtBottom !== null && shoulderXAtTop !== null
      ? Math.abs(shoulderXAtTop - shoulderXAtBottom) < 0.08
      : null;

  const checks = [
    { label: 'Elbow stays at side', passed: Math.abs(elbow.x - hip.x) < 0.08 },
    { label: 'Full curl',           passed: fullCurl },
    { label: 'Wrist neutral',       passed: Math.abs(wrist.y - elbow.y) < 0.08 },
    { label: 'No torso sway',       passed: noSway },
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

function calcScore(checks) {
  const fails = checks.filter(c => c.passed === false).length;
  return Math.max(0, 100 - fails * 25);
}
