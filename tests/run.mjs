/**
 * Browser smoke tests for Complex Noise.
 *
 * These drive a real Chromium against the real render loop. Several of them
 * exist because a plausible-looking refactor broke something that only shows up
 * after the app has been running for a while — the transparent-canvas guard in
 * particular. Add to them rather than replacing them.
 *
 * ## How it runs
 *
 * One browser, one static server, and a pool of workers that each own a fresh
 * `BrowserContext`. Contexts are already the isolation boundary — separate
 * localStorage, separate page — so tests were never sharing anything; running
 * them one at a time was simply leaving the machine idle.
 *
 * That idleness was most of the suite. The tests that matter here are about
 * behaviour that emerges over *seconds* — a callout that must not change side
 * more than four times in six, a canvas that must not go opaque as the trail
 * accumulates — so they spend their time waiting on the app, not on the CPU.
 * Waiting concurrently costs nothing and is the whole speed-up.
 *
 *     npm test                      # all tests, auto-sized worker pool
 *     npm test -- --filter=colour   # only tests whose name contains "colour"
 *     npm test -- --workers=1       # serialise, e.g. when bisecting a flake
 *     npm test -- --repeat=20       # run the selection 20x to hunt a flake
 *     npm test -- --headed          # watch it (implies --workers=1)
 *     npm test -- --list            # print the test names and exit
 *
 * ## Errors, seeds and deadlines
 *
 * Uncaught page exceptions and console errors fail the test that records
 * them. Allow an intentional error by its exact recorded message, for example
 * `test(name, fn, { expectedPageErrors: ['pageerror: injected exception'] })`.
 * Console errors are recorded as message text without the `pageerror:` prefix.
 *
 * The opening test group, from the boot check through the Stats row check,
 * seeds page Math.random for reproducible Still Field tests. The default seed
 * is 1. Try another with `TEST_SEED=2 npm test -- --filter=callouts`.
 * Failures in this group print the seed.
 *
 * Headless tests have 60 seconds each, including context setup and cleanup.
 * A timeout ends the runner because a wedged Playwright call can also block
 * teardown of the shared browser. Headed runs leave this limit off for debugging.
 *
 * ## Waiting well
 *
 * Prefer `until(page, fn, ms)` over a bare `page.waitForTimeout`. Polling for
 * the condition with a deadline is *strictly stronger* than sleeping and then
 * checking once: it fails no later than the sleep would have, passes as soon as
 * the app is ready, and reports how long it actually took. Use a plain sleep
 * only when the elapsed time is itself the thing under test — the trail has to
 * accumulate for real seconds before "is the canvas opaque?" means anything.
 */

