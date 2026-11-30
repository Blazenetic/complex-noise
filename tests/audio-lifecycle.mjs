/** Deterministic transport races with a fake context, not browser/audio proof. */
/* global EventTarget */
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { FADE_TIME, TYPE_SWITCH_FADE_IN } from '../js/constants.js';

let instance;
let deferResume = false;
let nextContextFault = null;
let nativeHold = false;
class FakeContext extends EventTarget {
  constructor(options) {
    super();
    instance = this;
    this.options = options;
    this.state = 'suspended';
    this.clockStarted = performance.now();
    this.sampleRate = 48000;
    this.baseLatency = 0.02;
    this.outputLatency = 0.03;
    this.buffers = 0;
    this.sources = [];
    this.resumeCalls = 0;
    this.fail = nextContextFault;
    nextContextFault = null;
    this.destination = {};
    this.nodes = [];
    this.closeCalls = 0;
    this.gainNodes = [];
  }
  get currentTime() { return this.fixedTime ?? (performance.now() - this.clockStarted) / 1000; }
  changeState(state) { this.state = state; this.dispatchEvent(new Event('statechange')); }
  resume() {
    this.resumeCalls++;
    if (this.fail === 'resume') {
      this.fail = null;
      return Promise.reject(new Error('resume'));
    }
    return new Promise(resolve => {
      this.finishResume = (notify = true) => {
        if (notify) this.changeState('running');
        else this.state = 'running';
        resolve();
      };
      if (!deferResume) this.finishResume();
    });
  }
  close() {
    this.closeCalls++;
    this.changeState('closed');
    return Promise.resolve();
  }
  failOnce(fault) {
    if (this.fail !== fault) return;
    this.fail = null;
    throw new Error(fault);
  }
  createGraphNode(method) {
    this.failOnce(method);
    const context = this;
    const node = {
      output: null,
      disconnected: false,
      connect(destination) {
        this.output = destination;
        if (destination === context.destination) context.failOnce('connect(destination)');
      },
      disconnect() { this.output = null; this.disconnected = true; },
    };
    this.nodes.push(node);
    return node;
  }
  createParam() {
    const context = this;
    const param = {
      value: 0,
      events: [],
      cancelScheduledValues(time) { this.events.push(['cancel', time]); },
      setValueAtTime(value, time) { this.events.push(['anchor', value, time]); },
      setTargetAtTime(value, time, tau) { this.events.push(['target', value, time, tau]); },
      linearRampToValueAtTime(value, time) {
        context.failOnce('initial ramp');
        this.events.push(['ramp', value, time]);
      },
    };
    if (nativeHold) param.cancelAndHoldAtTime = time => param.events.push(['hold', time]);
    return param;
  }
  createBiquadFilter() {
    return Object.assign(this.createGraphNode('createBiquadFilter'), {
      frequency: {}, gain: this.createParam(), Q: {},
      getFrequencyResponse(frequencies, magnitude, phase) {
        magnitude.fill(10 ** (this.gain.value / 20));
        phase.fill(0);
      },
    });
  }
  createAnalyser() { return this.createGraphNode('createAnalyser'); }
  createWaveShaper() { return this.createGraphNode('createWaveShaper'); }
  createGain() {
    const node = Object.assign(this.createGraphNode('createGain'), { gain: this.createParam() });
    this.gainNodes.push(node);
    return node;
  }
  createBuffer(channels, length) {
    this.onBuffer?.();
    if (this.fail === 'buffer') throw new Error('buffer');
    this.buffers++;
    const data = new Float32Array(length);
    return { sampleRate: this.sampleRate, getChannelData: () => data };
  }
  createBufferSource() {
    if (this.fail === 'create') throw new Error('create');
    const context = this;
    const source = { stopped: false, disconnected: false,
      connect(destination) {
        if (context.fail === 'connect') throw new Error('connect');
        this.output = destination;
      },
      disconnect() { this.disconnected = true; },
      start() { if (context.fail === 'start') throw new Error('start'); },
      stop() { this.stopped = true; } };
    this.sources.push(source);
    return source;
  }
}

async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

let serial = 0;
async function freshAudio() {
  globalThis.window = Object.assign(new EventTarget(), { AudioContext: FakeContext });
  globalThis.document = new EventTarget();
  document.visibilityState = 'visible';
  deferResume = false;
  nextContextFault = null;
  nativeHold = false;
  const audio = await import(`../js/audio.js?test=${serial++}`);
  audio.setTimerHours(0);
  audio.setType('brown');
  return audio;
}

