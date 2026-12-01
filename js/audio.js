/**
 * Audio engine for Complex Noise.
 *
 * Graph: source → Still EQ (3× BiquadFilter) → Analyser → volume gain → envelope gain → soft ceiling → destination
 *
 * Responsibilities:
 * - Create / resume AudioContext
 * - Build and maintain the permanent EQ + analyser + gain chain
 * - Start / stop looping BufferSourceNodes
 * - Volume, EQ gain, sleep timer, Wake Lock
 *
 * ## State model (important for anyone wiring UI to this module)
 *
 * This module is the single source of truth for playback state. It never
 * touches the DOM. Instead it publishes an immutable snapshot to subscribers
 * whenever anything changes:
 *
 *     import { subscribe } from './audio.js';
 *     subscribe(state => renderMyUi(state));
 *
 * Always render from that snapshot rather than updating the UI at the call
 * site. Playback can stop without any click — the sleep timer does exactly
 * that — and call-site updates miss those transitions.
 */

import {
  BUFFER_DURATION,
  FADE_TIME,
  START_FADE_TIME,
  TYPE_SWITCH_FADE_IN,
  TYPE_SWITCH_FADE_OUT,
  TIMER_MAX_HOURS,
  TIMER_STEP_HOURS,
  TIMER_FADE_MIN_SECONDS,
  TIMER_FADE_MAX_SECONDS,
  STORAGE_KEYS,
  NOISE_TYPES,
  DEFAULTS,
  EQ_MIN_DB,
  EQ_MAX_DB,
} from './constants.js';
import { write, writeThrottled, read, readPersisted, acceptPersisted, readNumber, readEnum, clamp } from './storage.js';
import { generateMeasuredNoiseBuffer } from './noise.js';

// --- Module-private audio nodes ---
let audioCtx = null;
let volumeGain = null;
let envelopeGain = null;
let shaper = null;
let eqResponse = null;
let eqTrim = 1;
let sourceLevel = null;
let envelope = null;          // transport ramp, independent of the timer
let scheduledEnvelope = [];  // the actual combined AudioParam breakpoints
let timerEnvelope = null;     // timer projected onto this context's clock

const VOLUME_SMOOTH_S = 0.02;
const EQ_SMOOTH_S = 0.04;
const TRIM_ATTACK_S = 0.008;
const TRIM_RELEASE_S = 0.12;
const SOFT_KNEE = 0.8;
const SHAPER_SCALE = 0.5;
// Allow for rare peaks in the EQ contribution estimated from sampled power.
const EQ_DELTA_CREST = 5.15;
const SPECTRUM_SIZE = 4096;
const EQ_FILTERS = [
  ['lowshelf', 220],
  ['peaking', 1000, 0.85],
  ['highshelf', 3500],
];
let sourceNode = null;
let sourceStartedAt = 0;
let sourceType = null;
let stillEqLowNode = null;
let stillEqMidNode = null;
let stillEqHighNode = null;
let analyser = null;

// --- Module-private state (restored from storage) ---
let currentType = readEnum(STORAGE_KEYS.type, NOISE_TYPES, DEFAULTS.type);
let { gain: currentVolume, position: currentVolumeSlider } = restoreVolume();
let volumeSyncId = null;
let timerHours = normaliseTimerHours(read(STORAGE_KEYS.timer));
let timerStopAt = normaliseTimerStopAt(read(STORAGE_KEYS.timerStopAt));
let timerFadeSeconds = normaliseTimerFadeSeconds(read(STORAGE_KEYS.timerFadeSeconds));
let isPlaying = false;
let statusText = 'Ready';
let switchFailed = false;

// EQ state (dB)
let stillEqLow = clampEq(readNumber(STORAGE_KEYS.stillEqLow, DEFAULTS.eq));
let stillEqMid = clampEq(readNumber(STORAGE_KEYS.stillEqMid, DEFAULTS.eq));
let stillEqHigh = clampEq(readNumber(STORAGE_KEYS.stillEqHigh, DEFAULTS.eq));

