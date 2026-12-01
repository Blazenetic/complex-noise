import { assert, assertEqual, clickPlay, until } from '../lib/helpers.mjs';

/** Register the persistence browser cases. */
export function registerPersistenceCases(test) {
  test('dragging a slider does not write to localStorage once per pointer move', async page => {
    // `localStorage.setItem` is synchronous and hits the disk. One per pointer
    // move — which is what a slider's `input` event rate means — put a hundred
    // blocking writes on the same thread as the render loop for one drag.
    const writes = await page.evaluate(async () => {
      const setItem = Storage.prototype.setItem;
      let calls = 0;
      Storage.prototype.setItem = function (...args) { calls++; return setItem.apply(this, args); };

      const el = document.getElementById('volume');
      for (let i = 0; i < 60; i++) {
        el.value = String(0.2 + i * 0.005);
        el.dispatchEvent(new Event('input'));
      }
      const during = calls;
      // Read the value back off the control: a range input snaps whatever it is
      // handed to its own `step`, so the last value the app actually saw is the
      // element's, not the one the loop asked for.
      const expected = el.value;
      // The value has to be readable immediately even though the disk write is
      // still queued — deferring the write must not defer the setting.
      const live = (await import('/js/storage.js')).read('complexNoise_volumeCubicV1');
      await new Promise(r => setTimeout(r, 400));
      return { during, after: calls, live, expected, stored: localStorage.getItem('complexNoise_volumeCubicV1') };
    });

    assert(writes.during <= 2,
      `60 slider events should not each hit the disk, saw ${writes.during} writes during the drag`);
    assert(writes.after <= 4,
      `the drag should settle into a handful of writes, saw ${writes.after}`);
    assertEqual(writes.live, writes.expected, 'a throttled write must be readable immediately');
    assertEqual(writes.stored, writes.expected,
      'the final value must reach localStorage once the drag settles');
  });

  test('volume migration retries quota failures and the saved position survives reloads', async page => {
    const legacyKey = 'complexNoise_volume';
    const positionKey = 'complexNoise_volumeCubicV1';
    await page.evaluate(([legacy, position]) => {
      localStorage.setItem(legacy, '0.5');
      localStorage.removeItem(position);
    }, [legacyKey, positionKey]);
    await page.addInitScript(key => {
      const setItem = Storage.prototype.setItem;
      window.volumeWriteAttempts = 0;
      Storage.prototype.setItem = function (name, value) {
        if (this === localStorage && name === key) {
          window.volumeWriteAttempts++;
          if (!window.sessionStorage.getItem('allow-volume-write')) {
            throw new window.DOMException('Storage is full', 'QuotaExceededError');
          }
        }
        return setItem.call(this, name, value);
      };
    }, positionKey);
    const readVolume = async () => {
      await page.reload();
      await until(page, () => window.complexNoiseStill, 3000, 'app boots with volume storage fixture');
      return page.evaluate(([legacy, position]) => ({
        state: window.complexNoiseStill.getAudioState(),
        legacy: localStorage.getItem(legacy),
        position: localStorage.getItem(position),
        writes: window.volumeWriteAttempts,
      }), [legacyKey, positionKey]);
    };
    for (let reload = 0; reload < 2; reload++) {
      const result = await readVolume();
      assertEqual(result.writes, 1, 'one attempted migration write per failed load');
      assertEqual(result.legacy, '0.5', 'failed migration preserves the legacy gain');
      assertEqual(result.position, null, 'failed migration leaves no durable marker');
      assertEqual(result.state.volume, 0.5, 'failed migration preserves gain in memory');
      assertEqual(result.state.volumeSlider, Math.cbrt(0.5), 'failed migration preserves position in memory');
    }

    await page.evaluate(() => window.sessionStorage.setItem('allow-volume-write', '1'));
    const migrated = await readVolume();
    assertEqual(migrated.position, String(Math.cbrt(0.5)), 'successful migration saves the full position');
    assertEqual(migrated.writes, 1, 'migration succeeds in one write');
    const restored = await readVolume();
    assertEqual(restored.writes, 0, 'a saved cubic position prevents repeat migration');
    assert(Math.abs(restored.state.volume - 0.5) < 1e-15, 'reloaded gain preserves the migrated level');
    await page.evaluate(() => window.sessionStorage.removeItem('allow-volume-write'));
    await page.locator('#volume').fill('0.5');
    const interrupted = await page.evaluate(async ([legacy, position]) => {
      window.dispatchEvent(new Event('pagehide'));
      const store = await import('/js/storage.js');
      return { live: store.read(position), position: localStorage.getItem(position),
        legacy: localStorage.getItem(legacy) };
    }, [legacyKey, positionKey]);
    assertEqual(interrupted.live, '0.5', 'failed save keeps the new position live');
    assertEqual(interrupted.position, migrated.position, 'failed save leaves the previous position durable');
    assertEqual(interrupted.legacy, '0.125', 'the legacy key reflects the quieter gain despite the partial save');
    const afterFailure = await readVolume();
    assertEqual(afterFailure.position, migrated.position, 'the failed repair leaves the previous position durable');
    assertEqual(afterFailure.writes, 1, 'reload retries the incomplete save');
    assertEqual(afterFailure.state.volume, 0.125, 'reloading a partial save keeps the quieter gain');

    await page.evaluate(() => window.sessionStorage.setItem('allow-volume-write', '1'));
    const repaired = await readVolume();
    assert(Math.abs(Number(repaired.position) - 0.5) <= Number.EPSILON,
      'reload repairs the saved slider position');
    assertEqual(repaired.legacy, '0.125', 'the two keys represent the same gain');
    assertEqual(repaired.writes, 1, 'repair writes only the failed key');
    const saved = await readVolume();
    assertEqual(saved.state.volume, 0.125, 'the reconciled gain survives reload');
    assertEqual(saved.writes, 0, 'a reconciled choice does not write again');
  });

  test('volume migration reconciles quieter values and recovers invalid keys', async page => {
    for (const [legacy, position, gain, expectedPosition] of [
      ['0.22', '0.2', 0.2 ** 3, 0.2],
      ['0.008', '0.6', 0.008, Math.cbrt(0.008)],
      ['0', '0.6', 0, 0],
      ['0.5', '0xnot-a-number', 0.5, Math.cbrt(0.5)],
      ['0.15', '0.8junk', 0.15, Math.cbrt(0.15)],
      ['bad', '0.5', 0.125, 0.5],
      ['-1', '2', 0.22, Math.cbrt(0.22)],
    ]) {
      await page.evaluate(([legacy, position]) => {
        localStorage.setItem('complexNoise_volume', legacy);
        localStorage.setItem('complexNoise_volumeCubicV1', position);
      }, [legacy, position]);
      await page.reload({ waitUntil: 'load' });
      await until(page, () => window.complexNoiseStill, 3000, 'app boots with mismatched volume keys');
      const restored = await page.evaluate(() => ({
        gain: window.complexNoiseStill.getAudioState().volume,
        legacy: Number(localStorage.getItem('complexNoise_volume')),
        position: Number(localStorage.getItem('complexNoise_volumeCubicV1')),
      }));
      assertEqual(restored.gain, gain, `quietest valid gain for ${legacy} and ${position}`);
      assertEqual(restored.legacy, gain, 'legacy gain is reconciled for rollback');
      assert(Math.abs(restored.position - expectedPosition) <= Number.EPSILON,
        'cubic position is reconciled for reload');
    }
  });

  test('volume writes keep rollback safe and respect legacy changes from another tab', async page => {
    const legacy = await page.context().newPage();
    try {
      const url = new URL('/legacy-volume-fixture', page.url()).href;
      await legacy.route(url, route => route.fulfill({ contentType: 'text/html', body: '<title>Legacy volume</title>' }));
      await legacy.goto(url);
      const setLegacy = value => legacy.evaluate(value => {
        localStorage.setItem('complexNoise_volume', String(value));
      }, value);
      const readLegacy = () => legacy.evaluate(() => Number(localStorage.getItem('complexNoise_volume')));
      const setSlider = async position => {
        await page.locator('#volume').fill(String(position));
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        const gain = await page.evaluate(() => window.complexNoiseStill.getAudioState().volume);
        assertEqual(await readLegacy(), gain, 'an older build would load the current listening gain');
        assert(Math.abs(gain - position ** 3) <= Number.EPSILON, 'the gain follows the live slider');
      };
      const expectGain = gain => until(page, gain => {
        return window.complexNoiseStill.getAudioState().volume === gain &&
          Number(localStorage.getItem('complexNoise_volume')) === gain;
      }, 3000, 'shared volume was applied and repaired', gain);
      const reloadWithGain = async gain => {
        await page.reload({ waitUntil: 'load' });
        await expectGain(gain);
      };

      await setSlider(0.5);
      await setLegacy(0.8);
      await expectGain(0.125);
      await reloadWithGain(0.125);

      await setLegacy(0.008);
      await expectGain(0.008);
      assertEqual(await page.locator('#volume').inputValue(), '0.2', 'a quieter legacy change updates the slider');

      await setLegacy(0);
      await expectGain(0);
      await setLegacy(0.6);
      await expectGain(0);
      await reloadWithGain(0);

      await legacy.evaluate(() => {
        localStorage.setItem('complexNoise_volume', '0.125');
        localStorage.setItem('complexNoise_volumeCubicV1', '0.5');
      });
      await expectGain(0.125);
      assertEqual(await page.locator('#volume').inputValue(), '0.5', 'a matched pair updates the active tab');

      await setSlider(0.2);
      await setSlider(0);
      await reloadWithGain(0);
    } finally {
      await legacy.close();
    }
  });

  test('volume raises follow a current-version tab without writing back', async page => {
    const second = await page.context().newPage();
    try {
      const awaitGain = (tab, gain) => until(tab, gain =>
        window.complexNoiseStill.getAudioState().volume === gain, 3000, 'the tab follows the shared gain', gain);
      await page.locator('#volume').fill('0.5');
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      await second.goto(page.url());
      await until(second, () => window.complexNoiseStill, 5000, 'second app boots');
      await awaitGain(second, 0.125);

      await second.locator('#volume').fill('0.75');
      await awaitGain(page, 0.75 ** 3);
      assertEqual(await page.locator('#volume').inputValue(), '0.75', 'the first slider follows the raise');

      // A rejected local save leaves a quieter value in memory. It must not
      // undo the next complete choice made in the other current-version tab.
      await page.evaluate(() => {
        const setItem = Storage.prototype.setItem;
        window.blockLocalVolume = true;
        window.volumeWritebacks = [];
        Storage.prototype.setItem = function (key, value) {
          if (key === 'complexNoise_volume' || key === 'complexNoise_volumeCubicV1') {
            if (window.blockLocalVolume) throw new window.DOMException('Storage is full', 'QuotaExceededError');
            window.volumeWritebacks.push([key, value]);
          }
          return setItem.call(this, key, value);
        };
      });
      await page.locator('#volume').fill('0.25');
      await page.evaluate(() => {
        window.dispatchEvent(new Event('pagehide'));
        window.blockLocalVolume = false;
      });

      const position = 1;
      const gain = position ** 3;
      await second.locator('#volume').fill(String(position));
      await awaitGain(page, gain);
      await awaitGain(second, gain);
      const saved = await page.evaluate(async () => {
        const { read } = await import('/js/storage.js');
        const keys = ['complexNoise_volume', 'complexNoise_volumeCubicV1'];
        window.dispatchEvent(new Event('pagehide'));
        return { persisted: keys.map(key => Number(localStorage.getItem(key))),
          local: keys.map(key => Number(read(key))), writes: window.volumeWritebacks };
      });
      assertEqual(saved.persisted.join(','), [gain, position].join(','), 'the raising tab owns the saved pair');
      assertEqual(saved.local.join(','), saved.persisted.join(','), 'stale local writes no longer shadow the pair');
      assertEqual(saved.writes.length, 0, 'adoption never writes the pair back');
    } finally {
      await second.close();
    }
  });

  test('volume range starts at the soft default when storage is blocked', async page => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', {
        get() { throw new window.DOMException('Storage is blocked', 'SecurityError'); },
      });
    });
    const slider = page.locator('#volume');
    for (let reload = 0; reload < 2; reload++) {
      await page.reload();
      await until(page, () => window.complexNoiseStill, 3000, 'app boots with storage blocked');
      assertEqual(Number(await slider.inputValue()), 0.6, 'blocked storage displays the default position');
      assertEqual(await page.evaluate(() => window.complexNoiseStill.getAudioState().volume),
        0.22, 'blocked storage uses the default gain');
      await slider.fill('0');
      assertEqual(await page.evaluate(() => window.complexNoiseStill.getAudioState().volume),
        0, 'zero stays live with storage blocked');
    }
  });

  test('EQ slider bursts stay live and persist through flushes and storage failure', async page => {
    await page.evaluate(() => {
      const create = window.AudioContext.prototype.createBiquadFilter;
      window.__eqFilters = [];
      window.AudioContext.prototype.createBiquadFilter = function () {
        const node = create.call(this);
        const connect = node.connect;
        node.connect = function (...args) {
          window.__eqFilters.push(this);
          return connect.apply(this, args);
        };
        return node;
      };
    });
    await clickPlay(page);
    await until(page, () => window.__eqFilters.length === 3, 3000, 'EQ filters should be created');
    const expectedGains = [9, 8, 7];
    const result = await page.evaluate(async expectedGains => {
      const store = await import('/js/storage.js');
      const audio = await import('/js/audio.js');
      const bands = ['Low', 'Mid', 'High'];
      const keys = bands.map(band => `complexNoise_stillEq${band}`);
      const original = Storage.prototype.setItem;
      const calls = [];
      Storage.prototype.setItem = function (key, value) {
        if (keys.includes(key)) calls.push([key, value]);
        return original.call(this, key, value);
      };
      const input = (band, value) => {
        const el = document.getElementById(`stillEq${band}`);
        el.value = value;
        el.dispatchEvent(new Event('input'));
      };
      try {
        for (let i = 0; i < 20; i++) bands.forEach((band, n) => input(band, (i % 10) - n));
        const during = calls.length;
        const live = keys.map(key => store.read(key));
        const state = Object.values(audio.getStillEqValues());
        const deadline = performance.now() + 3000;
        while (keys.some((key, n) => localStorage.getItem(key) !== live[n])) {
          if (performance.now() >= deadline) throw new Error('Final EQ values did not persist');
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const settled = keys.map(key => localStorage.getItem(key));
        const settledCalls = calls.length;
        while (window.__eqFilters.some((node, n) => Math.abs(node.gain.value - expectedGains[n]) > 0.05)) {
          if (performance.now() >= deadline) throw new Error('Live EQ gains did not settle');
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        input('Low', '-4');
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        const hidden = localStorage.getItem(keys[0]);
        delete document.visibilityState;
        input('Mid', '5');
        window.dispatchEvent(new Event('pagehide'));
        const pagehide = localStorage.getItem(keys[1]);
        Storage.prototype.setItem = function (key, value) {
          if (key === keys[2]) throw new window.DOMException('Storage is full', 'QuotaExceededError');
          return original.call(this, key, value);
        };
        input('High', '6');
        window.dispatchEvent(new Event('pagehide'));
        const failed = store.read(keys[2]);
        const old = localStorage.getItem(keys[2]);
        Storage.prototype.setItem = original;
        input('High', '6');
        window.dispatchEvent(new Event('pagehide'));
        const recovered = localStorage.getItem(keys[2]);
        return { during, live, state, settled, settledCalls, hidden, pagehide, failed, old, recovered };
      } finally {
        Storage.prototype.setItem = original;
        delete document.visibilityState;
      }
    }, expectedGains);
    assertEqual(result.during, 0, 'EQ input bursts must not synchronously write each value');
    assertEqual(JSON.stringify(result.live), JSON.stringify(['9', '8', '7']), 'pending EQ values must be readable');
    assertEqual(JSON.stringify(result.state), JSON.stringify(expectedGains), 'EQ state must update immediately');
    assertEqual(JSON.stringify(result.settled), JSON.stringify(result.live), 'final EQ values must persist');
    assertEqual(result.settledCalls, 3, 'a burst should settle to one write per EQ band');
    assertEqual(result.hidden, '-4', 'hidden transition must flush the low band');
    assertEqual(result.pagehide, '5', 'pagehide must flush the mid band');
    assertEqual(result.failed, '6', 'failed EQ flush must preserve the session value');
    assertEqual(result.old, '7', 'failed EQ flush must leave the prior stored value');
    assertEqual(result.recovered, '6', 'same EQ value must persist after storage recovers');
    await page.reload();
    assertEqual(await page.inputValue('#stillEqLow'), '-4', 'low EQ should restore on reload');
    assertEqual(await page.inputValue('#stillEqMid'), '5', 'mid EQ should restore on reload');
    assertEqual(await page.inputValue('#stillEqHigh'), '6', 'high EQ should restore on reload');
  });

  test('a discrete setting still persists immediately', async page => {
    // The throttle is opt-in for continuous controls. Buttons and toggles keep the
    // straight-through write, so nothing that used to be durable on click stopped
    // being durable.
    const writes = await page.evaluate(() => {
      const setItem = Storage.prototype.setItem;
      let calls = 0;
      Storage.prototype.setItem = function (...args) { calls++; return setItem.apply(this, args); };
      document.querySelector('.type-btn[data-type="white"]').click();
      return { calls, stored: localStorage.getItem('complexNoise_type') };
    });
    assertEqual(writes.stored, 'white', 'a colour choice must reach localStorage on the click');
    assert(writes.calls >= 1, 'a discrete setting should write straight through');
  });
}

/** Register the storage recovery browser cases. */
export function registerStorageRecoveryCases(test) {
  test('storage keeps failed writes live and retries after recovery', async page => {
    const values = await page.evaluate(async () => {
      const store = await import('/js/storage.js');
      const original = Storage.prototype.setItem;
      const key = 'storage-failure-regression';
      const other = 'storage-unaffected-regression';
      store.write(key, 'old');
      store.write(other, 'still durable');
      Storage.prototype.setItem = function (k, value) {
        if (k === key) throw new window.DOMException('Storage is full', 'QuotaExceededError');
        return original.call(this, k, value);
      };
      try {
        store.write(key, 'immediate');
        const immediate = store.read(key);
        store.writeThrottled(key, 'queued');
        const pending = store.read(key);
        store.flushWrites();
        const flushed = store.read(key);
        const durable = localStorage.getItem(key);
        const unaffected = store.read(other);
        Storage.prototype.setItem = original;
        // Repeating the same value must retry a failed write, not deduplicate it.
        store.writeThrottled(key, 'queued');
        store.flushWrites();
        const recovered = localStorage.getItem(key);
        localStorage.setItem(key, 'external');
        const external = store.read(key);
        return { immediate, pending, flushed, durable, unaffected, recovered, external };
      } finally {
        Storage.prototype.setItem = original;
      }
    });
    assertEqual(values.immediate, 'immediate', 'failed discrete write must stay live');
    assertEqual(values.pending, 'queued', 'queued write must stay live');
    assertEqual(values.flushed, 'queued', 'failed flush must retain the latest session value');
    assertEqual(values.durable, 'old', 'failure fixture must leave the old disk value');
    assertEqual(values.unaffected, 'still durable', 'failure must not discard unrelated settings');
    assertEqual(values.recovered, 'queued', 'same-value retry must persist after recovery');
    assertEqual(values.external, 'external', 'successful recovery must stop shadowing external changes');
  });

  test('storage retains the last read when access is revoked', async page => {
    const values = await page.evaluate(async () => {
      const store = await import('/js/storage.js');
      const original = Storage.prototype.getItem;
      localStorage.setItem('storage-revoked', 'remembered');
      store.read('storage-revoked');
      localStorage.setItem('storage-removed', 'removed');
      store.read('storage-removed');
      localStorage.removeItem('storage-removed');
      store.read('storage-removed');
      Storage.prototype.getItem = () => { throw new window.DOMException('Access revoked', 'SecurityError'); };
      try {
        return {
          remembered: store.read('storage-revoked'),
          missing: store.read('storage-never-read'),
          removed: store.read('storage-removed'),
        };
      } finally {
        Storage.prototype.getItem = original;
      }
    });
    assertEqual(values.remembered, 'remembered', 'last known stored value must survive denied reads');
    assertEqual(values.missing, null, 'unseen keys must remain missing');
    assertEqual(values.removed, null, 'a confirmed deletion must clear the cached value');
  });
}
