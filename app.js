/**
 * app.js
 * ======
 * Top-level orchestration module.
 *
 * Exercise modules export:
 *   init()             — reset all per-exercise state
 *   analyze(landmarks) — returns { score, reps, checks }
 *
 * app.js wraps analyze() so that every frame the returned object drives
 * the score ring, rep counter, and form checklist in the DOM.
 */

import { initPose, startCamera, stopCamera, setAnalyzer, getLastFrame } from './pose.js';

// ── DOM refs ──────────────────────────────────────────────────────────────
const startCameraBtn  = document.getElementById('start-camera-btn');
const cameraOverlay   = document.getElementById('camera-overlay');
const repCountEl      = document.getElementById('rep-count');
const cueListEl       = document.getElementById('cue-list');
const formScoreEl     = document.getElementById('form-score');
const scoreLabelEl    = document.getElementById('score-label');
const ringFillEl      = document.querySelector('.ring-fill');
const getCoachingBtn  = document.getElementById('get-coaching-btn');
const coachingTipText = document.getElementById('coaching-tip-text');
const exButtons       = document.querySelectorAll('.ex-btn');
const statRepsEl      = document.getElementById('stat-reps');
const statBestEl      = document.getElementById('stat-best-score');
const statStreakEl    = document.getElementById('stat-streak');
const setupGuideEl    = document.getElementById('setup-guide');
const repToastEl      = document.getElementById('rep-toast');

// Phase pill — created once in main(), updated each frame for exercises that
// return a 'phase' field (currently tricep_pushdown).
let phasePillEl = null;

// ── State ─────────────────────────────────────────────────────────────────
let reps            = 0;     // clean reps — only incremented when scoredThisRep is true at completion
let scoredThisRep   = false; // becomes true if score === 100 at any frame during the current rep cycle
let prevReps        = 0;     // for rep-bump animation
let prevChecksJson  = '';    // for checklist change-detection
let currentExercise = '';    // active exercise key, e.g. "tricep_pushdown"
let bestScore       = 0;     // highest score seen this session
let currentStreak   = 0;     // consecutive clean reps (score hit 100)
let repLog          = [];    // [{repNum, score, timestamp}] for each counted rep

// Per-session rep analytics
let totalReps        = 0;   // every repCompleted signal regardless of score
let badReps          = 0;   // reps that were not counted (score never hit 100)
let checkFailCounts  = {};  // { checkLabel: failCount }  across all reps
let checkTotalCounts = {};  // { checkLabel: totalCount } across all reps
let toastTimer       = null;

// ── Coaching state ────────────────────────────────────────────────────────
// coachingHistory stores previous turns for the API (user turns text-only,
// assistant turns as plain strings). The current call always appends a fresh
// user message that includes the live camera frame as an image.
let coachingHistory  = [];   // [{role:'user'|'assistant', content}]
let coachingInFlight = false; // prevents overlapping API requests
let lastAnalysisResult = null; // latest analyze() output, for auto-trigger context

// ── Voice coaching state ──────────────────────────────────────────────────
let prevPhase          = null;  // for 'top' phase transition detection
let hasAnnouncedReady  = false; // speak 'ready' only once per session
let lastSetupSpeakTime = 0;     // throttle setup guidance speech (5 s)
let sessionPBReps      = 0;     // best clean-rep count from prior sessions for this exercise
let pbAnnounced        = false; // fire PB cue at most once per session