// Pending async work that must be cancellable
let timerId = null;           // sleep timer
let fadeOutTimerId = null;    // teardown scheduled after a fade-out
let fadingSourceNode = null;  // source still audible during a fade-out
let typeSwitchTimerId = null; // delayed source replacement during a colour dip
let wakeLock = null;
let pendingPlay = null;
let recovery = null;
let suspectContext = null;
let contextSuspendingForTimer = null;
const RECOVERY_BACKOFF_MS = [500, 1000, 2000, 4000, 8000];
const ACTIVE_RECOVERY_MS = 60_000;
const RESUME_TIMEOUT_MS = 1500;
const PLAY_RESUME_TIMEOUT_MS = 10_000;
const PLAY_START_NOTICE_MS = 1000;
const CLOCK_CHECK_MS = 500;
const QUICK_CLOCK_CHECK_MS = 32;
const RECOVERY_FADE_S = 0.2;
const RECOVERY_CAPTURE = { capture: true };
const NON_ACTIVATING_KEYS = new Set(['Escape', 'Alt', 'AltGraph', 'Control', 'Meta', 'Shift',
  'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'Hyper', 'Super', 'Symbol', 'SymbolLock']);
const RESUME_STATUS = 'Interrupted · press Play to resume';
const INTERRUPTED_STATUS = 'Audio interrupted · trying to resume';
const STARTING_STATUS = 'Starting audio…';
const playbackEvents = [];
const playbackEventListeners = new Set();
const PLAYBACK_EVENT_LIMIT = 32;

function recordPlaybackEvent(event) {
  if (playbackEvents.length === PLAYBACK_EVENT_LIMIT) playbackEvents.shift();
  const entry = { event, at: Date.now(), contextTime: audioCtx?.currentTime ?? 0,
    contextState: audioCtx?.state ?? 'uninitialised' };
  playbackEvents.push(entry);
  if (!playbackEventListeners.size) return;
  Object.freeze(entry);
  for (const listener of playbackEventListeners) {
    try { listener(entry); } catch { /* Diagnostic observers must not interrupt playback. */ }
  }
}

/**
 * Bounded, local-only transport evidence for investigating intermittent sound.
 * Context state is not an output recording: a running context can still suffer
 * device/OS dropouts. This snapshot reads the page's in-memory history.
 * @returns {object} a detached diagnostic snapshot
 */
export function getPlaybackDiagnostics() {
  return {
    contextState: audioCtx?.state ?? 'uninitialised',
    sampleRate: audioCtx?.sampleRate ?? null,
    baseLatency: audioCtx?.baseLatency ?? null,
    outputLatency: audioCtx?.outputLatency ?? null,
    isPlaying,
    events: playbackEvents.map(event => ({ ...event })),
  };
}

/** Receive future transport events. The bounded diagnostic history stays separate. */
export function subscribePlaybackEvents(fn) {
  playbackEventListeners.add(fn);
  return () => playbackEventListeners.delete(fn);
}

/** Seconds into the audible loop, measured from its most recent source start. */
export function getNoiseLoopPosition() {
  if ((!sourceNode && !fadingSourceNode) || !audioCtx || audioCtx.state === 'closed') return null;
  return Math.max(0, audioCtx.currentTime - sourceStartedAt) % BUFFER_DURATION;
}

function playingStatus() {
  if (recovery?.phase === 'passive') return RESUME_STATUS;
  if (recovery?.interrupted || pendingPlay?.job?.interrupted || audioCtx?.state !== 'running') {
    return INTERRUPTED_STATUS;
  }
  if (switchFailed) return 'Colour change failed · try again';
  const noise = `${label(currentType)} noise playing`;
  return timerEndsAt ? `${noise} · timer on` : noise;
}

function handleContextState() {
  recordPlaybackEvent('context-state');
  checkTimerDeadline();
  const state = audioCtx?.state;
  if (pendingPlay) return;
  if (recovery?.phase === 'passive') {
    if (state === 'running') checkPassiveReturn(recovery);
    else if (state !== 'running') {
      recovery.controller?.abort();
      recovery.controller = null;
    }
    return;
  }
  if (isPlaying && state !== 'running') {
    if (recovery) noteInterruption(recovery);
    else beginRecovery();
  } else if (state === 'running' && recovery?.phase === 'waiting') {
    runRecovery(recovery);
  }
}

function beginRecovery() {
  const job = {
    phase: 'waiting', startedAt: Date.now(), retries: 0, timer: null, controller: null,
    interrupted: false, gestureUsed: false, retained: null,
  };
  recovery = job;
  if (audioCtx.state !== 'running') noteInterruption(job);
  runRecovery(job);
}

function noteInterruption(job) {
  if (!job.interrupted) {
    job.interrupted = true;
    cancelPendingTypeSwitch();
    if (timerEndsAt && audioCtx) timerCeiling = Math.min(timerCeiling, timerGainAt(audioCtx.currentTime));
    if (audioCtx && audioCtx.state !== 'closed') rampEnvelope(0, 0);
    releaseWakeLock();
    recordPlaybackEvent('recovery-active');
  }
  if (!job.gestureUsed) {
    document.addEventListener('pointerdown', recoverFromGesture, RECOVERY_CAPTURE);
    document.addEventListener('pointerup', recoverFromGesture, RECOVERY_CAPTURE);
    document.addEventListener('keydown', recoverFromGesture, RECOVERY_CAPTURE);
  }
  if (statusText !== INTERRUPTED_STATUS) setStatus(INTERRUPTED_STATUS);
}

function removeRecoveryGesture() {
  document.removeEventListener('pointerdown', recoverFromGesture, RECOVERY_CAPTURE);
  document.removeEventListener('pointerup', recoverFromGesture, RECOVERY_CAPTURE);
  document.removeEventListener('keydown', recoverFromGesture, RECOVERY_CAPTURE);
}

function recoverFromGesture(event) {
  if (!event.isTrusted || event.repeat) return;
  // Touch and pen activation arrives on pointerup.
  if (event.type === 'pointerdown' && event.pointerType !== 'mouse') return;
  if (event.type === 'keydown' && (NON_ACTIVATING_KEYS.has(event.key) || event.ctrlKey || event.metaKey)) return;
  checkTimerDeadline();
  const job = recovery;
  if (!job || job.phase === 'passive' || audioCtx?.state === 'running') return;
  job.gestureUsed = true;
  removeRecoveryGesture();
  // Supersede a native resume that may be waiting for activation.
  runRecovery(job);
}

function cancelRecovery() {
  const job = recovery;
  if (!job) return;
  recovery = null;
  clearTimeout(job.timer);
  job.controller?.abort();
  removeRecoveryGesture();
}

function enterPassiveRecovery(job) {
  clearTimeout(job.timer);
  job.timer = null;
  job.controller?.abort();
  job.controller = null;
  job.phase = 'passive';
  job.interrupted = true;
  if (audioCtx && audioCtx.state !== 'closed') rampEnvelope(0, 0);
  removeRecoveryGesture();
  isPlaying = false;
  releaseWakeLock();
  recordPlaybackEvent('recovery-passive');
  setStatus(RESUME_STATUS);
  checkPassiveReturn(job);
}

function confirmRecovery(job) {
  if (job.interrupted) {
    projectTimer(Date.now());
    rampEnvelope(1, RECOVERY_FADE_S, 0);
  } else syncTimerEnvelope(Date.now());
  cancelRecovery();
  isPlaying = true;
  if (currentType !== sourceType && typeSwitchTimerId === null) scheduleTypeSwitch();
  recordPlaybackEvent('recovery-confirmed');
  if (document.visibilityState === 'visible') requestWakeLock();
  setStatus(playingStatus());
}

async function runRecovery(job) {
  checkTimerDeadline();
  if (recovery !== job) return;
  if (Date.now() - job.startedAt >= ACTIVE_RECOVERY_MS) {
    enterPassiveRecovery(job);
    return;
  }
  clearTimeout(job.timer);
  job.controller?.abort();
  const controller = new AbortController();
  job.controller = controller;
  job.phase = 'trying';
  const { signal } = controller;

  try {
    await prepareAudio(signal, job);
    checkTimerDeadline();
    signal.throwIfAborted();
    confirmRecovery(job);
  } catch (err) {
    if (signal.aborted) return;
    checkTimerDeadline();
    if (signal.aborted) return;
    noteInterruption(job);
    if (signal.aborted) return;
    const remaining = ACTIVE_RECOVERY_MS - (Date.now() - job.startedAt);
    if (remaining <= 0) {
      enterPassiveRecovery(job);
      return;
    }
    const backoff = RECOVERY_BACKOFF_MS[Math.min(job.retries++, RECOVERY_BACKOFF_MS.length - 1)];
    job.phase = 'waiting';
    job.timer = setTimeout(() => runRecovery(job), Math.min(backoff, remaining));
  }
}

function checkPassiveReturn(job) {
  if (recovery === job && audioCtx?.state === 'running' && sourceNode && !job.controller) {
    runPassiveReturn(job);
  }
}

async function runPassiveReturn(job) {
  const controller = new AbortController();
  job.controller = controller;
  const { signal } = controller;
  const context = audioCtx;
  try {
    const moving = await clockAdvances(context, signal);
    checkTimerDeadline();
    signal.throwIfAborted();
    if (!moving) {
      if (context.state === 'running') suspectContext = context;
      return;
    }
    suspectContext = null;
    confirmRecovery(job);
  } catch (err) {
    // A later statechange can try again. Passive recovery runs no retry timer.
  } finally {
    if (job.controller === controller) job.controller = null;
  }
}

function clampEq(v) {
  return clamp(v, EQ_MIN_DB, EQ_MAX_DB);
}

// ----------------------------------------------------------
// Subscriptions
// ----------------------------------------------------------
const listeners = new Set();

/**
 * Current playback state. Treat the returned object as read-only.
 */
export function getState() {
  const now = Date.now();
  const timerStopAtPreviewMs = timerStopAt && !timerEndsAt ? stopAtDeadline(now) - now : 0;
  return {
    isPlaying,
    type: currentType,
    volume: currentVolume,
    volumeSlider: currentVolumeSlider,
    timerHours,
    timerStopAt,
    timerFadeSeconds,
    timerEndsAt,
    timerRemainingMs: getTimerRemainingMs(),
    timerStopAtPreviewMs,
    timerStopAtUnavailable: timerStopAtRefused || timerStopAtPreviewMs > MAX_STOP_AT_MS,
    status: statusText,
  };
}

/**
 * Subscribe to playback state changes. The callback fires immediately with the
 * current state so callers never need a separate initial render.
 * @param {(state: ReturnType<typeof getState>) => void} fn
 * @returns {() => void} unsubscribe
 */
export function subscribe(fn) {
  listeners.add(fn);
  fn(getState());
  return () => listeners.delete(fn);
}

function emit() {
  syncTimerPreview();
  const snapshot = getState();
  listeners.forEach(fn => fn(snapshot));
}

function setStatus(text) {
  statusText = text;
  emit();
}

/** Title-case a noise type for status text: "brown" → "Brown". */
function label(type) {
  return type.charAt(0).toUpperCase() + type.slice(1);
}

// ----------------------------------------------------------
// Read-only accessors used by other modules
// ----------------------------------------------------------

/** @returns {boolean} */
export function getIsPlaying() {
  return isPlaying;
}

/** @returns {string} */
export function getCurrentType() {
  return currentType;
}

/** @returns {number} 0–1 */
export function getCurrentVolume() {
  return currentVolume;
}

/** @returns {{low: number, mid: number, high: number}} gains in dB */
export function getStillEqValues() {
  return { low: stillEqLow, mid: stillEqMid, high: stillEqHigh };
}

/** @returns {number} sleep timer in hours, 0 = off */
export function getTimerHours() {
  return timerHours;
}

/** @returns {AnalyserNode|null} null until the first play() */
export function getAnalyser() {
  return analyser;
}

/** @returns {AudioContext|null} null until the first play() */
export function getAudioContext() {
  return audioCtx;
}

// ----------------------------------------------------------
// Graph construction
// ----------------------------------------------------------

function disconnectNodes(...nodes) {
  for (const node of nodes) {
    try { node?.disconnect(); } catch (err) { /* continue disposing the graph */ }
  }
}

function createEqResponse(sampleRate, filters) {
  const binCount = SPECTRUM_SIZE / 2 + 1;
  const frequencies = Float32Array.from({ length: binCount }, (_, i) => i * sampleRate / SPECTRUM_SIZE);
  return {
    filters, frequencies,
    magnitudes: filters.map(() => new Float32Array(binCount)),
    phases: filters.map(() => new Float32Array(binCount)),
    real: new Float64Array(SPECTRUM_SIZE),
    imag: new Float64Array(SPECTRUM_SIZE),
    window: Float64Array.from({ length: SPECTRUM_SIZE }, (_, i) =>
      0.5 - 0.5 * Math.cos(2 * Math.PI * i / SPECTRUM_SIZE)),
    reverse: Uint16Array.from({ length: SPECTRUM_SIZE }, (_, i) => {
      let reversed = 0;
      for (let bit = 1; bit < SPECTRUM_SIZE; bit *= 2) {
        reversed = reversed * 2 + (i & 1);
        i >>>= 1;
      }
      return reversed;
    }),
    cos: Float64Array.from({ length: binCount }, (_, i) => Math.cos(2 * Math.PI * i / SPECTRUM_SIZE)),
    sin: Float64Array.from({ length: binCount }, (_, i) => -Math.sin(2 * Math.PI * i / SPECTRUM_SIZE)),
  };
}

function spectrumWindows(data) {
  const span = data.length - SPECTRUM_SIZE;
  const first = Math.floor(span / 4);
  const second = Math.floor(span * 3 / 4);
  // Keep only the sampled windows locally. Starting an AudioBufferSource
  // can detach the channel array returned by getChannelData().
  return [data.slice(first, first + SPECTRUM_SIZE), data.slice(second, second + SPECTRUM_SIZE)];
}

function measureSpectrum(windows, { real, imag, window, reverse, cos, sin }) {
  const power = new Float64Array(SPECTRUM_SIZE / 2 + 1);
  for (const data of windows) {
    imag.fill(0);
    for (let i = 0; i < SPECTRUM_SIZE; i++) real[reverse[i]] = data[i] * window[i];
    for (let width = 2; width <= SPECTRUM_SIZE; width *= 2) {
      const half = width / 2;
      const stride = SPECTRUM_SIZE / width;
      for (let start = 0; start < SPECTRUM_SIZE; start += width) {
        for (let j = 0; j < half; j++) {
          const left = start + j;
          const right = left + half;
          const k = j * stride;
          const r = real[right] * cos[k] - imag[right] * sin[k];
          const im = real[right] * sin[k] + imag[right] * cos[k];
          real[right] = real[left] - r;
          imag[right] = imag[left] - im;
          real[left] += r;
          imag[left] += im;
        }
      }
    }
    for (let i = 0; i < power.length; i++) {
      const mirror = i === 0 || i === power.length - 1 ? 1 : 2;
      power[i] += mirror * (real[i] ** 2 + imag[i] ** 2);
    }
  }
  return { power, totalPower: power.reduce((a, b) => a + b) };
}

function getEqDeltaRms(model, response) {
  const gains = [stillEqLow, stillEqMid, stillEqHigh];
  if (gains.every(gain => gain === 0)) return 0;
  if (model.windows) {
    model.spectrum = measureSpectrum(model.windows, response);
    model.windows = null;
  }
  const { power: spectrum, totalPower } = model.spectrum;
  if (!totalPower) return 0;

  // Unconnected filters measure the target response while the live EQ settles.
  const { filters, frequencies, magnitudes, phases } = response;
  filters.forEach((filter, i) => {
    filter.gain.value = gains[i];
    filter.getFrequencyResponse(frequencies, magnitudes[i], phases[i]);
  });
  const [low, mid, high] = magnitudes;
  const [lowPhase, midPhase, highPhase] = phases;
  let power = 0;
  for (let i = 0; i < frequencies.length; i++) {
    const magnitude = low[i] * mid[i] * high[i];
    const phase = lowPhase[i] + midPhase[i] + highPhase[i];
    // |H − 1|² includes changes in phase as well as in level.
    const difference = (magnitude - 1) ** 2 + 4 * magnitude * Math.sin(phase / 2) ** 2;
    power += spectrum[i] * difference;
  }
  return model.rms * Math.sqrt(power / totalPower);
}

function getEqTrim(model) {
  if (!model || (stillEqLow === 0 && stillEqMid === 0 && stillEqHigh === 0)) return 1;
  const predictedPeak = currentVolume * (model.peak + EQ_DELTA_CREST * model.deltaRms);
  // If the natural flat peak exceeds the knee, use that peak as the reference
  // so trim stays continuous at flat EQ. The final shaper handles those peaks.
  const ceiling = Math.max(SOFT_KNEE, currentVolume * model.peak);
  return predictedPeak > ceiling ? ceiling / predictedPeak : 1;
}

function softCeilingCurve() {
  return Float32Array.from({ length: 2049 }, (_, i) => {
    const input = (i / 1024 - 1) / SHAPER_SCALE;
    if (Math.abs(input) <= SOFT_KNEE) return input;
    // Unit slope at the knee, easing to zero slope at two original units.
    const remaining = (2 - Math.abs(input)) / (2 - SOFT_KNEE);
    return Math.sign(input) * (0.9 - 0.1 * remaining ** 12);
  });
}

function buildAudioGraph(sampleRate) {
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) throw new Error('Web Audio API is not available in this browser');
  // Sleep playback values glitch resistance and power use over instrument-
  // style response latency. This is a browser hint, not a dropout guarantee.
  const context = new Ctor({ latencyHint: 'playback', ...(sampleRate ? { sampleRate } : {}) });
  const nodes = [];
  const gains = [stillEqLow, stillEqMid, stillEqHigh];
  const makeFilters = (shadow = false) => EQ_FILTERS.map(([type, frequency, q], i) => {
    const filter = context.createBiquadFilter();
    nodes.push(filter);
    filter.type = type;
    filter.frequency.value = frequency;
    if (q !== undefined) filter.Q.value = q;
    if (shadow) filter.gain.value = gains[i];
    else filter.gain.setValueAtTime(gains[i], 0);
    return filter;
  });

  let live, response, meter, volume, transport, ceiling;
  try {
    live = makeFilters();
    // Meter the filtered noise before the listening controls.
    meter = context.createAnalyser();
    nodes.push(meter);
    meter.fftSize = 256;
    meter.smoothingTimeConstant = 0.82;
    meter.minDecibels = -90;
    meter.maxDecibels = -10;

    volume = context.createGain();
    nodes.push(volume);
    transport = context.createGain();
    nodes.push(transport);
    ceiling = context.createWaveShaper();
    nodes.push(ceiling);
    ceiling.curve = softCeilingCurve();
    ceiling.oversample = 'none';

    response = createEqResponse(context.sampleRate, makeFilters(true));
    volume.gain.setValueAtTime(SHAPER_SCALE * currentVolume, 0);
    transport.gain.setValueAtTime(0, 0);
    const chain = [...live, meter, volume, transport, ceiling, context.destination];
    for (let i = 1; i < chain.length; i++) chain[i - 1].connect(chain[i]);
    context.addEventListener('statechange', handleContextState);
  } catch (err) {
    disconnectNodes(...nodes);
    try { context.close().catch(() => {}); } catch (closeError) { /* retain the setup error */ }
    throw err;
  }

  [stillEqLowNode, stillEqMidNode, stillEqHighNode] = live;
  analyser = meter;
  volumeGain = volume;
  envelopeGain = transport;
  shaper = ceiling;
  eqResponse = response;
  eqTrim = 1;
  sourceLevel = null;
  envelope = { from: 0, to: 0, start: 0, end: 0 };
  scheduledEnvelope = [];
  timerEnvelope = null;
  audioCtx = context;
  recordPlaybackEvent('context-created');
}

function discardAudioGraph() {
  const context = audioCtx;
  if (!context) return;
  context.removeEventListener('statechange', handleContextState);
  if (suspectContext === context) suspectContext = null;
  if (contextSuspendingForTimer === context) contextSuspendingForTimer = null;
  disposeSource(sourceNode);
  cancelPendingFadeOut();
  disconnectNodes(stillEqLowNode, stillEqMidNode, stillEqHighNode, analyser,
    volumeGain, envelopeGain, shaper, ...eqResponse.filters);
  sourceNode = sourceType = sourceLevel = null;
  audioCtx = analyser = stillEqLowNode = stillEqMidNode = stillEqHighNode = null;
  volumeGain = envelopeGain = shaper = eqResponse = envelope = null;
  if (context.state !== 'closed') {
    try { context.close().catch(() => {}); } catch (err) { /* graph is already detached */ }
  }
}

// Cancel the timer and ignore late native settlements when an attempt is
// superseded. A WebKit resume or suspend can hang without rejecting.
function waitForAudio(signal, ms, action, timeoutMessage) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let settled = false;
    const finish = (settle, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      settle(error);
    };
    const abort = () => finish(reject, signal.reason);
    const timer = setTimeout(() => {
      if (timeoutMessage) finish(reject, new Error(timeoutMessage));
      else finish(resolve);
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
    if (action) {
      try {
        Promise.resolve(action()).then(() => finish(resolve), error => finish(reject, error));
      } catch (error) {
        finish(reject, error);
      }
    }
  });
}

