/** Deterministic transport races with a fake context, not browser/audio proof. */
/* global EventTarget */
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { getEventListeners } from 'node:events';
import { DEFAULTS, FADE_TIME, START_FADE_TIME, TYPE_SWITCH_FADE_IN, formatTimerDuration } from '../js/constants.js';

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
    this.suspendCalls = 0;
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
  suspend() {
    this.suspendCalls++;
    this.changeState('suspended');
    return Promise.resolve();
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

async function tick(t, ms = 0) {
  t.mock.timers.tick(ms);
  await setImmediate();
}

async function playWithMockClock(audio, t) {
  const pending = audio.play();
  await tick(t);
  await tick(t, 32);
  await pending;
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
  audio.setTimerFadeSeconds(DEFAULTS.timerFadeSeconds);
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

for (const [delay, signalRunning, description] of [
  [3000, context => context.finishResume(false), 'a native resume that resolves after three seconds'],
  [4000, context => context.changeState('running'), 'a running event while the native resume promise is hung'],
]) {
  test(`Play accepts ${description}`, async t => {
    const audio = await freshAudio();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    t.after(() => audio.stop(false));
    let wakeRequests = 0;
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true, value: { request: async () => { wakeRequests++; return { release: async () => {} }; } },
    });
    t.after(() => { delete navigator.wakeLock; });
    deferResume = true;
    const pending = audio.play();
    const context = instance;
    await tick(t, 999);
    assert.equal(audio.getState().status, 'Ready');
    await tick(t, 1);
    assert.equal(audio.getState().status, 'Starting audio…');
    await tick(t, delay - 1000);
    assert.equal(audio.getIsPlaying(), false);
    assert.equal(context.sources.length, 0);
    assert.equal(wakeRequests, 0);

    context.fixedTime = 1;
    signalRunning(context);
    await tick(t);
    context.fixedTime = 2;
    await tick(t, 32);
    await pending;
    assert.equal(audio.getIsPlaying(), true);
    assert.equal(audio.getState().status, 'Brown noise playing');
    assert.equal(audio.getAudioContext(), context);
    assert.equal(context.closeCalls, 0);
    assert.equal(context.suspendCalls, 0);
    assert.equal(context.resumeCalls, 1);
    assert.equal(context.sources.length, 1);
    assert.equal(wakeRequests, 1);
    assert.equal(getEventListeners(context, 'statechange').length, 1, 'only the permanent listener stays');
    assert.deepEqual(context.gainNodes[1].gain.events.slice(-2), [['anchor', 0, 2], ['ramp', 1, 2 + START_FADE_TIME]]);
  });
}

test('an audio clock that starts after the first full check keeps its context', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  deferResume = true;
  const pending = audio.play();
  const context = instance;
  context.fixedTime = 0;
  context.finishResume();
  for (const ms of [0, 32, 468]) await tick(t, ms);
  assert.equal(context.suspendCalls, 0);
  assert.equal(audio.getIsPlaying(), false);
  context.fixedTime = 1;
  await tick(t, 500);
  await pending;
  assert.equal(audio.getIsPlaying(), true);
  assert.equal(audio.getAudioContext(), context);
  assert.equal(context.suspendCalls, 0);
  assert.equal(context.closeCalls, 0);
});

test('a closed context rebuilds automatically with the same buffer and deadline', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1);
  await playWithMockClock(audio, t);
  const deadline = Date.now() + audio.getTimerRemainingMs();
  const old = instance;
  const [source] = old.sources;
  await tick(t, 100);
  await old.close();
  await tick(t);
  assert.notEqual(instance, old);
  assert.equal(source.stopped, true);
  assert.equal(source.disconnected, true);
  assert.ok(old.nodes.every(node => node.disconnected));
  assert.equal(instance.sources[0].buffer, source.buffer);
  assert.equal(instance.buffers, 0);
  instance.fixedTime = 1;
  await tick(t, 32);
  assert.equal(audio.getIsPlaying(), true);
  assert.equal(Date.now() + audio.getTimerRemainingMs(), deadline);
  const events = audio.getPlaybackDiagnostics().events.length;
  old.dispatchEvent(new Event('statechange'));
  assert.equal(audio.getPlaybackDiagnostics().events.length, events);
});