// ── Voice coach ───────────────────────────────────────────────────────────
const VoiceCoach = {
  enabled:   true,
  voice:     null,
  rate:      1.0,
  pitch:     1.0,
  volume:    1.0,
  queue:     [],
  speaking:  false,
  _lastText: null,

  init() {
    const applyVoice = () => {
      try {
        const voices   = window.speechSynthesis.getVoices();
        const enVoices = voices.filter(v => v.lang && v.lang.startsWith('en'));
        this.voice =
          enVoices.find(v => v.name === 'Google US English') ||
          enVoices.find(v => v.name === 'Samantha')          ||
          enVoices.find(v => v.lang === 'en-US')             ||
          enVoices[0] || null;
        // Apply saved preferred voice
        const prefs = this._loadPrefs();
        if (prefs.selectedVoice) {
          const saved = voices.find(v => v.name === prefs.selectedVoice);
          if (saved) this.voice = saved;
        }
      } catch (e) { /* speechSynthesis unavailable */ }
    };

    // Load non-voice prefs immediately
    const prefs = this._loadPrefs();
    if (prefs.enabled !== undefined) this.enabled = prefs.enabled;
    if (prefs.rate)                  this.rate    = prefs.rate;

    // Voices may load asynchronously
    try {
      applyVoice();
      window.speechSynthesis.addEventListener('voiceschanged', applyVoice);
    } catch (e) {}
  },

  speak(text, priority = 'normal') {
    if (!this.enabled || !text) return;
    // Never repeat the same phrase twice in a row (unless high priority)
    if (text === this._lastText && priority !== 'high') return;
    try {
      if (priority === 'high') {
        window.speechSynthesis.cancel();
        this.queue    = [];
        this.speaking = false;
      }
      this._lastText = text;
      if (this.speaking && priority === 'normal') {
        this.queue.push(text);
        return;
      }
      this._say(text);
    } catch (e) {}
  },

  _say(text) {
    try {
      const utter   = new SpeechSynthesisUtterance(text);
      utter.rate    = this.rate;
      utter.pitch   = this.pitch;
      utter.volume  = this.volume;
      if (this.voice) utter.voice = this.voice;
      this.speaking = true;
      utter.onend = utter.onerror = () => {
        this.speaking = false;
        if (this.queue.length > 0) this._say(this.queue.shift());
      };
      window.speechSynthesis.speak(utter);
    } catch (e) {
      this.speaking = false;
    }
  },

  stop() {
    try { window.speechSynthesis.cancel(); } catch (e) {}
    this.queue    = [];
    this.speaking = false;
  },

  savePrefs() {
    try {
      localStorage.setItem('formcoach_voice_prefs', JSON.stringify({
        enabled:       this.enabled,
        rate:          this.rate,
        selectedVoice: this.voice ? this.voice.name : null,
      }));
    } catch (e) {}
  },

  _loadPrefs() {
    try   { return JSON.parse(localStorage.getItem('formcoach_voice_prefs') || '{}'); }
    catch { return {}; }
  },
};

// ── Camera ────────────────────────────────────────────────────────────────

async function handleStartCamera() {
  startCameraBtn.disabled    = true;
  startCameraBtn.textContent = 'Starting…';
  try {
    await startCamera();
    cameraOverlay.style.display = 'none';
  } catch (err) {
    console.error('[app] Camera start failed:', err);
    startCameraBtn.disabled    = false;
    startCameraBtn.textContent = 'Enable Camera';
    alert('Could not access camera. Please check permissions and try again.');
  }
}

// ── UI update — called every frame via the analyzer wrapper ──────────────

/**
 * Apply a { score, reps, checks } result object to the DOM.
 * reps is the app-managed clean-rep count (passed in from loadExercise wrapper).
 * All comparisons are done before touching the DOM to minimise reflows.
 *
 * @param {{ score: number, reps: number,
 *           checks: {label:string, passed:boolean|null}[] }} result
 */
