/**
 * Complex Noise — main application entry point.
 *
 * This is the only module that touches the app's DOM. Everything else owns
 * state and publishes it:
 *
 *   audio.js        → Web Audio engine + EQ + timer + wake lock
 *   still-field.js  → canvas visualisation (owns only its own canvas)
 *   theme.js        → Still Theme (dark / bone)
 *   noise.js        → procedural buffer generation (used by audio)
 *   storage.js      → safe, typed localStorage access
 *   constants.js    → shared numbers, defaults & storage keys
 *   ui-chrome.js    → immersion hide / show of the main controls
 *   offline.js      → service-worker update state for this tab
 *   hud.js          → the stats panel's strings (pure; no DOM of its own)
 *
 * ## The rule that keeps this app correct
 *
 * Event handlers only *call* into the state modules. They never update the UI
 * directly. Rendering happens exclusively in the `subscribe()` callbacks
 * below, because state changes for reasons that have no click behind them —
 * the sleep timer stopping playback overnight is the obvious one. Updating the
 * play button inside its own click handler is how that button ends up frozen
 * on "pause" after a timer fires.
 */

import { PLAY_ICON, PAUSE_ICON, DEFAULTS, STORAGE_KEYS, formatTimerDuration } from './constants.js';
import * as audio from './audio.js';
import { initDiagnostics } from './diagnostics.js';
import * as stillField from './still-field.js';
import * as theme from './theme.js';
import * as uiChrome from './ui-chrome.js';
import * as hud from './hud.js';
import * as offline from './offline.js';
import { readBool, write } from './storage.js';

/** Compact play/pause icons for the minimised chrome (slightly smaller). */
const MINI_PLAY_ICON = '<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const MINI_PAUSE_ICON = '<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>';

/** Icon + label for the floating restore control. */
const SHOW_CONTROLS_HTML = `
  <svg class="chrome-toggle-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M4 7h16M4 12h16M4 17h16"/>
  </svg>
  <span class="chrome-toggle-text">Show controls</span>
`;