for (const fault of ['createGain', 'start', 'initial ramp']) {
  test(`recovery retries a failed replacement (${fault}) with the original buffer`, async t => {
    const audio = await freshAudio();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    t.after(() => audio.stop(false));
    await playWithMockClock(audio, t);
    const original = instance;
    nextContextFault = fault;
    await original.close();
    await tick(t);
    if (fault === 'initial ramp') {
      instance.fixedTime = 1;
      await tick(t, 32);
    } else if (fault === 'start') {
      instance.fail = null;
    }
    assert.match(audio.getState().status, /interrupted/);
    await tick(t, 500);
    instance.fixedTime = 2;
    await tick(t, 32);
    assert.equal(instance.sources.at(-1).buffer, original.sources[0].buffer);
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
    await audio.play();
    const [volume, transport] = instance.gainNodes.map(node => node.gain);
    const start = transport.events.at(-2)[2];
    assert.deepEqual(transport.events.slice(-2), [['anchor', 0, start], ['ramp', 1, start + START_FADE_TIME]]);

    instance.fixedTime = start + START_FADE_TIME / 4;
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
      ['anchor', (instance.currentTime - start) / (start + START_FADE_TIME - start), instance.currentTime],
      ['ramp', 0, instance.currentTime + FADE_TIME],
    ]);
    const stopEvents = transport.events.length;
    audio.setVolume(0.3);
    assert.equal(transport.events.length, stopEvents);
    const fading = instance.sources[0];
    delete instance.fixedTime;
    await audio.play();
    assert.ok(fading.stopped && fading.disconnected);
    const restart = transport.events.at(-2)[2];
    assert.deepEqual(transport.events.slice(-2), [
      ['anchor', 0, restart], ['ramp', 1, restart + START_FADE_TIME],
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

test('half volume slider travel uses linear 0.125 through the boosted EQ headroom path', async () => {
  const audio = await freshAudio();
  await audio.play();
  try {
    const [volume, transport] = instance.gainNodes.map(node => node.gain);
    instance.fixedTime = 2;
    const transportEvents = transport.events.slice();
    audio.setVolumeSlider(0.5);
    assert.equal(audio.getState().volumeSlider, 0.5);
    assert.equal(audio.getCurrentVolume(), 0.125);
    assert.equal(volume.events.at(-1)[1], 0.0625);

    audio.setStillEqLow(12);
    audio.setStillEqMid(12);
    audio.setStillEqHigh(12);
    const halfSliderTarget = volume.events.at(-1)[1];
    audio.setVolume(0.125);
    assert.equal(volume.events.at(-1)[1], halfSliderTarget);
    assert.ok(halfSliderTarget > 0 && halfSliderTarget <= 0.0625);
    audio.setVolumeSlider(1);
    assert.ok(volume.events.at(-1)[1] < 0.5, 'full travel still engages boost trim');
    assert.deepEqual(transport.events, transportEvents);
  } finally {
    audio.stop(false);
  }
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

test('statechange mutes and fades in the same loop after clock verification', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  await playWithMockClock(audio, t);
  const transport = instance.gainNodes[1].gain;
  instance.fixedTime = 1;
  instance.changeState('interrupted');
  assert.deepEqual(transport.events.at(-1), ['anchor', 0, 1]);
  assert.match(audio.getState().status, /interrupted/);
  await tick(t);
  assert.equal(instance.state, 'running');
  assert.match(audio.getState().status, /interrupted/, 'running alone is insufficient');
  instance.fixedTime = 2;
  await tick(t, 32);
  assert.equal(instance.buffers, 1);
  assert.equal(instance.sources.length, 1);
  assert.match(audio.getState().status, /playing/);
  assert.deepEqual(transport.events.slice(-2), [['anchor', 0, 2], ['ramp', 1, 2.2]]);
});

test('hung resume times out, page return brings the retry forward, and stale settlement is ignored', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  await playWithMockClock(audio, t);
  deferResume = true;
  instance.changeState('suspended');
  const staleResume = instance.finishResume;
  window.dispatchEvent(new Event('pageshow'));
  assert.equal(instance.resumeCalls, 2);
  await tick(t, 1499);
  assert.equal(instance.resumeCalls, 2);
  await tick(t, 1);
  deferResume = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(instance.resumeCalls, 3, 'page return advances the scheduled retry immediately');
  await tick(t);
  instance.fixedTime = 1;
  await tick(t, 32);
  assert.equal(audio.getState().status, 'Brown noise playing');
  assert.equal(instance.sources.length, 1);
  staleResume(false);
  await tick(t);
  assert.equal(audio.getPlaybackDiagnostics().events.filter(e => e.event === 'recovery-confirmed').length, 1);
});

test('pageshow confirms a stalled clock twice and tries suspend and resume before rebuilding', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1);
  await playWithMockClock(audio, t);
  const deadline = Date.now() + audio.getTimerRemainingMs();
  const stalled = instance;
  stalled.fixedTime = 1;
  window.dispatchEvent(new Event('pageshow'));
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(t);
  await tick(t, 32);
  await tick(t, 468);
  assert.equal(stalled.suspendCalls, 0, 'one full sample does not diagnose a stall');
  await tick(t, 500);
  assert.equal(stalled.suspendCalls, 1);
  assert.equal(stalled.resumeCalls, 2);
  assert.equal(stalled.closeCalls, 0);
  audio.setVolume(0.1);
  audio.setStillEqMid(-3);
  await tick(t, 32);
  await tick(t, 468);
  await tick(t, 500);
  assert.equal(stalled.closeCalls, 1);
  assert.equal(stalled.sources[0].stopped, true);
  assert.equal(instance.sources[0].buffer, stalled.sources[0].buffer);
  assert.equal(instance.options.sampleRate, stalled.sampleRate);
  assert.equal(instance.buffers, 0);
  assert.deepEqual(instance.nodes[1].gain.events[0], ['anchor', -3, 0]);
  assert.equal(instance.gainNodes[0].gain.events.at(-1)[1], 0.05);
  instance.fixedTime = 2;
  await tick(t, 32);
  assert.equal(audio.getState().status, 'Brown noise playing · timer on');
  assert.equal(Date.now() + audio.getTimerRemainingMs(), deadline);
  assert.deepEqual(instance.gainNodes[1].gain.events.filter(event => event[2] >= 2 && event[2] <= 2.2).slice(-2),
    [['anchor', 0, 2], ['ramp', 1, 2.2]]);
});

async function waitForPassive(t, audio) {
  const end = Date.now() + 61_000;
  while (audio.getIsPlaying() && Date.now() < end) await tick(t, 500);
  assert.equal(audio.getState().status, 'Interrupted · press Play to resume');
  assert.equal(audio.getIsPlaying(), false);
}

test('a 20 second interruption can end naturally without resetting the sleep timer', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1);
  await playWithMockClock(audio, t);
  const deadline = Date.now() + audio.getTimerRemainingMs();
  deferResume = true;
  instance.changeState('interrupted');
  for (let i = 0; i < 40; i++) await tick(t, 500);
  assert.match(audio.getState().status, /interrupted/);
  instance.changeState('running');
  for (let i = 0; i < 5; i++) await tick(t, 500);
  assert.equal(audio.getState().status, 'Brown noise playing · timer on');
  assert.equal(instance.sources.length, 1);
  assert.equal(Date.now() + audio.getTimerRemainingMs(), deadline);
});