async function resumeContext(context, signal, timeoutMs) {
  if (context.state === 'running') return;
  if (context.state === 'closed') throw new Error('Audio context closed before playback');
  recordPlaybackEvent('resume-request');
  let checkState;
  try {
    await waitForAudio(signal, timeoutMs, () => new Promise((resolve, reject) => {
      // WebKit can leave the native promise pending after the device starts.
      checkState = () => {
        if (context.state === 'running') resolve();
        else if (context.state === 'closed') reject(new Error('Audio context closed before playback'));
      };
      context.addEventListener('statechange', checkState);
      Promise.resolve(context.resume()).then(checkState, reject);
    }), 'Audio resume timed out');
  } catch (error) {
    if (!signal.aborted) {
      recordPlaybackEvent(error.message === 'Audio resume timed out' ? 'resume-timeout' : 'resume-failed');
      // The OS can resume the context while the native promise remains stuck.
      if (context.state === 'running') return;
    }
    throw error;
  } finally {
    if (checkState) context.removeEventListener('statechange', checkState);
  }
}

async function clockAdvances(context, signal) {
  const clock = context.currentTime;
  // Start promptly on healthy devices. A rebuild needs two full-length
  // observations, so a slow context is not discarded after the quick check.
  for (const delay of [QUICK_CLOCK_CHECK_MS, CLOCK_CHECK_MS - QUICK_CLOCK_CHECK_MS, CLOCK_CHECK_MS]) {
    if (context.state !== 'running') return false;
    await waitForAudio(signal, delay);
    if (context.state === 'running' && context.currentTime > clock) return true;
  }
  return false;
}

