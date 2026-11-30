/**
 * Audio engine for Complex Noise.
 *
 * Graph: source → Still EQ (3× BiquadFilter) → Analyser → Gain → destination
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
import { generateNoiseBuffer } from './noise.js';

// --- Module-private audio nodes ---
let audioCtx = null;
let gainNode = null;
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
let resumingContext = null;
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
  if (audioCtx && audioCtx.state !== 'running') return 'Audio interrupted · pause and play to retry';
  if (switchFailed) return 'Colour change failed · try again';
  return timerEndsAt ? `Playing · timer ${timerHours}h` : `${label(currentType)} noise playing`;
}

function handleContextState() {
  recordPlaybackEvent('context-state');
  if (!isPlaying) return;
  if (audioCtx.state === 'running') {
    checkTimerDeadline();
    if (isPlaying) setStatus(playingStatus());
  } else setStatus('Audio interrupted · pause and play to retry');
}

async function resumeExistingSource() {
  const context = audioCtx;
  if (!isPlaying || !context || resumingContext === context
      || !['suspended', 'interrupted'].includes(context.state)) return;
  resumingContext = context;
  recordPlaybackEvent('resume-request');
  try {
    await context.resume();
    if (context === audioCtx) checkTimerDeadline();
  } catch (err) {
    if (context !== audioCtx) return;
    recordPlaybackEvent('resume-failed');
    if (isPlaying) setStatus('Audio interrupted · pause and play to retry');
  } finally {
    if (resumingContext === context) resumingContext = null;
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

function buildAudioGraph() {
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) throw new Error('Web Audio API is not available in this browser');
  // Sleep playback values glitch resistance and power use over instrument-
  // style response latency. This is a browser hint, not a dropout guarantee.
  const context = new Ctor({ latencyHint: 'playback' });
  let low, mid, high, meter, gain;
  try {
    low = context.createBiquadFilter();
    low.type = 'lowshelf';
    low.frequency.value = 220;
    low.gain.value = stillEqLow;

    mid = context.createBiquadFilter();
    mid.type = 'peaking';
    mid.frequency.value = 1000;
    mid.Q.value = 0.85;
    mid.gain.value = stillEqMid;

    high = context.createBiquadFilter();
    high.type = 'highshelf';
    high.frequency.value = 3500;
    high.gain.value = stillEqHigh;

    // Meter the filtered noise before applying the listening volume.
    meter = context.createAnalyser();
    meter.fftSize = 256;
    meter.smoothingTimeConstant = 0.82;
    meter.minDecibels = -90;
    meter.maxDecibels = -10;

    gain = context.createGain();
    gain.gain.value = 0;

    low.connect(mid);
    mid.connect(high);
    high.connect(meter);
    meter.connect(gain);
    gain.connect(context.destination);
    context.addEventListener('statechange', handleContextState);
  } catch (err) {
    disconnectNodes(low, mid, high, meter, gain);
    try { context.close().catch(() => {}); } catch (closeError) { /* retain the setup error */ }
    throw err;
  }

  stillEqLowNode = low;
  stillEqMidNode = mid;
  stillEqHighNode = high;
  analyser = meter;
  gainNode = gain;
  audioCtx = context;
  recordPlaybackEvent('context-created');
}

/**
 * Ensure AudioContext and the permanent node chain exist and are running.
 * Must be called from a user gesture the first time (browser autoplay policy).
 */
async function ensureAudio() {
  if (audioCtx?.state === 'closed') {
    audioCtx.removeEventListener('statechange', handleContextState);
    disconnectNodes(stillEqLowNode, stillEqMidNode, stillEqHighNode, analyser, gainNode);
    if (resumingContext === audioCtx) resumingContext = null;
    audioCtx = gainNode = analyser = stillEqLowNode = stillEqMidNode = stillEqHighNode = null;
  }
  if (!audioCtx) buildAudioGraph();
  const context = audioCtx;
  if (context.state === 'suspended' || context.state === 'interrupted') {
    await context.resume();
  }
  if (context.state === 'closed') throw new Error('Audio context closed before playback');
}

/** Tear down the current source node immediately. */
function disposeSource(node) {
  if (!node) return;
  try { node.stop(); } catch (err) { /* already stopped */ }
  try { node.disconnect(); } catch (err) { /* already disconnected */ }
}