test('a running event delivered before an overdue retry still resumes the session', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1);
  await playWithMockClock(audio, t);
  const deadline = Date.now() + audio.getTimerRemainingMs();
  const context = instance;
  deferResume = true;
  context.changeState('interrupted');
  await tick(t, 1500);
  assert.equal(context.resumeCalls, 2);

  // The device slept through the backoff. Deliver the native event first.
  t.mock.timers.setTime(Date.now() + 61_000);
  context.fixedTime = 1;
  context.changeState('running');
  context.fixedTime = 2;
  await tick(t, 32);

  assert.equal(audio.getIsPlaying(), true);
  assert.equal(Date.now() + audio.getTimerRemainingMs(), deadline);
  assert.equal(context.sources.length, 1);
  assert.equal(context.resumeCalls, 2);
  assert.deepEqual(context.gainNodes[1].gain.events.filter(event => event[2] >= 2 && event[2] <= 2.2).slice(-2),
    [['anchor', 0, 2], ['ramp', 1, 2.2]]);
});

test('passive recovery keeps the muted graph and deadline, releases the wake lock, and never polls', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  let requests = 0;
  let releases = 0;
  const lock = { release: async () => { releases++; } };
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true, value: { request: async () => { requests++; return lock; } },
  });
  t.after(() => { delete navigator.wakeLock; });
  audio.setTimerHours(1);
  await playWithMockClock(audio, t);
  const deadline = Date.now() + audio.getTimerRemainingMs();
  const old = instance;
  deferResume = true;
  old.changeState('interrupted');
  assert.equal(releases, 1, 'muting releases the wake lock immediately');
  await waitForPassive(t, audio);
  assert.equal(audio.getAudioContext(), old);
  assert.equal(old.closeCalls, 0);
  assert.equal(old.sources[0].stopped, false);
  assert.equal(releases, 1);
  const resumes = old.resumeCalls;
  await tick(t, 100_000);
  window.dispatchEvent(new Event('pageshow'));
  await tick(t);
  assert.equal(old.resumeCalls, resumes);
  assert.equal(audio.getIsPlaying(), false);
  // A page return can observe native audio running before its event is sent.
  old.state = 'running';
  window.dispatchEvent(new Event('pageshow'));
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(t, 32);
  assert.equal(audio.getIsPlaying(), true);
  assert.equal(Date.now() + audio.getTimerRemainingMs(), deadline);
  assert.equal(requests, 2);
  assert.equal(audio.getPlaybackDiagnostics().events.filter(e => e.event === 'recovery-confirmed').length, 1);
  assert.equal(old.sources.length, 1);
});