async function checkRunningAudio(context, signal, job, resumeTimeoutMs) {
  await resumeContext(context, signal, resumeTimeoutMs);
  checkTimerDeadline();
  signal.throwIfAborted();
  if (await clockAdvances(context, signal)) return;
  checkTimerDeadline();
  signal.throwIfAborted();
  if (context.state !== 'running') throw new Error('Audio context is not running');

  suspectContext = context;
  if (job) noteInterruption(job);
  signal.throwIfAborted();
  await waitForAudio(signal, RESUME_TIMEOUT_MS, () => context.suspend(), 'Audio suspend timed out');
  checkTimerDeadline();
  signal.throwIfAborted();
  await resumeContext(context, signal, resumeTimeoutMs);
  if (!await clockAdvances(context, signal)) throw new Error('Audio clock stalled');
  signal.throwIfAborted();
  suspectContext = null;
}

function rebuildAudio(job) {
  if (sourceNode && job) job.retained = { buffer: sourceNode.buffer, model: sourceLevel, type: sourceType };
  discardAudioGraph();
  buildAudioGraph(job?.retained?.buffer.sampleRate);
  if (job?.retained) startSource(job.retained);
  recordPlaybackEvent('context-rebuilt');
}

async function prepareAudio(signal, job, resumeTimeoutMs = RESUME_TIMEOUT_MS) {
  signal.throwIfAborted();
  // A fresh Play can beat the state change from the previous timer's suspend.
  if (audioCtx && (audioCtx.state === 'closed' || audioCtx === suspectContext || audioCtx === contextSuspendingForTimer)) {
    rebuildAudio(job);
  } else if (!audioCtx) {
    buildAudioGraph(job?.retained?.buffer.sampleRate);
    if (job?.retained) startSource(job.retained);
  } else if (job?.retained && !sourceNode) {
    startSource(job.retained);
  }

  const context = audioCtx;
  try {
    await checkRunningAudio(context, signal, job, resumeTimeoutMs);
  } catch (error) {
    checkTimerDeadline();
    signal.throwIfAborted();
    if (context !== suspectContext && context.state !== 'closed') throw error;
    rebuildAudio(job);
    await checkRunningAudio(audioCtx, signal, job, resumeTimeoutMs);
  }
}

function transportAt(time) {
  const { from, to, start, end } = envelope;
  if (time >= end) return to;
  return from + (to - from) * clamp((time - start) / (end - start), 0, 1);
}

