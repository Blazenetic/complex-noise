import { NOISE_TYPES, STORAGE_KEYS } from './constants.js';
import { hasLocalStorage, read, readBool, write } from './storage.js';

const IMPORTANT_LIMIT = 1200;
const HEARTBEAT_LIMIT = 512;
const MAX_STORED_LENGTH = 384_000;
const HEARTBEAT_MS = 5000;
const CLOCK_GAP_MS = 250;
const SPARSE_SAMPLE_MS = 5 * 60_000;
const HEARTBEAT_SAVE_MS = 60_000;
const IMPORTANT_SAVE_MS = 1000;
const AUDIO_EVENTS = new Set([
  'context-state', 'recovery-active', 'recovery-passive', 'recovery-confirmed',
  'context-created', 'resume-request',
  'resume-timeout', 'resume-failed', 'context-rebuilt', 'source-start',
  'source-start-failed', 'stop', 'source-switch-failed',
]);
const EVENTS = new Set([
  ...AUDIO_EVENTS, 'visibilitychange', 'pagehide', 'pageshow', 'freeze', 'resume',
  'devicechange', 'heartbeat', 'cutout',
]);
const CONTEXT_STATES = ['running', 'suspended', 'interrupted', 'closed', 'uninitialised'];
const NUMBER_FIELDS = [
  'contextTime', 'wallElapsedMs', 'audioElapsedMs', 'clockDeltaMs',
  'underrunEvents', 'underrunDuration', 'loopPosition',
];

// Apply the same explicit field allowlist to incoming transport records and
// restored storage. Never serialize event objects or audio device information.
function cleanEntry(record) {
  if (!EVENTS.has(record?.event) || !Number.isFinite(record.at)) return null;
  const entry = { event: record.event, at: record.at };
  for (const key of NUMBER_FIELDS) {
    if (Number.isFinite(record[key])) entry[key] = record[key];
  }
  if (record.event === 'cutout' && entry.loopPosition === undefined) entry.loopPosition = null;
  if (CONTEXT_STATES.includes(record.contextState)) entry.contextState = record.contextState;
  if (NOISE_TYPES.includes(record.selectedType)) entry.selectedType = record.selectedType;
  if (['hidden', 'visible'].includes(record.visibilityState)) entry.visibilityState = record.visibilityState;
  if (typeof record.persisted === 'boolean') entry.persisted = record.persisted;
  return entry;
}

function restoreEntries(key, generation, limit, heartbeatOnly) {
  const raw = read(key);
  if (raw === null || raw.length > MAX_STORED_LENGTH) return [];
  try {
    const saved = JSON.parse(raw);
    const entries = Array.isArray(saved) && !generation
      ? saved
      : saved?.generation === generation ? saved.entries : null;
    if (!Array.isArray(entries)) return [];
    return entries.map(cleanEntry)
      .filter(entry => entry && (entry.event === 'heartbeat') === heartbeatOnly)
      .slice(-limit);
  } catch {
    // A corrupt log must not stop app boot.
    return [];
  }
}