// ----------------------------------------------------------
// DOM references
// ----------------------------------------------------------
const els = {
  playBtn: document.getElementById('playBtn'),
  minimisedPlayBtn: document.getElementById('minimisedPlayBtn'),
  volume: document.getElementById('volume'),
  timer: document.getElementById('timer'),
  timerValue: document.getElementById('timerValue'),
  timerPresets: document.querySelectorAll('[data-timer-hours]'),
  timerCountdownRow: document.getElementById('timerCountdownRow'),
  timerCountdown: document.getElementById('timerCountdown'),
  timerExtend: document.getElementById('timerExtend'),
  timerClockForm: document.getElementById('timerClockForm'),
  timerStopAt: document.getElementById('timerStopAt'),
  timerFadeSeconds: document.getElementById('timerFadeSeconds'),
  safetyNote: document.getElementById('safetyNote'),
  safetyDismiss: document.getElementById('safetyDismiss'),
  status: document.getElementById('status'),
  minimisedStatus: document.getElementById('minimisedStatus'),
  typeButtons: Array.from(document.querySelectorAll('.type-btn')),
  themeSegs: Array.from(document.querySelectorAll('.theme-seg')),
  eqLow: document.getElementById('stillEqLow'),
  eqMid: document.getElementById('stillEqMid'),
  eqHigh: document.getElementById('stillEqHigh'),
  fieldToggle: document.getElementById('stillFieldToggle'),
  fieldIntensity: document.getElementById('stillFieldIntensity'),
  fieldSpeed: document.getElementById('stillFieldSpeed'),
  glassToggle: document.getElementById('stillGlassToggle'),
  fieldCanvas: document.getElementById('stillField'),
  fieldInfoCanvas: document.getElementById('stillFieldInfo'),
  // Field Lab — renderer parameters exposed under the equaliser
  fieldDensity: document.getElementById('fieldDensity'),
  fieldDensityValue: document.getElementById('fieldDensityValue'),
  fieldReach: document.getElementById('fieldReach'),
  fieldReachValue: document.getElementById('fieldReachValue'),
  fieldTrail: document.getElementById('fieldTrail'),
  fieldTrailValue: document.getElementById('fieldTrailValue'),
  fieldDepth: document.getElementById('fieldDepth'),
  fieldDepthValue: document.getElementById('fieldDepthValue'),
  fieldDwell: document.getElementById('fieldDwell'),
  fieldDwellValue: document.getElementById('fieldDwellValue'),
  fpsSegs: Array.from(document.querySelectorAll('.fps-seg')),
  fieldCodeToggle: document.getElementById('fieldCodeToggle'),
  fieldCalloutToggle: document.getElementById('fieldCalloutToggle'),
  fieldEdgeToggle: document.getElementById('fieldEdgeToggle'),
  fieldOverlayValue: document.getElementById('fieldOverlayValue'),
  fieldLabReset: document.getElementById('fieldLabReset'),
  diagnosticsToggle: document.getElementById('diagnosticsToggle'),
  diagnosticsCount: document.getElementById('diagnosticsCount'),
  diagnosticsMark: document.getElementById('diagnosticsMark'),
  diagnosticsCopy: document.getElementById('diagnosticsCopy'),
  diagnosticsClear: document.getElementById('diagnosticsClear'),
  diagnosticsFeedback: document.getElementById('diagnosticsFeedback'),
  diagnosticsReport: document.getElementById('diagnosticsReport'),
  /** Floating restore button — only visible when chrome is hidden. */
  chromeToggle: document.getElementById('uiChromeToggle'),
  /** Dedicated minimise action button inside the Still Field card. */
  chromeMinimise: document.getElementById('uiChromeMinimise'),
  minimisedChrome: document.getElementById('minimisedChrome'),
  nightToggle: document.getElementById('nightToggle'),
  offlineUpdate: document.getElementById('offlineUpdate'),
  offlineAnnouncement: document.getElementById('offlineAnnouncement'),
  // Package D/E foundations — toggles already in index.html
  fieldNerdToggle: document.getElementById('stillFieldNerdToggle'),
  fieldTextureToggle: document.getElementById('stillFieldTextureToggle'),
  stillTextureEl: document.querySelector('.still-texture'),
  // Info layer readout and fold
  nerdHud: document.getElementById('nerdHud'),
  nerdFoldBtn: document.getElementById('nerdFoldBtn'),
  nerdTabs: Array.from(document.querySelectorAll('[data-nerd-view]')),
  nerdViews: Array.from(document.querySelectorAll('.nerd-hud-view')),
  nerdHealth: document.getElementById('nerdHealth'),
  nerdFps: document.getElementById('nerdFps'),
  nerdWork: document.getElementById('nerdWork'),
  nerdBudget: document.getElementById('nerdBudget'),
  nerdNodes: document.getElementById('nerdNodes'),
  nerdLinks: document.getElementById('nerdLinks'),
  nerdPairs: document.getElementById('nerdPairs'),
  nerdGrid: document.getElementById('nerdGrid'),
  nerdOccupancy: document.getElementById('nerdOccupancy'),
  nerdTurnover: document.getElementById('nerdTurnover'),
  nerdDegree: document.getElementById('nerdDegree'),
  nerdDensity: document.getElementById('nerdDensity'),
  nerdLabels: document.getElementById('nerdLabels'),
  nerdMode: document.getElementById('nerdMode'),
  nerdDims: document.getElementById('nerdDims'),
  nerdOverlays: document.getElementById('nerdOverlays'),
  nerdWave: document.getElementById('nerdWave'),
  nerdWorld: document.getElementById('nerdWorld'),
  nerdViewport: document.getElementById('nerdViewport'),
  nerdTrail: document.getElementById('nerdTrail'),
  nerdGlow: document.getElementById('nerdGlow'),
  nerdClock: document.getElementById('nerdClock'),
  nerdBuffers: document.getElementById('nerdBuffers'),
  nerdEnergy: document.getElementById('nerdEnergy'),
  nerdLow: document.getElementById('nerdLow'),
  nerdMid: document.getElementById('nerdMid'),
  nerdHigh: document.getElementById('nerdHigh'),
  nerdMeters: hud.defineRowMap('meters', {
    low: document.getElementById('nerdMeterLow'),
    mid: document.getElementById('nerdMeterMid'),
    high: document.getElementById('nerdMeterHigh'),
    energy: document.getElementById('nerdMeterEnergy'),
  }),
  nerdSource: document.getElementById('nerdSource'),
  nerdDrift: document.getElementById('nerdDrift'),
  nerdUptime: document.getElementById('nerdUptime'),
  nerdSpark: document.getElementById('nerdSpark'),
  nerdSparkCaption: document.getElementById('nerdSparkCaption'),
  // Math view — the symbolic rows each carry a live evaluation
  nerdEval: hud.defineRowMap('math', {
    project: document.getElementById('nerdEvalProject'),
    energy: document.getElementById('nerdEvalEnergy'),
    distance: document.getElementById('nerdEvalDistance'),
    target: document.getElementById('nerdEvalTarget'),
    envelope: document.getElementById('nerdEvalEnvelope'),
    wave: document.getElementById('nerdEvalWave'),
    schedule: document.getElementById('nerdEvalSchedule'),
    grid: document.getElementById('nerdEvalGrid'),
    life: document.getElementById('nerdEvalLife'),
    spawn: document.getElementById('nerdEvalSpawn'),
    trail: document.getElementById('nerdEvalTrail'),
    neighbours: document.getElementById('nerdEvalNeighbours'),
    detail: document.getElementById('nerdEvalDetail'),
  }),
  // Code view — one block per pipeline stage
  nerdStage: hud.defineRowMap('stages', {
    update: {
      root: document.getElementById('nerdStageUpdate'),
      ms: document.getElementById('nerdMsUpdate'),
      bar: document.getElementById('nerdBarUpdate'),
      live: document.getElementById('nerdLiveUpdate'),
      live2: document.getElementById('nerdLiveUpdate2'),
    },
    links: {
      root: document.getElementById('nerdStageLinks'),
      ms: document.getElementById('nerdMsLinks'),
      bar: document.getElementById('nerdBarLinks'),
      live: document.getElementById('nerdLiveLinks'),
      live2: document.getElementById('nerdLiveLinks2'),
    },
    nodes: {
      root: document.getElementById('nerdStageNodes'),
      ms: document.getElementById('nerdMsNodes'),
      bar: document.getElementById('nerdBarNodes'),
      live: document.getElementById('nerdLiveNodes'),
      live2: document.getElementById('nerdLiveNodes2'),
    },
    info: {
      root: document.getElementById('nerdStageInfo'),
      ms: document.getElementById('nerdMsInfo'),
      bar: document.getElementById('nerdBarInfo'),
      live: document.getElementById('nerdLiveInfo'),
      live2: document.getElementById('nerdLiveInfo2'),
    },
  }),
  nerdStageTotal: document.getElementById('nerdStageTotal'),
  header: document.querySelector('header'),
  main: document.querySelector('main'),
  footer: document.querySelector('footer'),
};

// ----------------------------------------------------------
// Helpers
// ----------------------------------------------------------

let applyingTimerFade = false;

/** Render timer settings and the active wall-clock countdown together. */
function updateTimerDisplay({
  timerHours, timerStopAt, timerFadeSeconds, timerEndsAt, timerRemainingMs,
  timerStopAtPreviewMs, timerStopAtUnavailable, isPlaying,
}) {
  const duration = formatTimerDuration(timerHours * 3600000);
  els.timer.value = String(timerHours);
  els.timer.setAttribute('aria-valuenow', String(timerHours));
  els.timer.setAttribute('aria-valuetext', timerStopAt ? `${duration} (duration setting)` : duration);
  setText(els.timerValue, timerStopAt ? `Stop at ${timerStopAt}` : duration);
  els.timerPresets.forEach(button => {
    button.setAttribute('aria-pressed', String(!timerStopAt && Number(button.dataset.timerHours) === timerHours));
  });

  // Preserve an unsubmitted time while unrelated audio state changes.
  if (els.timerStopAt.defaultValue !== timerStopAt) {
    els.timerStopAt.defaultValue = timerStopAt;
    els.timerStopAt.value = timerStopAt;
  }
  const fadeValue = String(timerFadeSeconds);
  if (applyingTimerFade || els.timerFadeSeconds.defaultValue !== fadeValue
    || document.activeElement !== els.timerFadeSeconds) {
    els.timerFadeSeconds.defaultValue = fadeValue;
    els.timerFadeSeconds.value = fadeValue;
  }

  const active = timerEndsAt > 0 && timerRemainingMs > 0;
  let line = '';
  if (active) {
    const deadline = new Date(timerEndsAt);
    const hh = String(deadline.getHours()).padStart(2, '0');
    const mm = String(deadline.getMinutes()).padStart(2, '0');
    line = `Ends ${hh}:${mm} · ${formatTimerDuration(timerRemainingMs, true)} left`;
  } else if (timerStopAtUnavailable) {
    line = `Stop at ${timerStopAt} is more than 12 h away · timer off`;
  } else if (timerStopAt && !isPlaying) {
    line = `Stop at ${timerStopAt} · in ${formatTimerDuration(timerStopAtPreviewMs, true)}`;
  }
  setText(els.timerCountdown, line);
  if (els.timerCountdownRow.hidden !== !line || els.timerExtend.hidden === active) {
    els.timerCountdownRow.hidden = !line;
    els.timerExtend.hidden = !active;
    scheduleKeepOutMeasure();
  }
}

