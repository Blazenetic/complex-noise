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
      const live = (await import('/js/storage.js')).read('complexNoise_volume');
      await new Promise(r => setTimeout(r, 400));
      return { during, after: calls, live, expected, stored: localStorage.getItem('complexNoise_volume') };
    });

    assert(writes.during <= 2,
      `60 slider events should not each hit the disk, saw ${writes.during} writes during the drag`);
    assert(writes.after <= 4,
      `the drag should settle into a handful of writes, saw ${writes.after}`);
    assertEqual(writes.live, writes.expected, 'a throttled write must be readable immediately');
    assertEqual(writes.stored, writes.expected,
      'the final value must reach localStorage once the drag settles');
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