function updateUI(result) {
  const { score, reps, checks } = result;

  // ── Score ring + number
  // score may be null when the exercise is in its idle/setup phase
  const displayScore = score ?? 0;
  ringFillEl.style.setProperty('--score', displayScore);
  const ringColor = displayScore >= 90 ? '#10B981' : displayScore >= 60 ? '#F59E0B' : '#EF4444';
  ringFillEl.style.setProperty('--ring-stroke', ringColor);
  formScoreEl.textContent  = score !== null ? score : '--';
  formScoreEl.dataset.tier = displayScore >= 90 ? 'good' : displayScore >= 60 ? 'ok' : 'poor';
  scoreLabelEl.textContent = scoreLabel(score);

  // ── Rep counter (animate only on change)
  if (reps !== prevReps) {
    prevReps = reps;
    repCountEl.textContent = reps;
    repCountEl.classList.remove('bump');
    // Force reflow so removing + re-adding the class restarts the animation
    void repCountEl.offsetWidth;
    repCountEl.classList.add('bump');
  }

  // ── Form checklist
  updateChecklist(checks);

  // ── Phase pill (tricep_pushdown and any future exercise that returns `phase`)
  const PHASE_PILL = {
    idle:      { text: 'Get in position', bg: '#6B7280' },
    top:       { text: 'Ready',           bg: '#3B82F6' },
    pushing:   { text: 'Pushing down\u2026', bg: '#F59E0B' },
    bottom:    { text: 'Full extension!', bg: '#10B981' },
    returning: { text: 'Returning',       bg: '#7C3AED' },
  };
  if (result.phase !== undefined && phasePillEl) {
    phasePillEl.hidden = false;
    const ps = PHASE_PILL[result.phase] ?? { text: result.phase, bg: '#6B7280' };
    if (phasePillEl.textContent !== ps.text) phasePillEl.textContent = ps.text;
    phasePillEl.style.backgroundColor = ps.bg;
  } else if (phasePillEl) {
    phasePillEl.hidden = true;
  }

  // ── Setup guidance pill (idle phase only)
  if (result.setupGuidance && setupGuideEl) {
    const sg = result.setupGuidance;
    setupGuideEl.textContent        = sg.text;
    setupGuideEl.style.background   = sg.isGood
      ? 'rgba(16,185,129,0.85)'
      : 'rgba(239,68,68,0.85)';
    setupGuideEl.classList.add('visible');
  } else if (setupGuideEl) {
    setupGuideEl.classList.remove('visible');
  }
}

/**
 * Update the form checklist in-place to avoid re-triggering entry animations
 * on every frame. Recreates the list only when the number of checks changes
 * (i.e. on exercise switch, which resets the list anyway).
 *
 * @param {{ label: string, passed: boolean|null }[]} checks
 */
function updateChecklist(checks) {
  const json = JSON.stringify(checks);
  if (json === prevChecksJson) return;
  prevChecksJson = json;

  const items = cueListEl.querySelectorAll('.cue-item');

  if (items.length !== checks.length) {
    // Count changed — rebuild from scratch (exercise was just switched)
    cueListEl.innerHTML = checks
      .map(({ label, passed }) => `
        <li class="cue-item" data-status="${statusAttr(passed)}">
          <span class="cue-icon" aria-hidden="true"></span>
          <span class="cue-text">${label}</span>
        </li>`)
      .join('');
    return;
  }

  // Count unchanged — patch data-status in-place to avoid re-animation
  checks.forEach(({ label, passed }, i) => {
    const item      = items[i];
    const newStatus = statusAttr(passed);
    if (item.dataset.status !== newStatus) item.dataset.status = newStatus;
    const textEl = item.querySelector('.cue-text');
    if (textEl && textEl.textContent !== label) textEl.textContent = label;
  });
}

function statusAttr(passed) {
  if (passed === true)  return 'pass';
  if (passed === false) return 'fail';
  return 'idle';
}

function scoreLabel(score) {
  if (score === null) return 'Get in position';
  if (score === 100)  return 'Perfect rep!';
  if (score >= 90)    return 'Looking good';
  if (score >= 60)    return 'Almost there';
  if (score > 0)      return 'Form needs work';
  return 'Get in position';
}

// ── Setup guidance ────────────────────────────────────────────────────────

/**
 * Evaluate camera/position setup from MediaPipe landmarks.
 * Returns the FIRST failing condition's message, or the "good" message.
 * Only called when phase === 'idle'.
 *
 * @param {object[]} landmarks — 33-element NormalizedLandmarkList
 * @returns {{ text: string, isGood: boolean }}
 */