test('a wake lock granted after interruption is released until playback recovers', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  let releases = 0;
  const lock = { release: async () => { releases++; } };
  const requests = [];
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true, value: { request: () => new Promise(resolve => requests.push(resolve)) },
  });
  t.after(() => { delete navigator.wakeLock; });
  await playWithMockClock(audio, t);
  deferResume = true;
  instance.changeState('interrupted');
  requests[0](lock);
  await tick(t);
  assert.equal(releases, 1);
  assert.equal(requests.length, 1);

  instance.fixedTime = 1;
  instance.finishResume();
  await tick(t);
  instance.fixedTime = 2;
  await tick(t, 32);
  assert.equal(audio.getState().status, 'Brown noise playing');
  assert.equal(requests.length, 2);
  requests[1](lock);
  await tick(t);
  assert.equal(releases, 1);
});

test('an expired passive deadline stops the retained source and a later Play starts a new session', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1);
  await playWithMockClock(audio, t);
  const old = instance.sources[0];
  deferResume = true;
  instance.changeState('interrupted');
  await waitForPassive(t, audio);
  await tick(t, audio.getTimerRemainingMs() + 1);
  assert.equal(audio.getState().status, 'Sleep timer ended');
  assert.equal(old.stopped, true);
  instance.changeState('running');
  await tick(t, 1000);
  assert.equal(audio.getIsPlaying(), false);
  deferResume = false;
  await playWithMockClock(audio, t);
  assert.equal(audio.getTimerRemainingMs(), 3_600_000);
  assert.equal(audio.getIsPlaying(), true);
});

