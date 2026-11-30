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
  FADE_TIME,
  TYPE_SWITCH_FADE_IN,
  TYPE_SWITCH_FADE_OUT,
  TIMER_MAX_HOURS,
  STORAGE_KEYS,
  NOISE_TYPES,
  DEFAULTS,
  EQ_MIN_DB,
  EQ_MAX_DB,
} from './constants.js';
import { write, writeThrottled, read, readNumber, readEnum, clamp } from './storage.js';
import { generateMeasuredNoiseBuffer } from './noise.js';

// --- Module-private audio nodes ---
let audioCtx = null;
let volumeGain = null;
let envelopeGain = null;
let shaper = null;
let eqResponse = null;
let eqTrim = 1;
let sourceLevel = null;
let envelope = null;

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
let sourceType = null;
let stillEqLowNode = null;
let stillEqMidNode = null;
let stillEqHighNode = null;
let analyser = null;

// --- Module-private state (restored from storage) ---
let currentType = readEnum(STORAGE_KEYS.type, NOISE_TYPES, DEFAULTS.type);
let currentVolume = normaliseVolume(readNumber(STORAGE_KEYS.volume, DEFAULTS.volume));
let timerHours = normaliseTimerHours(read(STORAGE_KEYS.timer));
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
let playRequest = 0;          // invalidates an async start when stop wins the race
let recovery = null;
const RECOVERY_BACKOFF_MS = [0, 500, 1000, 2000];
const RESUME_TIMEOUT_MS = 1500;
const CLOCK_CHECK_MS = 500;
const INTERRUPTED_STATUS = 'Audio interrupted · trying to resume';
const playbackEvents = [];
const PLAYBACK_EVENT_LIMIT = 32;

function recordPlaybackEvent(event) {
  if (playbackEvents.length === PLAYBACK_EVENT_LIMIT) playbackEvents.shift();
  playbackEvents.push({ event, at: Date.now(), contextTime: audioCtx?.currentTime ?? 0,
    contextState: audioCtx?.state ?? 'uninitialised' });
}

/**
 * Bounded, local-only transport evidence for investigating intermittent sound.
 * Context state is not an output recording: a running context can still suffer
 * device/OS dropouts. No microphone, persistence, polling or network is used.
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

function playingStatus() {
  if (recovery?.interrupted || audioCtx?.state !== 'running') return INTERRUPTED_STATUS;
  if (switchFailed) return 'Colour change failed · try again';
  return timerEndsAt ? `Playing · timer ${timerHours}h` : `${label(currentType)} noise playing`;
}

function handleContextState() {
  recordPlaybackEvent('context-state');
  recoverPlayback();
}

function recoverPlayback(verifyRunning = false) {
  checkTimerDeadline(verifyRunning);
  if (!isPlaying || recovery || (!verifyRunning && audioCtx.state === 'running')) return;

  const job = {
    attempt: 0, timer: null, phase: 'waiting', interrupted: audioCtx.state !== 'running',
    gestureUsed: false, rebuild: false, retained: null,
  };
  recovery = job;
  if (job.interrupted) noteInterruption(job);
  if (recovery === job) runRecovery(job);
}

function noteInterruption(job) {
  job.interrupted = true;
  if (!job.gestureUsed) {
    document.addEventListener('pointerdown', recoverFromGesture, true);
    document.addEventListener('pointerup', recoverFromGesture, true);
    document.addEventListener('keydown', recoverFromGesture, true);
  }
  if (statusText !== INTERRUPTED_STATUS) setStatus(INTERRUPTED_STATUS);
}

function removeRecoveryGesture() {
  document.removeEventListener('pointerdown', recoverFromGesture, true);
  document.removeEventListener('pointerup', recoverFromGesture, true);
  document.removeEventListener('keydown', recoverFromGesture, true);
}

function recoverFromGesture(event) {
  if (!event.isTrusted || event.repeat) return;
  // Touch and pen activation arrives on pointerup.
  if (event.type === 'pointerdown' && event.pointerType !== 'mouse') return;
  checkTimerDeadline();
  const job = recovery;
  if (!job || job.phase === 'checking') return;
  job.gestureUsed = true;
  removeRecoveryGesture();
  // A native resume may be waiting for activation. Supersede that attempt
  // synchronously and ignore its eventual settlement.
  runRecovery(job);
}

function cancelRecovery() {
  if (!recovery) return;
  clearTimeout(recovery.timer);
  recovery = null;
  removeRecoveryGesture();
}

function runRecovery(job) {
  checkTimerDeadline();
  if (recovery !== job) return;
  clearTimeout(job.timer);
  const attempt = ++job.attempt;
  const current = () => {
    if (recovery !== job || job.attempt !== attempt) return false;
    checkTimerDeadline();
    return recovery === job;
  };

  const retry = () => {
    if (!current()) return;
    noteInterruption(job);
    if (recovery !== job) return;
    if (attempt >= RECOVERY_BACKOFF_MS.length) {
      discardAudioGraph();
      stop(false, 'Tap to resume noise');
      return;
    }
    job.phase = 'waiting';
    job.timer = setTimeout(() => runRecovery(job), RECOVERY_BACKOFF_MS[attempt]);
  };

  try {
    if (job.rebuild || !audioCtx || audioCtx.state === 'closed') {
      job.rebuild = true;
      job.retained ??= { buffer: sourceNode.buffer, model: sourceLevel, type: sourceType };
      cancelPendingTypeSwitch();
      discardAudioGraph();
      buildAudioGraph(job.retained.buffer.sampleRate);
      startSource(job.retained);
      job.rebuild = false;
      recordPlaybackEvent('context-rebuilt');
      if (!current()) return;
    }

    const context = audioCtx;
    const verify = () => {
      if (!current()) return;
      if (context.state !== 'running') {
        retry();
        return;
      }
      job.phase = 'checking';
      const clock = context.currentTime;
      job.timer = setTimeout(() => {
        if (!current()) return;
        if (context.state !== 'running' || context.currentTime <= clock) {
          if (context.state === 'running' && !job.retained) job.rebuild = true;
          retry();
          return;
        }
        try {
          if (job.retained) rampEnvelope(1, FADE_TIME, 0);
        } catch (err) {
          job.rebuild = true;
          retry();
          return;
        }
        cancelRecovery();
        if (job.retained && currentType !== sourceType) scheduleTypeSwitch();
        recordPlaybackEvent('recovery-confirmed');
        if (document.visibilityState === 'visible') requestWakeLock();
        setStatus(playingStatus());
      }, CLOCK_CHECK_MS);
    };

    if (context.state === 'running') {
      verify();
      return;
    }
    job.phase = 'resuming';
    const settled = event => {
      if (!current() || job.phase !== 'resuming') return;
      clearTimeout(job.timer);
      if (event) recordPlaybackEvent(event);
      verify();
    };
    job.timer = setTimeout(() => settled('resume-timeout'), RESUME_TIMEOUT_MS);
    recordPlaybackEvent('resume-request');
    Promise.resolve(context.resume()).then(() => settled(), () => settled('resume-failed'));
  } catch (err) {
    clearTimeout(job.timer);
    retry();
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
 * @returns {{isPlaying: boolean, type: string, volume: number, timerHours: number, status: string}}
 */