function getSetupGuidance(landmarks) {
  // 1. Fewer than 10 landmarks visible above threshold
  const visCount = landmarks.filter(lm => (lm?.visibility ?? 0) > 0.5).length;
  if (visCount < 10) return { text: 'Move into frame', isGood: false };

  // 2. Shoulder not visible enough — user needs to turn sideways
  const shoulderVis = Math.max(
    landmarks[11]?.visibility ?? 0,
    landmarks[12]?.visibility ?? 0
  );
  if (shoulderVis < 0.7) return { text: 'Turn slightly sideways', isGood: false };

  // 3. Wrist not visible — user too close or arm out of frame
  const wristVis = Math.max(
    landmarks[15]?.visibility ?? 0,
    landmarks[16]?.visibility ?? 0
  );
  if (wristVis < 0.6) return { text: 'Move back so full arm is visible', isGood: false };

  // 4. Shoulder-to-hip vertical distance < 20% — too close to camera
  const lv = (landmarks[11]?.visibility ?? 0) + (landmarks[13]?.visibility ?? 0) + (landmarks[15]?.visibility ?? 0);
  const rv = (landmarks[12]?.visibility ?? 0) + (landmarks[14]?.visibility ?? 0) + (landmarks[16]?.visibility ?? 0);
  const sh = lv >= rv ? landmarks[11] : landmarks[12];
  const hp = lv >= rv ? landmarks[23] : landmarks[24];
  if (sh && hp && Math.abs(hp.y - sh.y) < 0.20) {
    return { text: 'Move back \u2014 too close to camera', isGood: false };
  }

  // 5. Nose/head not visible
  if ((landmarks[0]?.visibility ?? 0) < 0.5) {
    return { text: 'Keep head in frame', isGood: false };
  }

  return { text: 'Good position \u2014 hold still to begin', isGood: true };
}

// ── Rep feedback toast ────────────────────────────────────────────────────

// Friendly voice messages for each check label (used in rep voice feedback)
const VOICE_CHECK_MSGS = {
  'Elbow locked to torso':       'Keep those elbows pinned to your sides',
  'Full extension':              'Push all the way down next rep',
  'Torso upright':               'Stop the body swing, isolate that tricep',
  'Controlled movement':         'Slow it down, control the movement',
  'Wrist neutral':               'Keep your wrists straight',
  'Upper arm parallel to floor': 'Keep that upper arm level',
  'Elbow stays high':            'Keep your elbow above hip height',
  'Hinge forward':               'Bend further forward at the hips',
};

const TOAST_FRIENDLY = {
  'Elbow locked to torso': 'Keep elbows pinned to your sides',
  'Full extension':        'Push all the way down to full lockout',
  'Torso upright':         'Stop the body swing \u2014 isolate the tricep',
  'Wrist neutral':         'Keep wrists straight, not bent back',
  'Upper arm parallel to floor': 'Keep upper arm level with floor',
  'Elbow stays high':            'Keep elbow above hip level',
  'Hinge forward':               'Bend further forward at the hips',
  'Reach 90\u00b0 at bottom':    'Lower all the way to 90\u00b0',
  'Shoulders depressed':         'Keep shoulders down, away from ears',
  'Full lockout at top':         'Press up to full arm extension',
  'Elbow stays at side':         'Keep elbow pinned to your side',
  'Full curl':                   'Curl all the way up to full contraction',
  'No torso sway':               'Brace your core, no swinging',
};

function buildToastContent(repNum, score, checks) {
  const failed = checks.filter(c => c.passed === false);
  if (score === 100) {
    return { text: `Rep ${repNum} \u2014 Perfect!`, color: '#10B981' };
  }
  if (score <= 25 || (score === 0)) {
    return { text: `Rep ${repNum} \u2014 Reset and focus on form`, color: '#EF4444' };
  }
  if (failed.length === 0) {
    return { text: `Rep ${repNum} \u2014 Good rep`, color: '#10B981' };
  }
  if (score === 75 && failed.length === 1) {
    const msg = TOAST_FRIENDLY[failed[0].label] || failed[0].label;
    return { text: `Rep ${repNum} \u2014 ${msg}`, color: '#F59E0B' };
  }
  if (score === 50 && failed.length >= 2) {
    const m1 = TOAST_FRIENDLY[failed[0].label] || failed[0].label;
    const m2 = TOAST_FRIENDLY[failed[1].label] || failed[1].label;
    return { text: `Rep ${repNum} \u2014 ${m1} + ${m2}`, color: '#F97316' };
  }
  // Fallback for scores not matching exactly (e.g. tricep_dips variable deduction)
  const msg = TOAST_FRIENDLY[failed[0].label] || failed[0].label;
  const color = score >= 60 ? '#F59E0B' : '#EF4444';
  return { text: `Rep ${repNum} \u2014 ${msg}`, color };
}