test('explicit Play sets the audio session type before resuming', async () => {
  const session = { type: 'auto' };
  Object.defineProperty(navigator, 'audioSession', { configurable: true, value: session });
  const audio = await freshAudio();
  let typeAtResume;
  window.AudioContext = class extends FakeContext {
    resume() {
      typeAtResume = session.type;
      return super.resume();
    }
  };
  try {
    assert.equal(session.type, 'auto', 'loading the module must leave the audio session alone');
    await audio.play();
    assert.equal(typeAtResume, 'playback');
    assert.equal(audio.getIsPlaying(), true);
  } finally {
    audio.stop(false);
    delete navigator.audioSession;
  }
});

for (const fault of ['createGain', 'createAnalyser', 'createBiquadFilter', 'createWaveShaper', 'connect(destination)']) {
  test(`graph setup rolls back a one-shot ${fault} failure and retries`, async () => {
    const audio = await freshAudio();
    nextContextFault = fault;
    const failed = audio.play();
    const partial = instance;
    await assert.rejects(failed, { message: fault });
    assert.equal(audio.getAudioContext(), null);
    assert.equal(audio.getAnalyser(), null);
    assert.equal(audio.getIsPlaying(), false);
    assert.equal(partial.closeCalls, 1);
    assert.equal(partial.state, 'closed');
    assert.equal(partial.sources.length, 0);
    assert.ok(partial.nodes.every(node => node.disconnected));

    await audio.play();
    assert.notEqual(instance, partial);
    assert.equal(audio.getAudioContext(), instance);
    assert.equal(instance.state, 'running');
    assert.equal(audio.getIsPlaying(), true);
    assert.equal(instance.sources.length, 1);
    const [low, mid, high, analyser, volume, envelope, shaper, ...shadow] = instance.nodes;
    assert.equal(instance.sources[0].output, low);
    assert.equal(low.output, mid);
    assert.equal(mid.output, high);
    assert.equal(high.output, analyser);
    assert.equal(audio.getAnalyser(), analyser);
    assert.equal(analyser.output, volume);
    assert.equal(volume.output, envelope);
    assert.equal(envelope.output, shaper);
    assert.equal(shaper.output, instance.destination);
    assert.ok(shadow.every(node => node.output === null));
    audio.stop(false);
  });
}

test('resume rejection retains the complete graph for the next play', async () => {
  const audio = await freshAudio();
  nextContextFault = 'resume';
  await assert.rejects(audio.play(), /resume/);
  const suspended = instance;
  const analyser = audio.getAnalyser();
  assert.ok(analyser);
  assert.equal(audio.getAudioContext(), suspended);
  assert.equal(suspended.closeCalls, 0);
  assert.equal(suspended.sources.length, 0);
  assert.equal(audio.getIsPlaying(), false);
  await audio.play();
  assert.equal(instance, suspended);
  assert.equal(audio.getAnalyser(), analyser);
  assert.equal(suspended.resumeCalls, 2);
  assert.equal(suspended.sources.length, 1);
  audio.stop(false);
});

test('a closed context rebuilds automatically with the same buffer and deadline', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1);
  await audio.play();
  const old = instance;
  const [source] = old.sources;
  t.mock.timers.tick(100);
  await old.close();
  await Promise.resolve();
  assert.notEqual(instance, old);
  assert.equal(source.stopped, true);
  assert.equal(source.disconnected, true);
  assert.ok(old.nodes.every(node => node.disconnected));
  assert.equal(instance.sources[0].buffer, source.buffer);
  assert.equal(instance.buffers, 0);
  instance.fixedTime = 1;
  t.mock.timers.tick(500);
  assert.equal(audio.getIsPlaying(), true);
  assert.equal(audio.getTimerRemainingMs(), 3600000 - 600);
  const events = audio.getPlaybackDiagnostics().events.length;
  old.dispatchEvent(new Event('statechange'));
  assert.equal(audio.getPlaybackDiagnostics().events.length, events);
});

for (const fault of ['createGain', 'start', 'initial ramp']) {
  test(`recovery retries a failed replacement (${fault}) with the original buffer`, async t => {
    const audio = await freshAudio();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => audio.stop(false));
    await audio.play();
    const original = instance;
    nextContextFault = fault;
    await original.close();
    await Promise.resolve();
    const failed = instance;
    if (fault === 'initial ramp') {
      instance.fixedTime = 1;
      t.mock.timers.tick(500);
    }
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.notEqual(instance, failed);
    instance.fixedTime = 1;
    t.mock.timers.tick(500);
    assert.equal(instance.sources[0].buffer, original.sources[0].buffer);
    assert.equal(audio.getState().status, 'Brown noise playing');
  });
}