test('a closed-context retry from passive recovery keeps the original deadline', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1);
  await playWithMockClock(audio, t);
  const deadline = Date.now() + audio.getTimerRemainingMs();
  const old = instance;
  deferResume = true;
  old.changeState('interrupted');
  await waitForPassive(t, audio);
  await old.close();
  deferResume = false;
  nextContextFault = 'createGain';
  await assert.rejects(audio.play(), /createGain/);
  assert.equal(audio.getState().status, 'Interrupted · press Play to resume');
  assert.equal(Date.now() + audio.getTimerRemainingMs(), deadline);
  await playWithMockClock(audio, t);
  assert.notEqual(instance, old);
  assert.equal(instance.sources[0].buffer, old.sources[0].buffer);
  assert.equal(Date.now() + audio.getTimerRemainingMs(), deadline);
});

test('an explicit Stop ends passive recovery even with no sleep timer', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  await playWithMockClock(audio, t);
  const old = instance.sources[0];
  deferResume = true;
  instance.changeState('interrupted');
  await waitForPassive(t, audio);
  audio.stop();
  assert.equal(old.stopped, true);
  instance.changeState('running');
  await tick(t, 1000);
  assert.equal(audio.getState().status, 'Paused');
  assert.equal(audio.getIsPlaying(), false);
});

test('Pause then Play during a hung auto-resume times out and the next Play can retry', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  await playWithMockClock(audio, t);
  deferResume = true;
  instance.changeState('suspended');
  const stale = instance.finishResume;
  audio.stop();
  const pending = assert.rejects(audio.play(), /resume timed out/);
  await tick(t, 9999);
  assert.equal(audio.getState().status, 'Starting audio…');
  await tick(t, 1);
  await pending;
  assert.equal(audio.getIsPlaying(), false);
  assert.equal(audio.getState().status, 'Could not start audio · press Play to retry');
  assert.equal(instance.sources.length, 1);
  stale(false);
  await tick(t);
  assert.equal(audio.getIsPlaying(), false);
  deferResume = false;
  await playWithMockClock(audio, t);
  assert.equal(audio.getIsPlaying(), true);
});

test('Pause then Play rebuilds the running context marked suspect by recovery', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  await playWithMockClock(audio, t);
  const old = instance;
  old.fixedTime = 1;
  window.dispatchEvent(new Event('pageshow'));
  for (const ms of [0, 32, 468, 500]) await tick(t, ms);
  assert.equal(old.suspendCalls, 1);
  assert.equal(old.state, 'running');
  audio.stop();
  assert.deepEqual(old.gainNodes[1].gain.events.at(-1), ['ramp', 0, 1 + FADE_TIME]);
  const pending = audio.play();
  await tick(t);
  assert.notEqual(instance, old);
  assert.equal(audio.getIsPlaying(), false);
  instance.fixedTime = 2;
  await tick(t, 32);
  await pending;
  assert.equal(audio.getIsPlaying(), true);
  assert.equal(old.closeCalls, 1);
  assert.equal(old.sources[0].stopped, true);
});