function scheduledEnvelopeAt(time) {
  let previous = scheduledEnvelope[0];
  if (!previous) return 0;
  for (const point of scheduledEnvelope) {
    if (point.time > time) {
      if (point === previous) return point.value;
      const progress = (time - previous.time) / (point.time - previous.time);
      return previous.value + (point.value - previous.value) * progress;
    }
    previous = point;
  }
  return previous.value;
}

function timerCurveAt(time) {
  if (!timerEnvelope) return 1;
  const { end, fadeSeconds, ceiling } = timerEnvelope;
  return Math.min(ceiling, clamp((end - time) / fadeSeconds, 0, 1) ** 1.66);
}

function timerGainAt(time) {
  const transition = timerEnvelope?.transition;
  if (!transition || time >= transition.end) return timerCurveAt(time);
  const progress = (time - transition.start) / (transition.end - transition.start);
  return transition.from + (timerCurveAt(transition.end) - transition.from) * progress;
}

// One AudioParam owns both fades. Sample the product on the timer's
// breakpoints and the short transport ramp's endpoints. The rendered
// segments are kept so cancellation can anchor to the actual scheduled gain.
function applyEnvelope(now, anchor) {
  const gain = envelopeGain.gain;
  if (typeof gain.cancelAndHoldAtTime === 'function') gain.cancelAndHoldAtTime(now);
  else gain.cancelScheduledValues(now);
  gain.setValueAtTime(anchor, now);
  scheduledEnvelope = [{ time: now, value: anchor }];
  const times = new Set();
  if (envelope.end > now) times.add(envelope.end);
  if (timerEnvelope && (envelope.to > 0 || envelope.end > now)) {
    const { end, fadeSeconds, ceiling, transition } = timerEnvelope;
    // Include the end of any plateau caused by a backwards clock correction.
    const fadeStart = end - fadeSeconds * ceiling ** (1 / 1.66);
    if (transition?.end > now) times.add(transition.end);
    if (Number.isFinite(end) && end > now) {
      for (let time = Math.max(now, fadeStart, transition?.end ?? now); time < end; time += 1) {
        if (time > now) times.add(time);
      }
      times.add(end);
    }
  }
  for (const time of [...times].sort((a, b) => a - b)) {
    const value = transportAt(time) * timerGainAt(time);
    gain.linearRampToValueAtTime(value, time);
    scheduledEnvelope.push({ time, value });
  }
}

function rampEnvelope(to, duration, startValue) {
  const start = audioCtx.currentTime;
  const from = duration === 0 ? to : (startValue ?? transportAt(start));
  const anchor = duration === 0 || startValue !== undefined
    ? from * timerGainAt(start) : scheduledEnvelopeAt(start);
  envelope = { from, to, start, end: start + duration };
  applyEnvelope(start, anchor);
}

/** Tear down the current source node immediately. */
function disposeSource(node) {
  if (!node) return;
  try { node.stop(); } catch (err) { /* already stopped */ }
  try { node.disconnect(); } catch (err) { /* already disconnected */ }
}

function generateSource() {
  const { buffer, peak, rms } = generateMeasuredNoiseBuffer(audioCtx, currentType);
  const model = { peak, rms, windows: spectrumWindows(buffer.getChannelData(0)), spectrum: null };
  return { buffer, model, type: currentType };
}

function startSource({ buffer, model, type } = generateSource()) {
  model.deltaRms = getEqDeltaRms(model, eqResponse);
  const trim = getEqTrim(model);
  let candidate = null;
  let startedAt;
  try {
    candidate = audioCtx.createBufferSource();
    candidate.buffer = buffer;
    candidate.loop = true;
    candidate.connect(stillEqLowNode);
    startedAt = audioCtx.currentTime;
    candidate.start();
    // The transport is muted here. Start with the new buffer's gain before
    // fading in and keep the previous model if preparation or start fails.
    volumeGain.gain.setValueAtTime(SHAPER_SCALE * currentVolume * trim, audioCtx.currentTime);
  } catch (err) {
    disposeSource(candidate);
    throw err;
  }
  disposeSource(sourceNode);
  sourceNode = candidate;
  sourceStartedAt = startedAt;
  sourceType = type;
  sourceLevel = model;
  eqTrim = trim;
  switchFailed = false;
  recordPlaybackEvent('source-start');
}

/**
 * Cancel a teardown scheduled by a previous fade-out and dispose the node it
 * was going to clean up. Without disposing here, a play() during a fade would
 * leave the old source running forever on top of the new one.
 */
function cancelPendingFadeOut() {
  if (fadeOutTimerId) {
    clearTimeout(fadeOutTimerId);
    fadeOutTimerId = null;
  }
  if (fadingSourceNode) {
    disposeSource(fadingSourceNode);
    fadingSourceNode = null;
    sourceLevel = null;
  }
}

/**
 * Cancel a delayed colour replacement.
 *
 * Type changes are intentionally delayed until the gain dip reaches zero. The
 * timeout must be coalesced when buttons are pressed quickly, and cancelled by
 * transport changes, or stale work can replace a newly resumed source.
 */
function cancelPendingTypeSwitch() {
  if (typeSwitchTimerId) {
    clearTimeout(typeSwitchTimerId);
    typeSwitchTimerId = null;
  }
}

// ----------------------------------------------------------
// Transport
// ----------------------------------------------------------

/**
 * Start playback with a fade-in. Safe to call while a previous fade-out is
 * still running — the pending teardown is cancelled first.
 * @returns {Promise<void>} rejects if the AudioContext cannot be created/resumed
 */
export async function play() {
  // Request playback focus only when the user chooses Play.
  try {
    const session = navigator.audioSession;
    if (session && session.type !== 'playback') session.type = 'playback';
  } catch (err) { /* playback can continue without audio-session support */ }

  checkTimerDeadline();
  // Repeated Play on a healthy session keeps the native loop and deadline.
  if (isPlaying && !recovery && audioCtx?.state === 'running') return;
  const job = recovery || pendingPlay?.job || (isPlaying ? { retained: null, interrupted: true } : null);
  cancelRecovery();
  pendingPlay?.controller.abort();
  const controller = new AbortController();
  pendingPlay = { controller, job };
  const { signal } = controller;
  cancelPendingFadeOut();
  cancelPendingTypeSwitch();
  const startingNotice = setTimeout(() => {
    if (!signal.aborted) setStatus(STARTING_STATUS);
  }, PLAY_START_NOTICE_MS);

  try {
    await prepareAudio(signal, job, PLAY_RESUME_TIMEOUT_MS);
    checkTimerDeadline();
    signal.throwIfAborted();
    if (!sourceNode) {
      rampEnvelope(0, 0);
      try {
        startSource();
        checkTimerDeadline();
        if (signal.aborted) return;
        if (!job) timerEndsAt = timerDeadline(Date.now());
        projectTimer(Date.now());
        rampEnvelope(1, job ? RECOVERY_FADE_S : START_FADE_TIME, 0);
      } catch (error) {
        disposeSource(sourceNode);
        sourceNode = sourceType = sourceLevel = null;
        if (!job) clearTimer();
        recordPlaybackEvent('source-start-failed');
        throw error;
      }
    } else {
      projectTimer(Date.now());
      rampEnvelope(1, RECOVERY_FADE_S, 0);
      if (currentType !== sourceType) scheduleTypeSwitch();
    }
    pendingPlay = null;
    isPlaying = true;
    armTimer();
    setStatus(playingStatus());
    if (isPlaying) requestWakeLock();
  } catch (error) {
    if (signal.aborted) return;
    checkTimerDeadline();
    if (signal.aborted) return;
    if (job) {
      recovery = job;
      job.controller = null;
      enterPassiveRecovery(job);
    } else {
      setStatus('Could not start audio · press Play to retry');
    }
    throw error;
  } finally {
    clearTimeout(startingNotice);
    if (pendingPlay?.controller === controller) pendingPlay = null;
  }
}