function showRepToast(repNum, score, checks) {
  if (!repToastEl) return;
  clearTimeout(toastTimer);

  const { text, color } = buildToastContent(repNum, score, checks);
  repToastEl.textContent = text;
  repToastEl.style.backgroundColor = color;

  // Remove class, force reflow to restart the CSS transition, then re-add
  repToastEl.classList.remove('show');
  void repToastEl.offsetWidth;
  repToastEl.classList.add('show');

  toastTimer = setTimeout(() => {
    repToastEl.classList.remove('show');
  }, 2500);
}

function buildVoiceRepMessage(repNum, score, checks) {
  const failed = checks.filter(c => c.passed === false);
  let msg;
  if (score === 100) {
    const opts = ['Clean rep', 'Nice work', 'Good rep, keep it up', 'Perfect form'];
    msg = opts[Math.floor(Math.random() * opts.length)];
  } else if (score <= 50) {
    msg = 'Reset and focus on your form';
  } else if (failed.length >= 1) {
    msg = VOICE_CHECK_MSGS[failed[0].label] || failed[0].label;
  } else {
    msg = 'Good rep';
  }
  return `Rep ${repNum}. ${msg}`;
}

// ── Exercise loading ──────────────────────────────────────────────────────

/**
 * Dynamically import an exercise module, call its init(), and register a
 * wrapper analyzer that captures the returned result and drives the UI.
 *
 * @param {string} exerciseKey — e.g. "tricep_pushdown"
 */
function activateExBtn(key) {
  exButtons.forEach(b => b.classList.toggle('active', b.dataset.exercise === key));
}

