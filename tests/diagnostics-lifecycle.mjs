import assert from 'node:assert/strict';
import test from 'node:test';
import { STORAGE_KEYS } from '../js/constants.js';

const { diagnosticsEnabled, diagnosticsEntries, diagnosticsHeartbeats, diagnosticsReset } = STORAGE_KEYS;
const entriesAt = (f, key = diagnosticsEntries) => JSON.parse(f.stored.get(key)).entries;

async function fixture(t, saved = {}) {
  const stored = new Map(Object.entries(saved));
  const writes = [];
  let blocked = false;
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
    setItem(key, value) {
      if (blocked) throw new Error('blocked');
      writes.push({ key, at: wallTime });
      stored.set(key, value);
    },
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
    setTimeout: (fn, delay) => {
      timeouts.set(++timerId, { fn, due: wallTime + delay });
      return timerId;
    },
    clearTimeout: id => timeouts.delete(id),
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => Object.defineProperty(globalThis, key, original ?? { configurable: true, value: undefined }));
  }
  t.mock.method(Date, 'now', () => 1_800_000_000_000 + wallTime);
  function runSaves(until) {
    for (const [id, { fn, due }] of timeouts) {
      if (due > until) continue;
      timeouts.delete(id);
      fn();
    }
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
    intervals, timeouts, stateListeners, eventListeners, writes,
    blockStorage() { blocked = true; },
    storageEvent(key, value) {
      stored.set(key, value);
      page.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: value }));
    },
    play(value) {
      isPlaying = value;
      for (const fn of stateListeners) fn(audio.getState());
    },
    step(wallMs, audioSeconds) {
      wallTime += wallMs;
      context.currentTime += audioSeconds;
      runSaves(wallTime);
      for (const fn of intervals.values()) fn();
    },
    replaceContext: value => { context = value; },
    loopAt: value => { loopPosition = value; },
    transport(record) {
      for (const fn of eventListeners) fn(Object.freeze(record));
    },
    flush() { runSaves(Infinity); },
  };
}

test('opt-in persists and only enabled playback starts a heartbeat', async t => {
  const f = await fixture(t);
  const d = f.init();
  const snapshots = [];
  const unsubscribe = d.subscribe(state => snapshots.push(state));
  assert.deepEqual(d.getState(), {
    enabled: false, entryCount: 0, savedLocally: true, feedback: '', fallbackReport: '',
  });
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
  // A steady sample is discarded, but a changed underrun count is retained.
  f.step(5000, 5);
  context.playbackStats.underrunEvents++;
  f.step(5000, 5);
  f.replaceContext({ currentTime: 0, state: 'running',
    playbackStats: { underrunEvents: 0, underrunDuration: Infinity } });
  f.step(290000, 290);
  await d.copyReport();
  const [first, underrun, replacement] = f.reports[0].entries;
  assert.equal(f.reports[0].entries.length, 3);
  assert.equal(first.clockDeltaMs, 0);
  assert.equal(first.underrunEvents, 2);
  assert.equal(first.underrunDuration, 0.04);
  assert.equal(underrun.underrunEvents, 3);
  assert.equal('audioElapsedMs' in replacement, false);
  assert.equal(replacement.underrunEvents, 0);
  assert.equal('underrunDuration' in replacement, false);
});

test('records lifecycle and transport without collecting device details', async t => {
  const f = await fixture(t);
  const d = f.init();
  d.setEnabled(true);
  f.document.visibilityState = 'hidden';
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(entriesAt(f).at(-1).event, 'visibilitychange');
  const hide = new Event('pagehide');
  Object.defineProperty(hide, 'persisted', { value: true });
  f.page.dispatchEvent(hide);
  assert.equal(entriesAt(f).at(-1).persisted, true);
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
  const saved = entriesAt(f);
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
  const oversized = Array.from({ length: 1250 }, (_, at) => ({ event: 'source-start', at, label: 'private' }));
  const f = await fixture(t, { [diagnosticsEntries]: JSON.stringify(oversized) });
  const d = f.init();
  assert.equal(d.getState().entryCount, 1200);
  d.setEnabled(true);
  d.markCutout();
  const saved = entriesAt(f);
  assert.deepEqual(saved[0], { event: 'source-start', at: 51 });
  assert.equal(saved.at(-1).event, 'cutout');
  d.setEnabled(false);
  const reloaded = f.init();
  await reloaded.copyReport();
  assert.equal(f.reports[0].entries.length, 1200);
  assert.equal(f.reports[0].entries[0].at, 51);
  f.stored.set(diagnosticsEntries, '[bad JSON');
  assert.equal(f.init().getState().entryCount, 0);
});

test('a cutout and freeze survive 12 hours even if every heartbeat is anomalous', async t => {
  const f = await fixture(t, { [diagnosticsEnabled]: 'true' });
  const d = f.init();
  f.play(true);
  d.markCutout();
  f.document.dispatchEvent(new Event('freeze'));
  for (let i = 0; i < 12 * 60 * 12; i++) f.step(5000, 4.5);
  f.flush();
  assert.deepEqual(entriesAt(f).map(entry => entry.event), ['cutout', 'freeze']);
  assert.equal(entriesAt(f, diagnosticsHeartbeats).length, 512);
  f.play(false);
  const reloaded = f.init();
  await reloaded.copyReport();
  assert.deepEqual(f.reports[0].entries.slice(0, 2).map(entry => entry.event), ['cutout', 'freeze']);
  assert.equal(f.reports[0].entries.length, 514);
});