// ----------------------------------------------------------
// Info layer — stats readout and canvas label placement
// ----------------------------------------------------------

/**
 * Readout refresh interval. Fast enough that the frame rate and band levels
 * feel live, slow enough that it is nowhere near the render loop's budget —
 * writing text forces a style recalculation, so this deliberately does not run
 * per frame.
 */
const NERD_HUD_INTERVAL_MS = 250;

let nerdHudTimerId = null;
/** performance.now() when playback started, or 0 while stopped. */
let playingSinceMs = 0;

/** Write only when the value actually changed — every write costs a recalc. */
function setText(el, value) {
  if (el && el.textContent !== value) el.textContent = value;
}

function setMeter(el, value) {
  if (!el) return;
  const width = `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
  if (el.style.width !== width) el.style.width = width;
}

/**
 * Rolling frame-time trace.
 *
 * Sampled on the readout's own 250 ms tick rather than from the render loop —
 * the loop's contract is that it does no DOM work and no measuring it does not
 * need, and a history buffer it never reads is exactly that. At four samples a
 * second the buffer covers the last seventeen seconds of work.
 */
const SPARK_SAMPLES = 68;
const sparkHistory = new Float32Array(SPARK_SAMPLES);
let sparkWrite = 0;
let sparkFilled = 0;
let sparkCtx = null;
/** Trace colours, re-read on theme change for the same reason the canvas does. */
const sparkColors = { ink: '#8a8a9c', accent: '#a78bfa', warn: '#f59e0b', grid: '#3a3a48' };

function refreshSparkColors() {
  const style = getComputedStyle(document.documentElement);
  const read = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  sparkColors.ink = read('--text-muted', '#8a8a9c');
  sparkColors.accent = read('--purple-bright', '#a78bfa');
  sparkColors.grid = read('--titanium', '#3a3a48');
}

function pushSparkSample(ms) {
  sparkHistory[sparkWrite] = ms;
  sparkWrite = (sparkWrite + 1) % SPARK_SAMPLES;
  if (sparkFilled < SPARK_SAMPLES) sparkFilled++;
}

/**
 * Paint the trace.
 *
 * The vertical range follows the observed peak rather than the frame budget.
 * Fixing it to the budget was honest and useless: the renderer uses about 1% of
 * a 33 ms frame, so every bar rounded to one pixel and the trace showed a flat
 * line whatever the field was doing. Autoscaling shows the *shape* of the work —
 * which is what a trace is for — and the budget rule is drawn whenever it falls
 * inside the range, so the absolute scale is never lost.
 *
 * @returns {number} the peak sample in the window, for the caption
 */
function drawSpark(budgetMs) {
  const canvas = els.nerdSpark;
  if (!canvas) return 0;
  if (!sparkCtx) sparkCtx = canvas.getContext('2d');
  const ctx = sparkCtx;
  if (!ctx) return 0;

  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  let peak = 0;
  for (let i = 0; i < sparkFilled; i++) {
    if (sparkHistory[i] > peak) peak = sparkHistory[i];
  }

  const barW = w / SPARK_SAMPLES;
  // Never scale to less than a tenth of a millisecond, or measurement noise on
  // an idle field fills the whole trace with meaningless spikes.
  const range = Math.max(peak * 1.35, 0.1);
  const scale = h / range;

  // Half a frame of work, when that lands inside the range.
  const ruleValue = budgetMs * 0.5;
  if (ruleValue < range) {
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = sparkColors.grid;
    ctx.fillRect(0, h - Math.min(h - 1, ruleValue * scale), w, 1);
  }

  for (let i = 0; i < sparkFilled; i++) {
    // Oldest sample first, so the trace reads left to right in time.
    const idx = (sparkWrite - sparkFilled + i + SPARK_SAMPLES * 2) % SPARK_SAMPLES;
    const value = sparkHistory[idx];
    const barH = Math.max(1, Math.min(h, value * scale));
    const hot = value > ruleValue;
    ctx.globalAlpha = hot ? 0.95 : 0.6;
    ctx.fillStyle = hot ? sparkColors.warn : sparkColors.accent;
    ctx.fillRect(Math.round(i * barW), h - barH, Math.max(1, barW - 1), barH);
  }
  ctx.globalAlpha = 1;
  return peak;
}

/**
 * Which row of each view goes into which element.
 *
 * `hud.js` builds an object of strings; this is the only place that knows an
 * element corresponds to one of its keys. The Math view's, the meters' and the
 * Code view's keys already match the shapes in `els`, so only the Live view
 * needs a map of its own.
 */
const LIVE_ROW_ELS = hud.defineRowMap('live', {
  fps: els.nerdFps, work: els.nerdWork, budget: els.nerdBudget,
  nodes: els.nerdNodes, links: els.nerdLinks, pairs: els.nerdPairs,
  grid: els.nerdGrid, occupancy: els.nerdOccupancy, degree: els.nerdDegree,
  density: els.nerdDensity, turnover: els.nerdTurnover,
  labels: els.nerdLabels, mode: els.nerdMode, dims: els.nerdDims,
  overlays: els.nerdOverlays,
  wave: els.nerdWave, world: els.nerdWorld, viewport: els.nerdViewport,
  trail: els.nerdTrail, glow: els.nerdGlow, clock: els.nerdClock,
  buffers: els.nerdBuffers,
  energy: els.nerdEnergy, low: els.nerdLow, mid: els.nerdMid, high: els.nerdHigh,
  source: els.nerdSource, drift: els.nerdDrift, uptime: els.nerdUptime,
});

/**
 * Which view the panel is showing and whether it is folded.
 *
 * Cached from the last render so the tick can skip the two views nobody is
 * looking at. Writing text into a hidden subtree still costs a style
 * recalculation, and there are now three views' worth of it.
 */
let nerdVisibleView = 'live';
let nerdIsFolded = false;

/** Pull the current numbers and paint them into the readout. */
function updateNerdHud() {
  const stats = stillField.getStillFieldStats();
  const budgetMs = 1000 / stats.fpsCap;

  // Health is the one thing the folded header still shows, so it is computed
  // before the early return.
  const health = hud.healthLevel(stats, budgetMs);
  if (els.nerdHud) els.nerdHud.dataset.health = health;
  setText(els.nerdHealth, hud.HEALTH_LABELS[health]);

  // Folded, the body is display:none. Painting into it is pure cost.
  if (nerdIsFolded) return;

  if (nerdVisibleView === 'live') updateLiveView(stats, budgetMs);
  else if (nerdVisibleView === 'math') updateMathView(stats);
  else updateCodeView(stats, budgetMs);
}

function updateLiveView(stats, budgetMs) {
  const metrics = stillField.getStillAudioMetrics();
  const audioState = audio.getState();
  const ctx = audio.getAudioContext();

  const rows = hud.liveRows(
    stats,
    metrics,
    { type: audioState.type, sampleRate: ctx ? ctx.sampleRate : 0 },
    budgetMs,
    // Uptime is a display concern, so the elapsed time is derived here and the
    // formatting belongs to the HUD. −1 is "not playing".
    playingSinceMs > 0 ? performance.now() - playingSinceMs : -1,
  );
  for (const key in rows) setText(LIVE_ROW_ELS[key], rows[key]);

  const meters = hud.liveMeters(stats, metrics);
  for (const key in meters) setMeter(els.nerdMeters[key], meters[key]);

  pushSparkSample(stats.frameMs);
  const peak = drawSpark(budgetMs);
  setText(els.nerdSparkCaption, hud.sparkCaption(stats, peak, budgetMs));
}

function updateMathView(stats) {
  const rows = hud.mathRows(stats);
  for (const key in rows) setText(els.nerdEval[key], rows[key]);
}

/**
 * The Code view: four pipeline stages, their measured share of the frame, and
 * the values their statements are producing. `data-hot` marks whichever stage
 * currently dominates, which is the same signal that paces the on-canvas ticker.
 */
function updateCodeView(stats, budgetMs) {
  const { stages, total } = hud.codeStages(stats, budgetMs);
  for (const key in stages) paintStage(els.nerdStage[key], stages[key]);
  setText(els.nerdStageTotal, total);
}

function paintStage(stage, row) {
  if (!stage || !stage.root) return;
  setText(stage.ms, row.ms);
  setMeter(stage.bar, row.share);
  setText(stage.live, row.live);
  setText(stage.live2, row.live2);
  const flag = row.hot ? 'true' : 'false';
  if (stage.root.dataset.hot !== flag) stage.root.dataset.hot = flag;
}

/**
 * Show the readout only when the info layer is actually on, and stop polling
 * whenever it is not visible. A hidden page must not keep a timer alive: this
 * app is left running overnight on a locked phone.
 */
function syncNerdHud(state) {
  const on = Boolean(state.nerd && state.enabled);

  // Cached so the tick can skip the views nobody is looking at. A view that has
  // just been revealed is repainted immediately rather than showing whatever it
  // last held for up to a quarter of a second.
  const revealed = state.nerdView !== nerdVisibleView || Boolean(state.nerdFolded) !== nerdIsFolded;
  nerdVisibleView = state.nerdView;
  nerdIsFolded = Boolean(state.nerdFolded);

  if (els.nerdHud) {
    els.nerdHud.hidden = !on;
    els.nerdHud.toggleAttribute('data-idle', state.idle);
    els.nerdHud.classList.toggle('nerd-hud--folded', Boolean(state.nerdFolded));
  }

  if (els.nerdFoldBtn) {
    els.nerdFoldBtn.setAttribute('aria-expanded', state.nerdFolded ? 'false' : 'true');
    els.nerdFoldBtn.setAttribute('aria-label', state.nerdFolded ? 'Expand stats panel' : 'Fold stats panel');
    els.nerdFoldBtn.title = state.nerdFolded ? 'Expand' : 'Fold';
  }

  const shouldRun = on && !state.idle && !uiChrome.isHidden() && document.visibilityState !== 'hidden';
  if (shouldRun && nerdHudTimerId === null) {
    updateNerdHud();
    nerdHudTimerId = setInterval(updateNerdHud, NERD_HUD_INTERVAL_MS);
  } else if (shouldRun && revealed) {
    updateNerdHud();
  } else if (!shouldRun && nerdHudTimerId !== null) {
    clearInterval(nerdHudTimerId);
    nerdHudTimerId = null;
  }

  // The readout is itself something the canvas labels must dodge.
  scheduleKeepOutMeasure();
}

let keepOutFrameId = null;

/**
 * Measure the chrome and hand the rectangles to the Still Field, so canvas
 * labels are never drawn underneath a card they cannot be read through.
 *
 * Coalesced into one animation frame: resize and scroll both fire in bursts,
 * and `getBoundingClientRect` forces layout.
 */
function scheduleKeepOutMeasure() {
  if (keepOutFrameId !== null) return;
  keepOutFrameId = requestAnimationFrame(() => {
    keepOutFrameId = null;
    measureKeepOuts();
  });
}

function measureKeepOuts() {
  const rects = [];
  if (!els.offlineUpdate.hidden) rects.push(els.offlineUpdate.getBoundingClientRect());

  if (uiChrome.isHidden()) {
    // Immersion mode: the full interface is gone and the field is open. Only
    // the floating cluster is left to avoid.
    if (els.minimisedChrome) rects.push(els.minimisedChrome.getBoundingClientRect());
  } else {
    if (els.nerdHud && !els.nerdHud.hidden) rects.push(els.nerdHud.getBoundingClientRect());
    if (els.header) rects.push(els.header.getBoundingClientRect());
    if (els.main) rects.push(els.main.getBoundingClientRect());
    if (els.footer) rects.push(els.footer.getBoundingClientRect());
  }

  stillField.setLabelKeepOuts(rects);
}

// ----------------------------------------------------------
// Renderers — the only place the UI is written to
// ----------------------------------------------------------

/** @param {ReturnType<typeof audio.getState>} state */
function renderAudio(state) {
  const { playBtn, minimisedPlayBtn } = els;

  // Main play button
  playBtn.classList.toggle('playing', state.isPlaying);
  playBtn.setAttribute('aria-label', state.isPlaying ? 'Pause noise' : 'Play noise');

  const icon = state.isPlaying ? PAUSE_ICON : PLAY_ICON;
  if (playBtn.dataset.icon !== (state.isPlaying ? 'pause' : 'play')) {
    playBtn.innerHTML = icon;
    playBtn.dataset.icon = state.isPlaying ? 'pause' : 'play';
  }

  // Minimised play button (mirrors the same state)
  if (minimisedPlayBtn) {
    minimisedPlayBtn.classList.toggle('playing', state.isPlaying);
    minimisedPlayBtn.setAttribute('aria-label', state.isPlaying ? 'Pause noise' : 'Play noise');
    const miniIcon = state.isPlaying ? MINI_PAUSE_ICON : MINI_PLAY_ICON;
    if (minimisedPlayBtn.dataset.icon !== (state.isPlaying ? 'pause' : 'play')) {
      minimisedPlayBtn.innerHTML = miniIcon;
      minimisedPlayBtn.dataset.icon = state.isPlaying ? 'pause' : 'play';
    }
  }

  els.typeButtons.forEach(btn => {
    const active = btn.dataset.type === state.type;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  // Status appears in both the main card and the minimised cluster
  setText(els.status, state.status);
  setText(els.minimisedStatus, state.status);
  renderOfflineUpdate();

  els.volume.value = state.volumeSlider;
  els.volume.setAttribute('aria-valuenow', els.volume.value);
  els.volume.setAttribute('aria-valuetext', `${Math.round(els.volume.valueAsNumber * 100)} percent`);

  // Keep the timer readout in sync when the engine changes the value
  updateTimerDisplay(state);

  // Uptime is a display concern, so it is derived here rather than kept in the
  // engine. Only restart the clock on an actual stopped → playing transition;
  // renderAudio also fires for volume and timer changes mid-session.
  if (state.isPlaying && playingSinceMs === 0) {
    playingSinceMs = performance.now();
    stillField.noteActivity();
  } else if (!state.isPlaying && playingSinceMs !== 0) {
    playingSinceMs = 0;
    stillField.endIdleTracking();
  }
}

/** @param {ReturnType<typeof stillField.getState>} state */
function renderStillField(state) {
  els.fieldToggle.setAttribute('aria-checked', state.enabled ? 'true' : 'false');
  els.fieldIntensity.disabled = !state.enabled;
  els.fieldSpeed.disabled = !state.enabled;
  els.fieldIntensity.setAttribute('aria-valuetext', `${Math.round(state.intensity * 100)} percent`);
  els.fieldSpeed.setAttribute('aria-valuetext', `${state.speed.toFixed(2)} times`);

  // Stats card button (distinctive control, not a still-switch)
  if (els.fieldNerdToggle) {
    els.fieldNerdToggle.setAttribute('aria-pressed', state.nerd ? 'true' : 'false');
    // Labels are painted on the canvas, so the control is dead while the field
    // is off — disable it alongside the sliders rather than leaving it live.
    els.fieldNerdToggle.disabled = !state.enabled;
  }
  // The texture is a separate CSS overlay, not part of the canvas, so it stays
  // available even with the field switched off.
  if (els.fieldTextureToggle) {
    els.fieldTextureToggle.setAttribute('aria-checked', state.texture ? 'true' : 'false');
  }
  // Clearing the inline value hands opacity back to the per-theme CSS variable.
  if (els.stillTextureEl) {
    els.stillTextureEl.style.opacity = state.texture ? '' : '0';
  }

  renderFieldLab(state);

  els.nerdTabs.forEach(tab => {
    const active = tab.dataset.nerdView === state.nerdView;
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = active ? 0 : -1;
  });
  els.nerdViews.forEach(view => {
    view.hidden = view.id !== `nerdView${state.nerdView[0].toUpperCase()}${state.nerdView.slice(1)}`;
  });

  // The stats readout is the other half of the info layer, so it follows the
  // same toggle as the on-canvas labels. Also applies fold class.
  syncNerdHud(state);
}

/**
 * Field Lab renderer.
 *
 * Slider positions are written here too, not only in `restoreControlValues()`:
 * the reset button changes the settings rather than the inputs, and this is the
 * one path that puts the inputs back where the state says they belong.
 *
 * @param {ReturnType<typeof stillField.getState>} state
 */
function renderFieldLab(state) {
  // Everything in the Lab shapes the canvas, so it is all dead while the field
  // is off — same reasoning as the intensity and speed sliders.
  const off = !state.enabled;

  setRange(els.fieldDensity, state.density, `${state.density.toFixed(2)} times`, off);
  setText(els.fieldDensityValue, `${state.density.toFixed(2)}×`);

  setRange(els.fieldReach, state.reach, `${state.reach.toFixed(2)} times`, off);
  setText(els.fieldReachValue, `${state.reach.toFixed(2)}×`);

  // The slider carries the tail's time constant; the renderer holds its rate.
  // Rounded to the slider's own step, or the input would snap the value it is
  // handed and disagree with this renderer on every subsequent pass.
  const tau = Math.round(100 / state.trail) / 100;
  setRange(els.fieldTrail, tau, `${tau.toFixed(2)} seconds`, off);
  setText(els.fieldTrailValue, `${tau.toFixed(2)} s`);

  setRange(els.fieldDepth, state.depth, `${state.depth.toFixed(2)} depth`, off);
  setText(els.fieldDepthValue, state.depth.toFixed(2));

  setRange(els.fieldDwell, state.dwell, `${state.dwell} seconds`, off);
  setText(els.fieldDwellValue, `${state.dwell} s`);

  els.fpsSegs.forEach(btn => {
    const active = Number(btn.dataset.fps) === state.fps;
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.disabled = off;
  });

  // Stats is the master gate, but selecting an inactive overlay can reopen it.
  // The chips report effective state, while the stored choices survive Stats off.
  setChip(els.fieldCalloutToggle, state.nerd && state.callouts, off);
  setChip(els.fieldEdgeToggle, state.nerd && state.edges, off);
  setChip(els.fieldCodeToggle, state.nerd && state.code, off);
  const overlaysOn = state.nerd
    ? (state.callouts ? 1 : 0) + (state.edges ? 1 : 0) + (state.code ? 1 : 0)
    : 0;
  setText(els.fieldOverlayValue, off ? 'Field off' : state.nerd ? `${overlaysOn} of 3` : 'Stats off · tap to enable');

  if (els.fieldLabReset) els.fieldLabReset.disabled = off;
}

/** Set an overlay chip's pressed and disabled state. */
function setChip(el, on, disabled) {
  if (!el) return;
  el.setAttribute('aria-pressed', on ? 'true' : 'false');
  el.disabled = disabled;
}

/** Activate an overlay even if its Stats master was previously switched off. */
function toggleOverlay(get, set) {
  if (!stillField.getStillFieldNerd()) {
    set(true);
    stillField.setStillFieldNerd(true);
  } else {
    set(!get());
  }
}

/** Set a range's position, its spoken value and its disabled state in one go. */
function setRange(el, value, valueText, disabled) {
  if (!el) return;
  const next = String(value);
  if (el.value !== next) el.value = next;
  el.setAttribute('aria-valuetext', valueText);
  el.disabled = disabled;
}

/** @param {ReturnType<typeof theme.getState>} state */
function renderTheme(state) {
  // Segmented control — mark the active side
  els.themeSegs.forEach(btn => {
    const active = btn.dataset.theme === state.theme;
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  els.glassToggle.setAttribute('aria-checked', state.glass === 'ultra' ? 'true' : 'false');

  // Canvas colours come from CSS custom properties, so they must be re-read
  // whenever the token set changes. The frame-time trace is a canvas too.
  stillField.refreshThemeColors();
  refreshSparkColors();
}

let prevHidden;

/** @param {ReturnType<typeof uiChrome.getState>} state */
function renderChrome(state) {
  const { hidden, night } = state;
  const focusWasInMain = document.activeElement?.closest('main');
  const hiding = prevHidden === false && hidden;
  const restoring = prevHidden === true && !hidden;
  prevHidden = hidden;
  document.documentElement.setAttribute('data-ui-chrome', night ? 'night' : hidden ? 'hidden' : 'visible');
  els.nightToggle.textContent = night ? 'Exit Night mode' : 'Night mode';
  stillField.setNightFieldSuppressed(night);

  // Show controls restores the full interface from immersion.
  if (els.chromeToggle) {
    const label = 'Show controls';
    els.chromeToggle.setAttribute('aria-label', label);
    els.chromeToggle.setAttribute('aria-pressed', hidden ? 'true' : 'false');
    els.chromeToggle.title = label;
    // Always keep the text + icon markup (it is static once written).
    if (!els.chromeToggle.querySelector('.chrome-toggle-text')) {
      els.chromeToggle.innerHTML = SHOW_CONTROLS_HTML;
    }
    els.chromeToggle.hidden = night;
    els.chromeToggle.tabIndex = hidden && !night ? 0 : -1;
    els.chromeToggle.setAttribute('aria-hidden', hidden && !night ? 'false' : 'true');
  }

  if (els.minimisedChrome) {
    // Opacity and aria-hidden do not remove the mini player's tab stop.
    // Keep the whole inactive control surface out of keyboard navigation.
    els.minimisedChrome.inert = !hidden;
    els.minimisedChrome.setAttribute('aria-hidden', hidden ? 'false' : 'true');
  }

  if (hiding && focusWasInMain) {
    els.chromeToggle?.focus({ preventScroll: true });
  }

  if (els.nerdHud) els.nerdHud.inert = hidden;
  stillField.setCodeSuppressed(hidden);
  syncNerdHud(stillField.getState());

  // After restore, move focus to the minimise button so keyboard users
  // are not stranded on the now-inert floating control (or the body).
  if (restoring) {
    els.chromeMinimise?.focus({ preventScroll: true });
  }
}

// ----------------------------------------------------------
// Restore control positions from persisted state
// ----------------------------------------------------------
function restoreControlValues() {
  const eq = audio.getStillEqValues();
  els.eqLow.value = eq.low;
  els.eqMid.value = eq.mid;
  els.eqHigh.value = eq.high;

  els.fieldIntensity.value = stillField.getStillFieldIntensity();
  els.fieldSpeed.value = stillField.getStillFieldSpeed();
}

/**
 * Wire a `role="switch"` button. `<button>` gives Enter for free, but Space
 * needs the keydown guard or the page scrolls instead of toggling.
 * @param {HTMLElement} el
 * @param {() => void} toggle
 */
function bindSwitch(el, toggle) {
  if (!el) return;
  el.addEventListener('click', toggle);
  el.addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      toggle();
    }
  });
}

// AudioContext.resume() can be pending while isPlaying is still false.
let playbackStarts = 0;

function startPlayback() {
  playbackStarts += 1;
  return audio.play()
    .then(() => stillField.startStillFieldLoop())
    .catch(err => console.error('[complex-noise] playback failed', err))
    .finally(() => { playbackStarts -= 1; });
}

/** Shared play / pause action used by both the main and minimised buttons. */
function togglePlayback() {
  if (audio.getIsPlaying()) {
    audio.stop(true);
  } else {
    startPlayback();
  }
}

function bindMediaSession() {
  const session = navigator.mediaSession;
  if (!session) return;

  const stop = () => audio.stop();
  for (const [action, handler] of Object.entries({ play: startPlayback, pause: stop, stop })) {
    try {
      session.setActionHandler(action, handler);
    } catch { /* Some browsers expose Media Session with fewer actions. */ }
  }

  audio.subscribe(({ type, isPlaying }) => {
    const playbackState = isPlaying ? 'playing' : 'paused';
    if (session.playbackState !== playbackState) session.playbackState = playbackState;

    const title = `${type[0].toUpperCase()}${type.slice(1)} noise`;
    if (typeof window.MediaMetadata === 'function' && session.metadata?.title !== title) {
      session.metadata = new window.MediaMetadata({ title, artist: 'Complex Noise' });
    }
  });
}

// ----------------------------------------------------------
// Event listeners — these only call into state modules
// ----------------------------------------------------------
function bindEvents(diagnostics) {
  els.playBtn.addEventListener('click', togglePlayback);
  els.offlineUpdate.addEventListener('click', offline.acceptUpdate);
  bindSwitch(els.diagnosticsToggle, () => diagnostics.setEnabled(!diagnostics.getState().enabled));
  els.diagnosticsMark.addEventListener('click', diagnostics.markCutout);
  els.diagnosticsCopy.addEventListener('click', diagnostics.copyReport);
  els.diagnosticsClear.addEventListener('click', diagnostics.clear);
  if (els.minimisedPlayBtn) {
    els.minimisedPlayBtn.addEventListener('click', togglePlayback);
  }

  els.typeButtons.forEach(btn => {
    btn.addEventListener('click', () => audio.setType(btn.dataset.type));
  });

  els.volume.addEventListener('input', e => audio.setVolumeSlider(e.target.valueAsNumber));

  els.timer.addEventListener('input', e => audio.setTimerHours(Number(e.target.value)));
  els.timerPresets.forEach(button => {
    button.addEventListener('click', () => audio.setTimerHours(Number(button.dataset.timerHours)));
  });
  els.timerClockForm.addEventListener('submit', event => {
    event.preventDefault();
    audio.setTimerStopAt(els.timerStopAt.value);
  });
  els.timerExtend.addEventListener('click', () => audio.extendTimer());
  els.timerFadeSeconds.addEventListener('change', event => {
    applyingTimerFade = true;
    try {
      audio.setTimerFadeSeconds(event.target.valueAsNumber);
    } finally {
      applyingTimerFade = false;
    }
  });

  els.safetyDismiss.addEventListener('click', () => {
    write(STORAGE_KEYS.safetyNoteDismissed, true);
    renderSafetyNote();
    els.chromeMinimise.focus({ preventScroll: true });
  });

  els.eqLow.addEventListener('input', e => audio.setStillEqLow(parseFloat(e.target.value)));
  els.eqMid.addEventListener('input', e => audio.setStillEqMid(parseFloat(e.target.value)));
  els.eqHigh.addEventListener('input', e => audio.setStillEqHigh(parseFloat(e.target.value)));

  bindSwitch(els.fieldToggle, () => {
    stillField.setStillFieldEnabled(!stillField.getStillFieldEnabled());
  });

  bindSwitch(els.glassToggle, () => theme.toggleGlassMode());

  // Stats card button (distinctive control)
  if (els.fieldNerdToggle) {
    els.fieldNerdToggle.addEventListener('click', () => {
      stillField.setStillFieldNerd(!stillField.getStillFieldNerd());
    });
  }
  bindSwitch(els.fieldTextureToggle, () => {
    stillField.setStillFieldTexture(!stillField.getStillFieldTexture());
  });

  // Fold control on the HUD itself
  if (els.nerdFoldBtn) {
    els.nerdFoldBtn.addEventListener('click', () => stillField.toggleNerdFolded());
  }

  els.nerdTabs.forEach((tab, index) => {
    tab.addEventListener('click', () => stillField.setNerdView(tab.dataset.nerdView));
    tab.addEventListener('keydown', event => {
      const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      if (!direction) return;
      event.preventDefault();
      const next = els.nerdTabs[(index + direction + els.nerdTabs.length) % els.nerdTabs.length];
      stillField.setNerdView(next.dataset.nerdView);
      next.focus();
    });
  });

  els.fieldIntensity.addEventListener('input', e => {
    stillField.setStillFieldIntensity(parseFloat(e.target.value));
  });

  els.fieldSpeed.addEventListener('input', e => {
    stillField.setStillFieldSpeed(parseFloat(e.target.value));
  });

  // --- Field Lab ---
  if (els.fieldDensity) {
    els.fieldDensity.addEventListener('input', e => {
      stillField.setStillFieldDensity(parseFloat(e.target.value));
    });
  }
  if (els.fieldReach) {
    els.fieldReach.addEventListener('input', e => {
      stillField.setStillFieldReach(parseFloat(e.target.value));
    });
  }
  if (els.fieldTrail) {
    // Slider is the tail's time constant in seconds; the renderer wants a rate.
    els.fieldTrail.addEventListener('input', e => {
      const tau = parseFloat(e.target.value);
      if (tau > 0) stillField.setStillFieldTrail(1 / tau);
    });
  }
  if (els.fieldDepth) {
    els.fieldDepth.addEventListener('input', e => {
      stillField.setStillFieldDepth(parseFloat(e.target.value));
    });
  }
  if (els.fieldDwell) {
    els.fieldDwell.addEventListener('input', e => {
      stillField.setStillFieldDwell(parseFloat(e.target.value));
    });
  }
  els.fpsSegs.forEach(btn => {
    btn.addEventListener('click', () => stillField.setStillFieldFps(Number(btn.dataset.fps)));
  });
  // Overlay chips are toggle buttons, so Enter and Space both come free.
  if (els.fieldCodeToggle) {
    els.fieldCodeToggle.addEventListener('click', () => {
      toggleOverlay(stillField.getStillFieldCode, stillField.setStillFieldCode);
    });
  }
  if (els.fieldCalloutToggle) {
    els.fieldCalloutToggle.addEventListener('click', () => {
      toggleOverlay(stillField.getStillFieldCallouts, stillField.setStillFieldCallouts);
    });
  }
  if (els.fieldEdgeToggle) {
    els.fieldEdgeToggle.addEventListener('click', () => {
      toggleOverlay(stillField.getStillFieldEdges, stillField.setStillFieldEdges);
    });
  }
  if (els.fieldLabReset) {
    els.fieldLabReset.addEventListener('click', () => {
      stillField.setStillFieldDensity(DEFAULTS.stillFieldDensity);
      stillField.setStillFieldReach(DEFAULTS.stillFieldReach);
      stillField.setStillFieldTrail(DEFAULTS.stillFieldTrail);
      stillField.setStillFieldDepth(DEFAULTS.stillFieldDepth);
      stillField.setStillFieldDwell(DEFAULTS.stillFieldDwell);
      stillField.setStillFieldFps(DEFAULTS.stillFieldFps);
      stillField.setStillFieldCode(DEFAULTS.stillFieldCode);
      stillField.setStillFieldCallouts(DEFAULTS.stillFieldCallouts);
      stillField.setStillFieldEdges(DEFAULTS.stillFieldEdges);
      stillField.setCodeFolded(false);
    });
  }

  // The source listing is painted on the canvas, so it cannot be a button — but
  // a listing you can only fold from a panel two scrolls away is a listing
  // people leave switched off. The canvas sits behind the page, so the press
  // arrives on the body; anything that lands on a real control is not ours.
  document.addEventListener('pointerdown', e => {
    if (e.target !== document.body && e.target !== document.documentElement) return;
    if (stillField.handleOverlayPointer(e.clientX, e.clientY)) e.preventDefault();
  });

  // Theme segmented control — each side sets the theme directly
  els.themeSegs.forEach(btn => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.theme;
      if (next) theme.applyStillTheme(next);
    });
  });

  // Dedicated minimise button — always hides chrome (restore via floating control or Escape)
  if (els.chromeMinimise) {
    els.chromeMinimise.addEventListener('click', () => uiChrome.setHidden(true));
  }

  // Floating restore button (only present / interactive when hidden).
  if (els.chromeToggle) {
    els.chromeToggle.addEventListener('click', () => uiChrome.setHidden(false));
  }

  els.nightToggle.addEventListener('click', () => uiChrome.toggleNight());

  // Capture actual input before the corresponding control or overlay acts.
  // Scrolling via touch, wheel and keyboard is covered by those input events.
  const noteUserActivity = event => {
    if (event.isTrusted) stillField.noteActivity();
  };
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'click', 'input']) {
    window.addEventListener(type, noteUserActivity, { capture: true, passive: true });
  }

  // Escape leaves Night first, then restores the full controls from immersion.
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && uiChrome.isHidden()) {
      e.preventDefault();
      if (uiChrome.getState().night) {
        const focusWasInNightControls = els.minimisedChrome.contains(document.activeElement);
        uiChrome.toggleNight();
        if (focusWasInNightControls) els.nightToggle.focus({ preventScroll: true });
      } else {
        uiChrome.setHidden(false);
      }
    }
  });

  window.addEventListener('resize', stillField.handleResize);
  window.addEventListener('orientationchange', stillField.handleResize);

  // The chrome moves under the canvas as the page scrolls or reflows, so the
  // label keep-out has to follow it.
  window.addEventListener('resize', scheduleKeepOutMeasure);
  window.addEventListener('orientationchange', scheduleKeepOutMeasure);
  window.addEventListener('scroll', scheduleKeepOutMeasure, { passive: true });

  els.main.querySelectorAll('details').forEach(panel => {
    panel.addEventListener('toggle', scheduleKeepOutMeasure);
  });

  // Never leave the readout's timer running against a locked screen.
  document.addEventListener('visibilitychange', () => syncNerdHud(stillField.getState()));
}

// ----------------------------------------------------------
// Boot
// ----------------------------------------------------------
function renderSafetyNote() {
  els.safetyNote.hidden = readBool(STORAGE_KEYS.safetyNoteDismissed, false);
  scheduleKeepOutMeasure();
}

function boot() {
  // Apply the persisted theme before anything measures colours.
  theme.applyStillTheme(theme.getStillTheme());

  const diagnostics = initDiagnostics(audio);
  restoreControlValues();
  renderSafetyNote();
  bindEvents(diagnostics);

  refreshSparkColors();
  stillField.initStillField(els.fieldCanvas, els.fieldInfoCanvas);

  // subscribe() fires immediately, so this is also the initial render.
  audio.subscribe(renderAudio);
  bindMediaSession();
  stillField.subscribe(renderStillField);
  theme.subscribe(renderTheme);
  uiChrome.subscribe(renderChrome);
  offline.subscribe(renderOfflineUpdate);
  diagnostics.subscribe(renderDiagnostics);

  // Measure synchronously rather than on the next animation frame: the render
  // loop starts inside initStillField(), and its first frame would otherwise
  // run against an empty keep-out and paint labels under the controls.
  measureKeepOuts();

  els.playBtn.disabled = false;
  if (els.minimisedPlayBtn) els.minimisedPlayBtn.disabled = false;

  // Debug surface for future agents and for the browser smoke tests.
  // Keep this in sync with tests/run.mjs.
  window.complexNoiseStill = {
    getTheme: theme.getStillTheme,
    getGlassMode: theme.getGlassMode,
    getEnergy: stillField.getStillEnergy,
    getMetrics: stillField.getStillAudioMetrics,
    getAudioState: audio.getState,
    getFieldState: stillField.getState,
    getFieldStats: stillField.getStillFieldStats,
    getChromeState: uiChrome.getState,
    // Re-seed the population without a reload. No control reaches this — it is
    // here so a test or an agent can return the field to a known state.
    reseedNodes: () => stillField.initStillFieldNodes(true),
    getIsPlaying: audio.getIsPlaying,
    getCurrentType: audio.getCurrentType,
    getAudioContext: audio.getAudioContext,
    // The sleep timer's deadline, so a test can check that it survived a
    // simulated suspend without waiting an hour to find out.
    getTimerRemainingMs: audio.getTimerRemainingMs,
  };
}

function renderDiagnostics({ enabled, entryCount, savedLocally, feedback, fallbackReport }) {
  els.diagnosticsToggle.setAttribute('aria-checked', String(enabled));
  els.diagnosticsMark.disabled = !enabled;
  els.diagnosticsCopy.disabled = entryCount === 0;
  els.diagnosticsClear.disabled = entryCount === 0;
  const noun = entryCount === 1 ? 'event' : 'events';
  const storage = savedLocally ? 'saved on this device' : 'kept in memory only';
  setText(els.diagnosticsCount, `${entryCount} ${noun} ${storage}`);

  const showReport = fallbackReport !== '';
  if (els.diagnosticsFeedback.textContent !== feedback || els.diagnosticsReport.hidden === showReport) {
    scheduleKeepOutMeasure();
  }
  setText(els.diagnosticsFeedback, feedback);
  els.diagnosticsReport.hidden = !showReport;
  if (els.diagnosticsReport.value !== fallbackReport) els.diagnosticsReport.value = fallbackReport;
}

function renderOfflineUpdate() {
  const { available } = offline.getState();
  const button = els.offlineUpdate;
  const playing = audio.getIsPlaying();
  if (button.hidden === available) scheduleKeepOutMeasure();
  button.hidden = !available;
  button.disabled = playing;
  setText(button, playing ? 'Update ready · Pause to reload' : 'Update ready · Reload');
  setText(els.offlineAnnouncement, available ? 'Complex Noise update ready.' : '');
}

// Module scripts are deferred, so the DOM is already parsed here.
if (location.protocol !== 'file:') {
  boot();
  // Offline support is optional, including when storage or registration is blocked.
  offline.start(() => !audio.getIsPlaying() && playbackStarts === 0).catch(() => {});
}
