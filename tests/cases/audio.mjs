import { assert, assertEqual, clickPlay, storage, until } from '../lib/helpers.mjs';

let renderId = 0;

/** Render the product graph with the pre-shaper signal on the second channel. */
export async function renderEqGraph({
  type, volume, eq = [0, 0, 0], seed = 1, seconds = 13, step, inputScale = 0.5,
}) {
  const sampleRate = 48000;
  const context = new OfflineAudioContext(2, seconds * sampleRate, sampleRate);
  const gainNodes = [];
  const createGain = context.createGain.bind(context);
  context.createGain = () => {
    const node = createGain();
    gainNodes.push(node);
    return node;
  };
  let shaper;
  const createWaveShaper = context.createWaveShaper.bind(context);
  context.createWaveShaper = () => (shaper = createWaveShaper());
  let preparationMs;
  const createBuffer = context.createBuffer.bind(context);
  const createSource = context.createBufferSource.bind(context);
  let bufferAt;
  context.createBuffer = (...args) => {
    bufferAt = performance.now();
    return createBuffer(...args);
  };
  context.createBufferSource = () => {
    const source = createSource();
    const start = source.start.bind(source);
    source.start = (...args) => {
      preparationMs = performance.now() - bufferAt;
      return start(...args);
    };
    return source;
  };

  const audio = await import(`/js/audio.js?eq-render=${renderId++}`);
  const setBands = [audio.setStillEqLow, audio.setStillEqMid, audio.setStillEqHigh];
  const originalContext = window.AudioContext;
  const random = Math.random;
  const simulateRunning = () => Object.defineProperty(context, 'state', {
    configurable: true, value: 'running',
  });
  window.AudioContext = function () { return context; };
  simulateRunning();
  // The live transport checks that its clock advances before starting a source.
  // Offline rendering starts later, so give setup a near-zero advancing clock.
  const setupStart = performance.now();
  Object.defineProperty(context, 'currentTime', {
    configurable: true, get: () => (performance.now() - setupStart) / 1e9,
  });
  Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  try {
    audio.setTimerHours(0);
    audio.setType(type);
    audio.setVolume(volume);
    setBands.forEach((set, i) => set(eq[i]));
    await audio.play();
  } finally {
    Math.random = random;
    window.AudioContext = originalContext;
    delete context.state;
    delete context.currentTime;
  }

  shaper.disconnect();
  const merger = context.createChannelMerger(2);
  shaper.connect(merger, 0, 0);
  gainNodes[1].connect(merger, 0, 1);
  merger.connect(context.destination);

  const suspended = step && context.suspend(step.at);
  const rendering = context.startRendering();
  if (suspended) {
    await suspended;
    simulateRunning();
    try {
      for (const [band, gain] of step.changes) setBands[band](gain);
    } finally {
      delete context.state;
      await context.resume();
    }
  }
  const rendered = await rendering;
  const trim = gainNodes[0].gain.value / Math.fround(volume * inputScale);
  audio.stop(false);
  return {
    pre: rendered.getChannelData(1).map(sample => sample / inputScale),
    post: rendered.getChannelData(0),
    trim, preparationMs, curve: shaper.curve, oversample: shaper.oversample,
  };
}

