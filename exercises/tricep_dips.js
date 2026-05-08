/**
 * exercises/tricep_dips.js
 * ========================
 * Analyzer for bench/chair tricep dips (side-profile camera).
 *
 * MOVEMENT
 * --------
 * Hands grip the bench edge. Body lowers until elbows reach ~90°, then
 * presses back up to full extension. Torso stays upright and close to
 * the bench. Shoulders stay depressed (not shrugging up toward ears).
 *
 * REP LOGIC  (user spec)
 * ----------------------
 *   elbow below 90° → phase = 'down'
 *   elbow above 160° while phase === 'down' → rep + 1, phase = 'up'
 *
 * FORM CHECKS
 * -----------
 *   1. Reach 90° at bottom   — minElbowAngle this rep < 100°
 *                              (null = not yet descended; evaluated at bottom)
 *   2. Torso upright         — torso lean < 20°  (live)
 *   3. Shoulders depressed   — shoulder.y > ear.y + 0.03  (live; y↓ in MediaPipe)
 *   4. Full lockout          — elbowAngle > 155°  (live; green at top)
 */

// ── Module state ──────────────────────────────────────────────────────────
let phase                = 'up';  // 'up' | 'down'
let repCompleted         = false; // true for exactly one frame when a rep cycle ends
let minElbowAngle        = 180;   // lowest elbow angle seen in the current descent
let phaseStartTime       = 0;     // Date.now() when 'down' phase begins
let shoulderXAtRepStart  = null;  // shoulder.x when 'down' phase begins
let phaseFrameCount      = 0;     // consecutive frames toward a pending phase change
let pendingPhase         = null;  // phase we are accumulating stability frames toward
let lastLandmarkLostTime = 0;     // Date.now() when visibility last dropped below 0.7

// ── Public API ────────────────────────────────────────────────────────────

export function init() {
  phase                = 'up';
  repCompleted         = false;
  minElbowAngle        = 180;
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
  const { shoulder, elbow, wrist, hip, ear } = pickSide(landmarks);

  // Explicitly false every frame; set true only on the transition frame below
  repCompleted = false;

  // ── Visibility gate: reset and record loss time on drop below 0.7
  if (minVis(shoulder, elbow, wrist) < 0.7) {
    lastLandmarkLostTime = Date.now();
    phase                = 'up'; // reset to neutral starting phase
    phaseFrameCount      = 0;
    pendingPhase         = null;
    phaseStartTime       = 0;
    shoulderXAtRepStart  = null;
    minElbowAngle        = 180;
    return { score: 0, repCompleted: false, checks: [] };
  }

  const elbowAngle = angle(shoulder, elbow, wrist);
  const leanDeg    = torsoLean(shoulder, hip);

  // ── Track deepest point of this descent
  if (elbowAngle < minElbowAngle) minElbowAngle = elbowAngle;

  // ── Phase stability: accumulate frames before committing a phase change
  let candidatePhase = null;
  if (phase === 'up'   && elbowAngle < 90)  candidatePhase = 'down';
  if (phase === 'down' && elbowAngle > 160) candidatePhase = 'up';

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

    if (newPhase === 'down') {
      // Entering active phase — record rep start
      phaseStartTime      = Date.now();
      shoulderXAtRepStart = shoulder.x;
      phase               = 'down';
    } else if (newPhase === 'up') {
      // Rep completion candidate
      const elapsed       = Date.now() - phaseStartTime;
      const shoulderDrift = Math.abs(shoulder.x - shoulderXAtRepStart);
      const inGrace       = Date.now() - lastLandmarkLostTime < 1500;
      phase               = 'up';
      minElbowAngle       = 180; // reset for next rep
      if (elapsed >= 800 && shoulderDrift < 0.15 && !inGrace) {
        repCompleted = true;
      }
      phaseStartTime      = 0;
      shoulderXAtRepStart = null;
    }
  }

  // ── Form checks
  // Check 1 — "reach 90°": only evaluable once we've descended.
  // Show null (idle) at the top before descent; pass/fail once in or past down phase.
  const reachedDepth =
    phase === 'down' || minElbowAngle < 170 // user has started to descend
      ? minElbowAngle < 100
      : null;

  // Check 3 — shoulder depression: shoulder should be clearly below the ear.
  // MediaPipe y increases downward, so shoulder.y > ear.y means shoulder is
  // lower in the frame than the ear. Add a small margin (0.03) to avoid
  // false-failing when they're nearly level.
  const shouldersDown =
    (ear?.visibility ?? 0) > 0.4
      ? shoulder.y > ear.y + 0.03
      : null; // ear not visible — skip check

  const checks = [
    { label: 'Reach 90° at bottom',    passed: reachedDepth },
    { label: 'Torso upright',          passed: leanDeg < 20 },
    { label: 'Shoulders depressed',    passed: shouldersDown },
    { label: 'Full lockout at top',    passed: elbowAngle > 155 },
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

/**
 * Includes ear (7/8) for the shoulder-depression check.
 */
function pickSide(lm) {
  const lv = vis(lm, 11) + vis(lm, 13) + vis(lm, 15);
  const rv = vis(lm, 12) + vis(lm, 14) + vis(lm, 16);
  return lv >= rv
    ? { shoulder: lm[11], elbow: lm[13], wrist: lm[15], hip: lm[23], ear: lm[7] }
    : { shoulder: lm[12], elbow: lm[14], wrist: lm[16], hip: lm[24], ear: lm[8] };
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
  const applicable = checks.filter(c => c.passed !== null);
  if (applicable.length === 0) return 0;
  const fails = applicable.filter(c => c.passed === false).length;
  // Deduct evenly across however many checks are currently evaluable
  return Math.max(0, 100 - fails * Math.round(100 / applicable.length));
}