/**
 * Stop playback.
 * @param {boolean} [fade=true] ramp the gain down over FADE_TIME first
 * @param {string} [endStatus='Paused'] status shown when playback stops
 * @param {boolean} [timerExpiry=false] use the short deadline fade and suspend after it
 */
export function stop(fade = true, endStatus = 'Paused', timerExpiry = false) {
  // stop() can arrive before the first resume promise resolves, while
  // isPlaying is still false. Invalidate that start before checking state.
  pendingPlay?.controller.abort();
  pendingPlay = null;
  const hadSession = isPlaying || sourceNode || recovery || timerEndsAt;
  const canFade = fade && sourceNode && audioCtx?.state === 'running';
  cancelRecovery();
  if (!hadSession) {
    clearTimer();
    if (statusText === STARTING_STATUS) setStatus(endStatus);
    return;
  }

  cancelPendingTypeSwitch();
  cancelPendingFadeOut();

  if (canFade) {
    const now = audioCtx.currentTime;
    const from = scheduledEnvelopeAt(now);
    const context = audioCtx;
    const duration = timerExpiry ? 0.3 : timerEndsAt
      ? Math.min(FADE_TIME, getTimerRemainingMs() / 1000, Math.max(0, (timerEnvelope?.end ?? Infinity) - now))
      : FADE_TIME;
    clearTimer();
    rampEnvelope(0, duration, from);

    // Hand the node to `fadingSourceNode` so a play() during the fade can
    // dispose it explicitly instead of this timeout tearing down the new one.
    fadingSourceNode = sourceNode;
    sourceNode = null;
    fadeOutTimerId = setTimeout(() => {
      fadeOutTimerId = null;
      disposeSource(fadingSourceNode);
      fadingSourceNode = null;
      sourceLevel = null;
      if (timerExpiry) suspendExpiredContext(context);
    }, duration * 1000 + 50);
  } else {
    disposeSource(sourceNode);
    sourceNode = null;
    sourceLevel = null;
    if (audioCtx && audioCtx.state !== 'closed') rampEnvelope(0, 0);
  }

  isPlaying = false;
  switchFailed = false;
  recordPlaybackEvent('stop');
  clearTimer();
  releaseWakeLock();
  setStatus(endStatus);
}

/**
 * Change noise type. If currently playing, cross-fades to the new buffer.
 * Unknown names are ignored rather than throwing, so a stale button or a stale
 * persisted value cannot stop playback.
 * @param {string} type one of NOISE_TYPES
 */
export function setType(type) {
  if (type === currentType) return;
  if (!NOISE_TYPES.includes(type)) return;

  // Only the final click matters. Without this, each quick click builds a full
  // 12 s buffer and a stale timeout can replace a source created by play().
  cancelPendingTypeSwitch();
  currentType = type;
  write(STORAGE_KEYS.type, type);

  if (isPlaying && !recovery?.interrupted && !pendingPlay) scheduleTypeSwitch();
  emit();
}

function scheduleTypeSwitch() {
  rampEnvelope(0, TYPE_SWITCH_FADE_OUT);
  const dipEndsAt = envelope.end;
  const replace = () => {
    typeSwitchTimerId = null;
    if (!isPlaying) return;
    checkTimerDeadline();
    if (!isPlaying) return;
    // The timer can fire before the audio clock reaches the end of the dip.
    const remaining = dipEndsAt - audioCtx.currentTime;
    if (audioCtx.state === 'running' && remaining > 0) {
      typeSwitchTimerId = setTimeout(replace, Math.ceil(remaining * 1000));
      return;
    }
    try {
      startSource();
    } catch (err) {
      recordPlaybackEvent('source-switch-failed');
      checkTimerDeadline();
      if (!isPlaying) return;
      currentType = sourceType;
      switchFailed = true;
      write(STORAGE_KEYS.type, currentType);
      rampEnvelope(1, TYPE_SWITCH_FADE_IN);
      setStatus(playingStatus());
      return;
    }
    checkTimerDeadline();
    if (!isPlaying) return;
    // Buffer generation can take longer than the fade-in itself.
    rampEnvelope(1, TYPE_SWITCH_FADE_IN, 0);
    setStatus(playingStatus());
  };
  typeSwitchTimerId = setTimeout(replace, TYPE_SWITCH_FADE_OUT * 1000 + 10);
}

function parseStoredVolume(raw) {
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  return value >= 0 && value <= 1 ? value : null;
}

function readVolumePair(readValue) {
  return {
    gain: parseStoredVolume(readValue(STORAGE_KEYS.volume)),
    position: parseStoredVolume(readValue(STORAGE_KEYS.volumeSlider)),
  };
}

function quieterVolume({ gain, position }) {
  if (gain === null) return position === null ? null : { gain: position ** 3, position };
  const fromGain = Math.cbrt(gain);
  // Treat the direct cube root as the exact migration of the legacy number.
  // Cubing it back can round up or down by one bit.
  if (position === null || position === fromGain || gain < position ** 3) {
    return { gain, position: fromGain };
  }
  return { gain: position ** 3, position };
}

function repairVolumePair(choice, persisted, local = persisted) {
  if (choice.gain !== persisted.gain || choice.gain !== local.gain) {
    write(STORAGE_KEYS.volume, choice.gain);
  }
  if (choice.position !== persisted.position || choice.position !== local.position) {
    write(STORAGE_KEYS.volumeSlider, choice.position);
  }
}

function restoreVolume() {
  const saved = readVolumePair(read);
  const choice = quieterVolume(saved) ?? { gain: DEFAULTS.volume, position: Math.cbrt(DEFAULTS.volume) };
  repairVolumePair(choice, saved);
  return choice;
}

function volumePairMatches({ gain, position }) {
  if (gain === null || position === null) return false;
  const fromGain = Math.cbrt(gain);
  // Allow rounding of the inverse conversion without treating mute as nonzero.
  return Math.abs(fromGain - position) <= 2 * Number.EPSILON * Math.max(fromGain, position);
}

function syncSharedVolume(event) {
  if (event.key !== STORAGE_KEYS.volume && event.key !== STORAGE_KEYS.volumeSlider) return;
  // A new tab writes the two keys together. Read the pair after the native
  // events arrive, so the first notification cannot lock in an intermediate gain.
  if (volumeSyncId !== null) return;
  volumeSyncId = setTimeout(() => {
    volumeSyncId = null;
    const persisted = readVolumePair(readPersisted);
    let choice = persisted;
    if (volumePairMatches(persisted)) {
      // The current version saved a complete choice. Adopt it without echoing
      // it or letting a superseded local save overwrite it later.
      acceptPersisted(STORAGE_KEYS.volume, persisted.gain);
      acceptPersisted(STORAGE_KEYS.volumeSlider, persisted.position);
    } else {
      const incoming = quieterVolume(persisted);
      if (!incoming) return;

      // A queued or failed local write cannot hide a quieter shared choice.
      const local = readVolumePair(read);
      const localChoice = quieterVolume(local);
      choice = localChoice && localChoice.gain < incoming.gain ? localChoice : incoming;
      repairVolumePair(choice, persisted, local);
    }
    if (choice.gain !== currentVolume || choice.position !== currentVolumeSlider) {
      setListeningVolume(choice.gain, choice.position);
    }
  }, 25);
}

