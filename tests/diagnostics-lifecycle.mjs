import assert from 'node:assert/strict';
import test from 'node:test';
import { STORAGE_KEYS } from '../js/constants.js';

const { diagnosticsEnabled, diagnosticsEntries } = STORAGE_KEYS;

async function fixture(t, saved = {}) {
  const stored = new Map(Object.entries(saved));
  const page = new globalThis.EventTarget();
  const document = new globalThis.EventTarget();
  document.visibilityState = 'visible';
  const mediaDevices = new globalThis.EventTarget();
  const reports = [];
  const navigator = {
    mediaDevices,
    clipboard: { writeText: async text => reports.push(JSON.parse(text)) },
  };
  const intervals = new Map();
  const timeouts = new Map();
  let timerId = 0;
  let wallTime = 0;
  let isPlaying = false;
  let context = { currentTime: 0, state: 'running' };
  let loopPosition = null;
  const stateListeners = new Set();
  const eventListeners = new Set();
  page.localStorage = {
    getItem: key => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
    removeItem: key => stored.delete(key),
  };
  const globals = {
    window: page, document, navigator, performance: { now: () => wallTime },
    setInterval: (fn, delay) => {
      assert.equal(delay, 5000);
      intervals.set(++timerId, fn);
      return timerId;
    },
    clearInterval: id => intervals.delete(id),
    setTimeout: fn => {
      timeouts.set(++timerId, fn);
      return timerId;
    },
    clearTimeout: id => timeouts.delete(id),
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => Object.defineProperty(globalThis, key, original ?? { configurable: true, value: undefined }));
  }
  const audio = {
    getState: () => ({ isPlaying, type: 'brown' }),
    getAudioContext: () => context,
    getNoiseLoopPosition: () => loopPosition,
    subscribe(fn) {
      stateListeners.add(fn);
      fn(audio.getState());
      return () => stateListeners.delete(fn);
    },
    subscribePlaybackEvents(fn) {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
  };
  const { initDiagnostics } = await import('../js/diagnostics.js');
  return {
    init: () => initDiagnostics(audio), stored, document, page, mediaDevices, navigator, reports,
    intervals, timeouts, stateListeners, eventListeners,
    play(value) {
      isPlaying = value;
      for (const fn of stateListeners) fn(audio.getState());
    },
    step(wallMs, audioSeconds) {
      wallTime += wallMs;
      context.currentTime += audioSeconds;
      for (const fn of intervals.values()) fn();
    },
    replaceContext: value => { context = value; },
    loopAt: value => { loopPosition = value; },
    transport(record) {
      for (const fn of eventListeners) fn(Object.freeze(record));
    },
    flush() {
      for (const [id, fn] of timeouts) {
        timeouts.delete(id);
        fn();
      }
    },
  };
}

test('opt-in persists and only enabled playback starts a heartbeat', async t => {
  const f = await fixture(t);
  const d = f.init();
  const snapshots = [];
  const unsubscribe = d.subscribe(state => snapshots.push(state));
  assert.deepEqual(d.getState(), { enabled: false, entryCount: 0, copyStatus: 'idle' });
  f.play(true);
  d.markCutout();
  f.step(5000, 5);
  assert.equal(f.intervals.size, 0);
  assert.equal(f.eventListeners.size, 0);
  assert.equal(f.stored.has(diagnosticsEntries), false);
  d.setEnabled(true);
  assert.equal(f.stored.get(diagnosticsEnabled), 'true');
  assert.equal(f.intervals.size, 1);
  f.play(true);
  assert.equal(f.intervals.size, 1);
  f.step(6000, 5);
  f.play(false);
  f.step(5000, 0);
  assert.equal(f.intervals.size, 0);
  assert.equal(d.getState().entryCount, 1);
  await d.copyReport();
  const [entry] = f.reports[0].entries;
  assert.equal(entry.wallElapsedMs, 6000);
  assert.equal(entry.audioElapsedMs, 5000);
  assert.equal(entry.clockDeltaMs, 1000);
  assert.equal('underrunEvents' in entry, false);
  assert.equal('underrunDuration' in entry, false);
  unsubscribe();
  f.play(true);
  d.setEnabled(false);
  assert.equal(f.stored.get(diagnosticsEnabled), 'false');
  assert.equal(f.intervals.size, 0);
  assert.equal(f.timeouts.size, 0);
  assert.equal(f.stateListeners.size, 0);
  assert.equal(f.eventListeners.size, 0);
  assert.equal(snapshots.length, 4);
  assert.equal(f.init().getState().enabled, false);
});

