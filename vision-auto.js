/**
 * Robotic Ball II — Browser-Only Vision Tracking & Autonomous Personality Engine
 * Zero external dependencies. Runs 100% locally in the browser using WebRTC + Canvas 2D.
 */
(() => {
  'use strict';

  // ===========================================================================
  // CONSTANTS & CONFIGURATION
  // ===========================================================================
  const PROC_W = 160;
  const PROC_H = 120;
  const GRID_COLS = 20; // 160 / 8
  const GRID_ROWS = 15; // 120 / 8
  const CELL_SIZE = 8;

  const BLE_DRIVE_INTERVAL_MS = 80;   // ~12.5 Hz (safe under 20 Hz SW23 ceiling)
  const BLE_LED_MIN_INTERVAL_MS = 320;
  const SAFE_MARGIN = 0.13;           // 13% inner border on all edges
  const LOST_STOP_MS = 1200;          // Auto-brake if ball lost > 1.2s

  const COLOR_PRESETS = {
    cyan:    { label: 'Cyan LED',    h: 180, s: 0.45, v: 0.45, hueTol: 32, rgb: [0, 255, 255] },
    magenta: { label: 'Magenta LED', h: 300, s: 0.40, v: 0.45, hueTol: 32, rgb: [255, 0, 255] },
    green:   { label: 'Neon Green',  h: 132, s: 0.40, v: 0.40, hueTol: 34, rgb: [0, 255, 60]  },
    yellow:  { label: 'Bright Gold', h: 52,  s: 0.45, v: 0.50, hueTol: 26, rgb: [255, 210, 0] },
    custom:  { label: 'Tap Sample',  h: 180, s: 0.35, v: 0.35, hueTol: 28, rgb: null }
  };

  const PERSONALITIES = {
    curious: {
      name: 'Curious Explorer',
      emoji: '🧭',
      desc: 'Wanders smoothly, pauses to look around, and rolls over to investigate movement.',
      baseColor: [0, 220, 255],
      speedScale: 0.78
    },
    playful: {
      name: 'Playful Puppy',
      emoji: '🐶',
      desc: 'Energetic zoomies, happy wiggles, and eagerly chases your hand or moving objects.',
      baseColor: [255, 215, 0],
      speedScale: 1.0
    },
    shy: {
      name: 'Shy & Timid',
      emoji: '🙈',
      desc: 'Drifts gently in calm lavender, gets startled by movement, and darts away to safety.',
      baseColor: [165, 110, 255],
      speedScale: 0.85
    },
    guard: {
      name: 'Patrol Guard',
      emoji: '🛡️',
      desc: 'Patrols the 4 corners of the safe zone and alerts with strobes when motion intrudes.',
      baseColor: [40, 140, 255],
      speedScale: 0.72
    },
    goto: {
      name: 'Tap-to-Go',
      emoji: '🎯',
      desc: 'Tap anywhere on the camera view to set a waypoint; the ball steers itself right there.',
      baseColor: [16, 230, 140],
      speedScale: 0.85
    }
  };

  // ===========================================================================
  // MATH & COLOR HELPERS
  // ===========================================================================
  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function wrap180(deg) {
    let d = ((deg + 180) % 360 + 360) % 360 - 180;
    return d === -180 ? 180 : d;
  }

  function angleDiff(target, current) {
    return wrap180(target - current);
  }

  // Matches index.html touchpad convention: 0° = Up (-y), +90° = Right (+x), -90° = Left (-x)
  function vecToDeg(dx, dy) {
    return (Math.atan2(dx, -dy) * 180) / Math.PI;
  }

  function rgbToHsv(r, g, b) {
    const rf = r / 255, gf = g / 255, bf = b / 255;
    const max = Math.max(rf, gf, bf);
    const min = Math.min(rf, gf, bf);
    const d = max - min;
    let h = 0;
    if (d > 1e-5) {
      if (max === rf) h = ((gf - bf) / d + (gf < bf ? 6 : 0)) * 60;
      else if (max === gf) h = ((bf - rf) / d + 2) * 60;
      else h = ((rf - gf) / d + 4) * 60;
    }
    const s = max > 1e-5 ? d / max : 0;
    return { h, s, v: max };
  }

  function hsvToCss(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    return `rgb(${Math.round((r + m) * 255)}, ${Math.round((g + m) * 255)}, ${Math.round((b + m) * 255)})`;
  }

  // ===========================================================================
  // DOM REFERENCES (resolved on DOMContentLoaded)
  // ===========================================================================
  let els = {};

  // Offscreen processing canvas
  const procCanvas = document.createElement('canvas');
  procCanvas.width = PROC_W;
  procCanvas.height = PROC_H;
  const procCtx = procCanvas.getContext('2d', { willReadFrequently: true });

  // ===========================================================================
  // ENGINE STATE
  // ===========================================================================
  const state = {
    // Camera
    cameraActive: false,
    stream: null,
    facingMode: 'environment',
    mirror: false,
    rafId: null,
    lastFrameTime: 0,
    fps: 0,

    // Tracking config
    presetKey: 'cyan',
    targetH: COLOR_PRESETS.cyan.h,
    minS: COLOR_PRESETS.cyan.s,
    minV: COLOR_PRESETS.cyan.v,
    hueTol: COLOR_PRESETS.cyan.hueTol,
    toleranceScale: 1.0,
    tapMode: 'sample', // 'sample' | 'goto'

    // Detected ball state (normalized 0..1 in canvas space)
    ball: {
      found: false,
      x: 0.5,
      y: 0.5,
      vx: 0,
      vy: 0,
      speedNorm: 0,
      radiusNorm: 0.04,
      confidence: 0,
      lastSeenMs: 0,
      motionHeadingDeg: null, // Observed camera-space direction of travel
      trail: []               // [{x, y, t}]
    },

    // Scene motion detection (outside ball exclusion zone)
    prevLuma: null,
    sceneMotion: {
      active: false,
      x: 0.5,
      y: 0.5,
      strength: 0,
      lastSeenMs: 0
    },

    // Heading calibration (cameraDeg = ballDeg + headingOffset)
    headingOffset: 0,
    isCalibrated: false,
    isCalibrating: false,
    calibStartPos: null,
    calibStartMs: 0,
    onlineCalibRef: null, // {x, y, t, cmdBallDeg, cmdSpeed}

    // Autonomy & Personality
    autoActive: false,
    personality: 'curious',
    maxSpeed: 55,
    syncLedWithMood: false,
    mood: 'Idle',
    thought: 'Start the camera to let me see the room.',
    energy: 80,
    target: null,       // {x, y}
    patrolIdx: 0,
    stateUntilMs: 0,
    subState: 'wander', // wander | pause | wiggle | investigate | flee | recover | arrive | patrol | alert
    wiggleDir: 1,
    lastCommand: { speed: 0, ballDeg: 0, camDeg: 0, timeMs: 0 },
    stuckRef: null,     // {x, y, t}
    recoverCamDeg: 0,

    // BLE throttling
    bleBusy: false,
    lastDriveSendMs: 0,
    lastLedSendMs: 0,
    lastSentRgb: [-1, -1, -1],
    didAutoStopOnLost: false,

    // Visual tap ripple
    tapRipple: null // {x, y, t, color}
  };

  function api() {
    return window.RobotBallAPI || null;
  }

  function isBleConnected() {
    const a = api();
    return !!(a && a.isConnected());
  }

  // ===========================================================================
  // SAFE BLE DISPATCHERS
  // ===========================================================================
  async function sendDriveCommand(speed, ballDeg, camDeg, label) {
    state.lastCommand = {
      speed,
      ballDeg: wrap180(ballDeg),
      camDeg: wrap180(camDeg),
      timeMs: performance.now()
    };

    if (!isBleConnected() || state.bleBusy) return;
    const now = performance.now();
    if (now - state.lastDriveSendMs < BLE_DRIVE_INTERVAL_MS) return;

    state.lastDriveSendMs = now;
    state.bleBusy = true;
    try {
      const wrapped = Math.round(wrap180(ballDeg));
      const side = wrapped >= 0 ? 0 : 1;
      const angle = Math.min(180, Math.abs(wrapped));
      const spd = clamp(Math.round(speed), 0, 100);
      await api().driveRaw(spd, side, angle, label || `Auto spd=${spd} deg=${wrapped}`);
    } finally {
      state.bleBusy = false;
    }
  }

  async function sendBrake(doubleTap = false) {
    state.lastCommand.speed = 0;
    if (!isBleConnected()) return;
    try {
      await api().stopBall();
      if (doubleTap) {
        setTimeout(() => {
          if (isBleConnected()) api().stopBall();
        }, 30);
      }
    } catch (_) {
      // Ignore transient write errors on stop
    }
  }

  async function sendMoodLed(r, g, b, force = false, retuneTracker = true) {
    if (!isBleConnected() || state.bleBusy) return;
    const now = performance.now();
    if (!force && now - state.lastLedSendMs < BLE_LED_MIN_INTERVAL_MS) return;

    const delta =
      Math.abs(r - state.lastSentRgb[0]) +
      Math.abs(g - state.lastSentRgb[1]) +
      Math.abs(b - state.lastSentRgb[2]);
    if (!force && delta < 18) return;

    state.lastLedSendMs = now;
    state.lastSentRgb = [r, g, b];
    state.bleBusy = true;
    try {
      const cr = clamp(Math.round(r), 0, 255);
      const cg = clamp(Math.round(g), 0, 255);
      const cb = clamp(Math.round(b), 0, 255);
      await api().sendRGB(cr, cg, cb);

      // If expressive mood LEDs are active on a preset LED tracker, smoothly follow the new LED hue
      if (retuneTracker && state.syncLedWithMood && state.presetKey !== 'custom') {
        const hsv = rgbToHsv(cr, cg, cb);
        if (hsv.s > 0.35 && hsv.v > 0.35) {
          setTimeout(() => {
            if (state.syncLedWithMood && state.presetKey !== 'custom') {
              state.targetH = hsv.h;
              updateColorSwatch();
            }
          }, 140);
        }
      }
    } finally {
      state.bleBusy = false;
    }
  }

  // ===========================================================================
  // CAMERA MANAGEMENT
  // ===========================================================================
  async function startCamera(facingMode = state.facingMode) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setThought('Camera API unavailable. Use HTTPS or localhost.');
      return;
    }

    stopCamera();

    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 640 },
        height: { ideal: 480 }
      }
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      state.stream = stream;
      state.facingMode = facingMode;
      // Default mirror on front camera for natural feel
      state.mirror = facingMode === 'user';
      if (els.chkMirror) els.chkMirror.checked = state.mirror;

      els.video.srcObject = stream;
      await els.video.play();

      state.cameraActive = true;
      state.prevLuma = null;
      state.lastFrameTime = performance.now();

      updateCameraUI();
      setMood('Watching', 'Point the camera at the ball — tap it to lock its color!');

      if (!state.rafId) {
        state.rafId = requestAnimationFrame(visionLoop);
      }
    } catch (err) {
      const a = api();
      if (a) a.log(`Camera error: ${err.message}`, 'err');
      setMood('Camera Error', `Could not open camera: ${err.message}`);
      updateCameraUI();
    }
  }

  function stopCamera() {
    if (state.autoActive) {
      stopAutonomy();
    }
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (state.stream) {
      state.stream.getTracks().forEach(t => t.stop());
      state.stream = null;
    }
    if (els.video) {
      els.video.srcObject = null;
    }
    state.cameraActive = false;
    state.ball.found = false;
    state.ball.trail = [];
    updateCameraUI();
  }

  async function flipCamera() {
    const next = state.facingMode === 'environment' ? 'user' : 'environment';
    if (state.cameraActive) {
      await startCamera(next);
    } else {
      state.facingMode = next;
      await startCamera(next);
    }
  }

  // ===========================================================================
  // COMPUTER VISION: BALL TRACKING & SCENE MOTION
  // ===========================================================================
  function processVisionFrame(now) {
    const vw = els.video.videoWidth;
    const vh = els.video.videoHeight;
    if (!vw || !vh) return;

    // Draw mirrored or normal into offscreen processing buffer
    procCtx.save();
    if (state.mirror) {
      procCtx.translate(PROC_W, 0);
      procCtx.scale(-1, 1);
    }
    procCtx.drawImage(els.video, 0, 0, PROC_W, PROC_H);
    procCtx.restore();

    const imgData = procCtx.getImageData(0, 0, PROC_W, PROC_H).data;

    // 1. Grid-binned color scoring to locate strongest ball blob
    const gridScore = new Float32Array(GRID_COLS * GRID_ROWS);
    const hueTol = clamp(state.hueTol * state.toleranceScale, 12, 75);
    const minS = clamp(state.minS / Math.sqrt(state.toleranceScale), 0.12, 0.85);
    const minV = clamp(state.minV / Math.sqrt(state.toleranceScale), 0.15, 0.85);
    const targetH = state.targetH;

    // Also compute luma for scene motion detection
    const curLuma = new Uint8Array(PROC_W * PROC_H);

    for (let y = 0; y < PROC_H; y++) {
      const gy = (y >> 3);
      const rowOff = y * PROC_W;
      for (let x = 0; x < PROC_W; x++) {
        const p = rowOff + x;
        const idx = p << 2;
        const r = imgData[idx];
        const g = imgData[idx + 1];
        const b = imgData[idx + 2];

        // Fast integer luma
        curLuma[p] = (r * 77 + g * 150 + b * 29) >> 8;

        const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const v = max / 255;
        if (v < minV) continue;

        const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
        const d = max - min;
        if (d < 12) continue;
        const s = d / max;
        if (s < minS) continue;

        let h;
        if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
        else if (max === g) h = ((b - r) / d + 2) * 60;
        else h = ((r - g) / d + 4) * 60;

        let dh = Math.abs(h - targetH);
        if (dh > 180) dh = 360 - dh;
        if (dh > hueTol) continue;

        const weight = (1 - dh / hueTol) * (0.35 + 0.65 * s) * (0.35 + 0.65 * v);
        gridScore[gy * GRID_COLS + (x >> 3)] += weight;
      }
    }

    // Pick best cell, with gentle continuity preference toward last known position
    let bestCellScore = 0;
    let bestCx = -1;
    let bestCy = -1;
    const recentlyFound = state.ball.found && (now - state.ball.lastSeenMs < 700);
    const prevGx = state.ball.x * GRID_COLS;
    const prevGy = state.ball.y * GRID_ROWS;

    for (let gy = 0; gy < GRID_ROWS; gy++) {
      for (let gx = 0; gx < GRID_COLS; gx++) {
        // 3x3 neighborhood sum for smooth peak detection
        let localSum = 0;
        for (let oy = -1; oy <= 1; oy++) {
          const ny = gy + oy;
          if (ny < 0 || ny >= GRID_ROWS) continue;
          for (let ox = -1; ox <= 1; ox++) {
            const nx = gx + ox;
            if (nx < 0 || nx >= GRID_COLS) continue;
            localSum += gridScore[ny * GRID_COLS + nx];
          }
        }
        if (localSum < 2.8) continue;

        let rank = localSum;
        if (recentlyFound) {
          const distCells = Math.hypot(gx + 0.5 - prevGx, gy + 0.5 - prevGy);
          rank *= 1 + 0.65 * Math.exp(-(distCells * distCells) / 14);
        }

        if (rank > bestCellScore) {
          bestCellScore = rank;
          bestCx = gx;
          bestCy = gy;
        }
      }
    }

    // 2. Refine centroid & radius around best cell
    if (bestCx >= 0) {
      const winR = 22; // pixels in 160x120 space
      const x0 = Math.max(0, Math.round((bestCx + 0.5) * CELL_SIZE - winR));
      const x1 = Math.min(PROC_W - 1, Math.round((bestCx + 0.5) * CELL_SIZE + winR));
      const y0 = Math.max(0, Math.round((bestCy + 0.5) * CELL_SIZE - winR));
      const y1 = Math.min(PROC_H - 1, Math.round((bestCy + 0.5) * CELL_SIZE + winR));

      let sumW = 0, sumX = 0, sumY = 0, matchCount = 0;

      for (let y = y0; y <= y1; y++) {
        const rowOff = y * PROC_W;
        for (let x = x0; x <= x1; x++) {
          const idx = (rowOff + x) << 2;
          const r = imgData[idx], g = imgData[idx + 1], b = imgData[idx + 2];
          const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
          const v = max / 255;
          if (v < minV) continue;
          const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
          const d = max - min;
          if (d < 12) continue;
          const s = d / max;
          if (s < minS) continue;

          let h;
          if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
          else if (max === g) h = ((b - r) / d + 2) * 60;
          else h = ((r - g) / d + 4) * 60;

          let dh = Math.abs(h - targetH);
          if (dh > 180) dh = 360 - dh;
          if (dh > hueTol) continue;

          const w = (1 - dh / hueTol) * (0.35 + 0.65 * s) * (0.35 + 0.65 * v);
          sumW += w;
          sumX += x * w;
          sumY += y * w;
          matchCount++;
        }
      }

      if (matchCount >= 7 && sumW > 2.2) {
        const rawX = (sumX / sumW) / PROC_W;
        const rawY = (sumY / sumW) / PROC_H;
        const estRadius = clamp(Math.sqrt(matchCount / Math.PI) / PROC_W, 0.02, 0.16);

        const dt = Math.max(0.016, (now - (state.ball.lastSeenMs || now - 33)) / 1000);
        const wasFound = state.ball.found && (now - state.ball.lastSeenMs < 400);

        if (wasFound) {
          // Smooth position with alpha-beta style filtering
          const alpha = 0.55;
          const nx = state.ball.x + alpha * (rawX - state.ball.x);
          const ny = state.ball.y + alpha * (rawY - state.ball.y);

          const instVx = (nx - state.ball.x) / dt;
          const instVy = (ny - state.ball.y) / dt;
          state.ball.vx = state.ball.vx * 0.65 + instVx * 0.35;
          state.ball.vy = state.ball.vy * 0.65 + instVy * 0.35;
          state.ball.x = nx;
          state.ball.y = ny;
        } else {
          state.ball.x = rawX;
          state.ball.y = rawY;
          state.ball.vx = 0;
          state.ball.vy = 0;
        }

        state.ball.radiusNorm = state.ball.radiusNorm * 0.7 + estRadius * 0.3;
        state.ball.speedNorm = Math.hypot(state.ball.vx, state.ball.vy);
        state.ball.confidence = clamp(sumW / 35, 0.15, 1.0);
        state.ball.found = true;
        state.ball.lastSeenMs = now;
        state.didAutoStopOnLost = false;

        if (state.ball.speedNorm > 0.055) {
          state.ball.motionHeadingDeg = vecToDeg(state.ball.vx, state.ball.vy);
        }

        // Append to trail
        const trail = state.ball.trail;
        const lastT = trail[trail.length - 1];
        if (!lastT || Math.hypot(state.ball.x - lastT.x, state.ball.y - lastT.y) > 0.008) {
          trail.push({ x: state.ball.x, y: state.ball.y, t: now });
          if (trail.length > 26) trail.shift();
        }
      } else if (now - state.ball.lastSeenMs > 320) {
        state.ball.found = false;
        state.ball.confidence = 0;
      }
    } else if (now - state.ball.lastSeenMs > 320) {
      state.ball.found = false;
      state.ball.confidence = 0;
    }

    // 3. Scene motion detection (excluding ball region so ball doesn't chase itself)
    if (state.prevLuma) {
      const bxPx = state.ball.x * PROC_W;
      const byPx = state.ball.y * PROC_H;
      const exclR = state.ball.found ? Math.max(state.ball.radiusNorm * PROC_W * 2.6, 20) : 0;
      const exclR2 = exclR * exclR;

      let mSumX = 0, mSumY = 0, mCount = 0;
      // Step by 2 for speed (4800 checks)
      for (let y = 2; y < PROC_H - 2; y += 2) {
        const rowOff = y * PROC_W;
        for (let x = 2; x < PROC_W - 2; x += 2) {
          if (exclR > 0) {
            const dx = x - bxPx;
            const dy = y - byPx;
            if (dx * dx + dy * dy < exclR2) continue;
          }
          const p = rowOff + x;
          const diff = Math.abs(curLuma[p] - state.prevLuma[p]);
          if (diff > 30) {
            mSumX += x;
            mSumY += y;
            mCount++;
          }
        }
      }

      if (mCount > 24 && mCount < 2200) {
        // Ignore global camera shake (mCount >= 2200)
        const mx = (mSumX / mCount) / PROC_W;
        const my = (mSumY / mCount) / PROC_H;
        state.sceneMotion.x = state.sceneMotion.active ? state.sceneMotion.x * 0.55 + mx * 0.45 : mx;
        state.sceneMotion.y = state.sceneMotion.active ? state.sceneMotion.y * 0.55 + my * 0.45 : my;
        state.sceneMotion.strength = clamp(mCount / 220, 0.15, 1.0);
        state.sceneMotion.active = true;
        state.sceneMotion.lastSeenMs = now;
      } else if (now - state.sceneMotion.lastSeenMs > 750) {
        state.sceneMotion.active = false;
        state.sceneMotion.strength *= 0.85;
      }
    }
    state.prevLuma = curLuma;
  }

  // ===========================================================================
  // HEADING CALIBRATION (INITIAL + ONLINE ADAPTIVE)
  // ===========================================================================
  function startHeadingCalibration() {
    if (!state.cameraActive) {
      setMood('No Camera', 'Start the camera first so I can watch the ball move.');
      return;
    }
    if (!state.ball.found) {
      setMood('Ball Not Seen', 'Make sure the ball is visible in the camera view before calibrating.');
      return;
    }
    state.isCalibrating = true;
    state.calibStartPos = { x: state.ball.x, y: state.ball.y };
    state.calibStartMs = performance.now();
    setMood('Calibrating', 'Rolling forward briefly to learn which way is North...');
  }

  function stepCalibration(now) {
    if (!state.isCalibrating) return false;

    const elapsed = now - state.calibStartMs;
    const spd = clamp(Math.min(state.maxSpeed, 48), 32, 55);

    if (state.ball.found && state.calibStartPos) {
      const dx = state.ball.x - state.calibStartPos.x;
      const dy = state.ball.y - state.calibStartPos.y;
      const dist = Math.hypot(dx, dy);

      if (dist >= 0.065 || elapsed >= 620) {
        state.isCalibrating = false;
        sendBrake(true);

        if (dist >= 0.028) {
          state.headingOffset = wrap180(vecToDeg(dx, dy));
          state.isCalibrated = true;
          setMood('Calibrated', `Orientation locked (${Math.round(state.headingOffset)}° offset)!`);
          if (api()) api().log(`Vision calibrated: headingOffset=${Math.round(state.headingOffset)}°`);
        } else {
          setMood('Calib Retry', isBleConnected()
            ? 'Barely moved — increase speed slightly or check traction.'
            : 'BLE not connected — using default 0° alignment for preview.');
        }
        return true;
      }
    } else if (elapsed >= 650) {
      state.isCalibrating = false;
      sendBrake(true);
      return true;
    }

    // Drive ball forward (ballDeg = 0)
    sendDriveCommand(spd, 0, state.headingOffset, 'Calib Forward');
    return true;
  }

  function updateOnlineCalibration(now) {
    if (!state.ball.found || !state.autoActive || state.isCalibrating) {
      state.onlineCalibRef = null;
      return;
    }
    const cmd = state.lastCommand;
    if (cmd.speed < 24 || now - cmd.timeMs > 250) {
      state.onlineCalibRef = null;
      return;
    }

    const ref = state.onlineCalibRef;
    if (!ref || Math.abs(angleDiff(cmd.ballDeg, ref.cmdBallDeg)) > 18) {
      state.onlineCalibRef = {
        x: state.ball.x,
        y: state.ball.y,
        t: now,
        cmdBallDeg: cmd.ballDeg,
        cmdSpeed: cmd.speed
      };
      return;
    }

    const dt = now - ref.t;
    if (dt >= 260) {
      const dx = state.ball.x - ref.x;
      const dy = state.ball.y - ref.y;
      const dist = Math.hypot(dx, dy);
      if (dist > 0.025 && dist < 0.35) {
        const obsCamDeg = vecToDeg(dx, dy);
        const measuredOffset = wrap180(obsCamDeg - ref.cmdBallDeg);
        const err = angleDiff(measuredOffset, state.headingOffset);
        // Smooth circular EMA update
        state.headingOffset = wrap180(state.headingOffset + err * 0.18);
        state.isCalibrated = true;
      }
      state.onlineCalibRef = {
        x: state.ball.x,
        y: state.ball.y,
        t: now,
        cmdBallDeg: cmd.ballDeg,
        cmdSpeed: cmd.speed
      };
    }
  }

  // ===========================================================================
  // AUTONOMY & PERSONALITY ENGINE
  // ===========================================================================
  function pickSafePoint(minDistFromBall = 0.18) {
    for (let i = 0; i < 12; i++) {
      const tx = SAFE_MARGIN + 0.06 + Math.random() * (1 - 2 * (SAFE_MARGIN + 0.06));
      const ty = SAFE_MARGIN + 0.06 + Math.random() * (1 - 2 * (SAFE_MARGIN + 0.06));
      if (!state.ball.found || Math.hypot(tx - state.ball.x, ty - state.ball.y) >= minDistFromBall) {
        return { x: tx, y: ty };
      }
    }
    return { x: 0.5, y: 0.5 };
  }

  function clampToSafeZone(x, y) {
    return {
      x: clamp(x, SAFE_MARGIN + 0.04, 1 - SAFE_MARGIN - 0.04),
      y: clamp(y, SAFE_MARGIN + 0.04, 1 - SAFE_MARGIN - 0.04)
    };
  }

  function driveToward(tx, ty, speedFactor = 1.0, label = 'Auto') {
    const dx = tx - state.ball.x;
    const dy = ty - state.ball.y;
    const dist = Math.hypot(dx, dy);
    const camDeg = vecToDeg(dx, dy);
    const ballDeg = wrap180(camDeg - state.headingOffset);

    // Proportional speed ramp-down near target so it doesn't overshoot wildly
    const distGain = clamp(dist / 0.18, 0.35, 1.0);
    const pScale = PERSONALITIES[state.personality].speedScale;
    const speed = clamp(Math.round(state.maxSpeed * pScale * speedFactor * distGain), 18, state.maxSpeed);

    sendDriveCommand(speed, ballDeg, camDeg, label);
    return dist;
  }

  function setMood(mood, thought) {
    state.mood = mood;
    if (thought !== undefined) state.thought = thought;
  }

  function setThought(thought) {
    state.thought = thought;
  }

  function stepAutonomy(now) {
    if (!state.autoActive) return;

    // 1. Calibration takes priority
    if (stepCalibration(now)) return;

    // 2. Lost-ball safety guard
    if (!state.ball.found) {
      if (now - state.ball.lastSeenMs > LOST_STOP_MS) {
        if (!state.didAutoStopOnLost) {
          state.didAutoStopOnLost = true;
          sendBrake(true);
        }
        setMood('Searching', 'Lost sight of the ball — braking for safety!');
      }
      return;
    }

    const bx = state.ball.x;
    const by = state.ball.y;

    // 3. Boundary Guard (keep ball inside camera arena)
    const outOfBounds =
      bx < SAFE_MARGIN || bx > 1 - SAFE_MARGIN ||
      by < SAFE_MARGIN || by > 1 - SAFE_MARGIN;

    if (outOfBounds) {
      state.target = { x: 0.5, y: 0.5 };
      setMood('Edge!', 'Whoa, close to the edge! Steering back to center.');
      if (state.syncLedWithMood) sendMoodLed(255, 110, 0);
      driveToward(0.5, 0.5, 0.85, 'Boundary Guard');
      return;
    }

    // 4. Stuck / Bump Recovery
    if (state.subState === 'recover') {
      if (now < state.stateUntilMs) {
        const ballDeg = wrap180(state.recoverCamDeg - state.headingOffset);
        sendDriveCommand(Math.min(45, state.maxSpeed), ballDeg, state.recoverCamDeg, 'Bump Recover');
        return;
      } else {
        state.subState = 'wander';
        state.target = pickSafePoint(0.2);
        state.stuckRef = null;
      }
    } else if (state.lastCommand.speed >= 24) {
      if (!state.stuckRef) {
        state.stuckRef = { x: bx, y: by, t: now };
      } else if (now - state.stuckRef.t > 1500) {
        const moved = Math.hypot(bx - state.stuckRef.x, by - state.stuckRef.y);
        if (moved < 0.018 && isBleConnected()) {
          state.subState = 'recover';
          state.stateUntilMs = now + 650;
          state.recoverCamDeg = wrap180(vecToDeg(0.5 - bx, 0.5 - by) + (Math.random() * 60 - 30));
          setMood('Bumped!', 'Oof, obstacle! Backing around it.');
          if (state.syncLedWithMood) sendMoodLed(255, 70, 20);
          state.stuckRef = null;
          return;
        }
        state.stuckRef = { x: bx, y: by, t: now };
      }
    } else {
      state.stuckRef = null;
    }

    // 5. Personality State Machines
    const p = state.personality;
    const motion = state.sceneMotion;

    if (p === 'curious') {
      runCuriousPersonality(now, bx, by, motion);
    } else if (p === 'playful') {
      runPlayfulPersonality(now, bx, by, motion);
    } else if (p === 'shy') {
      runShyPersonality(now, bx, by, motion);
    } else if (p === 'guard') {
      runGuardPersonality(now, bx, by, motion);
    } else if (p === 'goto') {
      runGotoPersonality(now, bx, by);
    }

    updateOnlineCalibration(now);
  }

  function runCuriousPersonality(now, bx, by, motion) {
    // React to interesting movement in the room
    if (motion.active && motion.strength > 0.22 && state.subState !== 'investigate') {
      state.subState = 'investigate';
      state.target = clampToSafeZone(motion.x, motion.y);
      state.stateUntilMs = now + 3200;
      setMood('Intrigued', 'Ooh, something moved! Going to check it out...');
      if (state.syncLedWithMood) sendMoodLed(0, 255, 190);
    }

    if (state.subState === 'pause') {
      if (now < state.stateUntilMs) {
        // Gentle curious look-around wiggle (speed 0 aim)
        const phase = Math.sin(now / 260) * 35;
        sendDriveCommand(0, phase, phase + state.headingOffset, 'Curious Look');
        return;
      }
      state.subState = 'wander';
      state.target = pickSafePoint(0.22);
      setMood('Exploring', 'Let’s see what’s over here!');
      if (state.syncLedWithMood) sendMoodLed(0, 200, 255);
    }

    if (!state.target) state.target = pickSafePoint(0.2);

    const dist = driveToward(state.target.x, state.target.y, state.subState === 'investigate' ? 0.9 : 0.72, 'Curious');
    if (dist < 0.085 || (state.subState === 'investigate' && now > state.stateUntilMs)) {
      sendBrake(false);
      state.subState = 'pause';
      state.stateUntilMs = now + 1400 + Math.random() * 1400;
      setMood('Pondering', 'Hmm... interesting spot. Looking around.');
      if (state.syncLedWithMood) sendMoodLed(40, 255, 220);
    }
  }

  function runPlayfulPersonality(now, bx, by, motion) {
    state.energy = clamp(state.energy + 0.08, 40, 100);

    // Eagerly chase hand / motion!
    if (motion.active && motion.strength > 0.18) {
      state.target = clampToSafeZone(motion.x, motion.y);
      state.subState = 'chase';
      setMood('Chasing!', 'Ooh! Play with me! Catching that!');
      if (state.syncLedWithMood) sendMoodLed(255, 220, 0);
    }

    if (state.subState === 'wiggle') {
      if (now < state.stateUntilMs) {
        const wag = Math.sin(now / 110) * 70;
        sendDriveCommand(0, wag, wag + state.headingOffset, 'Happy Wiggle');
        if (state.syncLedWithMood) {
          const pulse = Math.round(128 + 127 * Math.sin(now / 120));
          sendMoodLed(pulse, 255, 80);
        }
        return;
      }
      state.subState = 'wander';
      state.target = pickSafePoint(0.28);
      setMood('Zoomies!', 'Wheee! Next spot!');
    }

    if (!state.target) state.target = pickSafePoint(0.25);

    const dist = driveToward(state.target.x, state.target.y, 1.0, 'Playful');
    if (dist < 0.095) {
      sendBrake(false);
      state.subState = 'wiggle';
      state.stateUntilMs = now + 950;
      setMood('Happy!', 'Got it! *happy wiggle*');
    } else if (state.subState === 'chase' && !motion.active) {
      state.subState = 'wander';
    }
  }

  function runShyPersonality(now, bx, by, motion) {
    // If movement appears nearby, get startled and flee to opposite side!
    if (motion.active && motion.strength > 0.2) {
      const distToMotion = Math.hypot(motion.x - bx, motion.y - by);
      if (distToMotion < 0.55) {
        // Compute escape point away from motion
        const awayX = bx - motion.x;
        const awayY = by - motion.y;
        const mag = Math.hypot(awayX, awayY) || 1;
        const escapeTarget = clampToSafeZone(bx + (awayX / mag) * 0.42, by + (awayY / mag) * 0.42);
        state.target = escapeTarget;
        state.subState = 'flee';
        state.stateUntilMs = now + 2200;
        setMood('Startled!', 'Eep! Someone moved! Rolling away!');
        if (state.syncLedWithMood) sendMoodLed(255, 45, 130);
      }
    }

    if (state.subState === 'flee') {
      const dist = driveToward(state.target.x, state.target.y, 1.0, 'Shy Flee');
      if (dist < 0.09 || now > state.stateUntilMs) {
        sendBrake(false);
        state.subState = 'pause';
        state.stateUntilMs = now + 2600;
        setMood('Hiding...', 'Okay... staying very still now.');
        if (state.syncLedWithMood) sendMoodLed(120, 80, 230);
      }
      return;
    }

    if (state.subState === 'pause') {
      if (now < state.stateUntilMs) {
        return; // Stay quietly parked
      }
      state.subState = 'wander';
      state.target = pickSafePoint(0.16);
      setMood('Peeking', 'Coast looks clear... tiptoeing gently.');
      if (state.syncLedWithMood) sendMoodLed(160, 115, 255);
    }

    if (!state.target) state.target = pickSafePoint(0.16);
    const dist = driveToward(state.target.x, state.target.y, 0.52, 'Shy Drift');
    if (dist < 0.085) {
      sendBrake(false);
      state.subState = 'pause';
      state.stateUntilMs = now + 2500 + Math.random() * 1500;
      setMood('Calm', 'Nice quiet corner...');
    }
  }

  function runGuardPersonality(now, bx, by, motion) {
    const corners = [
      { x: SAFE_MARGIN + 0.09, y: SAFE_MARGIN + 0.09 },
      { x: 1 - SAFE_MARGIN - 0.09, y: SAFE_MARGIN + 0.09 },
      { x: 1 - SAFE_MARGIN - 0.09, y: 1 - SAFE_MARGIN - 0.09 },
      { x: SAFE_MARGIN + 0.09, y: 1 - SAFE_MARGIN - 0.09 }
    ];

    if (motion.active && motion.strength > 0.25 && state.subState !== 'alert') {
      state.subState = 'alert';
      state.target = clampToSafeZone(motion.x, motion.y);
      state.stateUntilMs = now + 2800;
      setMood('INTRUDER!', 'Motion detected in sector! Investigating.');
    }

    if (state.subState === 'alert') {
      // Red/Blue police strobe
      if (state.syncLedWithMood) {
        const isRed = Math.floor(now / 220) % 2 === 0;
        sendMoodLed(isRed ? 255 : 0, 20, isRed ? 20 : 255);
      }
      const dist = driveToward(state.target.x, state.target.y, 0.92, 'Guard Alert');
      if (dist < 0.1 || now > state.stateUntilMs) {
        state.subState = 'patrol';
        state.target = corners[state.patrolIdx];
        setMood('All Clear', 'Sector checked. Resuming perimeter patrol.');
        if (state.syncLedWithMood) sendMoodLed(40, 140, 255);
      }
      return;
    }

    state.target = corners[state.patrolIdx];
    setMood('Patrolling', `Holding perimeter — heading to Waypoint ${state.patrolIdx + 1}/4.`);
    if (state.syncLedWithMood) sendMoodLed(40, 140, 255);

    const dist = driveToward(state.target.x, state.target.y, 0.72, 'Guard Patrol');
    if (dist < 0.09) {
      state.patrolIdx = (state.patrolIdx + 1) % corners.length;
      state.target = corners[state.patrolIdx];
    }
  }

  function runGotoPersonality(now, bx, by) {
    if (!state.target) {
      setMood('Waiting', 'Tap anywhere on the camera view to send me there!');
      if (state.syncLedWithMood) sendMoodLed(16, 210, 140);
      return;
    }

    const dist = driveToward(state.target.x, state.target.y, 0.9, 'Tap-to-Go');
    if (dist < 0.075) {
      sendBrake(true);
      state.target = null;
      setMood('Arrived!', 'Made it! Tap a new spot whenever you are ready.');
      if (state.syncLedWithMood) sendMoodLed(0, 255, 110, true);
    } else {
      setMood('En Route', `Navigating to target (${Math.round(dist * 100)}% away)...`);
    }
  }

  // ===========================================================================
  // HUD CANVAS RENDERING
  // ===========================================================================
  function renderHud(now) {
    const canvas = els.canvas;
    const ctx = canvas.getContext('2d');
    const vw = els.video.videoWidth || 640;
    const vh = els.video.videoHeight || 480;

    if (canvas.width !== vw || canvas.height !== vh) {
      canvas.width = vw;
      canvas.height = vh;
    }

    // 1. Draw live camera frame
    ctx.save();
    if (state.mirror) {
      ctx.translate(vw, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(els.video, 0, 0, vw, vh);
    ctx.restore();

    // 2. Safe Play Zone boundary
    const sx = SAFE_MARGIN * vw;
    const sy = SAFE_MARGIN * vh;
    const sw = (1 - 2 * SAFE_MARGIN) * vw;
    const sh = (1 - 2 * SAFE_MARGIN) * vh;

    ctx.save();
    ctx.strokeStyle = state.autoActive ? 'rgba(56, 189, 248, 0.55)' : 'rgba(148, 163, 184, 0.35)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(sx, sy, sw, sh);
    ctx.restore();

    // 3. Scene motion hotspot
    if (state.sceneMotion.active) {
      const mx = state.sceneMotion.x * vw;
      const my = state.sceneMotion.y * vh;
      const pulseR = 14 + Math.sin(now / 120) * 5;
      ctx.save();
      ctx.beginPath();
      ctx.arc(mx, my, pulseR, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.fillStyle = 'rgba(251, 191, 36, 0.2)';
      ctx.fill();
      ctx.font = 'bold 11px monospace';
      ctx.fillStyle = '#fbbf24';
      ctx.fillText('MOTION', mx + pulseR + 4, my + 4);
      ctx.restore();
    }

    // 4. Target Waypoint
    if (state.target && (state.autoActive || state.personality === 'goto')) {
      const tx = state.target.x * vw;
      const ty = state.target.y * vh;
      ctx.save();
      ctx.beginPath();
      ctx.arc(tx, ty, 12, 0, Math.PI * 2);
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(tx - 16, ty); ctx.lineTo(tx + 16, ty);
      ctx.moveTo(tx, ty - 16); ctx.lineTo(tx, ty + 16);
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.65)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      if (state.ball.found) {
        ctx.beginPath();
        ctx.setLineDash([4, 4]);
        ctx.moveTo(state.ball.x * vw, state.ball.y * vh);
        ctx.lineTo(tx, ty);
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.5)';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.restore();
    }

    // 5. Ball Trail
    const trail = state.ball.trail;
    if (trail.length > 1) {
      ctx.save();
      for (let i = 1; i < trail.length; i++) {
        const a = trail[i - 1];
        const b = trail[i];
        const alpha = (i / trail.length) * 0.7;
        ctx.beginPath();
        ctx.moveTo(a.x * vw, a.y * vh);
        ctx.lineTo(b.x * vw, b.y * vh);
        ctx.strokeStyle = `rgba(56, 189, 248, ${alpha.toFixed(2)})`;
        ctx.lineWidth = 3;
        ctx.stroke();
      }
      ctx.restore();
    }

    // 6. Detected Ball Reticle + Direction Arrows
    if (state.ball.found) {
      const bx = state.ball.x * vw;
      const by = state.ball.y * vh;
      const r = Math.max(18, state.ball.radiusNorm * vw * 1.35);

      ctx.save();
      // Outer lock ring
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 3;
      ctx.stroke();

      // Center dot
      ctx.beginPath();
      ctx.arc(bx, by, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();

      // Observed velocity heading arrow (cyan)
      if (state.ball.motionHeadingDeg !== null && state.ball.speedNorm > 0.04) {
        const rad = (state.ball.motionHeadingDeg * Math.PI) / 180;
        const len = clamp(state.ball.speedNorm * 140, 26, 75);
        drawArrow(ctx, bx, by, bx + Math.sin(rad) * len, by - Math.cos(rad) * len, '#38bdf8', 3);
      }

      // Commanded direction arrow (amber) when driving
      if (state.autoActive && state.lastCommand.speed > 5) {
        const rad = (state.lastCommand.camDeg * Math.PI) / 180;
        const len = 34 + (state.lastCommand.speed / 100) * 32;
        drawArrow(ctx, bx, by, bx + Math.sin(rad) * len, by - Math.cos(rad) * len, '#f59e0b', 2.5);
      }

      // Coordinates label
      ctx.font = 'bold 12px monospace';
      ctx.fillStyle = '#e0f2fe';
      ctx.fillText(
        `BALL (${Math.round(state.ball.x * 100)}%, ${Math.round(state.ball.y * 100)}%)`,
        bx + r + 6,
        by - 4
      );
      ctx.restore();
    }

    // 7. Tap ripple feedback
    if (state.tapRipple && now - state.tapRipple.t < 550) {
      const progress = (now - state.tapRipple.t) / 550;
      ctx.save();
      ctx.beginPath();
      ctx.arc(state.tapRipple.x * vw, state.tapRipple.y * vh, 8 + progress * 34, 0, Math.PI * 2);
      ctx.strokeStyle = state.tapRipple.color;
      ctx.globalAlpha = 1 - progress;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawArrow(ctx, x1, y1, x2, y2, color, width) {
    const headLen = 10;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // ===========================================================================
  // MAIN ANIMATION LOOP
  // ===========================================================================
  let lastTelemetryUiMs = 0;

  function visionLoop(now) {
    if (!state.cameraActive) {
      state.rafId = null;
      return;
    }

    const dt = now - state.lastFrameTime;
    state.lastFrameTime = now;
    if (dt > 0) {
      state.fps = state.fps * 0.85 + (1000 / dt) * 0.15;
    }

    processVisionFrame(now);
    stepAutonomy(now);
    renderHud(now);

    if (now - lastTelemetryUiMs > 120) {
      lastTelemetryUiMs = now;
      updateTelemetryUI();
    }

    state.rafId = requestAnimationFrame(visionLoop);
  }

  // ===========================================================================
  // USER INTERACTIONS (CANVAS TAP, PRESETS, AUTONOMY TOGGLE)
  // ===========================================================================
  function handleCanvasPointerDown(e) {
    if (!state.cameraActive) return;
    const rect = els.canvas.getBoundingClientRect();
    const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const ny = clamp((e.clientY - rect.top) / rect.height, 0, 1);

    // If personality is Tap-to-Go AND tapMode is 'goto', set waypoint!
    if (state.tapMode === 'goto' || (state.personality === 'goto' && state.autoActive)) {
      state.target = clampToSafeZone(nx, ny);
      state.tapRipple = { x: nx, y: ny, t: performance.now(), color: '#34d399' };
      setMood('Waypoint Set', `Target locked at (${Math.round(nx * 100)}%, ${Math.round(ny * 100)}%).`);
      return;
    }

    // Otherwise sample color from a 5x5 patch around tap in procCanvas
    const px = clamp(Math.round(nx * PROC_W), 2, PROC_W - 3);
    const py = clamp(Math.round(ny * PROC_H), 2, PROC_H - 3);
    const patch = procCtx.getImageData(px - 2, py - 2, 5, 5).data;

    let rSum = 0, gSum = 0, bSum = 0;
    const count = patch.length / 4;
    for (let i = 0; i < patch.length; i += 4) {
      rSum += patch[i];
      gSum += patch[i + 1];
      bSum += patch[i + 2];
    }
    const r = Math.round(rSum / count);
    const g = Math.round(gSum / count);
    const b = Math.round(bSum / count);
    const hsv = rgbToHsv(r, g, b);

    state.presetKey = 'custom';
    state.targetH = hsv.h;
    state.minS = clamp(hsv.s * 0.48, 0.14, 0.65);
    state.minV = clamp(hsv.v * 0.48, 0.18, 0.65);
    state.hueTol = 28;
    state.tapRipple = { x: nx, y: ny, t: performance.now(), color: `rgb(${r},${g},${b})` };

    if (els.selColorPreset) els.selColorPreset.value = 'custom';
    updateColorSwatch();
    setMood('Color Sampled', `Locked onto tapped color (H=${Math.round(hsv.h)}°).`);
  }

  function applyColorPreset(key, syncLed = true) {
    const preset = COLOR_PRESETS[key];
    if (!preset) return;
    state.presetKey = key;
    if (key !== 'custom') {
      state.targetH = preset.h;
      state.minS = preset.s;
      state.minV = preset.v;
      state.hueTol = preset.hueTol;
      if (syncLed && preset.rgb && isBleConnected()) {
        sendMoodLed(preset.rgb[0], preset.rgb[1], preset.rgb[2], true);
      }
    }
    updateColorSwatch();
  }

  function startAutonomy() {
    if (!state.cameraActive) {
      setMood('Camera Off', 'Start the camera first so I can see the ball!');
      return;
    }
    state.autoActive = true;
    window.__visionAutoActive = true;
    state.subState = 'wander';
    state.target = state.personality === 'goto' ? state.target : pickSafePoint(0.2);
    state.stuckRef = null;
    state.didAutoStopOnLost = false;

    // Auto-calibrate orientation if BLE is connected, ball is visible, and not yet calibrated
    if (isBleConnected() && state.ball.found && !state.isCalibrated) {
      startHeadingCalibration();
    } else {
      const p = PERSONALITIES[state.personality];
      setMood(p.name, isBleConnected()
        ? `${p.name} mode active!`
        : `${p.name} preview active (connect BLE to drive real ball).`);
    }

    updateAutonomyUI();
  }

  function stopAutonomy() {
    state.autoActive = false;
    state.isCalibrating = false;
    window.__visionAutoActive = false;
    sendBrake(true);
    setMood('Paused', 'Autonomy paused. Ball braked.');
    updateAutonomyUI();
  }

  function selectPersonality(key) {
    if (!PERSONALITIES[key]) return;
    state.personality = key;
    state.subState = 'wander';
    state.target = key === 'goto' ? null : pickSafePoint(0.2);

    // Automatically switch tap mode to 'goto' when Tap-to-Go is selected
    state.tapMode = key === 'goto' ? 'goto' : 'sample';
    updateTapModeUI();

    document.querySelectorAll('.auto-personality-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.personality === key);
    });

    const p = PERSONALITIES[key];
    if (els.lblPersonalityDesc) els.lblPersonalityDesc.textContent = p.desc;
    if (state.autoActive) {
      setMood(p.name, `Switched to ${p.name}!`);
      if (state.syncLedWithMood && p.baseColor) {
        sendMoodLed(p.baseColor[0], p.baseColor[1], p.baseColor[2], true);
      }
    }
  }

  // ===========================================================================
  // UI SYNC HELPERS
  // ===========================================================================
  function updateColorSwatch() {
    if (!els.colorSwatch) return;
    els.colorSwatch.style.backgroundColor = hsvToCss(state.targetH, 0.9, 0.95);
  }

  function updateCameraUI() {
    if (els.btnToggleCamera) {
      els.btnToggleCamera.textContent = state.cameraActive ? '⏹ Stop Camera' : '📷 Start Camera';
      els.btnToggleCamera.classList.toggle('danger', state.cameraActive);
    }
    if (els.placeholder) {
      els.placeholder.style.display = state.cameraActive ? 'none' : 'flex';
    }
    if (els.btnFlipCamera) els.btnFlipCamera.disabled = !state.cameraActive;
    if (els.btnCalibrate) els.btnCalibrate.disabled = !state.cameraActive;
    if (els.btnToggleAuto) els.btnToggleAuto.disabled = !state.cameraActive;
  }

  function updateAutonomyUI() {
    if (!els.btnToggleAuto) return;
    els.btnToggleAuto.textContent = state.autoActive ? '⏸ Pause Autonomy' : '✨ Start Autonomy';
    els.btnToggleAuto.classList.toggle('danger', state.autoActive);
  }

  function updateTapModeUI() {
    if (!els.btnTapMode) return;
    if (state.tapMode === 'goto') {
      els.btnTapMode.textContent = 'Tap Video: Set Waypoint 🎯';
    } else {
      els.btnTapMode.textContent = 'Tap Video: Sample Color 🎨';
    }
  }

  function updateTelemetryUI() {
    if (els.hudMood) els.hudMood.textContent = `${PERSONALITIES[state.personality].emoji} ${state.mood}`;
    if (els.hudThought) els.hudThought.textContent = state.thought;
    if (els.hudBleNotice) {
      els.hudBleNotice.style.display = (state.autoActive && !isBleConnected()) ? 'inline-block' : 'none';
    }

    if (els.valBallPos) {
      els.valBallPos.textContent = state.ball.found
        ? `${Math.round(state.ball.x * 100)}%, ${Math.round(state.ball.y * 100)}%`
        : 'Not found';
    }
    if (els.valBallDir) {
      els.valBallDir.textContent = state.ball.motionHeadingDeg !== null
        ? `${Math.round(state.ball.motionHeadingDeg)}°`
        : '--';
    }
    if (els.valCalibOffset) {
      els.valCalibOffset.textContent = state.isCalibrated
        ? `${Math.round(state.headingOffset)}° (Locked)`
        : `${Math.round(state.headingOffset)}° (Uncal)`;
    }
    if (els.valVisionFps) {
      els.valVisionFps.textContent = `${Math.round(state.fps)} fps`;
    }
  }

  // ===========================================================================
  // INITIALIZATION & EVENT BINDING
  // ===========================================================================
  function init() {
    els = {
      video: document.getElementById('autoVideo'),
      canvas: document.getElementById('autoCanvas'),
      placeholder: document.getElementById('autoCameraPlaceholder'),
      hudMood: document.getElementById('autoHudMood'),
      hudThought: document.getElementById('autoHudThought'),
      hudBleNotice: document.getElementById('autoBleNotice'),

      btnToggleCamera: document.getElementById('btnAutoToggleCamera'),
      btnFlipCamera: document.getElementById('btnAutoFlipCamera'),
      btnCalibrate: document.getElementById('btnAutoCalibrate'),
      btnToggleAuto: document.getElementById('btnAutoToggle'),
      btnEmergencyStop: document.getElementById('btnAutoEmergencyStop'),
      btnSyncLed: document.getElementById('btnAutoSyncLed'),
      btnTapMode: document.getElementById('btnAutoTapMode'),

      selColorPreset: document.getElementById('selAutoColorPreset'),
      colorSwatch: document.getElementById('autoColorSwatch'),
      sliderTol: document.getElementById('sliderAutoTol'),
      lblTol: document.getElementById('lblAutoTol'),
      sliderMaxSpeed: document.getElementById('sliderAutoMaxSpeed'),
      lblMaxSpeed: document.getElementById('lblAutoMaxSpeed'),
      chkMirror: document.getElementById('chkAutoMirror'),
      chkMoodLed: document.getElementById('chkAutoMoodLed'),

      lblPersonalityDesc: document.getElementById('lblAutoPersonalityDesc'),
      valBallPos: document.getElementById('valAutoPos'),
      valBallDir: document.getElementById('valAutoDir'),
      valCalibOffset: document.getElementById('valAutoCalib'),
      valVisionFps: document.getElementById('valAutoFps')
    };

    if (!els.canvas) return;

    // Bind buttons
    els.btnToggleCamera.addEventListener('click', () => {
      if (state.cameraActive) stopCamera();
      else startCamera();
    });
    els.btnFlipCamera.addEventListener('click', flipCamera);
    els.btnCalibrate.addEventListener('click', startHeadingCalibration);
    els.btnToggleAuto.addEventListener('click', () => {
      if (state.autoActive) stopAutonomy();
      else startAutonomy();
    });
    els.btnEmergencyStop.addEventListener('click', () => {
      stopAutonomy();
      sendBrake(true);
    });
    els.btnSyncLed.addEventListener('click', () => {
      const preset = COLOR_PRESETS[state.presetKey];
      if (preset && preset.rgb) {
        sendMoodLed(preset.rgb[0], preset.rgb[1], preset.rgb[2], true);
        setThought(`Sent ${preset.label} to ball LED for easier tracking.`);
      } else {
        setThought('Select a preset color (Cyan/Magenta/Green/Gold) to sync the LED.');
      }
    });
    els.btnTapMode.addEventListener('click', () => {
      state.tapMode = state.tapMode === 'sample' ? 'goto' : 'sample';
      updateTapModeUI();
    });

    // Canvas tap
    els.canvas.addEventListener('pointerdown', handleCanvasPointerDown);

    // Controls
    els.selColorPreset.addEventListener('change', (e) => {
      applyColorPreset(e.target.value, true);
    });
    els.sliderTol.addEventListener('input', (e) => {
      state.toleranceScale = parseFloat(e.target.value);
      els.lblTol.textContent = `${Math.round(state.toleranceScale * 100)}%`;
    });
    els.sliderMaxSpeed.addEventListener('input', (e) => {
      state.maxSpeed = parseInt(e.target.value, 10);
      els.lblMaxSpeed.textContent = `${state.maxSpeed}%`;
    });
    els.chkMirror.addEventListener('change', (e) => {
      state.mirror = e.target.checked;
    });
    els.chkMoodLed.addEventListener('change', (e) => {
      state.syncLedWithMood = e.target.checked;
    });

    // Personality buttons
    document.querySelectorAll('.auto-personality-btn').forEach(btn => {
      btn.addEventListener('click', () => selectPersonality(btn.dataset.personality));
    });

    // Safety hooks: pause autonomy when switching tabs, hiding page, or disconnecting BLE
    document.querySelectorAll('.nav-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        if (tab.dataset.tab !== 'tab-auto' && state.autoActive) {
          stopAutonomy();
        }
      });
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.autoActive) {
        stopAutonomy();
      }
    });

    window.addEventListener('robotball:disconnected', () => {
      if (state.autoActive) {
        setMood('Disconnected', 'Bluetooth disconnected — running in preview mode.');
      }
    });

    window.addEventListener('robotball:connected', () => {
      if (state.cameraActive) {
        setThought('Bluetooth connected! Calibrate or start Autonomy whenever ready.');
      }
    });

    updateColorSwatch();
    updateCameraUI();
    updateAutonomyUI();
    updateTapModeUI();
    selectPersonality('curious');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