test('pending recovery cannot revive a stopped source', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  await playWithMockClock(audio, t);
  deferResume = true;
  instance.changeState('suspended');
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(instance.resumeCalls, 2, 'one initial and one coalesced recovery');
  assert.equal(getEventListeners(document, 'keydown').length, 1);
  audio.stop();
  for (const event of ['keydown', 'pointerdown', 'pointerup']) {
    assert.equal(getEventListeners(document, event).length, 0, event);
  }
  instance.finishResume();
  await tick(t, 10_000);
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
      await setImmediate();
      assert.equal(audio.getIsPlaying(), false, `notify=${notify}`);
      assert.equal(audio.getState().status, 'Sleep timer ended');
      assert.equal(audio.getTimerRemainingMs(), 0);
      assert.ok(!statuses.some(status => /playing/i.test(status)), 'must not publish playing');
      assert.equal(instance.gainNodes[1].gain.events.at(-1)[1], 0);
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
    const events = instance.gainNodes[1].gain.events;
    const lastAnchor = events.findLastIndex(([kind]) => kind === 'anchor');
    assert.equal(events[lastAnchor + 1][1], 1, fault);
    assert.equal(events.at(-1)[1], 0, 'timer still fades to silence');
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
  assert.match(audio.getState().status, /White noise playing · timer on/);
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
  assert.match(audio.getState().status, /interrupted/);
  assert.equal(audio.getCurrentType(), 'pink');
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
    assert.match(audio.getState().status, /press Play to retry/);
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

test('timer duration rounds up for status and compact countdown', () => {
  for (const [ms, full, compact = full] of [
    [0, 'Off'], [-1, 'Off'], [NaN, 'Off'], [1, '1 min', '1 m'],
    [899_999, '15 min', '15 m'], [3_600_000, '1 h'], [4_320_000, '1 h 12 min', '1 h 12 m'],
  ]) {
    assert.equal(formatTimerDuration(ms), full);
    assert.equal(formatTimerDuration(ms, true), compact);
  }
});

test('clock time at midnight uses a local calendar day and Extend preserves preferences', async t => {
  const audio = await freshAudio();
  const now = new Date(2026, 10, 30, 23, 58).getTime();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  t.after(() => audio.stop(false));
  audio.setTimerHours(1.26);
  audio.setTimerStopAt('00:00');
  await playWithMockClock(audio, t);
  const midnight = new Date(2026, 11, 1).getTime();
  assert.equal(audio.getState().timerEndsAt, midnight);
  audio.extendTimer();
  assert.equal(audio.getState().timerEndsAt, midnight + 900_000);
  assert.equal(audio.getState().timerStopAt, '00:00');
  assert.equal(audio.getState().timerHours, 1.25);
  audio.setTimerHours(0);
  assert.equal(audio.getState().timerStopAt, '');
  assert.equal(audio.getState().timerEndsAt, 0);
});

test('Stop at accepts eleven hours and retains, but refuses, a 23 h 55 m preference', async t => {
  const audio = await freshAudio();
  const now = new Date(2026, 11, 1, 21, 0).getTime();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  t.after(() => audio.stop(false));

  audio.setTimerStopAt('08:00');
  assert.equal(audio.getState().timerStopAtPreviewMs, 11 * 3_600_000);
  await playWithMockClock(audio, t);
  assert.equal(audio.getState().timerEndsAt, new Date(2026, 11, 2, 8, 0).getTime());
  audio.stop(false);

  audio.setTimerStopAt('20:55');
  assert.equal(audio.getState().timerStopAtPreviewMs, (23 * 60 + 55) * 60_000 - 32);
  await playWithMockClock(audio, t);
  assert.equal(audio.getState().timerEndsAt, 0);
  assert.equal(audio.getState().timerStopAtUnavailable, true);
  assert.equal(audio.getState().timerStopAt, '20:55');
  assert.equal(audio.getIsPlaying(), true);

  audio.stop(false);
  t.mock.timers.setTime(new Date(2026, 11, 2, 20, 0).getTime());
  await playWithMockClock(audio, t);
  assert.equal(audio.getState().timerEndsAt, 0, 'a refused selection stays off until picked again');
  audio.setTimerStopAt('20:55');
  assert.ok(audio.getState().timerEndsAt > 0);
  assert.equal(audio.getState().timerStopAtUnavailable, false);
});

test('a stopped clock-time preview updates each visible minute and refreshes on return', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 11, 1, 21, 0).getTime() });
  t.after(() => audio.setTimerHours(0));
  let snapshot;
  let updates = 0;
  audio.subscribe(state => { snapshot = state; updates++; });
  audio.setTimerStopAt('07:00');
  assert.equal(snapshot.timerStopAtPreviewMs, 600 * 60_000);
  await tick(t, 60_000);
  assert.equal(snapshot.timerStopAtPreviewMs, 599 * 60_000);
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  const hiddenUpdates = updates;
  await tick(t, 60_000);
  assert.equal(updates, hiddenUpdates);
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(snapshot.timerStopAtPreviewMs, 598 * 60_000);
});