/** Initialize the page's opt-in diagnostics state. Call once at app boot. */
export function initDiagnostics(audio) {
  const { diagnosticsEnabled, diagnosticsReset, diagnosticsEntries, diagnosticsHeartbeats } = STORAGE_KEYS;
  let enabled = readBool(diagnosticsEnabled, false);
  let generation = read(diagnosticsReset) ?? '';
  const important = {
    key: diagnosticsEntries, entries: restoreEntries(diagnosticsEntries, generation, IMPORTANT_LIMIT, false),
    limit: IMPORTANT_LIMIT, delay: IMPORTANT_SAVE_MS, saveId: null, persisted: hasLocalStorage(),
  };
  const heartbeats = {
    key: diagnosticsHeartbeats, entries: restoreEntries(diagnosticsHeartbeats, generation, HEARTBEAT_LIMIT, true),
    limit: HEARTBEAT_LIMIT, delay: HEARTBEAT_SAVE_MS, saveId: null, persisted: hasLocalStorage(),
  };
  const rings = [important, heartbeats];
  const listeners = new Set();
  let feedback = '';
  let copyAgain = false;
  let fallbackReport = '';
  let copyRequest = 0;
  let heartbeatId = null;
  let baseline = null;
  let lastSparseSample = -Infinity;
  let capture = null;
  let unsubscribeAudio = null;
  let unsubscribeEvents = null;

  function getState() {
    return {
      enabled, entryCount: important.entries.length + heartbeats.entries.length,
      savedLocally: rings.every(ring => ring.persisted), feedback, fallbackReport,
    };
  }

  function emit() {
    for (const fn of listeners) {
      // Diagnostics observers must not interrupt either transport or teardown.
      try {
        fn(getState());
      } catch (err) {
        console.error('Diagnostics subscriber failed', err);
      }
    }
  }

  function subscribe(fn) {
    fn(getState());
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function cancelSave(ring) {
    if (ring.saveId === null) return;
    clearTimeout(ring.saveId);
    ring.saveId = null;
  }

  function reset(nextGeneration) {
    generation = nextGeneration;
    for (const ring of rings) {
      cancelSave(ring);
      ring.entries.length = 0;
    }
    copyRequest++;
    feedback = '';
    fallbackReport = '';
  }

  function refreshGeneration() {
    const current = read(diagnosticsReset) ?? '';
    if (current === generation) return false;
    reset(current);
    return true;
  }

  function persist(ring) {
    cancelSave(ring);
    const previous = ring.persisted;
    ring.persisted = write(ring.key, JSON.stringify({ generation, entries: ring.entries }));
    return previous !== ring.persisted;
  }

  function flush(ring) {
    if (ring.saveId === null) return;
    // A suspended tab can have a save queued ahead of its storage event. A
    // separate reset token also makes a racing stale snapshot unreadable.
    if (refreshGeneration() || persist(ring)) emit();
  }

  function append(ring, record) {
    if (!enabled) return false;
    const entry = cleanEntry(record);
    if (!entry) return false;
    refreshGeneration();
    if (ring.entries.length === ring.limit) ring.entries.shift();
    ring.entries.push(entry);
    ring.saveId ??= setTimeout(() => flush(ring), ring.delay);
    if (feedback.startsWith('Report copied')) feedback = '';
    return true;
  }

  function handleLifecycle(event) {
    const { type, persisted } = event;
    const visibilityState = document.visibilityState;
    if (!append(important, { event: type, at: Date.now(), visibilityState, persisted })) return;
    if (type === 'pagehide' || type === 'freeze' ||
        (type === 'visibilitychange' && visibilityState === 'hidden')) {
      for (const ring of rings) flush(ring);
    }
    emit();
  }

  function handlePlaybackEvent(record) {
    if (!AUDIO_EVENTS.has(record?.event)) return;
    if (append(important, record)) emit();
  }

  function sampleClock() {
    const context = audio.getAudioContext();
    const contextTime = context?.currentTime;
    if (!Number.isFinite(contextTime)) return null;
    const sample = { context, contextTime, wallTime: performance.now() };
    try {
      const stats = context.playbackStats;
      if (Number.isFinite(stats?.underrunEvents)) sample.underrunEvents = stats.underrunEvents;
      if (Number.isFinite(stats?.underrunDuration)) sample.underrunDuration = stats.underrunDuration;
    } catch {
      // Optional native counters can be unavailable. Keep the clock sample.
    }
    return sample;
  }

  function heartbeat() {
    const sample = sampleClock();
    const previous = baseline;
    baseline = sample;
    if (!sample) return;
    const { context, contextTime, wallTime, underrunEvents, underrunDuration } = sample;
    const entry = { event: 'heartbeat', at: Date.now(), contextTime,
      contextState: context.state, selectedType: audio.getState().type, underrunEvents, underrunDuration };
    let anomalous = false;
    if (previous?.context === context) {
      entry.wallElapsedMs = wallTime - previous.wallTime;
      entry.audioElapsedMs = (contextTime - previous.contextTime) * 1000;
      entry.clockDeltaMs = entry.wallElapsedMs - entry.audioElapsedMs;
      anomalous = Math.abs(entry.clockDeltaMs) >= CLOCK_GAP_MS ||
        (underrunEvents !== undefined && underrunEvents !== previous.underrunEvents) ||
        (underrunDuration !== undefined && underrunDuration !== previous.underrunDuration);
    }
    const sparse = wallTime - lastSparseSample >= SPARSE_SAMPLE_MS;
    if (sparse) lastSparseSample = wallTime;
    if ((anomalous || sparse) && append(heartbeats, entry)) emit();
  }

  function syncHeartbeat({ isPlaying }) {
    if (!enabled || !isPlaying) {
      if (heartbeatId !== null) clearInterval(heartbeatId);
      heartbeatId = null;
      baseline = null;
    } else if (heartbeatId === null) {
      baseline = sampleClock();
      heartbeatId = setInterval(heartbeat, HEARTBEAT_MS);
    }
  }

  function startCapture() {
    capture = new AbortController();
    const options = { signal: capture.signal };
    for (const event of ['visibilitychange', 'freeze', 'resume']) {
      document.addEventListener(event, handleLifecycle, options);
    }
    for (const event of ['pagehide', 'pageshow']) {
      window.addEventListener(event, handleLifecycle, options);
    }
    navigator.mediaDevices?.addEventListener?.('devicechange', handleLifecycle, options);
    unsubscribeEvents = audio.subscribePlaybackEvents?.(handlePlaybackEvent);
    unsubscribeAudio = audio.subscribe(syncHeartbeat);
  }

  function changeEnabled(next) {
    if (enabled === next) return;
    enabled = next;
    if (enabled) {
      startCapture();
    } else {
      syncHeartbeat({ isPlaying: false });
      capture.abort();
      capture = null;
      unsubscribeAudio();
      unsubscribeEvents?.();
      unsubscribeAudio = null;
      unsubscribeEvents = null;
      for (const ring of rings) flush(ring);
    }
    emit();
  }

  function setEnabled(value) {
    const next = value === true;
    if (enabled === next) return;
    write(diagnosticsEnabled, next);
    changeEnabled(next);
  }

  window.addEventListener('storage', event => {
    if (event.key === null) reset(read(diagnosticsReset) ?? '');
    else if (event.key === diagnosticsReset && refreshGeneration()) emit();
    if (event.key === null || event.key === diagnosticsEnabled) {
      changeEnabled(readBool(diagnosticsEnabled, false));
      if (event.key === null) emit();
    }
  });

  function markCutout() {
    const at = Date.now();
    const context = audio.getAudioContext();
    if (!append(important, { event: 'cutout', at, selectedType: audio.getState().type,
      contextTime: context?.currentTime, contextState: context?.state,
      loopPosition: audio.getNoiseLoopPosition?.() })) return;
    copyRequest++;
    const time = new Date(at).toLocaleTimeString('en-GB', { hour12: false });
    feedback = feedback === `Marked ${time}` ? `Marked again at ${time}` : `Marked ${time}`;
    flush(important);
    emit();
  }

  async function copyReport() {
    if (refreshGeneration()) emit();
    const entries = [...important.entries, ...heartbeats.entries].sort((a, b) => a.at - b.at);
    if (!entries.length) return false;
    const request = ++copyRequest;
    const report = JSON.stringify({ version: 1, entries }, null, 2);
    let copied = false;
    try {
      await navigator.clipboard.writeText(report);
      copied = true;
    } catch {
      // Permission, insecure context or an unsupported clipboard API.
    }
    if (request === copyRequest) {
      if (copied) {
        feedback = copyAgain ? 'Report copied again' : 'Report copied';
        copyAgain = !copyAgain;
        fallbackReport = '';
      } else {
        const instruction = 'Select and copy the report below';
        feedback = feedback === instruction ? 'Select the report below to try copying again' : instruction;
        fallbackReport = report;
      }
      emit();
    }
    return copied;
  }

  function clear() {
    // The token is authoritative even if an older tab writes its former log.
    reset(globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-'));
    write(diagnosticsReset, generation);
    for (const ring of rings) persist(ring);
    emit();
  }

  if (enabled) startCapture();
  return { getState, subscribe, setEnabled, markCutout, copyReport, clear };
}