test('sparse healthy samples and anomalous heartbeats save at most once per minute', async t => {
  const f = await fixture(t, { [diagnosticsEnabled]: 'true' });
  const d = f.init();
  f.play(true);
  for (let i = 0; i < 60 * 12; i++) f.step(5000, 5);
  assert.equal(d.getState().entryCount, 12);
  assert.equal(f.writes.filter(write => write.key === diagnosticsHeartbeats).length, 12);
  for (let i = 0; i < 60 * 12; i++) f.step(5000, 4.5);
  const writes = f.writes.filter(write => write.key === diagnosticsHeartbeats);
  const anomalous = writes.filter(write => write.at > 60 * 60_000);
  assert(anomalous.length >= 55 && anomalous.length <= 60, 'batch a full hour of anomalous samples');
  assert(writes.every((write, i) => !i || write.at - writes[i - 1].at >= 60_000));
  assert.equal(f.writes.filter(write => write.key === diagnosticsEntries).length, 0);
  d.markCutout();
  assert.equal(entriesAt(f).at(-1).event, 'cutout');
  assert.equal(f.writes.filter(write => write.key === diagnosticsHeartbeats).length, writes.length);
});

test('a remote clear discards a pending save and stale log generations', async t => {
  const f = await fixture(t, { [diagnosticsEnabled]: 'true' });
  const d = f.init();
  d.markCutout();
  const stale = f.stored.get(diagnosticsEntries);
  f.transport({ event: 'source-start', at: Date.now() });
  f.play(true);
  f.step(5000, 5);
  assert.equal(d.getState().entryCount, 3);
  f.stored.set(diagnosticsReset, 'remote-clear');
  f.flush(); // A save can run before the storage event arrives.
  assert.equal(d.getState().entryCount, 0);
  f.storageEvent(diagnosticsReset, 'remote-clear');
  f.stored.set(diagnosticsEntries, stale);
  assert.equal(await d.copyReport(), false);
  const reloaded = f.init();
  assert.equal(reloaded.getState().entryCount, 0);
  f.storageEvent(diagnosticsEnabled, 'false');
  assert.equal(d.getState().enabled, false);
  assert.equal(reloaded.getState().enabled, false);
  assert.equal(f.intervals.size, 0);
  assert.equal(f.eventListeners.size, 0);
});

test('storage events clear both rings, feedback and manual report immediately', async t => {
  const f = await fixture(t, { [diagnosticsEnabled]: 'true' });
  const d = f.init();
  d.markCutout();
  f.play(true);
  f.step(5000, 5);
  delete f.navigator.clipboard;
  await d.copyReport();
  assert(d.getState().fallbackReport);
  f.storageEvent(diagnosticsReset, 'second-tab-clear');
  assert.equal(d.getState().entryCount, 0);
  assert.equal(d.getState().feedback, '');
  assert.equal(d.getState().fallbackReport, '');
  assert.equal(f.timeouts.size, 0);
});

test('marks loop phase and context, announces each action and falls back to text', async t => {
  const f = await fixture(t);
  const d = f.init();
  assert.equal(await d.copyReport(), false);
  d.setEnabled(true);
  f.loopAt(0);
  d.markCutout();
  const firstMark = d.getState().feedback;
  assert.match(firstMark, /^Marked \d{2}:\d{2}:\d{2}$/);
  assert.equal(entriesAt(f).length, 1, 'a cutout is saved without waiting for a timer');
  assert.equal(entriesAt(f)[0].contextState, 'running');
  assert.equal(entriesAt(f)[0].contextTime, 0);
  f.loopAt(null);
  d.markCutout();
  assert.notEqual(d.getState().feedback, firstMark);
  assert.equal(await d.copyReport(), true);
  assert.equal(d.getState().feedback, 'Report copied');
  assert.equal(await d.copyReport(), true);
  assert.equal(d.getState().feedback, 'Report copied again');
  assert.equal(f.reports[0].version, 1);
  assert.deepEqual(f.reports[0].entries.map(entry => entry.loopPosition), [0, null]);
  f.transport({ event: 'source-start', at: Date.now() });
  assert.equal(d.getState().feedback, '');
  f.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  assert.equal(await d.copyReport(), false);
  assert.equal(JSON.parse(d.getState().fallbackReport).entries.length, 3);
  d.clear();
  assert.deepEqual(d.getState(), {
    enabled: true, entryCount: 0, savedLocally: true, feedback: '', fallbackReport: '',
  });
  f.flush();
  assert.deepEqual(entriesAt(f), []);
  assert.deepEqual(entriesAt(f, diagnosticsHeartbeats), []);
});

test('a rejected diagnostic write reports memory-only retention', async t => {
  const f = await fixture(t);
  const d = f.init();
  d.setEnabled(true);
  f.blockStorage();
  d.markCutout();
  assert.equal(d.getState().savedLocally, false);
  assert.equal(d.getState().entryCount, 1);
  await d.copyReport();
  assert.equal(f.reports[0].entries[0].event, 'cutout');
});