async function loadExercise(exerciseKey) {
  if (!exerciseKey) return;
  try {
    activateExBtn(exerciseKey);
    const mod = await import(`./exercises/${exerciseKey}.js`);
    mod.init();
    currentExercise = exerciseKey;
    getCoachingBtn.disabled = false;

    // Wrap analyze() so the return value flows into the UI.
    // A rep is counted only when the exercise signals repCompleted === true AND
    // scoredThisRep is true (score hit 100 at least once during the cycle).
    setAnalyzer((landmarks) => {
      const result = mod.analyze(landmarks);
      if (result) {
        // ── Voice: 'top' phase transition → 'Good position. Ready when you are.'
        if (result.phase !== undefined && result.phase === 'top' && prevPhase !== 'top') {
          if (!hasAnnouncedReady) {
            hasAnnouncedReady = true;
            VoiceCoach.speak('Good position. Ready when you are.', 'high');
          }
        }

        // Track best score this session (score may be null during idle)
        if (result.score !== null && result.score > bestScore) {
          bestScore = result.score;
          statBestEl.textContent = bestScore;
        }

        // Accumulate: did score hit 100 at any frame this cycle?
        if (result.score !== null && result.score === 100) scoredThisRep = true;

        if (result.repCompleted === true) {
          totalReps++;

          // Accumulate per-check fail counts across all reps
          result.checks.forEach(c => {
            if (c.passed !== null) {
              checkTotalCounts[c.label] = (checkTotalCounts[c.label] || 0) + 1;
              if (c.passed === false) {
                checkFailCounts[c.label] = (checkFailCounts[c.label] || 0) + 1;
              }
            }
          });

          const counted = scoredThisRep === true;

          // Show toast — use actual score at completion for form feedback
          showRepToast(totalReps, result.score ?? 0, result.checks);

          // Voice rep feedback
          VoiceCoach.speak(buildVoiceRepMessage(totalReps, result.score ?? 0, result.checks));

          if (counted) {
            reps++;
            currentStreak++;
            // Voice: personal best
            if (!pbAnnounced && reps > sessionPBReps) {
              pbAnnounced = true;
              VoiceCoach.speak('New personal record! Keep going!', 'high');
            }
            repLog.push({ repNum: reps, score: result.score, timestamp: Date.now() });
            statRepsEl.textContent   = reps;
            statStreakEl.textContent = currentStreak;
            console.log('[rep] COUNTED — score at completion:', result.score,
                        '| scored 100 during rep:', scoredThisRep,
                        '| total reps:', totalReps, '| clean reps:', reps, '| streak:', currentStreak);

            // Auto-trigger coaching every 3 clean reps
            if (reps % 3 === 0) {
              const failedChecks = result.checks
                .filter(c => c.passed === false)
                .map(c => c.label);
              getAIFeedback({ autoTriggered: true, currentScore: result.score, failedChecks });
            }
          } else {
            badReps++;
            currentStreak = 0;
            statStreakEl.textContent = currentStreak;
            console.log('[rep] SKIPPED — score at completion:', result.score,
                        '| scored 100 during rep:', scoredThisRep,
                        '| reason: score never reached 100 this cycle');
          }
          // Reset at the boundary between reps (new cycle starts next frame)
          scoredThisRep = false;
        }

        lastAnalysisResult = result;
        const uiResult = { ...result, reps };
        // Attach setup guidance when in idle phase
        if (result.phase === 'idle') {
          uiResult.setupGuidance = getSetupGuidance(landmarks);
        }
        updateUI(uiResult);
        window.__lastResult = uiResult;

        // Voice: setup guidance throttled to once per 5 s
        if (uiResult.setupGuidance && !uiResult.setupGuidance.isGood) {
          const sg = uiResult.setupGuidance;
          if (sg.text.startsWith('Move back') || sg.text.startsWith('Turn')) {
            const now = Date.now();
            if (now - lastSetupSpeakTime >= 5000) {
              lastSetupSpeakTime = now;
              VoiceCoach.speak(sg.text);
            }
          }
        }

        // Update phase tracker for next frame's transition detection
        if (result.phase !== undefined) prevPhase = result.phase;
      }
    });

    // Reset UI for fresh exercise
    reps             = 0;
    scoredThisRep    = false;
    prevReps         = 0;
    prevChecksJson   = '';
    bestScore        = 0;
    currentStreak    = 0;
    repLog           = [];
    totalReps        = 0;
    badReps          = 0;
    checkFailCounts  = {};
    checkTotalCounts = {};
    clearTimeout(toastTimer);
    if (repToastEl)    repToastEl.classList.remove('show');
    if (setupGuideEl)  setupGuideEl.classList.remove('visible');

    // Voice reset
    prevPhase          = null;
    hasAnnouncedReady  = false;
    lastSetupSpeakTime = 0;
    pbAnnounced        = false;
    VoiceCoach.stop();
    // Load personal-best clean-rep count for this exercise (from prior sessions)
    try {
      const allSess = JSON.parse(localStorage.getItem('formcoach_sessions') || '[]');
      sessionPBReps = allSess
        .filter(s => s.exercise === exerciseKey)
        .reduce((m, s) => Math.max(m, s.cleanReps || 0), 0);
    } catch (e) { sessionPBReps = 0; }

    coachingHistory  = [];
    coachingInFlight = false;
    lastAnalysisResult = null;
    if (phasePillEl) phasePillEl.hidden = true;
    statRepsEl.textContent   = '0';
    statBestEl.textContent   = '--';
    statStreakEl.textContent = '0';
    repCountEl.textContent = '0';
    formScoreEl.textContent = '--';
    formScoreEl.removeAttribute('data-tier');
    ringFillEl.style.setProperty('--score', 0);
    scoreLabelEl.textContent = 'Select exercise & move';
    cueListEl.innerHTML = '';
    coachingTipText.innerHTML = '<p class="coaching-placeholder">Complete 3 clean reps for auto-coaching, or tap below.</p>';
  } catch (err) {
    console.error('[app] Failed to load exercise module:', exerciseKey, err);
  }
}

// ── AI coaching ───────────────────────────────────────────────────────────

/**
 * Render the coaching card: latest message prominent + last 3 history entries small.
 * Only assistant (coach) turns are shown in the history log.
 */
