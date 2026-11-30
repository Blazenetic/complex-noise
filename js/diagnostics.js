import { NOISE_TYPES, STORAGE_KEYS } from './constants.js';
import { read, readBool, write } from './storage.js';

const ENTRY_LIMIT = 500;
const MAX_STORED_LENGTH = 256_000;
const HEARTBEAT_MS = 5000;
const SAVE_DELAY_MS = 1000;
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

function restoreEntries() {
  const raw = read(STORAGE_KEYS.diagnosticsEntries);
  if (raw === null) return [];
  let entries = [];
  if (raw.length <= MAX_STORED_LENGTH) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) entries = parsed.slice(-ENTRY_LIMIT).map(cleanEntry).filter(Boolean);
    } catch {
      // A corrupt log must not stop app boot.
    }
  }
  const cleaned = JSON.stringify(entries);
  if (raw !== cleaned) write(STORAGE_KEYS.diagnosticsEntries, cleaned);
  return entries;
}

/** Initialize the page's opt-in diagnostics state. Call once at app boot. */
export function initDiagnostics(audio) {
  let enabled = readBool(STORAGE_KEYS.diagnosticsEnabled, false);
  const entries = restoreEntries();
  const listeners = new Set();
  let copyStatus = 'idle';
  let copyRequest = 0;
  let heartbeatId = null;
  let baseline = null;
  let saveId = null;
  let capture = null;
  let unsubscribeAudio = null;
  let unsubscribeEvents = null;

  function getState() {
    return { enabled, entryCount: entries.length, copyStatus };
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

  function flushEntries() {
    if (saveId === null) return;
    clearTimeout(saveId);
    saveId = null;
    write(STORAGE_KEYS.diagnosticsEntries, JSON.stringify(entries));
  }

  function append(record, flush = false) {
    if (!enabled) return;
    const entry = cleanEntry(record);
    if (!entry) return;
    if (entries.length === ENTRY_LIMIT) entries.shift();
    entries.push(entry);
    saveId ??= setTimeout(flushEntries, SAVE_DELAY_MS);
    if (flush) flushEntries();
    emit();
  }

  function handleLifecycle(event) {
    const { type, persisted } = event;
    const visibilityState = document.visibilityState;
    // The storage module's lifecycle flush may have already run.
    const flush = type === 'pagehide' || type === 'freeze' ||
      (type === 'visibilitychange' && visibilityState === 'hidden');
    append({ event: type, at: Date.now(), visibilityState, persisted }, flush);
  }

  function handlePlaybackEvent(record) {
    if (!AUDIO_EVENTS.has(record?.event)) return;
    append({ event: record.event, at: record.at, contextTime: record.contextTime,
      contextState: record.contextState });
  }

  function sampleClock() {
    const context = audio.getAudioContext();
    const contextTime = context?.currentTime;
    if (!Number.isFinite(contextTime)) return null;
    return { context, contextTime, wallTime: performance.now() };
  }

  function heartbeat() {
    const sample = sampleClock();
    const previous = baseline;
    baseline = sample;
    if (!sample) return;
    const { context, contextTime, wallTime } = sample;
    const entry = { event: 'heartbeat', at: Date.now(), contextTime,
      contextState: context.state, selectedType: audio.getState().type };
    if (previous?.context === context) {
      entry.wallElapsedMs = wallTime - previous.wallTime;
      entry.audioElapsedMs = (contextTime - previous.contextTime) * 1000;
      entry.clockDeltaMs = entry.wallElapsedMs - entry.audioElapsedMs;
    }
    try {
      const stats = context.playbackStats;
      entry.underrunEvents = stats?.underrunEvents;
      entry.underrunDuration = stats?.underrunDuration;
    } catch {
      // Optional native counters can be unavailable. Keep the clock sample.
    }
    append(entry);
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

  function setEnabled(value) {
    const next = value === true;
    if (enabled === next) return;
    enabled = next;
    write(STORAGE_KEYS.diagnosticsEnabled, enabled);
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
      flushEntries();
    }
    emit();
  }

  function markCutout() {
    if (!enabled) return;
    append({ event: 'cutout', at: Date.now(), selectedType: audio.getState().type,
      loopPosition: audio.getNoiseLoopPosition?.() });
  }

  async function copyReport() {
    if (!entries.length) return false;
    const request = ++copyRequest;
    let copied = false;
    try {
      const report = JSON.stringify({ version: 1, entries }, null, 2);
      await navigator.clipboard.writeText(report);
      copied = true;
    } catch {
      // Permission, insecure context or an unsupported clipboard API.
    }
    if (request === copyRequest) {
      copyStatus = copied ? 'copied' : 'failed';
      emit();
    }
    return copied;
  }

  function clear() {
    if (saveId !== null) clearTimeout(saveId);
    saveId = null;
    entries.length = 0;
    copyRequest++;
    copyStatus = 'idle';
    write(STORAGE_KEYS.diagnosticsEntries, '[]');
    emit();
  }

  if (enabled) startCapture();
  return { getState, subscribe, setEnabled, markCutout, copyReport, clear };
}