test('live volume clamps finite input and defaults for unusable input', async () => {
  const audio = await freshAudio();
  await audio.play();
  try {
    for (const [input, expected] of [
      [-0.01, 0], [1.01, 1], [0, 0], [0.1, 0.1], [NaN, 0.22], [Infinity, 0.22], ['0.9', 0.22],
    ]) {
      audio.setVolume(input);
      assert.equal(audio.getCurrentVolume(), expected, `volume for ${String(input)}`);
      assert.equal(instance.gainNodes[0].gain.events.at(-1)[1] * 2, expected, 'the gain must follow the clamped volume');
    }
  } finally {
    audio.stop(false);
  }
});

for (const withHold of [true, false]) {
  test(`volume leaves start and stop fades intact with ${withHold ? 'native hold' : 'model fallback'}`, async () => {
    const audio = await freshAudio();
    nativeHold = withHold;
    const pending = audio.play();
    instance.fixedTime = 0;
    await pending;
    const [volume, transport] = instance.gainNodes.map(node => node.gain);
    assert.deepEqual(transport.events.slice(-2), [['anchor', 0, 0], ['ramp', 1, FADE_TIME]]);

    instance.fixedTime = FADE_TIME / 4;
    const startEvents = transport.events.length;
    audio.setVolume(0.23);
    audio.setVolume(0.24);
    assert.equal(transport.events.length, startEvents);
    assert.deepEqual(volume.events.slice(-2), [
      ['target', 0.115, instance.currentTime, 0.02], ['target', 0.12, instance.currentTime, 0.02],
    ]);

    // The fake getter deliberately still reads zero. The model yields 0.25.
    audio.stop();
    assert.deepEqual(transport.events.slice(-3), [
      [withHold ? 'hold' : 'cancel', instance.currentTime],
      ['anchor', 0.25, instance.currentTime],
      ['ramp', 0, instance.currentTime + FADE_TIME],
    ]);
    const stopEvents = transport.events.length;
    audio.setVolume(0.3);
    assert.equal(transport.events.length, stopEvents);
    const fading = instance.sources[0];
    await audio.play();
    assert.ok(fading.stopped && fading.disconnected);
    assert.deepEqual(transport.events.slice(-2), [
      ['anchor', 0, instance.currentTime], ['ramp', 1, instance.currentTime + FADE_TIME],
    ]);
    audio.stop(false);
  });
}

test('live EQ targets smooth the filters and boost trim without touching the envelope', async () => {
  const audio = await freshAudio();
  audio.setVolume(0.5);
  await audio.play();
  const [low, mid, high] = instance.nodes.map(node => node.gain);
  const [volume, transport] = instance.gainNodes.map(node => node.gain);
  const startEvents = transport.events.length;
  instance.fixedTime = 2;
  audio.setStillEqLow(12);
  assert.deepEqual(low.events.at(-1), ['target', 12, 2, 0.04]);
  const boosted = volume.events.at(-1);
  assert.equal(boosted[0], 'target');
  assert.ok(boosted[1] > 0 && boosted[1] < 0.25);
  assert.deepEqual(boosted.slice(2), [2, 0.008]);
  instance.fixedTime = 3;
  audio.setStillEqMid(-3);
  audio.setStillEqHigh(-6);
  audio.setStillEqLow(0);
  assert.deepEqual(mid.events.at(-1), ['target', -3, 3, 0.04]);
  assert.deepEqual(high.events.at(-1), ['target', -6, 3, 0.04]);
  assert.deepEqual(low.events.slice(-2), [['target', 12, 2, 0.04], ['target', 0, 3, 0.04]]);
  audio.setStillEqMid(0);
  audio.setStillEqHigh(0);
  assert.deepEqual(volume.events.at(-1), ['target', 0.25, 3, 0.12]);
  assert.equal(transport.events.length, startEvents);
  audio.stop(false);
});