function renderCoachingUI(latestText) {
  const assistantTurns = coachingHistory
    .filter(m => m.role === 'assistant')
    .map(m => m.content);

  // History = all previous assistant turns except the newest (which we display large)
  const historyTurns = assistantTurns.slice(-4, -1); // up to 3 previous cues

  let html = '';

  if (historyTurns.length > 0) {
    html += '<div class="coaching-history">';
    historyTurns.forEach((text, i) => {
      const num = assistantTurns.length - historyTurns.length + i + 1;
      const safe = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, ' ');
      html += `<div class="coaching-history-item">
        <span class="coaching-history-label">Cue #${num}</span>
        <span class="coaching-history-text">${safe}</span>
      </div>`;
    });
    html += '</div>';
  }

  const safeLatest = latestText
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/\n/g, '<br>');
  const latestNum = assistantTurns.length;
  html += `<div class="coaching-latest-wrap coaching-fade-in">
    <div class="coaching-latest-header">
      <span class="coaching-history-label">Cue #${latestNum}</span>
      <span class="coaching-latest-badge">Latest</span>
    </div>
    <p class="coaching-latest">${safeLatest}</p>
  </div>`;

  coachingTipText.innerHTML = html;
}

/**
 * Call the Claude Vision API with full conversation history.
 *
 * @param {{ autoTriggered?: boolean, currentScore?: number|null, failedChecks?: string[] }} opts
 */
async function getAIFeedback({ autoTriggered = false, currentScore = null, failedChecks = [] } = {}) {
  // Guard: don't overlap requests
  if (coachingInFlight) return;

  if (!window.ANTHROPIC_API_KEY) {
    if (!autoTriggered) {
      coachingTipText.innerHTML = '<p class="coaching-placeholder">API key not configured.</p>';
    }
    return;
  }

  // Capture the current video frame as a base64 JPEG
  const dataUrl = getLastFrame();
  if (!dataUrl) {
    if (!autoTriggered) {
      coachingTipText.innerHTML = '<p class="coaching-placeholder">No camera frame available. Enable the camera first.</p>';
    }
    return;
  }
  const base64ImageData = dataUrl.replace(/^data:image\/jpeg;base64,/, '');

  // ── Build contextual prompt text
  const exerciseLabel = currentExercise.replace(/_/g, ' ');
  const scoreInfo     = currentScore !== null ? currentScore : (lastAnalysisResult?.score ?? '?');
  const failInfo      = failedChecks.length > 0 ? failedChecks.join(', ') : 'none';
  const promptText =
    `The athlete is performing ${exerciseLabel}. ` +
    `Current form score: ${scoreInfo}/100. ` +
    `Failed checks this rep: ${failInfo}. ` +
    `Clean reps completed: ${reps}. ` +
    `Previous coaching given: ${coachingHistory.length > 0 ? 'see conversation history' : 'none yet'}. ` +
    `Analyze their form in the image and give ONE specific coaching cue. ` +
    `If they have improved on something you previously mentioned, acknowledge it briefly then focus on the next issue. ` +
    `If their form is perfect, say so and encourage them. ` +
    `Keep it to 1-2 sentences maximum. Be direct and specific like a real personal trainer.`;

  // ── The new user message (includes current frame image)
  const newUserMessage = {
    role: 'user',
    content: [
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/jpeg', data: base64ImageData },
      },
      { type: 'text', text: promptText },
    ],
  };

  // ── Previous turns for context (user turns stored as text-only to save tokens)
  const apiMessages = [
    ...coachingHistory.map(m =>
      m.role === 'user'
        ? { role: 'user', content: m.textContent }   // text-only for history
        : { role: 'assistant', content: m.content }
    ),
    newUserMessage,
  ];

  // ── Loading state
  coachingInFlight = true;
  const originalHTML = getCoachingBtn.innerHTML;
  getCoachingBtn.disabled = true;
  getCoachingBtn.textContent = 'Getting feedback…';
  if (!autoTriggered || coachingHistory.length === 0) {
    coachingTipText.innerHTML = '<p class="coaching-placeholder">Analyzing your form…</p>';
  }

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': window.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 300,
        system:
          'You are FormCoach, an expert personal trainer and movement coach. ' +
          'You are watching someone exercise via their camera. ' +
          'You give concise, specific, encouraging coaching cues. ' +
          'You remember what you have told the athlete previously and build on it — you never repeat the exact same cue twice. ' +
          'You notice improvement and acknowledge it. ' +
          'You sound like a real coach, not a checklist.',
        messages: apiMessages,
      }),
    });

    if (!response.ok) {
      throw new Error(`API error ${response.status}: ${await response.text()}`);
    }

    const data = await response.json();
    const text = data.content?.[0]?.text ?? 'No response received.';

    // Save to conversation history
    // User turn: store text-only (prompt without image) for subsequent context
    coachingHistory.push({
      role: 'user',
      textContent: [{ type: 'text', text: promptText }],
      content: promptText,  // fallback display
    });
    // Assistant turn
    coachingHistory.push({ role: 'assistant', content: text });

    // Keep the last coaching note for the session summary
    window.__lastCoachNote = text;

    renderCoachingUI(text);
    console.log('[coaching] Response received. History length:', coachingHistory.length);

    // Voice: speak first 2 sentences of coaching response
    const sentences = text.match(/[^.!?]*[.!?]+/g) || [text];
    VoiceCoach.speak(sentences.slice(0, 2).join(' ').trim() || text, 'high');

  } catch (err) {
    console.error('[coaching] API call failed:', err);
    if (!autoTriggered) {
      coachingTipText.innerHTML = '<p class="coaching-placeholder">Could not get feedback. Try again.</p>';
    }
  } finally {
    coachingInFlight = false;
    getCoachingBtn.disabled = false;
    getCoachingBtn.innerHTML = originalHTML;
  }
}