export function getState() {
  return {
    isPlaying,
    type: currentType,
    volume: currentVolume,
    timerHours,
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
  audioCtx = context;
  recordPlaybackEvent('context-created');
}

function discardAudioGraph() {
  const context = audioCtx;
  if (!context) return;
  context.removeEventListener('statechange', handleContextState);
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

/**
 * Ensure AudioContext and the permanent node chain exist and are running.
 * Must be called from a user gesture the first time (browser autoplay policy).
 */
async function ensureAudio() {
  if (audioCtx?.state === 'closed') discardAudioGraph();
  if (!audioCtx) buildAudioGraph();
  const context = audioCtx;
  if (context.state === 'suspended' || context.state === 'interrupted') {
    await context.resume();
  }
  if (context.state === 'closed') throw new Error('Audio context closed before playback');
}

function envelopeValueAt(time) {
  const { from, to, start, end } = envelope;
  if (time >= end) return to;
  return from + (to - from) * clamp((time - start) / (end - start), 0, 1);
}

function rampEnvelope(to, duration, startValue) {
  const start = audioCtx.currentTime;
  const gain = envelopeGain.gain;
  // The AudioParam getter can lag the render clock. Use the model for both paths.
  const from = duration === 0 ? to : (startValue ?? envelopeValueAt(start));
  if (typeof gain.cancelAndHoldAtTime === 'function') gain.cancelAndHoldAtTime(start);
  else gain.cancelScheduledValues(start);
  gain.setValueAtTime(from, start);
  const end = start + duration;
  envelope = { from, to: from, start, end: start };
  if (duration > 0) gain.linearRampToValueAtTime(to, end);
  envelope.to = to;
  envelope.end = end;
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
  try {
    candidate = audioCtx.createBufferSource();
    candidate.buffer = buffer;
    candidate.loop = true;
    candidate.connect(stillEqLowNode);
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

  // Repeated play preserves the native loop and the original deadline.
  if (isPlaying) {
    recoverPlayback();
    return;
  }
  const request = ++playRequest;
  // A pause started less than FADE_TIME ago has a teardown queued that would
  // otherwise stop the source we are about to create.
  cancelPendingFadeOut();
  cancelPendingTypeSwitch();

  try {
    await ensureAudio();
  } catch (err) {
    if (request === playRequest) {
      clearTimer();
      setStatus('Audio unavailable on this device');
    }
    throw err;
  }

  if (request !== playRequest) return;

  try {
    rampEnvelope(0, 0);
    startSource();
    // A fresh source always starts from silence, including after a rapid restart.
    rampEnvelope(1, FADE_TIME, 0);
  } catch (err) {
    disposeSource(sourceNode);
    sourceNode = null;
    sourceType = null;
    sourceLevel = null;
    clearTimer();
    recordPlaybackEvent('source-start-failed');
    setStatus('Could not start audio · press play to retry');
    throw err;
  }

  isPlaying = true;
  scheduleTimer();
  if (isPlaying) requestWakeLock();
}

/**
 * Stop playback.
 * @param {boolean} [fade=true] ramp the gain down over FADE_TIME first
 * @param {string} [endStatus='Paused'] status shown once the fade completes
 */
export function stop(fade = true, endStatus = 'Paused') {
  // stop() can arrive before the first resume promise resolves, while
  // isPlaying is still false. Invalidate that start before checking state.
  playRequest++;
  const canFade = fade && !recovery?.interrupted && audioCtx?.state === 'running';
  cancelRecovery();
  if (!isPlaying) {
    clearTimer();
    return;
  }

  cancelPendingTypeSwitch();
  cancelPendingFadeOut();

  if (canFade) {
    rampEnvelope(0, FADE_TIME);

    // Hand the node to `fadingSourceNode` so a play() during the fade can
    // dispose it explicitly instead of this timeout tearing down the new one.
    fadingSourceNode = sourceNode;
    sourceNode = null;
    fadeOutTimerId = setTimeout(() => {
      fadeOutTimerId = null;
      disposeSource(fadingSourceNode);
      fadingSourceNode = null;
      sourceLevel = null;
    }, FADE_TIME * 1000 + 50);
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

  if (isPlaying && !recovery?.retained) scheduleTypeSwitch();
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

function normaliseVolume(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULTS.volume;
}

/**
 * Set listening volume and persist the choice.
 * @param {number} v 0–1
 */
export function setVolume(v) {
  currentVolume = Number.isFinite(v) ? clamp(v, 0, 1) : DEFAULTS.volume;
  writeThrottled(STORAGE_KEYS.volume, currentVolume);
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
  return Math.round(clamp(parsed, 0, TIMER_MAX_HOURS) * 2) / 2;
}

// Browsers store timeout delays in a signed 32-bit integer.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Set the sleep timer. Takes effect immediately when playing.
 * @param {number|string} hours 0 = off
 */
export function setTimerHours(hours) {
  timerHours = normaliseTimerHours(hours);
  writeThrottled(STORAGE_KEYS.timer, timerHours);
  if (isPlaying) scheduleTimer();
  else {
    clearTimer();
    emit();
  }
}

/**
 * Wall-clock instant the current timer is due, or 0 when no timer is armed.
 *
 * The timer is the one promise this app makes that a user is asleep for, and
 * `setTimeout` is not a promise about when anything happens. A backgrounded tab
 * has its timers throttled to once a minute, and a suspended phone does not run
 * them at all — a one-hour timer on a locked handset can come back minutes or
 * hours late, still playing. Wall-clock time is what "stop in an hour" means, so
 * that is what the deadline is stored in, and `setTimeout` is demoted to a hint
 * that gets re-checked and re-armed whenever the page comes back.
 */
let timerEndsAt = 0;

function scheduleTimer() {
  clearTimer();
  if (timerHours > 0) {
    const now = Date.now();
    timerEndsAt = now + timerHours * 3600 * 1000;
    armTimer(timerEndsAt - now);
  }
  setStatus(playingStatus());
}

function armTimer(ms) {
  if (timerId) clearTimeout(timerId);
  timerId = setTimeout(() => {
    timerId = null;
    // Trust the deadline over the timer that woke us. A throttled timeout can
    // fire early as well as late, and re-arming for the remainder is both the
    // correction and the retry.
    if (Date.now() >= timerEndsAt) stop(true, 'Sleep timer ended');
    else armTimer(timerEndsAt - Date.now());
  }, clamp(ms, 0, MAX_TIMEOUT_MS));
}

/**
 * Re-check the deadline against the wall clock. Page return also re-arms
 * the timeout in case the browser delayed it while the device slept.
 */
function checkTimerDeadline(rearm = false) {
  if (!isPlaying || timerEndsAt === 0) return;
  const remaining = timerEndsAt - Date.now();
  if (remaining <= 0) stop(true, 'Sleep timer ended');
  else if (rearm) armTimer(remaining);
}

function clearTimer() {
  timerEndsAt = 0;
  if (timerId) {
    clearTimeout(timerId);
    timerId = null;
  }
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

  // Playback may have stopped while the request was in flight.
  if (!isPlaying) {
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
  recoverPlayback(true);
  if (isPlaying && !recovery?.interrupted && document.visibilityState === 'visible') requestWakeLock();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') handlePageReturn();
});
window.addEventListener('pageshow', handlePageReturn);
// Chromium lifecycle events are optional hints. Hiding or freezing the page
// never proactively suspends a context that can continue playing.
if ('onfreeze' in document) {
  document.addEventListener('freeze', () => checkTimerDeadline());
  document.addEventListener('resume', handlePageReturn);
}