test('headroom follows the audible buffer through volume changes and failed replacement', async () => {
  const audio = await freshAudio();
  audio.setType('brown');
  audio.setVolume(1);
  audio.setStillEqLow(1);
  audio.setStillEqMid(0);
  audio.setStillEqHigh(0);
  const random = Math.random;
  let seed = 1;
  Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  try {
    await audio.play();
  } finally {
    Math.random = random;
  }
  const gain = instance.gainNodes[0].gain;
  const brown = gain.events.at(-1)[1];
  assert.ok(brown > 0 && brown < 0.5);
  audio.setVolume(0.5);
  assert.equal(gain.events.at(-1)[1], 0.25);
  audio.setType('white');
  audio.setVolume(1);
  assert.equal(gain.events.at(-1)[1], brown, 'pending selection must use brown headroom');
  instance.fail = 'start';
  await until(() => audio.getState().status.includes('failed'));
  audio.setVolume(1);
  assert.equal(gain.events.at(-1)[1], brown, 'failed replacement must keep brown headroom');
  instance.fail = null;
  audio.setType('white');
  await until(() => instance.sources.length === 3);
  assert.equal(gain.events.at(-1)[1], 0.5, 'white has room for +1 dB at full volume');
  audio.stop(false);
});

test('colour replacement anchors a full fade after slow buffer generation and a volume nudge', async () => {
  const audio = await freshAudio();
  await audio.play();
  const [volume, transport] = instance.gainNodes.map(node => node.gain);
  instance.fixedTime = 2;
  audio.setType('white');
  const dipEvents = transport.events.length;
  audio.setVolume(0.23);
  assert.equal(volume.events.at(-1)[1], 0.115);
  assert.equal(transport.events.length, dipEvents);
  instance.fixedTime = 2.2;
  instance.onBuffer = () => { instance.fixedTime += 0.4; };
  await until(() => instance.sources.length === 2);
  assert.deepEqual(transport.events.slice(-2), [
    ['anchor', 0, instance.currentTime], ['ramp', 1, instance.currentTime + TYPE_SWITCH_FADE_IN],
  ]);
  audio.stop(false);
});

test('stop cancels an unresolved first play without creating a source', async () => {
  const audio = await freshAudio();
  deferResume = true;
  const pending = audio.play();
  audio.stop(false);
  instance.finishResume();
  await pending;
  assert.equal(audio.getIsPlaying(), false);
  assert.equal(instance.buffers, 0);
  assert.equal(instance.options.latencyHint, 'playback');
});

test('repeated play preserves source and sleep deadline', async () => {
  const audio = await freshAudio();
  audio.setTimerHours(1);
  await audio.play();
  const before = audio.getTimerRemainingMs();
  await audio.play();
  assert.equal(instance.buffers, 1);
  assert.ok(audio.getTimerRemainingMs() <= before);
  audio.stop(false);
});

test('statechange recovers the existing loop while the page stays visible', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => audio.stop(false));
  await audio.play();
  instance.fixedTime = 1;
  instance.changeState('interrupted');
  assert.match(audio.getState().status, /interrupted/);
  await Promise.resolve();
  assert.equal(instance.state, 'running');
  assert.match(audio.getState().status, /interrupted/, 'running alone is insufficient');
  instance.fixedTime = 2;
  t.mock.timers.tick(500);
  assert.equal(instance.buffers, 1);
  assert.equal(instance.sources.length, 1);
  assert.match(audio.getState().status, /playing/);
});

test('hung resume times out, retries once and ignores stale settlement', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => audio.stop(false));
  await audio.play();
  deferResume = true;
  instance.changeState('suspended');
  const staleResume = instance.finishResume;
  window.dispatchEvent(new Event('pageshow'));
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(instance.resumeCalls, 2);
  t.mock.timers.tick(1499);
  assert.equal(instance.resumeCalls, 2);
  t.mock.timers.tick(1);
  deferResume = false;
  t.mock.timers.tick(500);
  await Promise.resolve();
  instance.fixedTime = 1;
  t.mock.timers.tick(500);
  assert.equal(audio.getState().status, 'Brown noise playing');
  assert.equal(instance.resumeCalls, 3);
  assert.equal(instance.sources.length, 1);
  staleResume(false);
  await Promise.resolve();
  assert.equal(audio.getPlaybackDiagnostics().events.filter(e => e.event === 'recovery-confirmed').length, 1);
});

