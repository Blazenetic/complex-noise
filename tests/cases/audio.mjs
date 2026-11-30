import { assert, assertEqual, clickPlay, storage, until } from '../lib/helpers.mjs';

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
    await page.waitForTimeout(300);

    const order = await page.evaluate(async () =>
      (await import('/js/constants.js')).NOISE_TYPES);
    for (const type of order) {
      await page.click(`.type-btn[data-type="${type}"]`);
      await page.waitForTimeout(320);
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
    await page.waitForTimeout(250);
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
    await page.waitForTimeout(450);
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
    await page.click('.type-btn[data-type="white"]');
    await until(page, () => /White noise playing/.test(window.complexNoiseStill.getAudioState().status),
      3000, 'retry succeeds');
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
      return status.includes('timer 1h') && type === 'white';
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
    assert(/timer 1h/.test(after.status), 'completed switch must retain timer status');
    assertEqual(after.primary, 'White noise playing', 'primary status reflects disabled timer');
    assertEqual(after.mini, after.primary, 'mini status follows the same snapshot');
  });

  test('invalid stored volume uses the soft default and valid values survive reload', async page => {
    for (const [stored, expected] of [
      ['22', 0.22], ['1.5', 0.22], ['-3', 0.22], ['abc', 0.22], ['0', 0], ['0.73', 0.73], ['1', 1],
    ]) {
      await page.evaluate(value => localStorage.setItem('complexNoise_volume', value), stored);
      await page.reload({ waitUntil: 'load' });
      await until(page, () => window.complexNoiseStill, 3000, 'app boots after volume restore');
      assertEqual(await page.evaluate(() => window.complexNoiseStill.getAudioState().volume),
        expected, `stored volume ${stored}`);
    }
  });

  test('audio recovery resumes the existing loop after context suspension', async page => {
    await clickPlay(page);
    const remaining = await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      audio.setTimerHours(1);
      const remaining = audio.getTimerRemainingMs();
      await audio.getAudioContext().suspend();
      return remaining;
    });
    await until(page, async () => /interrupted/.test((await import('/js/audio.js')).getState().status),
      5000, 'context suspension should be visible in status');
    const result = await page.evaluate(async () => {
      const audio = await import('/js/audio.js');
      const ctx = audio.getAudioContext();
      document.dispatchEvent(new Event('visibilitychange'));
      // Wait on audio state, not a guessed duration for resume().
      if (ctx.state !== 'running') await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          ctx.removeEventListener('statechange', listener);
          reject(new Error('context did not resume within 5 seconds'));
        }, 5000);
        const listener = () => {
          if (ctx.state !== 'running') return;
          clearTimeout(timeout);
          ctx.removeEventListener('statechange', listener);
          resolve();
        };
        ctx.addEventListener('statechange', listener);
      });
      await audio.play();
      return { state: audio.getState(),
        afterRemaining: audio.getTimerRemainingMs(), diagnostics: audio.getPlaybackDiagnostics() };
    });
    assertEqual(result.state.isPlaying, true, 'playback intent survives an interruption');
    assertEqual(result.diagnostics.contextState, 'running', 'same context resumes');
    assertEqual(result.diagnostics.events.filter(event => event.event === 'source-start').length, 1,
      'resume and repeated play must not regenerate or restart the native loop');
    assert(result.afterRemaining <= remaining, 'recovery must not extend the sleep timer');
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

  test('EQ trim preserves flat and under-knee levels across all colours', async page => {
    const cases = await page.evaluate(async () => {
      const { NOISE_TYPES } = await import('/js/constants.js');
      const results = [];
      for (const type of NOISE_TYPES) {
        for (const [volume, low, high, mid = 0] of [
          [0.5, 0, 0], [1, 0, 0], [0.22, 6, 0], [0.5, -12, 0, -6],
          [1, 12, 0], [1, 0, 12], [0.5, 12, 12, 12],
        ]) {
          results.push(await render({ type, volume, low, mid, high }));
        }
      }
      results.push(await render({ type: 'brown', volume: 1, low: 0.001, mid: 0, high: 0 }));
      async function render({ type, volume, low, mid, high }) {
        const sampleRate = 48000;
        const context = new OfflineAudioContext(1, 12 * sampleRate, sampleRate);
        const createGain = context.createGain.bind(context);
        const gainNodes = [];
        context.createGain = () => {
          const node = createGain();
          gainNodes.push(node);
          return node;
        };
        const createWaveShaper = context.createWaveShaper.bind(context);
        let ceiling;
        context.createWaveShaper = () => (ceiling = createWaveShaper());
        const audio = await import(`/js/audio.js?offline=${results.length}`);
        audio.setTimerHours(0);
        audio.setType(type);
        audio.setVolume(volume);
        audio.setStillEqLow(low);
        audio.setStillEqMid(mid);
        audio.setStillEqHigh(high);

        // Build the real graph with a deterministic buffer before starting the offline clock.
        const originalContext = window.AudioContext;
        window.AudioContext = function () { return context; };
        Object.defineProperty(context, 'state', { configurable: true, value: 'running' });
        const random = Math.random;
        let seed = 1;
        Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
        try {
          await audio.play();
        } finally {
          Math.random = random;
          window.AudioContext = originalContext;
          delete context.state;
        }

        const samples = (await context.startRendering()).getChannelData(0);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
        const curve = ceiling.curve;
        const midpoint = (curve.length - 1) / 2;
        const trim = gainNodes[0].gain.value / volume;
        audio.stop(false);
        return { type, low, mid, high, volume, peak, trim, oversample: ceiling.oversample,
          linearPoint: curve[midpoint + midpoint / 2], endpoints: [curve[0], curve[curve.length - 1]] };
      }
      return results;
    });
    for (const { type, low, mid, high, volume, peak, trim, oversample, linearPoint, endpoints } of cases) {
      const label = `${type} EQ ${low}/${mid}/${high} at volume ${volume}`;
      assert(peak > 0 && peak <= 0.900001, `${label} has an invalid peak of ${peak}`);
      assertEqual(oversample, 'none', `${label} shaper oversampling`);
      assertEqual(linearPoint, 0.5, `${label} stays linear below the knee`);
      assert(endpoints.every(value => Math.abs(Math.abs(value) - 0.9) < 0.000001),
        `${label} should have a soft ceiling of ±0.9`);
      if (volume === 0.22 || (low <= 0 && mid <= 0 && high <= 0) || (type === 'white' && low === 12 && high === 0)) {
        assert(Math.abs(trim - 1) < 1e-6, `${label} should use unity trim, got ${trim}`);
      }
      if (type === 'brown' && volume === 1 && !low && !high) {
        assert(peak > 0.8, `${label} should exercise the shaper at unity trim`);
      }
      if (low === 0.001) {
        assert(trim > 0.999 && trim <= 1, `${label} trim should approach unity from above the flat knee`);
      }
      if ((type === 'brown' && low === 12) || (type === 'white' && high === 12)) {
        assert(trim > 0 && trim < 1, `${label} should reserve headroom`);
      }
    }
  });

  test('EQ steps stay within 0.5 dB of the louder settled output on matching samples', async page => {
    const results = await page.evaluate(async () => {
      const sampleRate = 48000;
      const stepTime = 1;
      let id = 0;
      async function render(type, band, volume, seed, from, to = from) {
        const context = new OfflineAudioContext(1, 2 * sampleRate, sampleRate);
        const audio = await import(`/js/audio.js?eq-step=${id++}`);
        const random = Math.random;
        const originalContext = window.AudioContext;
        const setBand = band === 'low' ? audio.setStillEqLow : audio.setStillEqHigh;
        window.AudioContext = function () { return context; };
        Object.defineProperty(context, 'state', { configurable: true, value: 'running' });
        Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
        try {
          audio.setTimerHours(0);
          audio.setType(type);
          audio.setVolume(volume);
          audio.setStillEqLow(0);
          audio.setStillEqMid(0);
          audio.setStillEqHigh(0);
          setBand(from);
          await audio.play();
        } finally {
          Math.random = random;
          window.AudioContext = originalContext;
          delete context.state;
        }
        const step = from !== to && context.suspend(stepTime);
        const rendering = context.startRendering();
        if (step) {
          await step;
          // The offline render clock is parked at the change quantum.
          Object.defineProperty(context, 'state', { configurable: true, value: 'running' });
          setBand(to);
          delete context.state;
          await context.resume();
        }
        const data = (await rendering).getChannelData(0);
        audio.stop(false);
        let peak = 0;
        // Compare the exact same one-second slice from the same source seed
        // in each take. Include the suspended quantum and the release tail.
        for (let i = stepTime * sampleRate - 128; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
        return peak;
      }

      const results = [];
      for (const [type, band] of [['brown', 'low'], ['white', 'high']]) {
        for (const volume of [0.5, 1]) {
          for (const seed of [1, 2, 3]) {
            const reference = Math.max(await render(type, band, volume, seed, 0),
              await render(type, band, volume, seed, 12));
            for (const [from, to] of [[0, 12], [12, 0]]) {
              const peak = await render(type, band, volume, seed, from, to);
              results.push({ type, band, volume, seed, from, to, peak, reference });
            }
          }
        }
      }
      return results;
    });
    for (const { type, band, volume, seed, from, to, peak, reference } of results) {
      const delta = 20 * Math.log10(peak / reference);
      assert(delta <= 0.5, `${type} ${band} ${from}→${to} dB, volume ${volume}, seed ${seed}: peak ${delta.toFixed(3)} dB above the reference`);
    }
  });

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
      ['1e300', 10], ['700', 10], ['596.6', 10], ['Infinity', 0], ['-2', 0], ['1.26', 1.5], ['10', 10],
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
        if (ms >= 1e6) window.__timerDelays.push(ms);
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
    assertEqual(values.hours, 1.5, 'setter rounds to the nearest half-hour');
    assertEqual(values.storedRounded, '1.5', 'rounded value is persisted');
    assertEqual(values.initialDelay, 36000000, 'ten hours arms a 36 million ms timeout');
    assertEqual(values.delays.join(','), '2147483647,5400000',
      'timer delays stay in range even when the system clock moves backwards');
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
}