import { fileURLToPath } from 'node:url';
import { writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { setTimeout, clearTimeout } from 'node:timers';
import { chromium } from 'playwright';
import { startServer } from './server.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHROMIUM_PATH = process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined;
const TEST_TIMEOUT_MS = 60_000;
const seedText = process.env.TEST_SEED ?? '1';
const seedNumber = Number(seedText);
if (!seedText.trim() || !Number.isFinite(seedNumber)) {
  console.error('TEST_SEED must be a finite number (for example, 1).');
  process.exit(1);
}
const RENDERER_SEED = seedNumber >>> 0;

/** `--flag`, `--key=value` and `-t value` in one small pass. */
function parseArgs(argv) {
  const opts = { headed: false, list: false, filter: '', workers: 0, repeat: 1 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.replace(/^--/, '');
    const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (arg === '--headed') opts.headed = true;
    else if (arg === '--list') opts.list = true;
    else if (key === 'filter' || arg === '-t') { opts.filter = value || ''; if (eq < 0) i++; }
    else if (key === 'workers') { opts.workers = Number(value) || 0; if (eq < 0) i++; }
    else if (key === 'repeat') { opts.repeat = Math.max(1, Number(value) || 1); if (eq < 0) i++; }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

/**
 * Worker count. Headed runs serialise so there is one window to watch, and CI
 * runners are small enough that oversubscribing a browser costs more in context
 * startup than it wins back. Four is plenty: the wall time floor is the single
 * longest test, not the pool size.
 */
const WORKERS = opts.headed
  ? 1
  : Math.max(1, opts.workers || Number(process.env.TEST_WORKERS) || Math.min(4, availableParallelism()));

const tests = [];
// Intentional browser errors can be allowed by exact message on one test.
const test = (name, fn, { expectedPageErrors = [] } = {}) => {
  tests.push({ name, fn, expectedPageErrors });
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}\n      expected: ${JSON.stringify(expected)}\n      actual:   ${JSON.stringify(actual)}`);
  }
}

const storage = (page, key) => page.evaluate(k => localStorage.getItem(k), key);

/**
 * Poll an in-page predicate until it holds, or fail with `message` at `timeout`.
 *
 * The timeout is a *budget*, not a duration: a passing run leaves as soon as the
 * condition holds. Swapping a `waitForTimeout(3000)` for this never weakens the
 * assertion — the old code would have slept the full three seconds and then
 * checked the same predicate once, so anything that fails here failed there too.
 *
 * @param {import('playwright').Page} page
 * @param {Function|string} fn evaluated in the page; truthy return ends the wait
 * @param {number} timeout milliseconds before giving up
 * @param {string} message shown on timeout
 */
async function until(page, fn, timeout, message) {
  try {
    return await page.waitForFunction(fn, null, { timeout, polling: 100 });
  } catch (err) {
    if (err.name !== 'TimeoutError') throw err;
    throw new Error(`${message} (waited ${timeout}ms)`, { cause: err });
  }
}

test('loads with no console or page errors', async page => {
  assertEqual(page.errors.length, 0, `page reported errors: ${page.errors.join(' | ')}`);
  const booted = await page.evaluate(() => typeof window.complexNoiseStill);
  assertEqual(booted, 'object', 'app did not boot (window.complexNoiseStill missing)');
});

test('defaults: Stats button uses aria-pressed and deep-bone colour is set', async page => {
  assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'true', 'Stats (Info labels) should default to on');
  assertEqual(await page.getAttribute('#stillFieldTextureToggle', 'aria-checked'), 'true', 'Background texture should default to on');
  assertEqual(await page.getAttribute('.type-btn[data-type="brown"]', 'aria-pressed'), 'true', 'brown should be the default type');
  assertEqual(await page.getAttribute('#stillFieldToggle', 'aria-checked'), 'true', 'Still Field should default to on');
});

test('Field Lab defaults match constants.js', async page => {
  // A default that drifts away from DEFAULTS is how a "harmless" tuning commit
  // silently changes what every existing user sees on next load.
  assertEqual(await page.inputValue('#fieldDensity'), '1', 'node density should default to 1×');
  assertEqual(await page.inputValue('#fieldReach'), '1', 'link reach should default to 1×');
  assertEqual(await page.inputValue('#fieldDepth'), '0.75', 'perspective should default to 0.75');
  assertEqual(await page.inputValue('#fieldDwell'), '14', 'callout dwell should default to 14 s');
  assertEqual(await page.getAttribute('.fps-seg[data-fps="30"]', 'aria-pressed'), 'true', '30 fps should be the default cap');
  // The three canvas overlays are separate settings, and all three default on,
  // so a first-run session looks as it did when they were one switch.
  assertEqual(await page.getAttribute('#fieldCodeToggle', 'aria-pressed'), 'true', 'source overlay should default to on');
  assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'true', 'node callouts should default to on');
  assertEqual(await page.getAttribute('#fieldEdgeToggle', 'aria-pressed'), 'true', 'edge dimensions should default to on');
});

test('the info layer has its own canvas, and clears when Stats is off', async page => {
  // Text and the field's alpha-subtracting trail cannot share a surface: a
  // moving label smears into a halo. The separation is the fix, so the test is
  // that the instrumentation really is on the other canvas, and that the other
  // canvas is genuinely emptied rather than merely stopped being drawn to.
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.click('#uiChromeMinimise');

  const inkExpression = () => {
    const c = document.getElementById('stillFieldInfo');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) n++;
    return n;
  };
  const countInk = () => page.evaluate(inkExpression);

  // Callouts fade in on an envelope, so this is a race against an animation
  // rather than a fixed delay. Polling for the ink both fails no later than the
  // old sleep did and returns the moment the layer is actually carrying text.
  await until(page, `(${inkExpression})() > 500`, 6000,
    'info canvas should be carrying callouts once the interface is out of the way');

  await page.click('#uiChromeToggle');
  await page.click('#stillFieldNerdToggle');
  await page.waitForTimeout(400);
  assertEqual(await countInk(), 0, 'turning Stats off must clear the info canvas, not just stop drawing to it');
});

test('the field canvas stays transparent', async page => {
  // The trail subtracts alpha with destination-out. Filling with a background
  // colour instead drives the canvas opaque within seconds and buries the page
  // gradient and the Still Texture underneath it.
  await page.waitForTimeout(1800);
  const opaque = await page.evaluate(() => {
    const c = document.getElementById('stillField');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 250) n++;
    return n / (d.length / 4);
  });
  assert(opaque < 0.02, `field canvas should stay mostly transparent, ${(opaque * 100).toFixed(1)}% was fully opaque`);
});

test('the spatial grid tests far fewer pairs than brute force', async page => {
  await page.waitForTimeout(900);
  const s = await page.evaluate(() => {
    const x = window.complexNoiseStill.getFieldStats();
    return { pairs: x.pairTests, brute: x.bruteTests, nodes: x.nodes, cells: x.gridCells };
  });
  assert(s.nodes > 0, 'the field should have nodes');
  assert(s.cells > 1, 'the grid should have been allocated');
  assert(s.brute > 0 && s.pairs > 0, 'both pair counts should be reported');
  assert(s.pairs < s.brute * 0.7,
    `grid should cut pair tests well below n(n-1)/2, got ${s.pairs} of ${s.brute}`);
});

test('Field Lab drives the renderer and persists', async page => {
  const before = await page.evaluate(() => window.complexNoiseStill.getFieldStats().nodes);

  await page.evaluate(() => {
    const el = document.getElementById('fieldDensity');
    el.value = '2';
    el.dispatchEvent(new Event('input'));
  });
  await page.waitForTimeout(300);

  assertEqual(await storage(page, 'complexNoise_stillFieldDensity'), '2', 'density should persist');
  const after = await page.evaluate(() => window.complexNoiseStill.getFieldStats().nodes);
  assert(after > before, `raising density should add nodes, went ${before} → ${after}`);

  await page.click('.fps-seg[data-fps="60"]');
  await page.waitForTimeout(100);
  assertEqual(await page.getAttribute('.fps-seg[data-fps="60"]', 'aria-pressed'), 'true', '60 should read pressed');
  assertEqual(await page.getAttribute('.fps-seg[data-fps="30"]', 'aria-pressed'), 'false', '30 should read unpressed');
  assertEqual(await storage(page, 'complexNoise_stillFieldFps'), '60', 'frame cap should persist');

  await page.click('#fieldLabReset');
  await page.waitForTimeout(200);
  assertEqual(await page.inputValue('#fieldDensity'), '1', 'reset should put density back');
  assertEqual(await page.getAttribute('.fps-seg[data-fps="30"]', 'aria-pressed'), 'true', 'reset should put the cap back');
});

test('callout detail modes rotate on a dwell that the Lab controls', async page => {
  // The schedule is quasi-periodic, so this checks that it advances and that
  // the countdown is bounded by the dwell the user asked for — not that a
  // particular mode is showing at a particular second.
  //
  // Measured against the field's own diagnostics clock, never against wall
  // time. `infoClockS` accumulates `dt` capped at MAX_STEP_S, so on a loaded
  // machine — a CI runner, or this suite's own worker pool — it deliberately
  // advances *slower* than the clock on the wall. Asserting "the mode rotated
  // within 5.2 real seconds" therefore tests the host's spare CPU as much as
  // the rotation, and fails on a busy one for a reason that has nothing to do
  // with the schedule.
  await page.evaluate(() => {
    const el = document.getElementById('fieldDwell');
    el.value = '4';
    el.dispatchEvent(new Event('input'));
  });
  await page.waitForTimeout(200);

  const start = await page.evaluate(() => window.complexNoiseStill.getFieldStats());
  const first = start.labelMode;
  assert(start.modeRemaining <= 4 * 1.3, `remaining ${start.modeRemaining}s should be inside one dwell slice`);

  // The longest weighted slice is 4 × 1.28, so one full slice of the field's own
  // clock is the bound the rotation has to land inside. The wall-clock budget is
  // only a backstop against a loop that has stopped advancing at all.
  const deadline = start.realClock + 4 * 1.28;
  await until(page, `(() => {
    const s = window.complexNoiseStill.getFieldStats();
    return s.labelMode !== ${JSON.stringify(first)} || s.realClock > ${deadline};
  })()`, 30000, 'the render loop stopped advancing its diagnostics clock');

  const second = await page.evaluate(() => window.complexNoiseStill.getFieldStats().labelMode);
  assert(first !== second, `mode should have rotated within a dwell, stayed on ${first}`);
});

test('callouts on screen read different quantities from each other', async page => {
  // One global detail mode meant every callout on screen was a copy of its
  // neighbour. Wait for enough placements to test the per-node variation.
  // Requiring only two modes once let a broken release ship.
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.click('#uiChromeMinimise');
  const first = await until(page, () => {
    const { labels, modesOnScreen, modeCount } = window.complexNoiseStill.getFieldStats();
    return labels >= 4 && { labels, modesOnScreen, modeCount };
  }, 20_000, 'expected at least four callouts on a wide viewport');
  let sample = await first.jsonValue();

  if (sample.modesOnScreen === 2) {
    // Keep looking for a third mode and surface any sampled collapse to one.
    const next = await until(page, () => {
      const { labels, modesOnScreen, modeCount } = window.complexNoiseStill.getFieldStats();
      return (modesOnScreen >= 3 || (labels >= 4 && modesOnScreen < 2))
        && { labels, modesOnScreen, modeCount };
    }, 8_400, 'expected at least three distinct modes at once');
    sample = await next.jsonValue();
  }

  assertEqual(sample.modeCount, 8, 'there should be eight detail modes');
  assert(sample.labels < 4 || sample.modesOnScreen >= 2,
    `${sample.labels} callouts showed only ${sample.modesOnScreen} distinct mode`);
  assert(sample.modesOnScreen >= 3,
    `expected at least three distinct modes at once, saw ${sample.modesOnScreen}`);
});

test('a visible callout settles on one side of its node', async page => {
  // Which side a block sits on is remembered and only mirrored when the
  // preferred side is genuinely unusable, so a node drifting around the right
  // margin cannot throw a 132px plate back and forth across its own leader
  // line. Only blocks already faded in are counted — a side chosen at zero
  // opacity is not something anybody saw move — and a real flip is allowed, so
  // this bounds the rate rather than the count.
  //
  // Honest limitation: the pre-sticky placement also scores zero here, because
  // reproducing the bounce needs a node to sit on the margin threshold for
  // seconds and the harness cannot make one do that. This guards the invariant
  // going forward; it is not evidence about the code it replaced.
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.click('#uiChromeMinimise');
  await until(page, 'window.complexNoiseStill.getFieldStats().labels >= 1', 8000,
    'expected callouts to be drawing');

  const before = await page.evaluate(() => window.complexNoiseStill.getFieldStats());
  // This one stays a real sleep: six seconds of elapsed motion *is* the
  // measurement, not a wait for something to become true.
  await page.waitForTimeout(6000);
  const after = await page.evaluate(() => window.complexNoiseStill.getFieldStats());

  const flips = after.calloutFlips - before.calloutFlips;
  assert(flips <= 4,
    `visible callouts changed side ${flips} times in six seconds — the bounce is back`);
});

test('the three canvas overlays toggle independently and persist', async page => {
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.click('#uiChromeMinimise');
  await page.waitForTimeout(2500);
  await page.click('#uiChromeToggle');

  await page.click('#fieldEdgeToggle');
  await page.waitForTimeout(400);
  assertEqual(await page.getAttribute('#fieldEdgeToggle', 'aria-pressed'), 'false', 'dimensions should read off');
  assertEqual(await storage(page, 'complexNoise_stillFieldEdges'), 'false', 'dimensions should persist');
  assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'true', 'callouts should be untouched');
  let s = await page.evaluate(() => window.complexNoiseStill.getFieldStats());
  assertEqual(s.edgeLabels, 0, 'turning dimensions off must stop drawing them');

  await page.click('#fieldCalloutToggle');
  await page.waitForTimeout(400);
  s = await page.evaluate(() => window.complexNoiseStill.getFieldStats());
  assertEqual(s.labels, 0, 'turning callouts off must stop drawing them');
  assertEqual(await storage(page, 'complexNoise_stillFieldCallouts'), 'false', 'callouts should persist');

  await page.click('#fieldLabReset');
  await page.waitForTimeout(200);
  assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'true', 'reset should restore callouts');
  assertEqual(await page.getAttribute('#fieldEdgeToggle', 'aria-pressed'), 'true', 'reset should restore dimensions');
});

test('the source overlay folds from its own title bar', async page => {
  // The overlay is canvas, so the fold is a hit test rather than a button. It
  // must respond on the header and nowhere else.
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.click('#uiChromeMinimise');
  await page.waitForTimeout(2500);

  // First free corner with the minimised cluster holding the bottom right.
  const left = 1400 - 356 - 20;
  const headerY = 24 + 6;

  await page.mouse.click(left + 120, headerY + 400);
  await page.waitForTimeout(200);
  assertEqual(await page.evaluate(() => window.complexNoiseStill.getFieldState().codeFolded), false,
    'a press on the listing body must not fold it');

  await page.mouse.click(left + 120, headerY);
  await page.waitForTimeout(300);
  assertEqual(await page.evaluate(() => window.complexNoiseStill.getFieldState().codeFolded), true,
    'a press on the title bar should fold the listing');

  await page.mouse.click(left + 120, headerY);
  await page.waitForTimeout(300);
  assertEqual(await page.evaluate(() => window.complexNoiseStill.getFieldState().codeFolded), false,
    'a second press should unfold it');
});

test('the source ticker reuses its stable text raster', async page => {
  // The transcript is 24 stable source lines plus line numbers and live-value
  // columns. Painting all of those with fillText every frame made the source
  // overlay the measured phase-three bottleneck. Its body now lives in a lazy
  // scratch bitmap, while heat washes, the active tint, header, gutter and
  // footer remain live.
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.evaluate(async () => {
    const field = await import('/js/still-field.js');
    field.setStillFieldCallouts(false);
    field.setStillFieldEdges(false);
    field.setStillFieldCode(true);
  });
  await page.click('#uiChromeMinimise');
  // Let the lazy bitmap and its first value refresh settle before instrumenting
  // the visible canvas. OffscreenCanvas has a different context prototype, so
  // its once-per-second cache repaint is deliberately outside these counts.
  await page.waitForTimeout(1200);

  const startClock = await page.evaluate(() => {
    const counts = { frames: 0, fillText: 0, drawImage: 0 };
    const proto = CanvasRenderingContext2D.prototype;
    const clearRect = proto.clearRect;
    const fillText = proto.fillText;
    const drawImage = proto.drawImage;
    proto.clearRect = function (...args) {
      if (this.canvas.id === 'stillFieldInfo') counts.frames++;
      return clearRect.apply(this, args);
    };
    proto.fillText = function (...args) {
      if (this.canvas.id === 'stillFieldInfo') counts.fillText++;
      return fillText.apply(this, args);
    };
    proto.drawImage = function (...args) {
      if (this.canvas.id === 'stillFieldInfo') counts.drawImage++;
      return drawImage.apply(this, args);
    };
    window.__tickerPaintCounts = counts;
    return window.complexNoiseStill.getFieldStats().realClock;
  });

  await until(page, `window.complexNoiseStill.getFieldStats().realClock > ${startClock + 0.75}`,
    10000, 'the source ticker did not advance through a profiling window');
  const counts = await page.evaluate(() => window.__tickerPaintCounts);

  assert(counts.frames >= 5, `expected several info frames, saw ${counts.frames}`);
  assert(counts.drawImage >= counts.frames,
    `the cached transcript should draw every info frame, ${counts.drawImage} images over ${counts.frames} frames`);
  assert(counts.fillText / counts.frames < 30,
    `stable transcript text is being rasterised again: ${(counts.fillText / counts.frames).toFixed(1)} fillText calls/frame`);
});

test('the source ticker gives its raster back when the listing goes away', async page => {
  // The raster is 1.7 MiB at the renderer's DPR 2 cap, and the argument for
  // paying that was always "only a visible, expanded, wide-screen listing does".
  // It was allocated on the first wide frame and then held for the life of the
  // page: folding the listing, switching the overlay off, narrowing below the
  // 1000 px threshold, turning Stats off or locking the phone all left it
  // resident for an overlay nobody could see. The Buffers row reports it, so the
  // whole lifecycle is observable from the public stats snapshot.
  const raster = () => page.evaluate(() => window.complexNoiseStill.getFieldStats().rasterBytes);

  await page.setViewportSize({ width: 1400, height: 950 });
  await page.evaluate(async () => {
    const field = await import('/js/still-field.js');
    field.setStillFieldCode(true);
    field.setCodeFolded(false);
  });
  await page.click('#uiChromeMinimise');
  await until(page, 'window.complexNoiseStill.getFieldStats().rasterBytes > 0',
    10000, 'the expanded wide-screen listing never built its raster');
  const held = await raster();
  assert(held > 100_000, `expected a real transcript bitmap, got ${held} bytes`);

  // Folding leaves the header bar and nothing the cache holds.
  await page.evaluate(async () => (await import('/js/still-field.js')).setCodeFolded(true));
  await until(page, 'window.complexNoiseStill.getFieldStats().rasterBytes === 0',
    5000, 'a folded listing kept its transcript raster');

  await page.evaluate(async () => (await import('/js/still-field.js')).setCodeFolded(false));
  await until(page, 'window.complexNoiseStill.getFieldStats().rasterBytes > 0',
    10000, 'unfolding did not re-earn the raster');

  // Below the listing's viewport threshold there is no listing at all.
  await page.setViewportSize({ width: 800, height: 950 });
  await until(page, 'window.complexNoiseStill.getFieldStats().rasterBytes === 0',
    5000, 'a viewport too narrow for the listing kept its raster');

  await page.setViewportSize({ width: 1400, height: 950 });
  await until(page, 'window.complexNoiseStill.getFieldStats().rasterBytes > 0',
    10000, 'widening again did not re-earn the raster');

  // Stopping the loop is the path a locked phone takes, and the one that
  // matters most: eight hours of holding a bitmap for a field that is not
  // drawing is exactly the overnight cost this renderer is written to avoid.
  await page.evaluate(async () => (await import('/js/still-field.js')).setStillFieldEnabled(false));
  assertEqual(await raster(), 0, 'switching the field off must release the transcript raster');
});

test('the Still Field facade keeps its whole public API', async page => {
  // The renderer is a directory now, and `js/still-field.js` is the front door
  // that re-composes it. `app.js` imports that door as one namespace, so an
  // export left behind in a module nobody re-exports is a `TypeError` at the
  // moment some button is pressed — possibly a button nobody presses until a
  // user does. Naming the surface here is what makes the *next* phase of the
  // split safe to attempt: move whatever you like, but this list must still
  // resolve.
  const expected = [
    'getState', 'subscribe',
    'initStillField', 'initStillFieldNodes', 'startStillFieldLoop', 'handleResize',
    'handleOverlayPointer', 'refreshThemeColors', 'setLabelKeepOuts',
    'getStillFieldStats', 'getStillAudioMetrics', 'getStillEnergy',
    'getStillFieldEnabled', 'getStillFieldIntensity', 'getStillFieldSpeed',
    'getStillFieldNerd', 'getStillFieldTexture', 'getStillFieldCode',
    'getStillFieldCallouts', 'getStillFieldEdges', 'getStillFieldDwell',
    'getStillFieldFps', 'getNerdFolded',
    'setStillFieldEnabled', 'setStillFieldIntensity', 'setStillFieldSpeed',
    'setStillFieldNerd', 'setStillFieldTexture', 'setStillFieldDensity',
    'setStillFieldReach', 'setStillFieldTrail', 'setStillFieldDepth',
    'setStillFieldDwell', 'setStillFieldFps', 'setStillFieldCode',
    'setStillFieldCallouts', 'setStillFieldEdges', 'setCodeFolded',
    'setNerdFolded', 'toggleNerdFolded', 'setNerdView',
  ];
  const missing = await page.evaluate(async names => {
    const mod = await import('/js/still-field.js');
    return names.filter(name => typeof mod[name] !== 'function');
  }, expected);
  assertEqual(missing.join(', '), '', 'js/still-field.js stopped exporting these');

  // MODE_HANDLE is indexed by mode, so a mode added to one array and not the
  // other draws `undefined` as a glyph — and MODE_WEIGHTS re-derives itself
  // from the same length, so a mismatch silently shortens the rotation too.
  const modes = await page.evaluate(async () => {
    const m = await import('/js/still-field/modes.js');
    return { names: m.LABEL_MODE_NAMES.length, handles: m.MODE_HANDLE.length, weights: m.MODE_WEIGHTS.length };
  });
  assertEqual(modes.handles, modes.names, 'MODE_HANDLE needs exactly one glyph per detail mode');
  assertEqual(modes.weights, modes.names, 'MODE_WEIGHTS needs exactly one weight per detail mode');

  // `initStillFieldNodes` is reached by no control, so nothing else would notice
  // if it stopped working. It is on the debug surface precisely so that it has a
  // user, and this is that user: re-seeding must replace the population with a
  // fresh generation rather than quietly doing nothing.
  const reseed = await page.evaluate(async () => {
    const stats = () => window.complexNoiseStill.getFieldStats();
    const before = { nodes: stats().nodes, probeId: stats().probeId };
    window.complexNoiseStill.reseedNodes();
    return { before, after: { nodes: stats().nodes, probeId: stats().probeId } };
  });
  assert(reseed.after.nodes > 0, 're-seeding must leave a populated field');
  assertEqual(reseed.after.nodes, reseed.before.nodes, 're-seeding must not change the node target');
});

// ----------------------------------------------------------
// Unit tests
//
// Everything above drives the app. These import a module and call it.
//
// The browser suite is excellent at behaviour and slow at arithmetic: proving
// that `smoothstep` is monotonic by watching a field of nodes fade takes six
// seconds and tells you almost nothing about which end is wrong. A Playwright
// test can `await import('/js/still-field/modes.js')` and assert on the module
// directly, in the same browser, with no DOM and no render loop — which is how
// the class of bug the smoke tests cannot see cheaply gets caught: an
// off-by-one in a quantisation table, a mode-weight normalisation regression, a
// colour string the regex silently rejects.
//
// Keep them grouped. A `test()` costs a BrowserContext, so a dozen one-line
// tests would cost more in setup than the assertions are worth.
// ----------------------------------------------------------

test('Still Field frame cap preserves cadence across display refresh rates', async page => {
  const result = await page.evaluate(async () => {
    const loop = await import('/js/still-field/loop.js');
    const field = await import('/js/still-field.js');
    const { clock } = await import('/js/still-field/clock.js');
    const { telemetry } = await import('/js/still-field/telemetry.js');
    loop.stopLoop();
    field.setStillFieldNerd(false);
    field.setStillFieldDensity(0.5);
    const request = window.requestAnimationFrame;
    const cancel = window.cancelAnimationFrame;
    let pending;
    window.requestAnimationFrame = callback => { pending = callback; return 1; };
    window.cancelAnimationFrame = () => { pending = null; };
    const samples = [];
    try {
      for (const refresh of [60, 90, 120, 144]) {
        for (const cap of [30, 45, 60]) {
          loop.stopLoop();
          field.setStillFieldFps(cap);
          loop.startLoop();
          const start = performance.now();
          let frames = 0;
          for (let i = 1; i <= refresh * 3; i++) {
            const before = clock.real;
            pending(start + i * 1000 / refresh);
            if (clock.real > before) frames++;
          }
          samples.push({ refresh, cap, frames });
        }
      }
      // A late callback must integrate only the existing 100ms maximum and
      // schedule one successor, not replay the frames missed during the stall.
      pending(performance.now() + 10000);
      const stalledDt = telemetry.dt;
      loop.stopLoop();
      loop.startLoop();
      pending(performance.now() + 17);
      return { samples, stalledDt, restartedDt: telemetry.dt };
    } finally {
      loop.stopLoop();
      window.requestAnimationFrame = request;
      window.cancelAnimationFrame = cancel;
      loop.startLoop();
    }
  });
  for (const sample of result.samples) {
    assert(Math.abs(sample.frames - sample.cap * 3) <= 1,
      `${sample.cap} fps on ${sample.refresh} Hz drew ${sample.frames} frames in 3 simulated seconds`);
  }
  assertEqual(result.stalledDt, 0.1, 'a stall retains the bounded simulation timestep');
  assert(result.restartedDt > 0 && result.restartedDt < 0.03,
    'restart resets the elapsed clock instead of integrating the stopped period');
});

test('unit: the field maths — smoothstep, the mode schedule, the node target', async page => {
  const r = await page.evaluate(async () => {
    const { smoothstep, PHI, TAU } = await import('/js/still-field/math.js');
    const modes = await import('/js/still-field/modes.js');
    const { settings } = await import('/js/still-field/settings.js');
    const field = await import('/js/still-field.js');
    const { view } = await import('/js/still-field/view.js');
    const { world, targetNodeCount, measureWorld } = await import('/js/still-field/world.js');
    const { population } = await import('/js/still-field/nodes.js');

    // The schedule walks one full cycle of weighted slices. Sample it densely
    // enough to land in every slice and record which modes came up, in order.
    const cycleSeconds = settings.dwell * modes.MODE_WEIGHTS.reduce((a, b) => a + b, 0);
    const visited = [];
    let remainingAlwaysPositive = true;
    for (let t = 0; t < cycleSeconds; t += cycleSeconds / 2000) {
      const m = modes.modeAt(t);
      if (modes.schedule.remainingS <= 0) remainingAlwaysPositive = false;
      if (visited[visited.length - 1] !== m) visited.push(m);
    }

    // The node target is derived from `view` and `world`, so drive it directly
    // rather than resizing a window. The loop is stopped first: it reads the
    // same objects every frame and must not be handed a half-written viewport.
    field.setStillFieldEnabled(false);
    const restore = { w: view.w, h: view.h, density: settings.density };
    view.w = 1440;
    view.h = 900;
    const at = density => {
      field.setStillFieldDensity(density);
      measureWorld(0);
      return targetNodeCount();
    };
    const target = { half: at(0.5), one: at(1), two: at(2), max: at(4) };

    // The link buffer is a grow-only high-water mark. A population change must
    // reuse and clear it rather than hand stale strengths to a new index space.
    const highWater = population.links;
    const highBytes = highWater.byteLength;
    highWater[0] = 1;
    field.setStillFieldDensity(0.5);
    const buffer = {
      reusedOnShrink: population.links === highWater,
      clearedOnShrink: population.links.every(v => v === 0),
      didNotShrink: population.links.byteLength === highBytes,
      capacity: Math.sqrt(population.links.length),
      liveNodes: population.nodes.length,
    };
    field.setStillFieldDensity(restore.density);
    view.w = restore.w;
    view.h = restore.h;
    measureWorld(0);

    // A correct pinhole projection can still look flat if each object only
    // explores a thin local depth band. Measure the trajectory assigned to
    // every live node at the default camera strength: each must stay away from
    // both planes while earning a substantial near/far scale ratio.
    let nearestZ = 1;
    let furthestZ = 0;
    let smallestScaleRatio = Infinity;
    let smallestAmplitude = Infinity;
    let largestAmplitude = 0;
    for (const node of population.nodes) {
      const nearZ = node.zBase - node.zAmp;
      const farZ = node.zBase + node.zAmp;
      const nearScale = 1 / (1 + nearZ * settings.depth);
      const farScale = 1 / (1 + farZ * settings.depth);
      if (nearZ < nearestZ) nearestZ = nearZ;
      if (farZ > furthestZ) furthestZ = farZ;
      if (nearScale / farScale < smallestScaleRatio) smallestScaleRatio = nearScale / farScale;
      if (node.zAmp < smallestAmplitude) smallestAmplitude = node.zAmp;
      if (node.zAmp > largestAmplitude) largestAmplitude = node.zAmp;
    }

    return {
      phi: PHI, tau: TAU,
      step: [smoothstep(-1), smoothstep(0), smoothstep(0.25), smoothstep(0.5), smoothstep(1), smoothstep(2)],
      weightMean: modes.MODE_WEIGHTS.reduce((a, b) => a + b, 0) / modes.LABEL_MODE_COUNT,
      weightMin: Math.min(...modes.MODE_WEIGHTS),
      visitedCount: new Set(visited).size,
      visitedInOrder: visited.slice(0, modes.LABEL_MODE_COUNT).join(','),
      modeCount: modes.LABEL_MODE_COUNT,
      remainingAlwaysPositive,
      outOfRange: [modes.modeAt(-5), modes.modeAt(1e9)].filter(m => m < 0 || m >= modes.LABEL_MODE_COUNT).length,
      target,
      buffer,
      minScale: world.minScale,
      depthArc: {
        nearestZ, furthestZ, smallestScaleRatio, smallestAmplitude, largestAmplitude,
      },
    };
  });

  assert(Math.abs(r.phi - (1 + Math.sqrt(5)) / 2) < 1e-12, 'PHI is not the golden ratio');
  assert(Math.abs(r.tau - Math.PI * 2) < 1e-12, 'TAU is not 2π');

  // Clamped at both ends, symmetric about the middle, and gentler than linear
  // near zero — the three properties every fade in the renderer relies on.
  assertEqual(r.step[0], 0, 'smoothstep must clamp below 0');
  assertEqual(r.step[1], 0, 'smoothstep(0) must be 0');
  assertEqual(r.step[3], 0.5, 'smoothstep(0.5) must be 0.5');
  assertEqual(r.step[4], 1, 'smoothstep(1) must be 1');
  assertEqual(r.step[5], 1, 'smoothstep must clamp above 1');
  assert(r.step[2] < 0.25, 'smoothstep(0.25) should ease below the straight line');

  // The dwell setting is documented as the *mean* seconds per mode. Raw finite
  // golden-ratio samples only approach that mean, so the generated set must be
  // normalised regardless of how many modes it contains.
  assert(Math.abs(r.weightMean - 1) < 1e-6,
    `MODE_WEIGHTS must average exactly 1, got ${r.weightMean.toFixed(8)}`);
  assert(r.weightMin > 0, 'a mode with a non-positive weight would never be shown');

  // Quasi-periodic, not a modulo: every mode must still get exactly one slice
  // per cycle, in index order, and the countdown must never read zero mid-slice.
  assertEqual(r.visitedCount, r.modeCount, 'one cycle must visit every detail mode');
  assertEqual(r.visitedInOrder, [...Array(r.modeCount).keys()].join(','),
    'the rotation must walk the modes in order');
  assert(r.remainingAlwaysPositive, 'schedule.remainingS must stay positive inside a slice');
  assertEqual(r.outOfRange, 0, 'modeAt must stay in range for any clock value');

  // The bite this guards: density multiplies the clamped 26–44 window, not the
  // raw viewport area. Applying it to the area figure opened a 1440×900 display
  // on 132 nodes at the *default* setting.
  assert(r.target.one <= 44, `default density must stay inside the 26–44 window, got ${r.target.one}`);
  assert(r.target.one >= 26, `default density must stay inside the 26–44 window, got ${r.target.one}`);
  assert(r.target.half < r.target.one && r.target.one < r.target.two,
    'the node target must rise with density');
  assert(r.target.max <= 150, `the population ceiling must hold, got ${r.target.max}`);
  assert(r.buffer.reusedOnShrink, 'shrinking the population must reuse the high-water link buffer');
  assert(r.buffer.clearedOnShrink, 'a reused link buffer must not retain strengths from the old index space');
  assert(r.buffer.didNotShrink, 'the link buffer high-water mark must not shrink during a slider sweep');
  assert(r.buffer.capacity >= r.buffer.liveNodes, 'link capacity must cover every live node');
  assertEqual(r.buffer.capacity % 16, 0, 'link capacity must grow in sixteen-node bands');
  assert(Math.abs(r.minScale - 1 / (1 + 0.75)) < 1e-9, 'the far plane should sit at 1/(1+depth)');
  assert(r.depthArc.nearestZ >= 0.049,
    `a depth path must stay off the near plane, reached z=${r.depthArc.nearestZ.toFixed(3)}`);
  assert(r.depthArc.furthestZ <= 0.951,
    `a depth path must stay off the far plane, reached z=${r.depthArc.furthestZ.toFixed(3)}`);
  assert(r.depthArc.smallestAmplitude >= 0.339 && r.depthArc.largestAmplitude <= 0.421,
    `depth amplitudes left their calm 0.34–0.42 band: `
    + `${r.depthArc.smallestAmplitude.toFixed(3)}–${r.depthArc.largestAmplitude.toFixed(3)}`);
  assert(r.depthArc.smallestScaleRatio >= 1.4,
    `every node should visibly traverse depth; weakest near/far scale ratio was `
    + `${r.depthArc.smallestScaleRatio.toFixed(3)}×`);
});

test('unit: theme colours parse and ramp', async page => {
  const r = await page.evaluate(async () => {
    const { parseColor, buildPalette, COLOR_STEPS } = await import('/js/still-field/palette.js');
    const ramp = new Array(COLOR_STEPS).fill('');
    buildPalette(ramp,
      { r: 0, g: 0, b: 0, a: 1 },
      { r: 128, g: 128, b: 128, a: 1 },
      { r: 255, g: 255, b: 255, a: 1 });
    return {
      // Every form the theme tokens in css/styles.css actually use.
      hex6: parseColor('#E0D6C8'),
      hex3: parseColor('#abc'),
      rgb: parseColor('rgb(167, 139, 250)'),
      rgba: parseColor('rgba(12, 12, 18, 0.72)'),
      slash: parseColor('rgb(167 139 250 / 0.3)'),
      padded: parseColor('  rgb(1,2,3)  '),
      bad: [parseColor(''), parseColor(null), parseColor('hsl(200 50% 50%)'), parseColor('#12345')],
      steps: COLOR_STEPS,
      rampFirst: ramp[0],
      rampLast: ramp[COLOR_STEPS - 1],
      rampFilled: ramp.filter(Boolean).length,
      // Red channel of every step, to check the ramp rises and bends where the
      // midpoint says it should. With an even step count no sample lands exactly
      // on t = 0.5, so the midpoint is asserted as a bracket rather than a hit.
      rampReds: ramp.map(c => Number(c.slice(4, c.indexOf(',')))),
    };
  });

  assertEqual(JSON.stringify(r.hex6), JSON.stringify({ r: 224, g: 214, b: 200, a: 1 }), '#rrggbb should parse');
  assertEqual(JSON.stringify(r.hex3), JSON.stringify({ r: 170, g: 187, b: 204, a: 1 }), '#rgb should expand');
  assertEqual(JSON.stringify(r.rgb), JSON.stringify({ r: 167, g: 139, b: 250, a: 1 }), 'rgb() should parse, alpha 1');
  assertEqual(r.rgba.a, 0.72, 'rgba() alpha carries the field opacity and must survive');
  assertEqual(r.slash.a, 0.3, 'the space/slash form must parse — it is valid CSS the tokens may use');
  assertEqual(JSON.stringify(r.padded), JSON.stringify({ r: 1, g: 2, b: 3, a: 1 }), 'getPropertyValue leaves whitespace');
  assertEqual(r.bad.filter(v => v !== null).length, 0, 'unparseable colours must return null, never NaN');

  // A ramp that never reaches its ends is invisible on a canvas and obvious here.
  assertEqual(r.rampFilled, r.steps, 'every ramp step must be written');
  assertEqual(r.rampFirst, 'rgb(0,0,0)', 'the ramp must start on its base colour');
  assertEqual(r.rampLast, 'rgb(255,255,255)', 'the ramp must reach its spark colour');
  const rising = r.rampReds.every((v, i) => i === 0 || v >= r.rampReds[i - 1]);
  assert(rising, `the ramp must rise across its whole range: ${r.rampReds.join(',')}`);
  const half = (r.steps - 1) / 2;
  assert(r.rampReds[Math.floor(half)] <= 128 && r.rampReds[Math.ceil(half)] >= 128,
    `the ramp must cross its midpoint colour between steps ${Math.floor(half)} and ${Math.ceil(half)}`);
});

test('unit: edge measurement tables guard their bound and clamp indices', async page => {
  const r = await page.evaluate(async () => {
    const edge = await import('/js/still-field/edge-labels.js');
    const { world } = await import('/js/still-field/world.js');
    const boundError = value => {
      try {
        edge.assertEdgeMeasurementBound(value);
        return '';
      } catch (error) {
        return error.message;
      }
    };
    const originalRadius = world.linkRadius;
    world.linkRadius = edge.EDGE_MEASUREMENT_MAX + 0.5;
    let paintPath = '';
    try {
      edge.drawEdgeAnnotations(null, 0);
    } catch (error) {
      paintPath = error.message;
    } finally {
      world.linkRadius = originalRadius;
    }

    return {
      maximum: edge.EDGE_MEASUREMENT_MAX,
      length: edge.EDGE_MEASUREMENT_TEXT_LEN,
      indices: [-10, 0.49, 0.5, 1999.5, 9999].map(edge.edgeMeasurementIndex),
      exact: boundError(edge.EDGE_MEASUREMENT_MAX),
      roundedInside: boundError(edge.EDGE_MEASUREMENT_MAX + 0.49),
      firstOutside: boundError(edge.EDGE_MEASUREMENT_MAX + 0.5),
      nonFinite: boundError(Infinity),
      paintPath,
    };
  });

  assertEqual(r.maximum, 2000, 'the documented edge measurement maximum must remain explicit');
  assertEqual(r.length, r.maximum + 1, 'the inclusive table length must derive from the maximum');
  assertEqual(JSON.stringify(r.indices), JSON.stringify([0, 0, 1, 2000, 2000]),
    'measurement indices must round to the nearest unit and clamp to the table');
  assertEqual(r.exact, '', 'the exact table maximum must remain printable');
  assertEqual(r.roundedInside, '', 'a value that rounds to the maximum must remain printable');
  assert(r.firstOutside.includes('ends at 2000 u'),
    'the first value requiring another string must fail with the named bound');
  assert(r.nonFinite.includes('ends at 2000 u'),
    'a non-finite world measurement must fail before reaching a table lookup');
  assert(r.paintPath.includes('ends at 2000 u'),
    'the edge paint entry must reject an oversized live radius before touching the canvas');
});

test('unit: source listing values match their transcript slots', async page => {
  const r = await page.evaluate(async () => {
    const code = await import('/js/still-field/code-lines.js');
    const values = Object.fromEntries(
      code.CODE_VALUE_KEYS.map((key, index) => [key, `value-${index}`]),
    );
    const lineSlots = code.CODE_LINES
      .map(line => line[code.CODE_SLOT])
      .filter(slot => slot >= 0);

    const mapError = candidate => {
      try {
        code.defineCodeValueMap(candidate);
        return '';
      } catch (error) {
        return error.message;
      }
    };

    return {
      count: code.CODE_VALUE_COUNT,
      summary: code.CODE_SUMMARY_SLOT,
      namedSummary: code.CODE_VALUE_SLOT.summary,
      ordered: code.defineCodeValueMap(values),
      lineSlots,
      missing: mapError(Object.fromEntries(Object.entries(values).slice(1))),
      extra: mapError({ ...values, retired: 'stale' }),
    };
  });

  assertEqual(r.count, 22, 'the source listing has twenty-one line values and one footer summary');
  assertEqual(r.summary, r.namedSummary, 'the footer summary must use the named slot contract');
  assertEqual(r.ordered[0], 'value-0', 'a named producer must land in its declared integer slot');
  assertEqual(r.ordered[r.summary], `value-${r.summary}`, 'the summary producer must remain in the contract');
  assertEqual(new Set(r.lineSlots).size, r.lineSlots.length, 'no two transcript lines may share one live slot');
  assertEqual(r.lineSlots.length, r.count - 1, 'every live slot except the footer summary must reach one line');
  assert(r.missing.includes('missing dt'), 'a missing source value producer must fail at boot');
  assert(r.extra.includes('extra retired'), 'a retired source value producer must fail at boot');
});

test('unit: the stats panel formats what the renderer measured', async page => {
  const r = await page.evaluate(async () => {
    const hud = await import('/js/hud.js');

    // A plausible snapshot. Only the fields each assertion reads matter, but it
    // is written out in full so a reader can see what the panel is fed.
    const base = {
      fps: 29.8, fpsCap: 30, frameMs: 0.75, dt: 0.0334, stage: 'info',
      msUpdate: 0.09, msLinks: 0.11, msNodes: 0.04, msInfo: 0.7,
      nodes: 44, edges: 59, pairTests: 179, bruteTests: 946, gridCells: 40, batches: 59,
      turnover: 45.4, meanLifeS: 58, meanDegree: 2.68, maxDegree: 4, density: 0.062,
      labels: 3, edgeLabels: 5, labelCapacity: 8, edgeSlots: 6,
      labelMode: 'energy', modeRemaining: 11, dwell: 14, modeCount: 8,
      modesOnScreen: 2, calloutFlips: 0, glowNodes: 10, glowCap: 10,
      energy: 0.277, wavePhase: 250, waveAngle: 58.3, waveLength: 786,
      speed: 2, intensity: 0.7, reducedMotion: false,
      densityScale: 1, reach: 1, trail: 8.2, depth: 0.75,
      codeOverlay: true, calloutsOn: true, edgesOn: true, codeFolded: false,
      linkRadius: 345, zWorld: 330, worldW: 2520, worldH: 1575, minScale: 0.571,
      gridCell: 345, occupancy: 1.1, viewportW: 1440, viewportH: 900, dpr: 1,
      linkBytes: 7744, gridBytes: 640, rasterBytes: 0,
      clock: 8, realClock: 4, keepOuts: 3,
      probeZ: 0.469, probeScale: 0.74, probeEnergy: 0.842,
      probeBreath: 0.98, probeWave: 0.99, probeAudio: 0.68,
      sampleDistance: 260, sampleTarget: 0.402, sampleStrength: 0.4, attackK: 0.148,
    };
    const metrics = { low: 0.61, mid: 0.418, high: 0.338 };
    const source = { type: 'brown', sampleRate: 44100 };
    const rows = hud.liveRows(base, metrics, source, 1000 / 30, 3400);

    return {
      // Health is scaled to the chosen cap, and tolerates the rate wobbling a
      // frame under it while the renderer is using 2% of its budget.
      health: {
        sampling: hud.healthLevel({ ...base, fps: 0 }, 1000 / 30),
        nominal30: hud.healthLevel(base, 1000 / 30),
        nominal60: hud.healthLevel({ ...base, fps: 58, fpsCap: 60 }, 1000 / 60),
        loaded: hud.healthLevel({ ...base, frameMs: 10, fps: 22 }, 1000 / 30),
        strained: hud.healthLevel({ ...base, frameMs: 30, fps: 12 }, 1000 / 30),
      },
      bytes: [
        hud.formatBytes(0), hud.formatBytes(7744), hud.formatBytes(1024 * 1024 - 1),
        hud.formatBytes(1_785_856),
      ],
      // The Buffers row has to show the transcript raster when it exists and
      // stop showing it when it does not — that visible difference is how the
      // release is checked from the panel rather than only from a comment.
      withRaster: hud.liveRows({ ...base, rasterBytes: 1_785_856 }, metrics, source, 1000 / 30, 0).buffers,
      uptime: [
        hud.formatUptime(-1), hud.formatUptime(0), hud.formatUptime(59_400),
        hud.formatUptime(3_600_000), hud.formatUptime(28_921_000),
      ],
      overlays: {
        all: hud.describeOverlays(base),
        folded: hud.describeOverlays({ ...base, codeFolded: true }),
        none: hud.describeOverlays({ ...base, calloutsOn: false, edgesOn: false, codeOverlay: false }),
      },
      // π(r/spacing)² − 1 on a world where the spacing is exactly 50 and the
      // radius exactly 50, so the answer is π − 1 and can be checked by hand.
      degree: {
        known: hud.expectedDegree({ nodes: 4, worldW: 100, worldH: 100, linkRadius: 50 }),
        empty: hud.expectedDegree({ nodes: 0, worldW: 100, worldH: 100, linkRadius: 50 }),
      },
      rows,
      idle: hud.liveRows({ ...base, fps: 0, frameMs: 0 }, metrics, { type: 'brown', sampleRate: 0 }, 1000 / 30, -1),
      off: hud.liveRows({ ...base, calloutsOn: false, edgesOn: false }, metrics, source, 1000 / 30, 0),
      math: hud.mathRows(base),
      code: hud.codeStages(base, 1000 / 30),
      spark: hud.sparkCaption(base, 4.01, 1000 / 30),
      meters: hud.liveMeters(base, metrics),
      contracts: {
        live: Object.keys(rows),
        meters: Object.keys(hud.liveMeters(base, metrics)),
        math: Object.keys(hud.mathRows(base)),
        stages: Object.keys(hud.codeStages(base, 1000 / 30).stages),
      },
      rowKeys: hud.HUD_ROW_KEYS,
      mapErrors: ['live', 'math'].map(view => {
        const keys = hud.HUD_ROW_KEYS[view];
        const missing = Object.fromEntries(keys.slice(1).map(key => [key, null]));
        const extra = Object.fromEntries([...keys, 'retired'].map(key => [key, null]));
        return [missing, extra].map(candidate => {
          try {
            hud.defineRowMap(view, candidate);
            return '';
          } catch (error) {
            return error.message;
          }
        });
      }),
      // Pure: two calls on the same input must agree exactly.
      stable: JSON.stringify(hud.liveRows(base, metrics, source, 1000 / 30, 3400)) === JSON.stringify(rows),
    };
  });

  assertEqual(r.health.sampling, 'sampling', 'no frames yet is not a verdict about load');
  assertEqual(r.health.nominal30, 'nominal', '2% of budget at the cap is nominal');
  assertEqual(r.health.nominal60, 'nominal', 'picking 60 fps must not read as strained on its own');
  assertEqual(r.health.loaded, 'loaded', 'a third of the budget with the rate down is loaded');
  assertEqual(r.health.strained, 'strained', 'over budget with the rate halved is strained');

  assertEqual(r.uptime.join(' | '), '— | 00:00 | 00:59 | 1:00:00 | 8:02:01',
    'uptime must roll into hours and read "—" before playback');

  assertEqual(r.overlays.all, 'callouts · dimensions · source', 'all three overlays should be listed');
  assertEqual(r.overlays.folded, 'callouts · dimensions · source (folded)', 'a folded listing says so');
  assertEqual(r.overlays.none, 'none', 'no overlays reads "none", not an empty string');

  assert(Math.abs(r.degree.known - (Math.PI - 1)) < 1e-9,
    `expected degree should be π−1 for r = spacing, got ${r.degree.known}`);
  assertEqual(r.degree.empty, 0, 'an empty field expects no neighbours, not NaN');

  assertEqual(r.rows.fps, '29.8 / 30 fps', 'the rate row');
  assertEqual(r.rows.work, '0.75 ms · 2% budget', 'the work row');
  assertEqual(r.rows.budget, '33.3 ms · 98% headroom', 'the budget row');
  assertEqual(r.rows.pairs, '179 / 946 · 5.3× saved', 'the grid saving is the point of the grid');
  assertEqual(r.rows.labels, '3 of 8 placed · 0 side', 'the cumulative side count guards the hysteresis');
  assertEqual(r.bytes.join(' | '), '0.0 KiB | 7.6 KiB | 1024.0 KiB | 1.70 MiB',
    'bytes read as KiB until a fourth digit would appear, then as MiB');
  // 7744 + 640 = 8384 bytes: the link buffer *and* the grid, because both are
  // held for the session and reporting one of them was the row's old lie.
  assertEqual(r.rows.buffers, '8.2 KiB · 0 alloc/frame', 'the allocation claim is stated, not implied');
  assertEqual(r.withRaster, '8.2 KiB · 1.70 MiB raster · 0 alloc/frame',
    'a live transcript raster must appear in the row that claims to count buffers');
  assertEqual(r.rows.uptime, '00:03', 'uptime comes from the elapsed milliseconds app.js measures');
  assertEqual(r.rows.source, 'Brown · 44.1 kHz', 'the colour is capitalised and the rate is in kHz');
  assertEqual(r.idle.fps, 'idle', 'a stopped renderer reads idle, not 0.0 fps');
  assertEqual(r.idle.source, 'Brown · idle', 'no audio context yet is idle, not 0.0 kHz');
  assertEqual(r.off.labels, 'off', 'callouts off must read off rather than a stale count');
  assertEqual(r.off.dims, 'off', 'dimensions off must read off rather than a stale count');
  assert(r.stable, 'the row builders must be pure — same stats in, same strings out');

  assertEqual(Object.keys(r.math).length, 13, 'the Math view has thirteen rows');
  assertEqual(r.math.neighbours, 'r 345 u → E[deg] 3.15 · x̄ 2.68',
    'the expected degree sits beside the measured one, as a check on the derivation');
  assertEqual(r.math.envelope, 'λ 3.2 · Δt 0.0334 → k 0.148 · s 0.400', 'the envelope row carries live operands');

  assertEqual(r.code.stages.info.hot, true, 'the heaviest stage is marked hot');
  assertEqual(r.code.stages.update.hot, false, 'only the heaviest stage is marked hot');
  assertEqual(r.code.stages.info.ms, '0.70 ms · 74%', 'each stage shows its measured share');
  assertEqual(r.code.total, '0.94 ms of 33.3 ms · 3%', 'the total is stated against the budget');
  const shareSum = Object.values(r.code.stages).reduce((a, s) => a + s.share, 0);
  assert(Math.abs(shareSum - 1) < 1e-9, `stage shares must sum to 1, got ${shareSum}`);

  assertEqual(r.spark, '17 s · peak 4.01 ms · 33.3 ms budget · info heaviest', 'the trace caption');
  assertEqual(r.meters.energy, 0.277, 'the energy meter reads the field, not a band');
  for (const view of ['live', 'meters', 'math', 'stages']) {
    assertEqual(r.contracts[view].join(','), r.rowKeys[view].join(','),
      `${view} builder keys must match the app-side row contract`);
  }
  assert(r.mapErrors[0][0].includes('missing fps'), 'a missing Live mapping must fail at boot');
  assert(r.mapErrors[0][1].includes('extra retired'), 'an extra Live mapping must fail at boot');
  assert(r.mapErrors[1][0].includes('missing project'), 'a missing Math mapping must fail at boot');
  assert(r.mapErrors[1][1].includes('extra retired'), 'an extra Math mapping must fail at boot');
});

test('every stats-panel row reaches an element', async page => {
  // `hud.js` produces an object of strings and `app.js` maps each key to an
  // element. `defineRowMap()` rejects missing and retired keys at boot; this
  // interaction guard proves the other half of the contract, that every mapped
  // element really receives a value from the running application.
  await page.setViewportSize({ width: 1440, height: 900 });
  // The panel boots folded at this suite's phone-sized default viewport, and a
  // folded panel deliberately paints nothing into a `display: none` body.
  // Resizing does not unfold it — the fold is a choice, not a layout — so the
  // test has to make the same click a reader would.
  if (await page.getAttribute('#nerdFoldBtn', 'aria-expanded') === 'false') {
    await page.click('#nerdFoldBtn');
  }
  await page.click('#playBtn', { force: true });

  const stale = async view => {
    const id = `nerdView${view[0].toUpperCase()}${view.slice(1)}`;
    // `until` passes no argument through to the page, so the id is baked into
    // the expression rather than closed over.
    await until(page, `!!document.getElementById('${id}') && !document.getElementById('${id}').hidden`,
      3000, `${view} view never became visible`);
    // Give the panel's 250 ms tick a few passes, plus the second the on-canvas
    // values refresh on, before deciding a row is stuck.
    await page.waitForTimeout(1600);
    return page.evaluate(v => {
      const root = document.getElementById(`nerdView${v[0].toUpperCase()}${v.slice(1)}`);
      return Array.from(root.querySelectorAll('dd[id], em[id], span[id]'))
        .filter(el => el.textContent.trim() === '—')
        .map(el => el.id);
    }, view);
  };

  assertEqual((await stale('live')).join(', '), '', 'these Live rows never received a value');
  await page.click('[data-nerd-view="math"]');
  assertEqual((await stale('math')).join(', '), '', 'these Math rows never received a value');
  await page.click('[data-nerd-view="code"]');
  assertEqual((await stale('code')).join(', '), '', 'these Code rows never received a value');
});

const rendererTests = new Set(tests);

test('theme toggles to bone and uses deep-bone #E0D6C8', async page => {
  assertEqual(await page.getAttribute('html', 'data-still-theme'), 'dark', 'should start dark');
  await page.click('.theme-seg[data-theme="bone"]');
  await page.waitForTimeout(150);
  assertEqual(await page.getAttribute('html', 'data-still-theme'), 'bone', 'should switch to bone');
  assertEqual(await page.getAttribute('#themeColorMeta', 'content'), '#E0D6C8', 'theme-color meta should follow');
  assertEqual(await page.getAttribute('meta[name="color-scheme"]', 'content'), 'light', 'color-scheme meta should follow');
  assertEqual(await storage(page, 'complexNoise_stillTheme'), 'bone', 'theme should persist');
});

test('Stats card button toggles and persists', async page => {
  await page.click('#stillFieldNerdToggle');
  await page.waitForTimeout(100);
  assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'false', 'Stats button should read unpressed');
  assertEqual(await storage(page, 'complexNoise_stillFieldNerd'), 'false', 'nerd preference should persist');
  await page.reload({ waitUntil: 'load' });
  assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'false', 'Stats should restore as off');
  await page.click('#stillFieldNerdToggle');
  await page.waitForTimeout(100);
  assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'true', 'Stats should be back on');
});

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
  await page.click('#playBtn', { force: true });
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

  await page.click('#playBtn', { force: true });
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
  await page.click('#playBtn', { force: true });
  await until(page, 'window.complexNoiseStill.getIsPlaying()', 3000, 'playback starts');
  await page.evaluate(() => {
    const original = window.AudioContext.prototype.createBuffer;
    window.AudioContext.prototype.createBuffer = function () {
      window.AudioContext.prototype.createBuffer = original;
      throw new Error('injected allocation failure');
    };
    document.querySelector('.type-btn[data-type="white"]').click();
  });
  await until(page, '/Colour change failed/.test(window.complexNoiseStill.getAudioState().status)',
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
  await until(page, '/White noise playing/.test(window.complexNoiseStill.getAudioState().status)',
    3000, 'retry succeeds');
});

test('timer status stays accurate through a colour switch and disabling', async page => {
  await page.click('#playBtn', { force: true });
  await until(page, 'window.complexNoiseStill.getIsPlaying()', 3000, 'playback starts');
  const deadline = await page.evaluate(async () => {
    const audio = await import('/js/audio.js');
    window.__timerTestAudio = audio;
    audio.setTimerHours(1);
    const deadline = Date.now() + audio.getTimerRemainingMs();
    document.querySelector('.type-btn[data-type="white"]').click();
    return deadline;
  });
  await until(page, `window.complexNoiseStill.getAudioState().status.includes('timer 1h') &&
    window.complexNoiseStill.getAudioState().type === 'white'`, 3000, 'timer remains visible');
  // Wait for the actual replacement, not just the immediate selection.
  await until(page, `window.__timerTestAudio.getPlaybackDiagnostics().events
    .filter(event => event.event === 'source-start').length === 2`, 3000, 'replacement starts');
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

test('audio recovery resumes the existing loop after context suspension', async page => {
  await page.click('#playBtn', { force: true });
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

test('modulated colours complete whole LFO cycles across the buffer', async page => {
  // An LFO whose period does not divide the buffer snaps back to its starting
  // phase at every wrap, which is a step in level every twelve seconds, all
  // night. It is asserted here rather than on the samples because the step is
  // around 0.6 dB and both the intended modulation and the noise's own
  // short-window level move further than that.
  const checks = await page.evaluate(async () => {
    const { lfoStep } = await import('/js/noise.js');
    const { BUFFER_DURATION } = await import('/js/constants.js');
    const out = [];
    for (const sr of [44100, 48000]) {
      const length = Math.floor(sr * BUFFER_DURATION);
      for (const target of [13.5, 6, 0.5, 400]) {
        const cycles = lfoStep(target, length, sr) * length / (2 * Math.PI);
        out.push({ sr, target, cycles });
      }
    }
    return out;
  });

  for (const { sr, target, cycles } of checks) {
    assert(Math.abs(cycles - Math.round(cycles)) < 1e-9,
      `a ${target}s LFO at ${sr}Hz spans ${cycles} cycles per buffer — must be a whole number`);
    assert(Math.round(cycles) >= 1,
      `a ${target}s LFO at ${sr}Hz rounded down to ${cycles} cycles; it must never reach zero, `
      + 'which would freeze the modulation at full level');
  }
});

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
  await page.click('#playBtn', { force: true });
  await until(page, 'window.__wake.requests === 1', 3000, 'play should have requested a wake lock');
  await page.click('#playBtn', { force: true });
  assertEqual(await page.evaluate(() => window.complexNoiseStill.getIsPlaying()), false,
    'playback should be stopped before the lock is granted');

  // Now let the request resolve into a stopped player.
  await page.evaluate(() => window.__wake.resolve());
  await until(page, 'window.__wake.released === 1', 3000,
    'a wake lock granted after playback stopped must be released, not stranded');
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
  await page.click('#playBtn', { force: true });
  await until(page, 'window.complexNoiseStill.getIsPlaying()', 3000, 'playback should have started');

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
  await until(page, '!window.complexNoiseStill.getIsPlaying()', 3000,
    'a sleep timer that came due while the device slept must stop playback on return');
  assert(/timer ended/i.test(await page.evaluate(() => window.complexNoiseStill.getAudioState().status)),
    'the status should say the sleep timer ended');
});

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
      window.__eqFilters.push(node);
      return node;
    };
  });
  await page.click('#playBtn', { force: true });
  await until(page, () => window.__eqFilters.length === 3, 3000, 'EQ filters should be created');
  const result = await page.evaluate(async () => {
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
      const gains = window.__eqFilters.map(node => node.gain.value);
      const deadline = performance.now() + 3000;
      while (keys.some((key, n) => localStorage.getItem(key) !== live[n])) {
        if (performance.now() >= deadline) throw new Error('Final EQ values did not persist');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const settled = keys.map(key => localStorage.getItem(key));
      const settledCalls = calls.length;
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
      return { during, live, state, gains, settled, settledCalls, hidden, pagehide, failed, old, recovered };
    } finally {
      Storage.prototype.setItem = original;
      delete document.visibilityState;
    }
  });
  assertEqual(result.during, 0, 'EQ input bursts must not synchronously write each value');
  assertEqual(JSON.stringify(result.live), JSON.stringify(['9', '8', '7']), 'pending EQ values must be readable');
  assertEqual(JSON.stringify(result.state), JSON.stringify([9, 8, 7]), 'EQ state must update immediately');
  assertEqual(JSON.stringify(result.gains), JSON.stringify([9, 8, 7]), 'audio filters must update immediately');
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

test('mobile Stats stays above controls and fits short screens', async page => {
  for (const width of [320, 390, 520]) {
    await page.setViewportSize({ width, height: 640 });
    const layout = await page.evaluate(() => {
      const hud = document.getElementById('nerdHud').getBoundingClientRect();
      const header = document.querySelector('header').getBoundingClientRect();
      return { right: hud.right, left: hud.left, bottom: hud.bottom, headerTop: header.top };
    });
    assert(layout.left >= 0 && layout.right <= width, `Stats overflows at ${width}px`);
    assert(layout.bottom <= layout.headerTop, `Stats covers the header at ${width}px`);
  }
  await page.setViewportSize({ width: 844, height: 390 });
  await page.click('#nerdFoldBtn');
  const panel = await page.locator('#nerdHud').boundingBox();
  assert(panel.y + panel.height <= 390, 'expanded Stats must fit a short landscape viewport');
});

test('mobile Stats launcher uses flow while immersion keeps it floating', async page => {
  await page.click('#stillFieldNerdToggle');
  const launcher = page.locator('.nerd-mobile-toggle');
  assert(await launcher.isVisible(), 'Stats launcher should remain available');
  const clear = await page.evaluate(() =>
    document.querySelector('.nerd-mobile-toggle').getBoundingClientRect().bottom
      <= document.querySelector('header').getBoundingClientRect().top);
  assert(clear, 'Stats launcher must not cover the header');
  await page.click('#uiChromeMinimise');
  assertEqual(await launcher.evaluate(el => getComputedStyle(el).position), 'fixed',
    'immersion keeps the Stats launcher within reach');
  await launcher.click();
  assert(await page.locator('#nerdHud').isVisible(), 'Stats should reopen in immersion');
  await page.keyboard.press('Escape');
  assertEqual(await page.locator('#nerdHud').evaluate(el => getComputedStyle(el).position), 'relative',
    'restoring controls puts Stats back into the flow');
});

test('immersion focus follows the visible controls across repeated transitions', async page => {
  assertEqual(await page.locator('.minimised-chrome').evaluate(el => el.inert), true,
    'invisible mini player must be inert at boot');
  await page.locator('#minimisedPlayBtn').evaluate(el => el.focus());
  assertEqual(await page.evaluate(() => document.activeElement.id === 'minimisedPlayBtn'), false,
    'the invisible mini player must not accept focus');
  for (let i = 0; i < 3; i++) {
    await page.click('#uiChromeMinimise');
    assertEqual(await page.evaluate(() => document.activeElement.id), 'uiChromeToggle',
      'minimising should focus the way back');
    assertEqual(await page.locator('.minimised-chrome').evaluate(el => el.inert), false,
      'visible mini player must be interactive');
    await page.keyboard.press('Escape');
    assertEqual(await page.evaluate(() => document.activeElement.id), 'uiChromeMinimise',
      'Escape should restore focus to the full interface');
    assertEqual(await page.locator('.minimised-chrome').evaluate(el => el.inert), true,
      'restoring must remove the mini player from keyboard navigation');
  }
});

test('mobile viewport permits browser zoom', async page => {
  const viewport = await page.getAttribute('meta[name="viewport"]', 'content');
  assert(!/user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(?:\D|$)/i.test(viewport),
    'visitors must be able to enlarge small controls and text');
  const prevented = await page.evaluate(() => {
    const event = new Event('gesturestart', { bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assertEqual(prevented, false, 'gesturestart must not be cancelled');
});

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

test('interactive controls are labelled and reach 44px touch targets', async page => {
  const audit = await page.evaluate(() => {
    const problems = [];
    document.querySelectorAll('input, select, button').forEach(el => {
      const labelled = el.getAttribute('aria-label')
        || el.getAttribute('aria-labelledby')
        || (el.id && document.querySelector(`label[for="${el.id}"]`))
        || el.textContent.trim();
      if (!labelled) problems.push(el.id || el.className || el.tagName);
    });
    return problems;
  });
  assertEqual(audit.length, 0, `unlabelled controls: ${audit.join(', ')}`);

  const small = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll('button').forEach(el => {
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.height < 44) out.push(`${el.id || el.className}: ${Math.round(r.height)}px`);
    });
    return out;
  });
  assertEqual(small.length, 0, `touch targets under 44px: ${small.join(', ')}`);
});

// ----------------------------------------------------------
// Runner
// ----------------------------------------------------------

const selected = tests.filter(t => !opts.filter || t.name.includes(opts.filter));

if (opts.list) {
  for (const t of tests) console.log(t.name);
  process.exit(0);
}

if (!selected.length) {
  console.log(`no test matches --filter=${JSON.stringify(opts.filter)}`);
  process.exit(1);
}

/**
 * The queue every worker pulls from. Repeats are expanded into it rather than
 * looped around the pool, so `--repeat=20 --workers=4` really does keep four
 * browsers busy instead of running twenty serial passes four times over.
 */
const queue = [];
for (let pass = 0; pass < opts.repeat; pass++) {
  for (let i = 0; i < selected.length; i++) {
    queue.push({ index: i, pass, seedRenderer: rendererTests.has(selected[i]), ...selected[i] });
  }
}

const server = await startServer(ROOT);
const browser = await chromium.launch({
  headless: !opts.headed,
  executablePath: CHROMIUM_PATH,
  args: ['--autoplay-policy=no-user-gesture-required'],
});

/** Results indexed by `selected` position, so output order never depends on timing. */
const results = selected.map(t => ({ name: t.name, runs: [] }));
let cursor = 0;

/**
 * Run one test in its own context.
 *
 * A fresh `BrowserContext` per test is what makes the pool safe: localStorage,
 * permissions and the page itself are all per-context, so two tests toggling the
 * same persisted setting cannot see each other. The shared pieces — the browser
 * process and the static server — are stateless with respect to the app.
 */
async function runOne(entry) {
  const started = Date.now();
  const seedDetail = entry.seedRenderer ? ` (TEST_SEED=${RENDERER_SEED})` : '';
  const deadline = opts.headed ? undefined : setTimeout(() => {
    // A wedged Playwright call can also hang teardown. Exit the runner so no
    // worker can continue with an outstanding test or a half-closed context.
    writeSync(2, `\n✗ ${entry.name}, run ${entry.pass + 1}${seedDetail}: 60 s deadline exceeded (including setup and cleanup)\n`);
    process.exit(1);
  }, TEST_TIMEOUT_MS);

  let context;
  const pageErrors = [];
  const errors = [];
  try {
    context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.errors = pageErrors;
    page.on('console', m => { if (m.type() === 'error') pageErrors.push(m.text()); });
    page.on('pageerror', e => pageErrors.push(`pageerror: ${e.message}`));

    if (entry.seedRenderer) {
      await page.addInitScript(seed => {
        // A fresh 32-bit linear congruential stream on each navigation.
        let state = seed;
        Math.random = () => {
          state = (Math.imul(1664525, state) + 1013904223) >>> 0;
          return state / 2 ** 32;
        };
      }, RENDERER_SEED);
    }

    await page.goto(`${server.origin}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.complexNoiseStill, null, { timeout: 15000 });
    await entry.fn(page);
  } catch (err) {
    errors.push(err.message);
  } finally {
    try {
      await context?.close();
    } catch (err) {
      errors.push(`context cleanup: ${err.message}`);
    } finally {
      clearTimeout(deadline);
    }
  }

  const unexpected = [...new Set(pageErrors)]
    .filter(message => !entry.expectedPageErrors.includes(message));
  if (unexpected.length) {
    errors.push(`unexpected browser errors:\n${unexpected.join('\n')}`);
  }
  if (errors.length && seedDetail) errors.push(`Renderer seed${seedDetail}`);
  return { ok: !errors.length, ms: Date.now() - started, error: errors.join('\n') };
}