test('Stop at chooses the second occurrence in the Europe/London autumn fold', async t => {
  const previous = process.env.TZ;
  process.env.TZ = 'Europe/London';
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-10-25T00:20:00Z') });
  t.after(() => audio.stop(false));
  audio.setTimerStopAt('01:10');
  assert.equal(audio.getState().timerStopAtPreviewMs, 50 * 60_000);
  await playWithMockClock(audio, t);
  assert.equal(audio.getState().timerEndsAt, Date.parse('2026-10-25T01:10:00Z'));
});

test('shortening a 300 s fade to 10 s at 60 s remaining cannot raise the timer gain', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(0.25);
  audio.setTimerFadeSeconds(300);
  await playWithMockClock(audio, t);
  const { timerEndsAt } = audio.getState();
  const param = instance.gainNodes[1].gain;
  const audioEnd = param.events.at(-1)[2];
  instance.fixedTime = audioEnd - 60;
  t.mock.timers.setTime(timerEndsAt - 60_000);
  const previous = param.events.length;
  audio.setTimerFadeSeconds(10);
  const [anchor, ...ramps] = param.events.slice(previous).filter(event => event[0] !== 'cancel');
  assert.ok(Math.abs(anchor[1] - 0.2 ** 1.66) < 1e-8);
  assert(ramps.every(event => event[1] <= anchor[1]));
  assert.deepEqual(ramps.at(-1), ['ramp', 0, audioEnd]);
  assert.equal(audio.getState().timerEndsAt, timerEndsAt);
});

test('a forward jump past the deadline fades an audible source over 300 ms before cleanup', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(0.25);
  await playWithMockClock(audio, t);
  const context = instance;
  const param = context.gainNodes[1].gain;
  context.fixedTime = param.events.at(-1)[2] - 30;
  const old = context.sources[0];
  t.mock.timers.setTime(audio.getState().timerEndsAt + 1);
  window.dispatchEvent(new Event('pageshow'));
  assert.equal(audio.getIsPlaying(), false);
  assert.equal(audio.getState().status, 'Sleep timer ended');
  assert.equal(old.stopped, false);
  assert.deepEqual(param.events.at(-1), ['ramp', 0, context.currentTime + 0.3]);
  await tick(t, 350);
  assert.equal(old.stopped, true);
  assert.equal(context.suspendCalls, 1);
});

test('timer countdown publishes at 30 seconds and Extend restores level smoothly during the fade', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(0.25);
  const snapshots = [];
  audio.subscribe(state => snapshots.push(state));
  await playWithMockClock(audio, t);
  const { timerEndsAt } = audio.getState();
  const param = instance.gainNodes[1].gain;
  const audioEnd = param.events.at(-1)[2];
  instance.fixedTime = audioEnd - 870;
  await tick(t, 30_000);
  assert.equal(snapshots.at(-1).timerRemainingMs, 870_000);
  instance.fixedTime = audioEnd - 30;
  t.mock.timers.setTime(timerEndsAt - 30_000);
  window.dispatchEvent(new Event('pageshow'));
  const previousEvents = param.events.length;
  audio.setVolume(0.24);
  audio.setStillEqLow(-2);
  assert.equal(param.events.length, previousEvents);
  audio.extendTimer();
  const updated = param.events.slice(previousEvents);
  assert.equal(updated[1][0], 'anchor');
  assert.ok(Math.abs(updated[1][1] - 0.5 ** 1.66) < 0.0001);
  assert.deepEqual(updated[2], ['ramp', 1, instance.currentTime + START_FADE_TIME]);
  assert.deepEqual(updated.at(-1), ['ramp', 0, audioEnd + 900]);
  assert.equal(audio.getState().timerEndsAt, timerEndsAt + 900_000);
  assert.equal(audio.getState().timerHours, 0.25);
  assert.equal(audio.getState().timerFadeSeconds, 60);
});