function startSource() {
  const buffer = generateNoiseBuffer(audioCtx, currentType);
  let candidate = null;
  try {
    candidate = audioCtx.createBufferSource();
    candidate.buffer = buffer;
    candidate.loop = true;
    candidate.connect(stillEqLowNode);
    candidate.start();
  } catch (err) {
    disposeSource(candidate);
    throw err;
  }
  disposeSource(sourceNode);
  sourceNode = candidate;
  sourceType = currentType;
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

  // Repeated play preserves the loop and deadline while the context can resume.
  if (isPlaying) {
    checkTimerDeadline();
    if (!isPlaying || audioCtx.state !== 'closed') {
      await resumeExistingSource();
      return;
    }
    // Rebuilding the graph is still part of the same sleep session.
    const deadline = timerEndsAt;
    stop(false, 'Audio interrupted · press play to retry');
    timerEndsAt = deadline;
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

  if (request !== playRequest || finishExpiredStart()) return;

  try {
    startSource();
    if (finishExpiredStart()) return;
    const now = audioCtx.currentTime;
    gainNode.gain.cancelScheduledValues(now);
    gainNode.gain.setValueAtTime(gainNode.gain.value, now);
    gainNode.gain.linearRampToValueAtTime(currentVolume, now + FADE_TIME);
  } catch (err) {
    disposeSource(sourceNode);
    sourceNode = null;
    sourceType = null;
    clearTimer();
    recordPlaybackEvent('source-start-failed');
    setStatus('Could not start audio · press play to retry');
    throw err;
  }

  isPlaying = true;
  setStatus(playingStatus());

  requestWakeLock();
  scheduleTimer(timerEndsAt); // may replace the status with the timer confirmation
}

function finishExpiredStart() {
  if (!timerEndsAt || Date.now() < timerEndsAt) return false;
  disposeSource(sourceNode);
  sourceNode = null;
  sourceType = null;
  clearTimer();
  setStatus('Sleep timer ended');
  return true;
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
  if (!audioCtx || !isPlaying) {
    clearTimer();
    return;
  }

  cancelPendingTypeSwitch();
  cancelPendingFadeOut();
  const now = audioCtx.currentTime;

  if (fade) {
    gainNode.gain.cancelScheduledValues(now);
    gainNode.gain.setValueAtTime(gainNode.gain.value, now);
    gainNode.gain.linearRampToValueAtTime(0, now + FADE_TIME);

    // Hand the node to `fadingSourceNode` so a play() during the fade can
    // dispose it explicitly instead of this timeout tearing down the new one.
    fadingSourceNode = sourceNode;
    sourceNode = null;
    fadeOutTimerId = setTimeout(() => {
      fadeOutTimerId = null;
      disposeSource(fadingSourceNode);
      fadingSourceNode = null;
    }, FADE_TIME * 1000 + 50);
  } else {
    disposeSource(sourceNode);
    sourceNode = null;
    gainNode.gain.value = 0;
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

  if (!isPlaying) {
    emit();
    return;
  }

  const now = audioCtx.currentTime;
  gainNode.gain.cancelScheduledValues(now);
  gainNode.gain.setValueAtTime(gainNode.gain.value, now);
  gainNode.gain.linearRampToValueAtTime(0, now + TYPE_SWITCH_FADE_OUT);

  typeSwitchTimerId = setTimeout(() => {
    typeSwitchTimerId = null;
    // The user may have paused during the 160 ms dip.
    if (!isPlaying) return;
    checkTimerDeadline();
    if (!isPlaying) return;
    try {
      startSource();
    } catch (err) {
      recordPlaybackEvent('source-switch-failed');
      checkTimerDeadline();
      if (!isPlaying) return;
      currentType = sourceType;
      switchFailed = true;
      write(STORAGE_KEYS.type, currentType);
      const now = audioCtx.currentTime;
      gainNode.gain.cancelScheduledValues(now);
      gainNode.gain.setValueAtTime(gainNode.gain.value, now);
      gainNode.gain.linearRampToValueAtTime(currentVolume, now + TYPE_SWITCH_FADE_IN);
      setStatus(playingStatus());
      return;
    }
    checkTimerDeadline();
    if (!isPlaying) return;
    gainNode.gain.linearRampToValueAtTime(
      currentVolume,
      audioCtx.currentTime + TYPE_SWITCH_FADE_IN,
    );
    setStatus(playingStatus());
  }, TYPE_SWITCH_FADE_OUT * 1000 + 10);

  emit();
}

function normaliseVolume(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULTS.volume;
}

/**
 * Set master volume. Persists and ramps if playing.
 * @param {number} v 0–1
 */
export function setVolume(v) {
  currentVolume = Number.isFinite(v) ? clamp(v, 0, 1) : DEFAULTS.volume;
  writeThrottled(STORAGE_KEYS.volume, currentVolume);
  if (isPlaying && gainNode) {
    const now = audioCtx.currentTime;
    gainNode.gain.cancelScheduledValues(now);
    gainNode.gain.setValueAtTime(gainNode.gain.value, now);
    gainNode.gain.linearRampToValueAtTime(currentVolume, now + 0.05);
  }
  emit();
}

// ----------------------------------------------------------
// Still EQ
// ----------------------------------------------------------

function setEqBand(node, key, v) {
  const gain = clampEq(v);
  writeThrottled(key, gain);
  if (node) node.gain.value = gain;
  return gain;
}

/** @param {number} v gain in dB (−12…12) */
export function setStillEqLow(v) {
  stillEqLow = setEqBand(stillEqLowNode, STORAGE_KEYS.stillEqLow, v);
}

/** @param {number} v gain in dB (−12…12) */
export function setStillEqMid(v) {
  stillEqMid = setEqBand(stillEqMidNode, STORAGE_KEYS.stillEqMid, v);
}

/** @param {number} v gain in dB (−12…12) */
export function setStillEqHigh(v) {
  stillEqHigh = setEqBand(stillEqHighNode, STORAGE_KEYS.stillEqHigh, v);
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

function scheduleTimer(deadline = 0) {
  clearTimer();
  if (timerHours > 0) {
    const now = Date.now();
    timerEndsAt = deadline || now + timerHours * 3600 * 1000;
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
 * Re-check the deadline against the wall clock. Called when the page becomes
 * visible again, which is the moment a suspended device gets to notice that the
 * hour the user asked for elapsed while it was asleep.
 */
function checkTimerDeadline() {
  if (!isPlaying || timerEndsAt === 0) return;
  const remaining = timerEndsAt - Date.now();
  if (remaining <= 0) stop(true, 'Sleep timer ended');
  else armTimer(remaining);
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

// Re-acquire the wake lock when the tab becomes visible again while playing,
// and take the opportunity to check whether the sleep timer came due while the
// device was asleep.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  checkTimerDeadline();
  if (isPlaying && !wakeLock) requestWakeLock();
  // Resume the same native looping source, never generate another buffer or
  // reset the deadline. The expired-timer check deliberately runs first.
  resumeExistingSource();
});
