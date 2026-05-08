/**
 * pose.js
 * =======
 * MediaPipe Pose pipeline: webcam access, skeleton rendering, and per-frame
 * landmark dispatch to the active exercise analyzer.
 *
 * NOTE ON CANVAS ID
 * -----------------
 * The user spec said 'output-canvas'; the HTML uses 'pose-canvas'.
 * This module targets 'pose-canvas' to match the actual DOM.
 *
 * CDN GLOBALS EXPECTED (loaded synchronously by index.html before this module)
 * -----------------------------------------------------------------------------
 *   window.Pose              — from @mediapipe/pose
 *   window.POSE_CONNECTIONS  — from @mediapipe/pose
 *   window.drawConnectors    — from @mediapipe/drawing_utils
 *   window.drawLandmarks     — from @mediapipe/drawing_utils
 *
 * EXPORTS
 * -------
 *   initPose()          — create Pose instance + wire onResults; call once
 *   startCamera()       — getUserMedia → attach stream → start rAF loop
 *   stopCamera()        — stop stream, cancel loop, clear canvas
 *   setAnalyzer(fn)     — register per-frame landmarks callback (or null)
 *   getLastFrame()      — returns base64 JPEG of current video frame
 */

// ── Module-level state ────────────────────────────────────────────────────

/** @type {window.Pose | null} */
let poseInstance = null;

/** @type {MediaStream | null} */
let stream = null;

/** @type {number | null} requestAnimationFrame handle */
let animationId = null;

/**
 * Guard against sending a new frame to MediaPipe before the previous
 * send() promise has resolved. Without this, frames pile up in the WASM
 * queue and introduce ever-growing latency.
 * @type {boolean}
 */
let processing = false;

/**
 * Per-frame analysis callback registered by app.js.
 * Signature: (landmarks: NormalizedLandmarkList) => void
 * @type {((landmarks: object[]) => void) | null}
 */
let activeAnalyzer = null;

// DOM references — populated in initPose() once the DOM is ready
/** @type {HTMLVideoElement} */  let videoEl  = null;
/** @type {HTMLCanvasElement} */ let canvasEl = null;
/** @type {CanvasRenderingContext2D} */ let ctx = null;
/** @type {HTMLElement} */       let badgeEl  = null;


// ── Drawing style constants ───────────────────────────────────────────────

/**
 * Style for skeleton connection lines (the "bones" between landmarks).
 * Using a semi-transparent accent purple so the lines read clearly on any
 * background without completely obscuring the underlying video.
 */
const CONN_STYLE = {
  color:     'rgba(124, 106, 247, 0.80)',
  lineWidth: 3,
};

/**
 * Default landmark dot style for non-arm body points.
 * Kept subdued so arm joints are visually dominant.
 */
const BODY_STYLE = {
  color:     'rgba(124, 106, 247, 0.60)',
  fillColor: 'rgba(167, 139, 250, 0.55)',
  lineWidth: 1,
  radius:    4,
};

/**
 * Arm landmark style — shoulder, elbow, wrist on both sides.
 * Larger, brighter dots so the user can verify joint detection at a glance.
 */
const ARM_STYLE = {
  color:     '#ffffff',
  fillColor: '#22c97a',
  lineWidth: 1.5,
  radius:    7,
};

/**
 * MediaPipe landmark indices for the arm joints we care about most.
 * 11/12 = shoulders, 13/14 = elbows, 15/16 = wrists.
 */
const ARM_IDS = new Set([11, 12, 13, 14, 15, 16]);

/**
 * Minimum visibility score (0–1) below which a landmark is not drawn.
 * MediaPipe reports low-confidence points near 0; 0.35 is a practical cutoff
 * that suppresses ghost landmarks without hiding partially-visible joints.
 */
const MIN_VISIBILITY = 0.35;


// ── Public API ────────────────────────────────────────────────────────────

/**
 * Register a per-frame landmark callback.
 * Called by app.js each time the user selects a different exercise.
 * Pass null to stop forwarding landmarks (e.g. when no exercise is selected).
 *
 * @param {((landmarks: object[]) => void) | null} fn
 */
export function setAnalyzer(fn) {
  activeAnalyzer = fn ?? null;
}