// ── Boot ──────────────────────────────────────────────────────────────────

async function main() {
  initPose();
  VoiceCoach.init();
  window.VoiceCoach = VoiceCoach;

  // ── Create phase pill (absolutely positioned above rep-overlay in video-wrapper)
  const videoWrapper = document.getElementById('video-wrapper');
  if (videoWrapper) {
    phasePillEl = document.createElement('div');
    phasePillEl.id = 'phase-pill';
    phasePillEl.hidden = true;
    phasePillEl.style.cssText = [
      'position:absolute',
      'bottom:4.5rem',
      'right:0.85rem',
      'z-index:5',
      'font-size:0.68rem',
      'font-weight:700',
      'letter-spacing:0.05em',
      'text-transform:uppercase',
      'color:#fff',
      'padding:0.22rem 0.65rem',
      'border-radius:999px',
      'transition:background-color 150ms ease',
      'background-color:#6B7280',
      'white-space:nowrap',
      'pointer-events:none',
    ].join(';');
    videoWrapper.appendChild(phasePillEl);
  }

  startCameraBtn.addEventListener('click', handleStartCamera);

  exButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      exButtons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      loadExercise(btn.dataset.exercise);
    });
  });

  // Load the default active exercise (Tricep Pushdown) on startup
  const defaultBtn = document.querySelector('.ex-btn.active');
  if (defaultBtn?.dataset.exercise) {
    loadExercise(defaultBtn.dataset.exercise);
  }

  getCoachingBtn.addEventListener('click', getAIFeedback);

  // ── Expose for SPA router (inline script, non-module) ──────────
  window.selectExercise = (key) => loadExercise(key);

  window.appHandleStartCamera = handleStartCamera;
  window.appStopCamera        = stopCamera;

  window.getSessionData = () => {
    const label = currentExercise
      ? currentExercise.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
      : 'Unknown';

    // Determine most common mistake (check label with highest fail count)
    let mostCommonMistake = null;
    let maxFails = 0;
    for (const [lbl, count] of Object.entries(checkFailCounts)) {
      if (count > maxFails) { maxFails = count; mostCommonMistake = lbl; }
    }

    return {
      exercise:          currentExercise,
      exerciseLabel:     label,
      date:              new Date().toISOString(),
      totalReps,
      cleanReps:         reps,
      badReps,
      bestScore,
      checkFailCounts:   { ...checkFailCounts },
      checkTotalCounts:  { ...checkTotalCounts },
      mostCommonMistake,
      repLog:            [...repLog],
      coachNote:         window.__lastCoachNote || '',
    };
  };

  // Reset coaching note on new exercise
  window.__lastCoachNote = '';
}

document.addEventListener('DOMContentLoaded', main);