async function worker() {
  while (cursor < queue.length) {
    const entry = queue[cursor++];
    const outcome = await runOne(entry);
    results[entry.index].runs.push(outcome);
    // Progress as it happens, so a hung suite shows which tests already landed.
    process.stdout.write(outcome.ok ? '.' : 'F');
  }
}

const wallStart = Date.now();
await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, worker));
process.stdout.write('\n\n');

await browser.close();
await server.close();

let passed = 0;
const failures = [];
for (const result of results) {
  const failed = result.runs.filter(r => !r.ok);
  // Slowest run is the honest figure: it is the one setting the wall-clock floor.
  const ms = Math.max(...result.runs.map(r => r.ms));
  if (failed.length) {
    failures.push(result.name);
    const detail = failed[0].error.split('\n').join('\n      ');
    const flaky = failed.length < result.runs.length ? ` (${failed.length}/${result.runs.length} runs)` : '';
    console.log(`  ✗ ${result.name}${flaky}  ${ms}ms\n      ${detail}`);
  } else {
    passed++;
    console.log(`  ✓ ${result.name}  ${ms}ms`);
  }
}

const wall = ((Date.now() - wallStart) / 1000).toFixed(1);
const repeated = opts.repeat > 1 ? ` × ${opts.repeat} passes` : '';
console.log(`\n${passed}/${results.length} passed in ${wall}s`
  + ` (${WORKERS} worker${WORKERS === 1 ? '' : 's'}${repeated})`);
if (failures.length) {
  console.log(`failed: ${failures.join(', ')}`);
  process.exit(1);
}