/**
 * Capture the current video frame as a base64-encoded JPEG.
 * Used by app.js to build the image payload for the Claude Vision API call.
 *
 * Draws onto a throwaway offscreen canvas so the visible pose-canvas
 * (which has the skeleton overlay) is unaffected. The captured frame is
 * the raw video, which gives Claude a cleaner image without the drawn lines.
 *
 * @returns {string | null} data URL ("data:image/jpeg;base64,…") or null
 *   if no video stream is active yet.
 */
export function getLastFrame() {
  if (!videoEl || videoEl.videoWidth === 0) return null;

  const off = document.createElement('canvas');
  off.width  = videoEl.videoWidth;
  off.height = videoEl.videoHeight;
  off.getContext('2d').drawImage(videoEl, 0, 0);
  return off.toDataURL('image/jpeg', 0.85);
}

/**
 * Create the MediaPipe Pose instance and wire up the results callback.
 * Must be called once (from app.js) before startCamera().
 *
 * The model weights are loaded lazily on the first pose.send() call;
 * there is no explicit async initialize step in the MediaPipe JS API.
 */
export function initPose() {
  videoEl  = document.getElementById('webcam');
  canvasEl = document.getElementById('pose-canvas');
  badgeEl  = document.getElementById('pose-badge');
  ctx      = canvasEl.getContext('2d');

  poseInstance = new window.Pose({
    /**
     * locateFile tells MediaPipe where to find its WASM binary and model
     * weights. We point it at the same CDN version used in the <script> tag.
     */
    locateFile: (file) =>
      `https://cdn.jsdelivr.net/npm/@mediapipe/pose/${file}`,
  });

  poseInstance.setOptions({
    modelComplexity:        1,      // 0 = fast/less accurate, 1 = balanced, 2 = accurate
    smoothLandmarks:        true,   // temporal smoothing reduces jitter between frames
    enableSegmentation:     false,  // not needed; saves processing time
    smoothSegmentation:     false,
    minDetectionConfidence: 0.6,    // initial detection threshold
    minTrackingConfidence:  0.6,    // re-detection threshold when tracking is lost
  });

  poseInstance.onResults(handleResults);
}

/**
 * Request webcam access and start the MediaPipe detection loop.
 *
 * Camera constraints: prefer a higher-resolution environment-facing (rear)
 * camera if available (useful on mobile where the user props up their phone).
 * On desktops with a single webcam the ideal constraint is ignored gracefully.
 *
 * @returns {Promise<void>} Resolves once the video stream is playing.
 * @throws  If the user denies camera permission or no camera is found.
 */
export async function startCamera() {
  if (!poseInstance) {
    throw new Error('[pose] Call initPose() before startCamera().');
  }

  stream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: { ideal: 'environment' },
      width:      { ideal: 1280 },
      height:     { ideal: 720 },
    },
    audio: false,
  });

  videoEl.srcObject = stream;

  // Wait for the browser to finish reading stream metadata so we can
  // read videoWidth / videoHeight before sizing the canvas.
  await new Promise((resolve, reject) => {
    videoEl.onloadedmetadata = () => {
      videoEl.play().then(resolve).catch(reject);
    };
  });

  // Size the canvas to exactly match the incoming video dimensions.
  // Must happen before the first drawImage() call or the canvas will
  // silently default to 300×150 and the image will be stretched.
  canvasEl.width  = videoEl.videoWidth;
  canvasEl.height = videoEl.videoHeight;

  setBadge('detecting', 'Camera on');

  // Kick off the frame loop
  tick();
}

/**
 * Stop the webcam stream and detection loop.
 * Clears the canvas and resets the status badge to "off".
 * Safe to call even if the camera was never started.
 */
export function stopCamera() {
  if (animationId !== null) {
    cancelAnimationFrame(animationId);
    animationId = null;
  }

  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
    stream = null;
  }

  if (videoEl) {
    videoEl.srcObject = null;
  }

  if (ctx && canvasEl) {
    ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
  }

  processing = false;
  setBadge('off', 'Camera off');
}


// ── Private: frame loop ───────────────────────────────────────────────────

/**
 * requestAnimationFrame-driven loop.
 *
 * Why rAF instead of the MediaPipe Camera helper?
 *   The Camera helper from @mediapipe/camera_utils is not loaded in index.html,
 *   and getUserMedia + rAF gives us explicit control over startCamera /
 *   stopCamera without additional CDN dependencies.
 *
 * The `processing` flag ensures we never have more than one in-flight
 * send() call. If the browser fires rAF faster than MediaPipe can process
 * (common on slower devices), we simply skip that frame rather than
 * accumulating a backlog.
 */