test('pageshow detects a stalled running clock and rebuilds once with live settings', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1);
  await audio.play();
  const stalled = instance;
  stalled.fixedTime = 1;
  window.dispatchEvent(new Event('pageshow'));
  document.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(500);
  assert.match(audio.getState().status, /interrupted/);
  audio.setVolume(0.1);
  audio.setStillEqMid(-3);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.equal(stalled.closeCalls, 1);
  assert.equal(stalled.sources[0].stopped, true);
  assert.equal(instance.sources[0].buffer, stalled.sources[0].buffer);
  assert.equal(instance.options.sampleRate, stalled.sampleRate);
  assert.equal(instance.buffers, 0);
  assert.deepEqual(instance.nodes[1].gain.events[0], ['anchor', -3, 0]);
  assert.equal(instance.gainNodes[0].gain.events.at(-1)[1], 0.05);
  instance.fixedTime = 1;
  t.mock.timers.tick(500);
  assert.equal(audio.getState().status, 'Playing · timer 1h');
  assert.equal(audio.getTimerRemainingMs(), 3600000 - 1500);
  assert.deepEqual(instance.gainNodes[1].gain.events.slice(-2), [
    ['anchor', 0, 1], ['ramp', 1, 1 + FADE_TIME],
  ]);
});

test('exhausted recovery disposes the graph and releases the wake lock', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => audio.stop(false));
  let releases = 0;
  const lock = { release: async () => { releases++; } };
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true, value: { request: async () => lock },
  });
  t.after(() => { delete navigator.wakeLock; });
  await audio.play();
  const old = instance;
  deferResume = true;
  old.changeState('interrupted');
  for (const backoff of [500, 1000, 2000, 0]) {
    t.mock.timers.tick(1500);
    t.mock.timers.tick(backoff);
  }
  assert.equal(old.resumeCalls, 5, 'initial Play plus four recovery attempts');
  assert.equal(audio.getState().status, 'Tap to resume noise');
  assert.equal(audio.getIsPlaying(), false);
  assert.equal(audio.getAudioContext(), null);
  assert.equal(releases, 1);
  assert.equal(old.sources[0].stopped, true);
  assert.ok(old.nodes.every(node => node.disconnected));
  old.finishResume();
  await Promise.resolve();
  assert.equal(audio.getState().status, 'Tap to resume noise');
});

test('pending recovery cannot revive a stopped source', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await audio.play();
  deferResume = true;
  instance.changeState('suspended');
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(instance.resumeCalls, 2, 'one initial and one coalesced recovery');
  audio.stop();
  instance.finishResume();
  await Promise.resolve();
  t.mock.timers.tick(10000);
  assert.equal(audio.getIsPlaying(), false);
  assert.ok(instance.sources.every(source => source.stopped));
  assert.equal(instance.resumeCalls, 2);
});

test('expired sleep timer wins on entry to automatic recovery', async () => {
  const audio = await freshAudio();
  audio.setTimerHours(1);
  await audio.play();
  const now = Date.now;
  Date.now = () => now() + 3601000;
  try { instance.changeState('suspended'); }
  finally { Date.now = now; }
  assert.equal(audio.getIsPlaying(), false);
  assert.equal(instance.resumeCalls, 1, 'expired sessions must not resume');
  assert.equal(audio.getState().status, 'Sleep timer ended');
});

test('deadline expires during deferred recovery before playing is published', async t => {
  for (const notify of [false, true]) {
    const audio = await freshAudio();
    t.after(() => audio.stop(false));
    audio.setTimerHours(1);
    await audio.play();
    deferResume = true;
    instance.changeState('interrupted');
    const statuses = [];
    audio.subscribe(state => statuses.push(state.status));
    const now = Date.now;
    Date.now = () => now() + 3601000;
    try {
      instance.finishResume(notify);
      await Promise.resolve();
      assert.equal(audio.getIsPlaying(), false, `notify=${notify}`);
      assert.equal(audio.getState().status, 'Sleep timer ended');
      assert.equal(audio.getTimerRemainingMs(), 0);
      assert.ok(!statuses.some(status => /playing/i.test(status)), 'must not publish playing');
      assert.equal(instance.sources[0].stopped, true);
    } finally {
      Date.now = now;
      audio.stop(false);
    }
  }
});

test('diagnostics are bounded and detached and do not claim output capture', async () => {
  const audio = await freshAudio();
  await audio.play();
  for (let i = 0; i < 50; i++) instance.changeState('running');
  const snapshot = audio.getPlaybackDiagnostics();
  assert.equal(snapshot.events.length, 32);
  snapshot.events[0].event = 'tampered';
  assert.equal(audio.getPlaybackDiagnostics().events[0].event, 'context-state');
  assert.equal(snapshot.sampleRate, 48000);
  audio.stop(false);
});