/** Measure a peak over a common sample range in original signal units. */
export function signalPeak(samples, start = 0) {
  let peak = 0;
  for (let i = start; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  return peak;
}

/** Render a full loop in each corner, plus a separate flat unity control. */
export async function scanEqCorners(type, seeds, inputScale = 0.5) {
  const rows = [];
  for (const volume of [0.22, 0.5, 1]) {
    for (const low of [-12, 0, 12]) for (const mid of [-12, 0, 12]) for (const high of [-12, 0, 12]) {
      const eq = [low, mid, high];
      for (const seed of seeds) {
        const { pre, post, trim } = await renderEqGraph({ type, volume, eq, seed, inputScale });
        rows.push({ type, volume, eq, seed, pre: signalPeak(pre), post: signalPeak(post), trim });
      }
    }
  }
  return rows;
}

/** Compare transitions and settled endpoints over the same source samples. */
export async function scanEqSteps(type, band) {
  const results = [];
  for (const volume of [0.5, 1]) for (const seed of [1, 2, 3]) {
    const base = { type, volume, seed, seconds: 2 };
    const at = 1;
    const offset = at * 48000 - 128;
    const eq = gain => [0, 0, 0].map((value, i) => i === band ? gain : value);
    const settled = new Map();
    for (const gain of [-12, 0, 12]) {
      const { pre } = await renderEqGraph({ ...base, eq: eq(gain) });
      settled.set(gain, signalPeak(pre, offset));
    }
    for (const [from, to] of [[-12, 12], [12, -12], [0, 12], [12, 0]]) {
      const { pre } = await renderEqGraph({ ...base, eq: eq(from), step: { at, changes: [[band, to]] } });
      const reference = Math.max(settled.get(from), settled.get(to));
      const peak = signalPeak(pre, offset);
      results.push({ volume, seed, from, to, db: 20 * Math.log10(peak / reference) });
    }
  }
  return results;
}

/** Register the playback browser cases. */
export function registerPlaybackCases(test) {
  test('all six noise colours are wired, exclusive and persisted', async page => {
    const types = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.type-btn'), b => b.dataset.type));
    const expected = await page.evaluate(async () =>
      (await import('/js/constants.js')).NOISE_TYPES);
    assertEqual(types.join(','), expected.join(','),
      'the type buttons and NOISE_TYPES must agree, in order — app.js binds from data-type');
    const generators = await page.evaluate(async () =>
      Object.keys((await import('/js/noise.js')).GENERATORS));
    assertEqual(generators.sort().join(','), [...expected].sort().join(','),
      'GENERATORS and NOISE_TYPES must contain the same colours — fallback audio can otherwise hide a missing generator');

    for (const type of ['green', 'fan', 'rain']) {
      await page.click(`.type-btn[data-type="${type}"]`);
      await page.waitForTimeout(120);
      assertEqual(await page.getAttribute(`.type-btn[data-type="${type}"]`, 'aria-pressed'), 'true',
        `${type} should read pressed after selecting it`);
      const pressed = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.type-btn'))
          .filter(b => b.getAttribute('aria-pressed') === 'true').length);
      assertEqual(pressed, 1, `exactly one colour may read pressed, ${type} left ${pressed}`);
      assertEqual(await storage(page, 'complexNoise_type'), type, `${type} should persist`);
    }

    await page.reload({ waitUntil: 'load' });
    assertEqual(await page.getAttribute('.type-btn[data-type="rain"]', 'aria-pressed'), 'true',
      'the persisted colour should be restored on load');
  });

  test('every colour survives a real cross-fade through the audio graph', async page => {
    // setType() builds a fresh 12 s buffer inside a 150 ms dip, so this is where a
    // generator that throws, or fills the buffer with NaN, actually surfaces.
    // The play button animates forever and never satisfies Playwright's
    // actionability check, hence force.
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 5000, 'initial noise must start');

    const order = await page.evaluate(async () => {
      window.readPlaybackDiagnostics = (await import('/js/audio.js')).getPlaybackDiagnostics;
      const { NOISE_TYPES } = await import('/js/constants.js');
      const initial = window.complexNoiseStill.getAudioState().type;
      return [initial, ...NOISE_TYPES.filter(type => type !== initial)];
    });
    let starts = 1;
    for (const type of order) {
      await page.locator(`.type-btn[data-type="${type}"]`).evaluate(button => button.click());
      await until(page, ({ type, starts }) => {
        const state = window.complexNoiseStill.getAudioState();
        const diagnostics = window.readPlaybackDiagnostics();
        return state.isPlaying && state.status.toLowerCase() === `${type} noise playing`
          && diagnostics.events.filter(({ event }) => event === 'source-start').length === starts;
      }, 5000, `${type} must finish switching and keep playing`, { type, starts });
      starts++;
    }

    assertEqual(page.errors.length, 0, `switching colours reported errors: ${page.errors.join(' | ')}`);
    const state = await page.evaluate(async () => (await import('/js/audio.js')).getState());
    assertEqual(state.isPlaying, true, 'playback should have survived six colour changes');
    assertEqual(state.type, order[order.length - 1], 'the last colour clicked should be current');
    assert(/rain/i.test(state.status), `status should name the current colour, got "${state.status}"`);
  });

  test('rapid colour changes coalesce and cannot replace a resumed source', async page => {
    // Count real generated AudioBuffers. Before the timer was made cancellable,
    // three quick clicks generated three full 12 s buffers, and a colour timeout
    // that survived pause → play replaced the newly resumed source.
    await page.evaluate(() => {
      window.noiseBufferCount = 0;
      const createBuffer = window.AudioContext.prototype.createBuffer;
      window.AudioContext.prototype.createBuffer = function (...args) {
        window.noiseBufferCount++;
        return createBuffer.apply(this, args);
      };
    });

    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 5000, 'initial noise must start');
    assertEqual(await page.evaluate(() => window.noiseBufferCount), 1,
      'starting playback should build exactly one noise buffer');

    // Driven from inside the page rather than over three `page.click` round
    // trips. The window under test is the 160 ms colour dip, and a Playwright
    // click costs a CDP round trip that is far from free on a loaded machine — so
    // the old version was really asserting "the harness can land three clicks in
    // 160 ms", which stops being true the moment anything else is running. The
    // clicks are real `click()` calls on the real buttons; only the latency of
    // asking for them from Node has been removed.
    await page.evaluate(() => {
      for (const type of ['green', 'fan', 'rain']) {
        document.querySelector(`.type-btn[data-type="${type}"]`).click();
      }
    });
    await until(page, () => window.noiseBufferCount >= 2
      && window.complexNoiseStill.getAudioState().status === 'Rain noise playing',
      5000, 'the coalesced colour must finish switching');
    assertEqual(await page.evaluate(() => window.noiseBufferCount), 2,
      'rapid colour clicks should coalesce into one replacement buffer');

    // Same reasoning: a pause and an immediate resume have to happen inside the
    // pending switch's own 160 ms timeout for this to be testing anything.
    await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      document.querySelector('.type-btn[data-type="green"]').click();
      await wait(40);
      document.getElementById('playBtn').click();
      await wait(40);
      document.getElementById('playBtn').click();
    });
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 5000, 'resumed noise must start');
    // Let any stale callback run past the previous dip before counting allocations.
    await page.waitForTimeout(450);

    assertEqual(await page.evaluate(() => window.noiseBufferCount), 3,
      'a colour timeout from before pause must not replace the newly resumed source');
    const state = await page.evaluate(async () => (await import('/js/audio.js')).getState());
    assertEqual(state.isPlaying, true, 'playback should remain active after pause and immediate resume');
    assertEqual(state.type, 'green', 'the selected colour should survive pause and immediate resume');
  });

  test('a failed colour allocation restores the previous selection and can retry', async page => {
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 3000, 'playback starts');
    await page.evaluate(() => {
      const original = window.AudioContext.prototype.createBuffer;
      window.AudioContext.prototype.createBuffer = function () {
        window.AudioContext.prototype.createBuffer = original;
        throw new Error('injected allocation failure');
      };
      document.querySelector('.type-btn[data-type="white"]').click();
    });
    await until(page, () => /Colour change failed/.test(window.complexNoiseStill.getAudioState().status),
      3000, 'failure is reported');
    const failed = await page.evaluate(async () => ({
      state: (await import('/js/audio.js')).getState(),
      stored: localStorage.getItem('complexNoise_type'),
    }));
    assertEqual(failed.state.type, 'brown', 'selection rolls back');
    assertEqual(failed.stored, 'brown', 'persisted selection rolls back');
    assertEqual(failed.state.isPlaying, true, 'transport remains active');
    assertEqual(page.errors.length, 0, 'the callback handles the failure');
    await page.locator('.type-btn[data-type="white"]').evaluate(button => button.click());
    await until(page, () => /White noise playing/.test(window.complexNoiseStill.getAudioState().status),
      8000, 'retry starts and reports the white noise source');
  });

  test('timer status stays accurate through a colour switch and disabling', async page => {
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 3000, 'playback starts');
    const deadline = await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      window.__timerTestAudio = audio;
      audio.setTimerHours(1);
      const deadline = Date.now() + audio.getTimerRemainingMs();
      document.querySelector('.type-btn[data-type="white"]').click();
      return deadline;
    });
    await until(page, () => {
      const { status, type } = window.complexNoiseStill.getAudioState();
      return status === 'White noise playing · timer on' && type === 'white';
    }, 3000, 'timer remains visible');
    // Wait for the actual replacement, not just the immediate selection.
    await until(page, () => window.__timerTestAudio.getPlaybackDiagnostics().events
      .filter(event => event.event === 'source-start').length === 2, 3000, 'replacement starts');
    const after = await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      const deadline = Date.now() + audio.getTimerRemainingMs();
      const status = audio.getState().status;
      const timer = document.getElementById('timer');
      timer.value = '0';
      timer.dispatchEvent(new Event('input', { bubbles: true }));
      return { deadline, status, primary: document.getElementById('status').textContent,
        mini: document.getElementById('minimisedStatus').textContent };
    });
    assert(Math.abs(after.deadline - deadline) < 20, 'colour switch must preserve the deadline');
    assertEqual(after.status, 'White noise playing · timer on', 'the timer status names the new playing colour');
    assertEqual(after.primary, 'White noise playing', 'primary status reflects disabled timer');
    assertEqual(after.mini, after.primary, 'mini status follows the same snapshot');
  });

  test('volume migration preserves first Play gain and renders the cubic range position', async page => {
    await page.addInitScript(() => {
      const createGain = window.AudioContext.prototype.createGain;
      window.volumeNodes = [];
      window.AudioContext.prototype.createGain = function () {
        const node = createGain.call(this);
        window.volumeNodes.push(node);
        return node;
      };
    });
    for (const [stored, gain] of [
      [null, 0.22], ['22', 0.22], ['-3', 0.22], ['abc', 0.22],
      ['0', 0], ['0.22', 0.22], ['0.5', 0.5], ['1', 1],
    ]) {
      await page.evaluate(value => {
        localStorage.removeItem('complexNoise_volumeCubicV1');
        if (value === null) localStorage.removeItem('complexNoise_volume');
        else localStorage.setItem('complexNoise_volume', value);
      }, stored);
      await page.reload({ waitUntil: 'load' });
      await clickPlay(page);
      await until(page, () => window.complexNoiseStill.getAudioState().isPlaying,
        5000, 'first Play starts');
      const result = await page.evaluate(() => {
        const slider = document.getElementById('volume');
        return {
          value: slider.valueAsNumber,
          aria: slider.getAttribute('aria-valuenow'),
          text: slider.getAttribute('aria-valuetext'),
          gain: window.complexNoiseStill.getAudioState().volume,
          nodeGain: window.volumeNodes[0].gain.value,
        };
      });
      const percent = Math.round(Math.cbrt(gain) * 100);
      assertEqual(result.gain, gain, `linear gain for ${stored}`);
      assertEqual(result.nodeGain, Math.fround(gain * 0.5), `first Play listening stage for ${stored}`);
      assertEqual(result.value, percent / 100, `range position for ${stored}`);
      assertEqual(Number(result.aria), result.value, 'ARIA numeric value follows range');
      assertEqual(result.text, `${percent} percent`, 'ARIA text follows range');
    }

    const slider = page.locator('#volume');
    await slider.fill('0.5');
    assertEqual(await slider.getAttribute('aria-valuetext'), '50 percent', 'live range input updates ARIA');
    assertEqual(await page.evaluate(() => window.complexNoiseStill.getAudioState().volume),
      0.125, 'live half-travel input selects 0.125 linear gain');
    await until(page, () => Math.abs(window.volumeNodes[0].gain.value - 0.0625) < 0.0001,
      3000, 'live listening stage settles at the half-travel gain');
  });

  test('audio recovery resumes the existing loop after context suspension', async page => {
    await clickPlay(page);
    // In Firefox, the click can return before the initial resume completes.
    await until(page, () => window.complexNoiseStill.getAudioState().isPlaying,
      5000, 'initial playback is active');
    const before = await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      audio.setTimerHours(1);
      window.didRecover = () => audio.getPlaybackDiagnostics().events
        .some(event => event.event === 'recovery-confirmed' && event.contextState === 'running');
      const earliest = Date.now();
      const remaining = audio.getTimerRemainingMs();
      const latest = Date.now();
      await audio.getAudioContext().suspend();
      return { earliest: earliest + remaining, latest: latest + remaining, remaining };
    });
    assert(before.remaining > 0, 'playback has an armed timer before recovery');
    await until(page, () => window.didRecover(),
      5000, 'the suspended context should recover without a visibility change');
    const result = await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      await audio.play();
      const earliest = Date.now();
      const remaining = audio.getTimerRemainingMs();
      const latest = Date.now();
      return { state: audio.getState(), earliest: earliest + remaining, latest: latest + remaining,
        diagnostics: audio.getPlaybackDiagnostics() };
    });
    assertEqual(result.state.isPlaying, true, 'playback intent survives an interruption');
    assertEqual(result.diagnostics.contextState, 'running', 'context resumes');
    assertEqual(result.diagnostics.events.filter(event => event.event === 'source-start').length, 1,
      'resume and repeated play keep the native loop');
    assert(result.earliest <= before.latest && result.latest >= before.earliest,
      'recovery must preserve the absolute sleep deadline');
  });

  test('audio recovery accepts one trusted gesture while resume is pending', async page => {
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getAudioState().isPlaying,
      5000, 'initial playback is active');
    await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      const context = audio.getAudioContext();
      const resume = context.resume.bind(context);
      window.didRecover = () => audio.getPlaybackDiagnostics().events
        .some(event => event.event === 'recovery-confirmed');
      window.recoveryCalls = 0;
      context.resume = () => {
        window.recoveryCalls++;
        return window.recoveryCalls === 1 ? new Promise(() => {}) : resume();
      };
      await context.suspend();
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a' }));
    });
    await until(page, () => window.recoveryCalls === 1, 5000, 'automatic recovery begins');
    for (const key of ['Escape', 'Shift', 'Control']) await page.keyboard.press(key);
    assertEqual(await page.evaluate(() => window.recoveryCalls), 1,
      'Escape and bare modifiers do not consume the recovery gesture');
    await page.keyboard.press('a');
    await page.mouse.click(1, 1);
    await until(page, () => window.didRecover(), 5000, 'trusted key press recovers audio');
    assertEqual(await page.evaluate(() => window.recoveryCalls), 2,
      'synthetic input and subsequent gestures do not duplicate recovery');
  });

  test('brown and white noise render native loops without inserted silence at common sample rates', async page => {
    const results = await page.evaluate(async () => {
      const { generateNoiseBuffer } = await import('/js/noise.js');
      const results = [];
      for (const type of ['brown', 'white']) for (const sampleRate of [44100, 48000, 96000]) {
        const length = sampleRate * 12;
        const ctx = new OfflineAudioContext(1, length * 3 + 128, sampleRate);
        const buffer = generateNoiseBuffer(ctx, type);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.loop = true;
        source.connect(ctx.destination);
        source.start();
        const output = (await ctx.startRendering()).getChannelData(0);
        const input = buffer.getChannelData(0);
        let maxError = 0;
        let minimumWindowRms = Infinity;
        for (let offset = 0; offset < output.length; offset += 128) {
          const end = Math.min(output.length, offset + 128);
          let energy = 0;
          for (let i = offset; i < end; i++) {
            maxError = Math.max(maxError, Math.abs(output[i] - input[i % length]));
            energy += output[i] * output[i];
          }
          minimumWindowRms = Math.min(minimumWindowRms, Math.sqrt(energy / (end - offset)));
        }
        results.push({ type, sampleRate, maxError, minimumWindowRms });
      }
      return results;
    });
    for (const result of results) {
      assert(result.maxError < 1e-6, `${result.type} ${result.sampleRate} Hz loop changed generated samples`);
      assert(result.minimumWindowRms > 0.005,
        `${result.type} ${result.sampleRate} Hz has a near-silent render quantum`);
    }
  });

  test('soft ceiling stays linear below the knee and rounds peaks through two original units', async page => {
    const { curve, oversample, trim, nearFlatTrim, postPeak } = await page.evaluate(async () => {
      const { renderEqGraph, signalPeak } = await import('/tests/cases/audio.mjs');
      const { post, curve, oversample, trim } = await renderEqGraph({ type: 'brown', volume: 1 });
      const nearFlat = await renderEqGraph({ type: 'brown', volume: 1, eq: [0.001, 0, 0] });
      return { curve: [...curve], oversample, trim, nearFlatTrim: nearFlat.trim, postPeak: signalPeak(post) };
    });
    assertEqual(oversample, 'none', 'shaper oversampling');
    assertEqual(trim, 1, 'flat EQ keeps the natural peaks');
    assert(nearFlatTrim > 0.999 && nearFlatTrim <= 1, 'trim approaches unity at flat EQ');
    assert(postPeak > 0.8 && postPeak <= 0.900001, `flat brown should reach the shoulder, got ${postPeak}`);
    const midpoint = (curve.length - 1) / 2;
    assertEqual(curve[midpoint + midpoint / 4], 0.5, 'linear at 0.5 original units');
    assert(Math.abs(curve.at(-1) - 0.9) < 1e-6 && Math.abs(curve[0] + 0.9) < 1e-6,
      'the curve has a ceiling of ±0.9');
    assert(curve[midpoint * 1.5] < curve[midpoint * 1.75], 'the shoulder continues beyond 1 original unit');
  });

  for (const type of ['brown', 'pink', 'white', 'green', 'fan', 'rain']) {
    test(`EQ corners keep ${type} within the seeded and output peak limits`, async page => {
      const rows = await page.evaluate(async type => {
        const { renderEqGraph, scanEqCorners, signalPeak } = await import('/tests/cases/audio.mjs');
        const corners = await scanEqCorners(type, [1]);
        const additionalPeaks = [];
        for (const seed of [7, 20261130]) {
          const { post } = await renderEqGraph({ type, volume: 1, eq: [12, 12, 12], seed });
          additionalPeaks.push({ seed, peak: signalPeak(post) });
        }
        return { corners, additionalPeaks };
      }, type);
      for (const { volume, eq, pre, post, trim } of rows.corners) {
        const label = `${type} EQ ${eq.join('/')} at volume ${volume}`;
        if (eq.every(gain => gain === 0)) {
          assertEqual(trim, 1, `${label} unity trim`);
        } else {
          // This bound is for seed 1 only. Other buffers can exceed 1.0
          // before the shaper, whose output ceiling applies to every seed.
          assert(pre <= 1, `${label}, seed 1 reached ${pre} before the shaper`);
        }
        assert(post > 0 && post <= 0.900001, `${label} has an invalid destination peak of ${post}`);
      }
      for (const { seed, peak } of rows.additionalPeaks) {
        assert(peak > 0 && peak <= 0.900001, `${type} all bands +12, seed ${seed} reached ${peak} at the output`);
      }
    });
  }

  for (const [type, band] of [['brown', 0], ['green', 1], ['white', 2]]) {
    test(`EQ steps on ${type} stay within 0.5 dB of the louder settled pre-shaper peak`, async page => {
      const results = await page.evaluate(async ({ type, band }) => {
        const { scanEqSteps } = await import('/tests/cases/audio.mjs');
        return scanEqSteps(type, band);
      }, { type, band });
      for (const { volume, seed, from, to, db } of results) {
        assert(db <= 0.5, `${type} band ${band} ${from}→${to} dB at volume ${volume}, seed ${seed}: peak ${db.toFixed(3)} dB above reference`);
      }
    });
  }

  test('every colour is level-matched, has headroom, and loops without a seam', async page => {
    // Three separate regressions live here, all of them things you only notice
    // hours in, which is exactly when this app is being used:
    //
    //  - Loudness. Matching on raw RMS put the first cut of green +4.3 dB and rain
    //    +2.5 dB above the rest, so changing colour at 3 a.m. made the room louder.
    //    The measure is A-weighted, because where the energy sits matters as much
    //    as how much of it there is.
    //  - Headroom. A noise this long peaks near 5.15x its RMS. green, fan and rain
    //    all peaked over 1.0 on the first cut.
    //  - The loop seam. A filter started from zero state steps at every wrap;
    //    brown's step was 1.7x larger than anything else in its own signal, every
    //    twelve seconds. The generators run a second pass over the head of the
    //    sequence to carry the state round, and the test for it is that the wrap
    //    looks like ordinary noise rather than like an edit.
    const report = await page.evaluate(async () => {
      const { GENERATORS, generateNoiseBuffer } = await import('/js/noise.js');

      // A-weighting as a cascade of one-pole sections, accumulated in scalars so
      // no intermediate arrays are needed. Only ratios between colours are used,
      // so the 1 kHz normalisation cancels and is left out.
      const aWeightedRms = (x, count, sr) => {
        const hp = f => 1 / (1 + Math.tan(Math.PI * f / sr));
        const lp = f => { const w = Math.tan(Math.PI * f / sr); return w / (1 + w); };
        const h = [hp(20.598997), hp(20.598997), hp(107.65265), hp(737.86223)];
        const l = [lp(12194.217), lp(12194.217)];
        const xp = [0, 0, 0, 0], yp = [0, 0, 0, 0], ls = [0, 0];
        let sum = 0;
        for (let i = 0; i < count; i++) {
          let v = x[i];
          for (let k = 0; k < 4; k++) {
            const out = h[k] * (v - xp[k] + yp[k]);
            xp[k] = v; yp[k] = out; v = out;
          }
          for (let k = 0; k < 2; k++) { ls[k] += l[k] * (v - ls[k]); v = ls[k]; }
          // Skip the filter's own settling time.
          if (i > sr / 10) sum += v * v;
        }
        return Math.sqrt(sum / (count - sr / 10));
      };

      const out = {};
      const ctx = new OfflineAudioContext(1, 128, 48000);
      for (const name of Object.keys(GENERATORS)) {
        const d = generateNoiseBuffer(ctx, name).getChannelData(0);
        const n = d.length;

        let peak = 0, sum = 0, finite = true;
        for (let i = 0; i < n; i++) {
          const v = d[i];
          if (!Number.isFinite(v)) { finite = false; break; }
          const a = v < 0 ? -v : v;
          if (a > peak) peak = a;
          sum += v * v;
        }

        // The wrap step, judged against how far this signal moves between
        // adjacent samples anyway — an absolute threshold would be meaningless
        // across colours as different as brown and white.
        const sample = new Float32Array(40000);
        for (let i = 0; i < sample.length; i++) {
          const diff = d[i + 200000] - d[i + 199999];
          sample[i] = diff < 0 ? -diff : diff;
        }
        sample.sort();

        out[name] = {
          finite,
          rms: Math.sqrt(sum / n),
          peak,
          aRms: aWeightedRms(d, 48000 * 4, 48000),
          wrapStep: Math.abs(d[0] - d[n - 1]),
          ownP999: sample[Math.floor(sample.length * 0.999)],
        };
      }
      return out;
    });

    const centre = (report.brown.aRms + report.pink.aRms) / 2;
    for (const [name, m] of Object.entries(report)) {
      assert(m.finite, `${name} produced a non-finite sample — that is silence or a scream, never both`);
      assert(m.rms > 0.05, `${name} is effectively silent (rms ${m.rms.toFixed(4)})`);

      const level = 20 * Math.log10(m.aRms / centre);
      assert(Math.abs(level) <= 2,
        `${name} sits ${level.toFixed(2)} dB from the brown/pink centre, outside the ±2 dB window`);

      // Headroom is judged on RMS, not on the measured peak. The peak of a noise
      // sequence is a statistical maximum that moves several percent between
      // buffers, so asserting on it directly is either flaky or too loose to catch
      // anything. RMS over 576k samples is stable to a fraction of a percent, and
      // a Gaussian sequence this long peaks near 5.15x it. White is the exception:
      // it is uniform and hard-bounded, so its own peak is the honest figure.
      const expectedPeak = name === 'white' ? m.peak : m.rms * 5.15;
      assert(expectedPeak <= 1.15,
        `${name} has too little headroom: rms ${m.rms.toFixed(4)} implies a peak near `
        + `${expectedPeak.toFixed(3)} (measured ${m.peak.toFixed(3)} this run) — lower its gain`);

      // The wrap step is itself one random draw, so it is given a little room
      // above the 99.9th percentile. Brown's seam before the fix was 1.7x that
      // percentile, so the margin costs nothing in detection.
      assert(m.wrapStep <= m.ownP999 * 1.25,
        `${name} has an audible loop seam: the wrap steps ${m.wrapStep.toFixed(4)}, `
        + `beyond the ${m.ownP999.toFixed(4)} it moves between adjacent samples anywhere else`);
    }
  });
}