function tick() {
  animationId = requestAnimationFrame(tick);

  // Video not ready yet (e.g. metadata not loaded, or stream paused)
  if (!videoEl.readyState || videoEl.videoWidth === 0) return;

  // Previous frame still being processed by the WASM model
  if (processing) return;

  processing = true;
  poseInstance
    .send({ image: videoEl })
    .catch((err) => console.warn('[pose] send() error:', err))
    .finally(() => { processing = false; });
}


// ── Private: results handler ──────────────────────────────────────────────

/**
 * Fired by MediaPipe after each frame is processed.
 *
 * @param {Object} results
 * @param {ImageBitmap}  results.image         — the source frame as a bitmap
 * @param {object[] | undefined} results.poseLandmarks
 *   Array of 33 NormalizedLandmark objects: { x, y, z, visibility }
 *   Coordinates are normalized to [0, 1] relative to the image dimensions.
 *   Absent when no person is detected.
 */
function handleResults(results) {
  const W = canvasEl.width;
  const H = canvasEl.height;

  // ── 1. Clear previous frame
  ctx.clearRect(0, 0, W, H);

  // ── 2. Draw the raw video frame as the canvas background.
  //       results.image is an ImageBitmap of the source frame; drawImage
  //       scales it to fill the canvas at full resolution.
  ctx.drawImage(results.image, 0, 0, W, H);

  if (results.poseLandmarks?.length) {
    // ── 3a. Draw skeleton overlay
    drawSkeleton(results.poseLandmarks);

    // ── 3b. Update status badge
    setBadge('found', 'Pose detected');

    // ── 3c. Forward landmarks to whichever exercise module is active
    if (activeAnalyzer) {
      try {
        activeAnalyzer(results.poseLandmarks);
      } catch (err) {
        // Isolate analyzer errors so a bad exercise module can't kill the loop
        console.warn('[pose] analyzer threw:', err);
      }
    }
  } else {
    // ── 4. No person in frame
    setBadge('lost', 'No pose');
  }
}


// ── Private: drawing helpers ──────────────────────────────────────────────

/**
 * Draw the pose skeleton onto the canvas.
 *
 * Rendering strategy:
 *   1. Draw all connection lines first (under the dots) using drawConnectors.
 *   2. Split landmarks into two groups: arm joints and everything else.
 *   3. Draw the body group first (smaller/dimmer), then the arm group on top
 *      (larger/brighter) so arm joints are always visually dominant.
 *
 * Low-confidence landmarks (visibility < MIN_VISIBILITY) are skipped to
 * avoid drawing noisy phantom points at the edge of the frame.
 *
 * @param {object[]} landmarks — 33-element NormalizedLandmarkList
 */
function drawSkeleton(landmarks) {
  // ── Connection lines ("bones")
  window.drawConnectors(ctx, landmarks, window.POSE_CONNECTIONS, CONN_STYLE);

  // ── Bucket landmarks by type, filtering out low-confidence ones
  const armPts  = [];
  const bodyPts = [];

  landmarks.forEach((lm, i) => {
    if ((lm.visibility ?? 0) < MIN_VISIBILITY) return;
    if (ARM_IDS.has(i)) {
      armPts.push(lm);
    } else {
      bodyPts.push(lm);
    }
  });

  // Draw body points first so arm dots render on top
  if (bodyPts.length) {
    window.drawLandmarks(ctx, bodyPts, BODY_STYLE);
  }
  if (armPts.length) {
    window.drawLandmarks(ctx, armPts, ARM_STYLE);
  }
}

/**
 * Update the status badge in the top bar (#pose-badge).
 * CSS in style.css maps data-state values to colours and dot animations.
 *
 * @param {'off' | 'detecting' | 'found' | 'lost'} state
 * @param {string} label  — human-readable text for the badge
 */
function setBadge(state, label) {
  if (!badgeEl) return;
  badgeEl.dataset.state = state;
  const labelEl = badgeEl.querySelector('.badge-label');
  if (labelEl) labelEl.textContent = label;
}