/**
 * Set linear listening gain and persist the corresponding slider position.
 * @param {number} v 0–1
 */
export function setVolume(v) {
  const gain = Number.isFinite(v) ? clamp(v, 0, 1) : DEFAULTS.volume;
  applyVolume(gain, Math.cbrt(gain));
}

/** Set the 0–1 slider position, using its cube as linear listening gain. */
export function setVolumeSlider(value) {
  if (!Number.isFinite(value)) {
    setVolume(DEFAULTS.volume);
    return;
  }
  const position = clamp(value, 0, 1);
  applyVolume(position ** 3, position);
}

function applyVolume(gain, position) {
  writeThrottled(STORAGE_KEYS.volume, gain);
  writeThrottled(STORAGE_KEYS.volumeSlider, position);
  setListeningVolume(gain, position);
}

function setListeningVolume(gain, position) {
  currentVolume = gain;
  currentVolumeSlider = position;
  updateListeningGain(VOLUME_SMOOTH_S);
  emit();
}

// ----------------------------------------------------------
// Still EQ
// ----------------------------------------------------------

function smoothParam(param, value, timeConstant) {
  const now = audioCtx.currentTime;
  if (audioCtx.state === 'running') param.setTargetAtTime(value, now, timeConstant);
  else if (audioCtx.state !== 'closed') param.setValueAtTime(value, now);
}

function updateListeningGain(timeConstant) {
  if (!volumeGain || audioCtx.state === 'closed') return;
  const trim = getEqTrim(sourceLevel);
  smoothParam(volumeGain.gain, SHAPER_SCALE * currentVolume * trim, trim < eqTrim ? TRIM_ATTACK_S : timeConstant);
  eqTrim = trim;
}

function updateEqBand(node, key, gain) {
  writeThrottled(key, gain);
  if (!node || audioCtx.state === 'closed') return;
  if (sourceLevel) sourceLevel.deltaRms = getEqDeltaRms(sourceLevel, eqResponse);
  // Bring attenuation in faster than a boost and restore gain after cuts settle.
  updateListeningGain(TRIM_RELEASE_S);
  smoothParam(node.gain, gain, EQ_SMOOTH_S);
}

/** @param {number} v gain in dB (−12…12) */
export function setStillEqLow(v) {
  stillEqLow = clampEq(v);
  updateEqBand(stillEqLowNode, STORAGE_KEYS.stillEqLow, stillEqLow);
}

/** @param {number} v gain in dB (−12…12) */
export function setStillEqMid(v) {
  stillEqMid = clampEq(v);
  updateEqBand(stillEqMidNode, STORAGE_KEYS.stillEqMid, stillEqMid);
}

/** @param {number} v gain in dB (−12…12) */
export function setStillEqHigh(v) {
  stillEqHigh = clampEq(v);
  updateEqBand(stillEqHighNode, STORAGE_KEYS.stillEqHigh, stillEqHigh);
}

// ----------------------------------------------------------
// Sleep timer
// ----------------------------------------------------------

function normaliseTimerHours(hours) {
  const parsed = parseFloat(hours);
  if (!Number.isFinite(parsed)) return DEFAULTS.timerHours;
  return Math.round(clamp(parsed, 0, TIMER_MAX_HOURS) / TIMER_STEP_HOURS) * TIMER_STEP_HOURS;
}

function normaliseTimerStopAt(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : '';
}

function normaliseTimerFadeSeconds(seconds) {
  const parsed = parseFloat(seconds);
  if (!Number.isFinite(parsed)) return DEFAULTS.timerFadeSeconds;
  return Math.round(clamp(parsed, TIMER_FADE_MIN_SECONDS, TIMER_FADE_MAX_SECONDS));
}

export function setTimerHours(hours) {
  timerHours = normaliseTimerHours(hours);
  writeThrottled(STORAGE_KEYS.timer, timerHours);
  if (timerStopAt) {
    timerStopAt = '';
    write(STORAGE_KEYS.timerStopAt, timerStopAt);
  }
  timerStopAtRefused = false;
  applyTimerPreference(timerHours === 0);
}

export function setTimerStopAt(value) {
  timerStopAt = normaliseTimerStopAt(value);
  timerStopAtRefused = false;
  write(STORAGE_KEYS.timerStopAt, timerStopAt);
  applyTimerPreference();
}

export function setTimerFadeSeconds(seconds) {
  const ceiling = timerLevelForEdit();
  timerFadeSeconds = normaliseTimerFadeSeconds(seconds);
  writeThrottled(STORAGE_KEYS.timerFadeSeconds, timerFadeSeconds);
  if (checkTimerDeadline()) return;
  if (timerEndsAt) updateTimerEnvelope(ceiling);
  emit();
}

export function extendTimer() {
  if (checkTimerDeadline() || !timerEndsAt) return;
  timerEndsAt += 15 * 60_000;
  updateTimerEnvelope(1);
  armTimer();
  setStatus(playingStatus());
}

function stopAtDeadline(now) {
  const [hours, minutes] = timerStopAt.split(':').map(Number);
  const day = new Date(now);
  const year = day.getFullYear();
  const month = day.getMonth();
  const date = day.getDate();
  const first = new Date(year, month, date, hours, minutes);
  if (first.getTime() > now) return first.getTime();

  const tomorrow = new Date(year, month, date + 1, hours, minutes);
  const foldMs = (tomorrow.getTimezoneOffset() - first.getTimezoneOffset()) * 60_000;
  if (foldMs > 0) {
    const second = new Date(first.getTime() + foldMs);
    if (second.getTime() > now && second.getDate() === date
      && second.getHours() === hours && second.getMinutes() === minutes) return second.getTime();
  }
  return tomorrow.getTime();
}

function timerDeadline(now) {
  if (!timerStopAt) return timerHours ? now + timerHours * 3_600_000 : 0;
  if (timerStopAtRefused) return 0;
  const deadline = stopAtDeadline(now);
  if (deadline - now <= MAX_STOP_AT_MS) return deadline;
  timerStopAtRefused = true;
  return 0;
}

// Both clocks can stop during sleep. The audio automation produces silence
// when audio advances, and the wall-clock deadline governs cleanup.
let timerEndsAt = 0;
let timerCeiling = 1;
let timerStopAtRefused = false;
let timerPreviewId = null;
const MAX_STOP_AT_MS = 12 * 3_600_000;
const TIMER_UPDATE_MS = 30_000;

function syncTimerPreview() {
  const visible = document.visibilityState === 'visible';
  const preview = visible && timerStopAt && !timerStopAtRefused && !isPlaying && !recovery && !pendingPlay;
  if (!preview) {
    clearTimeout(timerPreviewId);
    timerPreviewId = null;
  } else if (timerPreviewId === null) {
    timerPreviewId = setTimeout(() => {
      timerPreviewId = null;
      emit();
    }, 60_000 - (Date.now() % 60_000));
  }
}

function timerLevelForEdit() {
  if (!timerEndsAt) return timerEnvelope && audioCtx ? timerGainAt(audioCtx.currentTime) : timerCeiling;
  const wallFraction = clamp((timerEndsAt - Date.now()) / (timerFadeSeconds * 1000), 0, 1);
  const audioLevel = timerEnvelope && audioCtx ? timerGainAt(audioCtx.currentTime) : 1;
  return Math.min(timerCeiling, audioLevel, wallFraction ** 1.66);
}