test('native underrun stats are optional and clocks reset on context replacement', async t => {
  const f = await fixture(t, { [diagnosticsEnabled]: 'true' });
  const d = f.init();
  assert.equal(d.getState().enabled, true);
  const context = { currentTime: 10, state: 'running',
    playbackStats: { underrunEvents: 2, underrunDuration: 0.04 } };
  f.replaceContext(context);
  f.play(true);
  f.step(5000, 5);
  f.replaceContext({ currentTime: 0, state: 'running',
    playbackStats: { underrunEvents: 0, underrunDuration: Infinity } });
  f.step(5000, 5);
  await d.copyReport();
  const [first, second] = f.reports[0].entries;
  assert.equal(first.clockDeltaMs, 0);
  assert.equal(first.underrunEvents, 2);
  assert.equal(first.underrunDuration, 0.04);
  assert.equal('audioElapsedMs' in second, false);
  assert.equal(second.underrunEvents, 0);
  assert.equal('underrunDuration' in second, false);
});

test('records lifecycle and transport without collecting device details', async t => {
  const f = await fixture(t);
  const d = f.init();
  d.setEnabled(true);
  f.document.visibilityState = 'hidden';
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(JSON.parse(f.stored.get(diagnosticsEntries)).at(-1).event, 'visibilitychange');
  const hide = new Event('pagehide');
  Object.defineProperty(hide, 'persisted', { value: true });
  f.page.dispatchEvent(hide);
  assert.equal(JSON.parse(f.stored.get(diagnosticsEntries)).at(-1).persisted, true);
  for (const event of ['freeze', 'resume']) f.document.dispatchEvent(new Event(event));
  f.page.dispatchEvent(new Event('pageshow'));
  f.mediaDevices.dispatchEvent(new Event('devicechange'));
  f.transport({ event: 'context-state', at: 123, contextState: 'interrupted', contextTime: 1,
    deviceId: 'private', label: 'private' });
  f.transport({ event: 'recovery-active', at: 124, contextState: 'interrupted', contextTime: 1 });
  f.transport({ event: 'recovery-passive', at: 125, contextState: 'interrupted', contextTime: 1 });
  f.transport({ event: 'recovery-confirmed', at: 126, contextState: 'running', contextTime: 2 });
  assert.equal(f.timeouts.size, 1);
  f.flush();
  const saved = JSON.parse(f.stored.get(diagnosticsEntries));
  assert.deepEqual(saved.map(entry => entry.event), [
    'visibilitychange', 'pagehide', 'freeze', 'resume', 'pageshow', 'devicechange',
    'context-state', 'recovery-active', 'recovery-passive', 'recovery-confirmed',
  ]);
  assert.deepEqual(saved.at(-4), { event: 'context-state', at: 123,
    contextTime: 1, contextState: 'interrupted' });
  d.setEnabled(false);
  f.page.dispatchEvent(new Event('pageshow'));
  f.mediaDevices.dispatchEvent(new Event('devicechange'));
  assert.equal(d.getState().entryCount, 10);
});

test('bounds and sanitizes retained entries on restore and append', async t => {
  const oversized = Array.from({ length: 550 }, (_, at) => ({ event: 'source-start', at, label: 'private' }));
  const f = await fixture(t, { [diagnosticsEntries]: JSON.stringify(oversized) });
  const d = f.init();
  assert.equal(d.getState().entryCount, 500);
  const saved = JSON.parse(f.stored.get(diagnosticsEntries));
  assert.deepEqual(saved[0], { event: 'source-start', at: 50 });
  d.setEnabled(true);
  d.markCutout();
  f.flush();
  d.setEnabled(false);
  const reloaded = f.init();
  await reloaded.copyReport();
  assert.equal(f.reports[0].entries.length, 500);
  assert.equal(f.reports[0].entries[0].at, 51);
  assert.equal(f.reports[0].entries.at(-1).event, 'cutout');
  f.stored.set(diagnosticsEntries, '[bad JSON');
  assert.equal(f.init().getState().entryCount, 0);
  assert.equal(f.stored.get(diagnosticsEntries), '[]');
});

test('marks loop phase, handles clipboard failure and clears a pending batch', async t => {
  const f = await fixture(t);
  const d = f.init();
  assert.equal(await d.copyReport(), false);
  d.setEnabled(true);
  f.loopAt(0);
  d.markCutout();
  f.loopAt(null);
  d.markCutout();
  assert.equal(await d.copyReport(), true);
  assert.equal(d.getState().copyStatus, 'copied');
  assert.equal(f.reports[0].version, 1);
  assert.deepEqual(f.reports[0].entries.map(entry => entry.loopPosition), [0, null]);
  f.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  assert.equal(await d.copyReport(), false);
  assert.equal(d.getState().copyStatus, 'failed');
  d.clear();
  assert.deepEqual(d.getState(), { enabled: true, entryCount: 0, copyStatus: 'idle' });
  f.flush();
  assert.equal(f.stored.get(diagnosticsEntries), '[]');
});