test('colour and recovery retain a partly elapsed timer fade, then overdue wake stops it', async t => {
  const audio = await freshAudio();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => audio.stop(false));
  audio.setTimerHours(0.25);
  await playWithMockClock(audio, t);
  const { timerEndsAt } = audio.getState();
  const param = instance.gainNodes[1].gain;
  const audioEnd = param.events.at(-1)[2];
  instance.fixedTime = audioEnd - 30;
  t.mock.timers.setTime(timerEndsAt - 30_000);
  audio.setType('white');
  instance.fixedTime += 0.16;
  await tick(t, 160);
  const colourRiseEnd = instance.currentTime + TYPE_SWITCH_FADE_IN;
  const colourRise = param.events.findLast(event => event[2] === colourRiseEnd);
  assert.ok(colourRise[1] > 0 && colourRise[1] < 0.5 ** 1.66);
  assert.deepEqual(param.events.at(-1), ['ramp', 0, audioEnd]);

  deferResume = true;
  instance.changeState('interrupted');
  t.mock.timers.setTime(timerEndsAt - 10_000);
  instance.changeState('running');
  await tick(t);
  instance.fixedTime += 0.01;
  await tick(t, 32);
  const recoveryEnd = instance.currentTime + 0.2;
  const recoveryRise = param.events.findLast(event => event[2] === recoveryEnd);
  assert.ok(recoveryRise[1] > 0 && recoveryRise[1] < 0.06);
  assert.equal(param.events.at(-1)[1], 0);
  assert.ok(Math.abs(param.events.at(-1)[2] - (instance.currentTime + 9.968)) < 1e-8);
  assert.equal(audio.getState().timerEndsAt, timerEndsAt);

  t.mock.timers.setTime(timerEndsAt + 1);
  window.dispatchEvent(new Event('pageshow'));
  assert.equal(audio.getState().status, 'Sleep timer ended');
  assert.equal(audio.getState().timerEndsAt, 0);
  assert.equal(instance.sources.at(-1).stopped, true);
  assert.equal(instance.suspendCalls, 1);
  instance.changeState('running');
  assert.equal(audio.getIsPlaying(), false);
});

test('diagnostics observers receive immutable events and the current loop position', async t => {
  const audio = await freshAudio();
  t.after(() => audio.stop(false));
  const events = [];
  const stopThrowing = audio.subscribePlaybackEvents(() => { throw new Error('broken diagnostics observer'); });
  const unsubscribe = audio.subscribePlaybackEvents(event => events.push(event));
  assert.equal(audio.getNoiseLoopPosition(), null);

  const starting = audio.play();
  instance.onBuffer = () => { instance.fixedTime = 1; };
  await starting;
  assert.equal(audio.getIsPlaying(), true);
  assert.deepEqual(events.map(entry => entry.event).filter(event => event === 'source-start'), ['source-start']);
  assert(events.every(Object.isFrozen));
  assert.equal(audio.getNoiseLoopPosition(), 0);
  instance.fixedTime = 15.5;
  assert.equal(audio.getNoiseLoopPosition(), 2.5);

  const recorded = events.length;
  unsubscribe();
  stopThrowing();
  audio.stop(false);
  assert.equal(audio.getNoiseLoopPosition(), null);
  assert.equal(events.length, recorded);
});