/** Register the wake lock and timer browser cases. */
export function registerWakeLockAndTimerCases(test) {
  test('the wake lock is released when playback stops during the request', async page => {
    // `navigator.wakeLock.request()` is asynchronous, and pressing play then pause
    // inside that gap used to strand the lock: stop() released a handle that was
    // still null, and the request then installed itself into the same variable
    // with nothing left to ever let go of it. On a phone that is a screen lit all
    // night over silent audio.
    //
    // The real API is stubbed rather than driven, because the outcome under test
    // is what *this* code does with a slow grant — a genuine wake lock resolves
    // too fast to reproduce the race, and is refused outright in headless.
    await page.addInitScript(() => {
      window.__wake = { requests: 0, released: 0, resolve: null };
      Object.defineProperty(navigator, 'wakeLock', {
        configurable: true,
        value: {
          request: () => new Promise(resolve => {
            window.__wake.requests++;
            window.__wake.resolve = () => resolve({
              release: () => { window.__wake.released++; return Promise.resolve(); },
              addEventListener: () => {},
            });
          }),
        },
      });
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.complexNoiseStill, null, { timeout: 15000 });

    // Play, then pause before the browser grants the lock.
    await clickPlay(page);
    await until(page, () => window.__wake.requests === 1, 3000, 'play should have requested a wake lock');
    await clickPlay(page);
    assertEqual(await page.evaluate(() => window.complexNoiseStill.getIsPlaying()), false,
      'playback should be stopped before the lock is granted');

    // Now let the request resolve into a stopped player.
    await page.evaluate(() => window.__wake.resolve());
    await until(page, () => window.__wake.released === 1, 3000,
      'a wake lock granted after playback stopped must be released, not stranded');
  });

  test('sleep timer restore and setter enforce the slider range and scheduler limit', async page => {
    for (const [stored, expected] of [
      ['1e300', 10], ['700', 10], ['596.6', 10], ['Infinity', 0], ['-2', 0], ['1.26', 1.25], ['10', 10],
    ]) {
      await page.evaluate(value => localStorage.setItem('complexNoise_timer', value), stored);
      await page.reload({ waitUntil: 'load' });
      await until(page, () => window.complexNoiseStill, 3000, 'app boots after timer restore');
      const restored = await page.evaluate(() => ({
        hours: window.complexNoiseStill.getAudioState().timerHours,
        slider: Number(document.getElementById('timer').value),
      }));
      assertEqual(restored.hours, expected, `stored timer ${stored}`);
      assertEqual(restored.slider, expected, `slider matches restored timer ${stored}`);
    }

    await page.evaluate(() => {
      window.__timerDelays = [];
      const set = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) => {
        if (ms >= 30_000) window.__timerDelays.push(ms);
        return set(fn, ms, ...args);
      };
    });
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 3000, 'playback starts');
    const values = await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      const [initialDelay] = window.__timerDelays;
      window.__timerDelays.length = 0;
      const now = Date.now;
      try {
        Date.now = () => now() - 3e9;
        document.dispatchEvent(new Event('visibilitychange'));
      } finally {
        Date.now = now;
      }
      audio.setTimerHours(Infinity);
      const disabled = { hours: audio.getTimerHours(), remaining: audio.getTimerRemainingMs(),
        slider: document.getElementById('timer').value };
      window.dispatchEvent(new Event('pagehide'));
      const storedOff = localStorage.getItem('complexNoise_timer');
      audio.setTimerHours('1.26');
      window.dispatchEvent(new Event('pagehide'));
      return { initialDelay, disabled, storedOff, hours: audio.getTimerHours(),
        storedRounded: localStorage.getItem('complexNoise_timer'), delays: window.__timerDelays };
    });
    assertEqual(values.disabled.hours, 0, 'non-finite setter input turns timer off');
    assertEqual(values.disabled.remaining, 0, 'non-finite input clears the deadline');
    assertEqual(values.disabled.slider, '0', 'timer slider shows off');
    assertEqual(values.storedOff, '0', 'non-finite input persists the off value');
    assertEqual(values.hours, 1.25, 'setter rounds to the nearest quarter-hour');
    assertEqual(values.storedRounded, '1.25', 'rounded value is persisted');
    assertEqual(values.initialDelay, 30_000, 'ten hours arms a 30 second countdown update');
    assertEqual(values.delays.join(','), '30000,30000',
      'timer delays stay in range even when the system clock moves backwards');
  });

  test('timer preferences survive reload without arming a deadline', async page => {
    await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      audio.setTimerHours(1.26);
      audio.setTimerStopAt('06:30');
      audio.setTimerFadeSeconds(500);
      window.dispatchEvent(new Event('pagehide'));
    });
    await page.reload({ waitUntil: 'load' });
    const { timerHours, timerStopAt, timerFadeSeconds, timerEndsAt } = await page.evaluate(
      () => window.complexNoiseStill.getAudioState());
    assertEqual(timerHours, 1.25, 'duration preference survives clock mode and reload');
    assertEqual(timerStopAt, '06:30', 'local clock preference restored');
    assertEqual(timerFadeSeconds, 300, 'clamped fade preference restored');
    assertEqual(timerEndsAt, 0, 'an active deadline is session-only');
    const cleared = await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      audio.setTimerStopAt('24:00');
      audio.setTimerFadeSeconds(0);
      return audio.getState();
    });
    assertEqual(cleared.timerStopAt, '', 'invalid time clears the clock preference');
    assertEqual(cleared.timerFadeSeconds, 10, 'fade has a ten second minimum');
  });

  test('native sleep timer envelope renders exact silence at its audio deadline', async page => {
    const render = await page.evaluate(async () => {
      const sampleRate = 48_000;
      const context = new OfflineAudioContext(1, 11 * sampleRate, sampleRate);
      const gains = [];
      const createGain = context.createGain.bind(context);
      context.createGain = () => {
        const node = createGain();
        gains.push(node);
        return node;
      };
      const audio = await import('/js/audio.js');
      const Context = window.AudioContext;
      const createSource = context.createBufferSource.bind(context);
      let sourceCreated = false;
      context.createBufferSource = () => {
        sourceCreated = true;
        return createSource();
      };
      const start = performance.now();
      window.AudioContext = function () { return context; };
      const now = new Date();
      now.setHours(0, 0, 50, 0);
      const wallClock = Date.now;
      Date.now = () => now.getTime();
      Object.defineProperty(context, 'state', { configurable: true, value: 'running' });
      Object.defineProperty(context, 'currentTime', {
        configurable: true, get: () => sourceCreated ? 128 / sampleRate : (performance.now() - start) / 1e9,
      });
      try {
        audio.setTimerStopAt('00:01');
        audio.setTimerFadeSeconds(10);
        await audio.play();
      } catch (err) {
        Date.now = wallClock;
        throw err;
      } finally {
        window.AudioContext = Context;
        delete context.state;
        delete context.currentTime;
      }

      // A constant source isolates the envelope from the procedural noise.
      const [volume, envelope] = gains;
      volume.disconnect();
      envelope.disconnect();
      const constant = context.createConstantSource();
      constant.connect(envelope);
      envelope.connect(context.destination);
      constant.start();
      try {
        const samples = (await context.startRendering()).getChannelData(0);
        const end = 10 * sampleRate + 128;
        return {
          mid: samples[end - 5 * sampleRate],
          before: samples[end - 1],
          after: samples[end],
          tailPeak: Math.max(...samples.subarray(end).map(Math.abs)),
        };
      } finally {
        audio.stop(false);
        Date.now = wallClock;
      }
    });
    assert(Math.abs(render.mid - 0.5 ** 1.66) < 0.001, `native midpoint follows the perceptual shape: ${JSON.stringify(render)}`);
    assert(render.before > 0, `audio is still fading at the sample before the deadline: ${JSON.stringify(render)}`);
    assertEqual(render.after, 0, 'gain reaches zero at the first sample on or after the deadline');
    assertEqual(render.tailPeak, 0, 'gain stays at zero without a JS expiry callback');
  });

  test('the sleep timer fires on its deadline, not on its setTimeout', async page => {
    // A backgrounded tab has its timers throttled to once a minute and a
    // suspended phone does not run them at all, so a one-hour sleep timer can come
    // back long overdue and still playing. The deadline is wall-clock, and coming
    // back to a visible page re-checks it.
    //
    // Time is moved rather than waited for: `Date.now` is offset from the page's
    // own clock so the test can put the device to sleep for two hours in a
    // millisecond.
    await page.addInitScript(() => {
      window.__skewMs = 0;
      const realNow = Date.now;
      Date.now = () => realNow() + window.__skewMs;
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.complexNoiseStill, null, { timeout: 15000 });

    await page.evaluate(() => {
      const el = document.getElementById('timer');
      el.value = '0.5';
      el.dispatchEvent(new Event('input'));
    });
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 3000, 'playback should have started');

    const armed = await page.evaluate(() => window.complexNoiseStill.getTimerRemainingMs());
    assert(armed > 29 * 60 * 1000 && armed <= 30 * 60 * 1000,
      `a half-hour timer should be armed for ~30 minutes, got ${Math.round(armed / 1000)}s`);

    // Twenty minutes of "suspend": due later, so nothing should happen yet.
    await page.evaluate(() => {
      window.__skewMs = 20 * 60 * 1000;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assertEqual(await page.evaluate(() => window.complexNoiseStill.getIsPlaying()), true,
      'a timer that is not due yet must not stop playback when the page comes back');

    // Now come back two hours later, long past the deadline. The setTimeout has
    // certainly not fired — only the deadline check can catch this.
    await page.evaluate(() => {
      window.__skewMs = 2 * 60 * 60 * 1000;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await until(page, () => !window.complexNoiseStill.getIsPlaying(), 3000,
      'a sleep timer that came due while the device slept must stop playback on return');
    assert(/timer ended/i.test(await page.evaluate(() => window.complexNoiseStill.getAudioState().status)),
      'the status should say the sleep timer ended');
  });

  test('Play can start a new session as an overdue sleep timer ends', async page => {
    await page.evaluate(async () => (await import('/js/audio.js')).setTimerHours(0.25));
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 12000, 'initial session starts');
    await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      // Deliver the overdue page return in the same turn as a trusted Play.
      document.getElementById('playBtn').addEventListener('click', () => {
        const overdue = audio.getState().timerEndsAt + 1;
        Date.now = () => overdue;
        window.dispatchEvent(new Event('pageshow'));
        window.expiredTimerStatus = audio.getState().status;
      }, { capture: true, once: true });
    });
    await clickPlay(page);
    assertEqual(await page.evaluate(() => window.expiredTimerStatus), 'Sleep timer ended', 'the old session ends');
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 12000, 'the same Play starts a new session');
    const remaining = await page.evaluate(() => window.complexNoiseStill.getTimerRemainingMs());
    assertEqual(remaining, 900000, 'the new session receives the configured duration');
  });
}