function applyTimerPreference(allowRise = false) {
  if (checkTimerDeadline()) return;
  if (isPlaying || recovery || pendingPlay?.job) {
    const ceiling = allowRise ? 1 : timerLevelForEdit();
    timerEndsAt = timerDeadline(Date.now());
    updateTimerEnvelope(ceiling);
    armTimer();
    setStatus(playingStatus());
  } else emit();
}

function projectTimer(wallNow, audioNow = audioCtx.currentTime, ceiling = timerCeiling) {
  timerEnvelope = timerEndsAt || ceiling < 1 ? {
    end: timerEndsAt ? audioNow + Math.max(0, timerEndsAt - wallNow) / 1000 : Infinity,
    fadeSeconds: timerFadeSeconds,
    ceiling,
  } : null;
}

function timerAudioRunning() {
  return isPlaying && audioCtx?.state === 'running' && !recovery?.interrupted && !pendingPlay;
}

// Timer edits (including Extend) start from the audible level. Reconcile
// clock drift separately so a backwards wall-clock jump cannot raise it.
function updateTimerEnvelope(ceiling) {
  const previousCeiling = timerCeiling;
  timerCeiling = ceiling;
  if (!timerAudioRunning() || (!timerEnvelope && !timerEndsAt && previousCeiling === ceiling)) return;
  const now = audioCtx.currentTime;
  const anchor = scheduledEnvelopeAt(now);
  const from = timerGainAt(now);
  projectTimer(Date.now(), now, ceiling);
  const end = Math.min(now + START_FADE_TIME, timerEnvelope?.end ?? Infinity);
  if (!timerEnvelope) timerEnvelope = { end: Infinity, fadeSeconds: timerFadeSeconds, ceiling: 1 };
  if (from !== timerCurveAt(now)) timerEnvelope.transition = { from, start: now, end };
  applyEnvelope(now, anchor);
}

function syncTimerEnvelope(wallNow) {
  if (!timerEndsAt || !timerAudioRunning()) return;
  const now = audioCtx.currentTime;
  const expectedEnd = now + (timerEndsAt - wallNow) / 1000;
  // Ignore sub-quantum/jitter differences between observations of the clocks.
  if (Math.abs((timerEnvelope?.end ?? Infinity) - expectedEnd) < 0.05) return;
  const anchor = scheduledEnvelopeAt(now);
  const from = timerGainAt(now);
  timerCeiling = Math.min(timerCeiling, from);
  projectTimer(wallNow, now);
  const end = Math.min(now + RECOVERY_FADE_S, timerEnvelope.end);
  if (from > timerCurveAt(now)) timerEnvelope.transition = { from, start: now, end };
  applyEnvelope(now, anchor);
}

function armTimer() {
  clearTimeout(timerId);
  timerId = null;
  if (!timerEndsAt) return;
  timerId = setTimeout(() => {
    timerId = null;
    checkTimerDeadline(true);
  }, Math.min(TIMER_UPDATE_MS, getTimerRemainingMs()));
}

function checkTimerDeadline(rearm = false) {
  if (!timerEndsAt) return false;
  const now = Date.now();
  if (now >= timerEndsAt) {
    const context = audioCtx;
    const fade = Boolean(sourceNode && context?.state === 'running'
      && scheduledEnvelopeAt(context.currentTime) > 0.001);
    stop(fade, 'Sleep timer ended', true);
    if (!fade) suspendExpiredContext(context);
    return true;
  }
  if (rearm) {
    syncTimerEnvelope(now);
    armTimer();
    if (timerAudioRunning()) setStatus(playingStatus());
    else emit();
  }
  return false;
}

function suspendExpiredContext(context) {
  if (audioCtx !== context || context?.state !== 'running' || pendingPlay || isPlaying) return;
  contextSuspendingForTimer = context;
  const clearSuspension = () => {
    if (contextSuspendingForTimer === context) contextSuspendingForTimer = null;
  };
  try { context.suspend().then(clearSuspension, clearSuspension); } catch (err) { clearSuspension(); }
}

function clearTimer() {
  timerEndsAt = 0;
  timerCeiling = 1;
  timerEnvelope = null;
  clearTimeout(timerId);
  timerId = null;
}

/**
 * Milliseconds until the sleep timer fires, or 0 when none is armed. Exposed for
 * the smoke tests, which cannot wait an hour to find out whether the deadline
 * survived a simulated suspend.
 * @returns {number}
 */
export function getTimerRemainingMs() {
  return timerEndsAt === 0 ? 0 : Math.max(0, timerEndsAt - Date.now());
}

// ----------------------------------------------------------
// Wake Lock — keeps the screen alive during a session where supported
// ----------------------------------------------------------

/**
 * Acquire the screen wake lock, if playback is still wanted by the time the
 * browser grants it.
 *
 * `navigator.wakeLock.request()` is asynchronous, and the gap matters: pressing
 * play and then pause inside it used to leave the lock held forever. `stop()`
 * ran `releaseWakeLock()` while `wakeLock` was still null, the request then
 * resolved into that null and installed itself, and nothing ever released it —
 * so the phone's screen stayed lit all night over silent audio. That is the
 * worst possible failure for this app: the one thing worse than the noise
 * stopping is the battery going with it.
 *
 * Hence the re-check after the await, and the `pending` guard so two overlapping
 * requests cannot orphan the first lock by overwriting the handle.
 */
let wakeLockPending = false;

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  if (wakeLock || wakeLockPending) return;

  wakeLockPending = true;
  let lock = null;
  try {
    lock = await navigator.wakeLock.request('screen');
  } catch (err) {
    // Not supported, or denied because the document was not visible.
    return;
  } finally {
    wakeLockPending = false;
  }

  // Playback may have stopped or been muted while the request was in flight.
  if (!isPlaying || recovery?.interrupted || pendingPlay?.job?.interrupted) {
    Promise.resolve(lock.release()).catch(() => {});
    return;
  }

  wakeLock = lock;
  // The browser drops the lock when the page is hidden; forget our handle so
  // the visibilitychange listener below re-acquires a fresh one. Compared by
  // identity so a stale lock's late release event cannot clear a newer one.
  lock.addEventListener?.('release', () => {
    if (wakeLock === lock) wakeLock = null;
  });
}

function releaseWakeLock() {
  if (!wakeLock) return;
  const lock = wakeLock;
  wakeLock = null;
  // release() returns a promise that rejects if the lock is already gone.
  Promise.resolve(lock.release()).catch(() => {});
}

function handlePageReturn() {
  checkTimerDeadline(true);
  if (pendingPlay) return;
  if (recovery?.phase === 'passive') {
    checkPassiveReturn(recovery);
    return;
  }
  if (!isPlaying) {
    if (timerStopAt) emit();
    return;
  }
  if (!recovery) beginRecovery();
  else if (recovery.phase === 'waiting') runRecovery(recovery);
  if (!recovery?.interrupted && document.visibilityState === 'visible') requestWakeLock();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') handlePageReturn();
  else syncTimerPreview();
});
window.addEventListener('pageshow', handlePageReturn);
window.addEventListener('storage', syncSharedVolume);
// Chromium lifecycle events are optional hints. Hiding or freezing the page
// never proactively suspends a context that can continue playing.
if ('onfreeze' in document) {
  document.addEventListener('freeze', () => checkTimerDeadline());
  document.addEventListener('resume', handlePageReturn);
}

syncTimerPreview();