test('source failures preserve the old loop and timer and allow a retry', async () => {
  for (const fault of ['buffer', 'create', 'connect', 'start']) {
    const audio = await freshAudio();
    audio.setTimerHours(1);
    await audio.play();
    const previous = instance.sources[0];
    const remaining = audio.getTimerRemainingMs();
    instance.fail = fault;
    audio.setType('white');
    await until(() => /failed/.test(audio.getState().status));
    assert.equal(audio.getState().type, 'brown', fault);
    assert.equal(audio.getIsPlaying(), true, fault);
    assert.equal(previous.stopped, false, fault);
    assert.equal(previous.disconnected, false, fault);
    assert.ok(audio.getTimerRemainingMs() > 0 && audio.getTimerRemainingMs() <= remaining, fault);
    assert.equal(instance.gainNodes[1].gain.events.at(-1)[1], 1, fault);
    if (fault === 'connect' || fault === 'start') {
      assert.equal(instance.sources[1].stopped, true, fault);
      assert.equal(instance.sources[1].disconnected, true, fault);
    }
    instance.fail = null;
    audio.setType('white');
    await until(() => previous.stopped);
    assert.equal(previous.stopped, true, fault);
    audio.stop(false);
  }
});

test('timer and switch status follow the active deadline and interruption', async t => {
  const audio = await freshAudio();
  t.after(() => audio.stop(false));
  const snapshots = [];
  audio.subscribe(state => snapshots.push(state));
  audio.setTimerHours(1);
  await audio.play();
  const remaining = audio.getTimerRemainingMs();
  const previous = instance.sources[0];
  audio.setType('white');
  await until(() => previous.stopped);
  assert.match(audio.getState().status, /timer 1h/);
  assert.ok(audio.getTimerRemainingMs() <= remaining && audio.getTimerRemainingMs() > 0);
  audio.setTimerHours(0);
  assert.equal(audio.getTimerRemainingMs(), 0);
  assert.equal(snapshots.at(-1).timerHours, 0);
  assert.equal(snapshots.at(-1).status, 'White noise playing');
  deferResume = true;
  instance.changeState('interrupted');
  audio.setTimerHours(1);
  assert.match(snapshots.at(-1).status, /interrupted/);
  instance.fail = 'buffer';
  audio.setType('pink');
  await until(() => audio.getPlaybackDiagnostics().events.some(e => e.event === 'source-switch-failed'));
  assert.match(audio.getState().status, /interrupted/);
  instance.finishResume();
  await until(() => /Colour change failed/.test(audio.getState().status));
  audio.setTimerHours(0);
  assert.match(snapshots.at(-1).status, /Colour change failed/);
  audio.stop(false);
});

test('initial source and fade setup failures remain stopped and can be retried', async () => {
  for (const fault of ['buffer', 'create', 'connect', 'start', 'initial ramp']) {
    const audio = await freshAudio();
    // Initialise the context without creating a source.
    deferResume = true;
    const pending = audio.play();
    instance.fail = fault;
    instance.finishResume();
    await assert.rejects(pending, new RegExp(fault));
    assert.equal(audio.getIsPlaying(), false, fault);
    assert.match(audio.getState().status, /press play to retry/);
    assert.equal(audio.getTimerRemainingMs(), 0);
    if (instance.sources.length) {
      assert.equal(instance.sources[0].stopped, true);
      assert.equal(instance.sources[0].disconnected, true);
    }
    instance.fail = null;
    await audio.play();
    assert.equal(audio.getIsPlaying(), true);
    audio.stop(false);
  }
});

test('a deadline crossed during replacement stops without restoring gain', async () => {
  for (const fault of [false, true]) {
    const audio = await freshAudio();
    audio.setTimerHours(1);
    await audio.play();
    const now = Date.now;
    instance.onBuffer = () => { Date.now = () => now() + 3601000; };
    instance.fail = fault ? 'buffer' : null;
    try {
      audio.setType('white');
      await until(() => !audio.getIsPlaying());
      assert.equal(audio.getState().status, 'Sleep timer ended');
      assert.equal(instance.gainNodes[1].gain.events.at(-1)[1], 0, 'no fade back after expiry');
      assert.equal(audio.getTimerRemainingMs(), 0);
    } finally {
      Date.now = now;
      audio.stop(false);
    }
  }
});
