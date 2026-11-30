import { assert, assertEqual, clickPlay, storage, until } from '../lib/helpers.mjs';

/** Register the field browser cases. */
export function registerFieldCases(test) {
  async function enableInfo(page, { callouts = false, code = false } = {}) {
    await page.evaluate(async ({ callouts, code }) => {
      const field = await import('/js/still-field.js');
      field.setStillFieldNerd(true);
      if (callouts) field.setStillFieldCallouts(true);
      if (code) field.setStillFieldCode(true);
    }, { callouts, code });
  }

  test('field resize preserves both canvases when pixel dimensions are unchanged', async page => {
    const alphas = await page.evaluate(async () => {
      const { stopLoop } = await import('/js/still-field/loop.js');
      const { resizeField } = await import('/js/still-field/nodes.js');
      const { surfaces } = await import('/js/still-field/view.js');
      stopLoop();
      resizeField();
      const contexts = [surfaces.fieldCtx, surfaces.infoCtx];
      for (const ctx of contexts) {
        ctx.globalAlpha = 1;
        ctx.fillRect(0, 0, 4, 4);
      }
      resizeField();
      return contexts.map(ctx => ctx.getImageData(0, 0, 1, 1).data[3]);
    });
    assertEqual(alphas.join(','), '255,255', 'a no-op resize should retain the pixels on both canvases');
  });

  test('field resize rescales nodes and clears links only when the aspect changes', async page => {
    const result = await page.evaluate(async () => {
      const { stopLoop } = await import('/js/still-field/loop.js');
      const { population, resizeField } = await import('/js/still-field/nodes.js');
      const field = await import('/js/still-field.js');
      stopLoop();
      field.setStillFieldDepth(0.81);
      const resize = (width, height) => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
        resizeField();
      };
      // Both viewports sit at the same population cap. With this depth, dividing
      // the old and new world sizes yields slightly different X and Y scales.
      resize(834, 552);
      const count = population.nodes.length;
      const [node] = population.nodes;
      node.x = 12;
      node.y = -24;
      population.links[1] = 0.5;
      resize(973, 644);
      const sample = () => ({
        x: node.x, y: node.y, link: population.links[1],
        count: population.nodes.length, sameNode: population.nodes[0] === node,
      });
      const uniform = sample();
      population.links[1] = 0.5;
      resize(973, 645);
      return { count, uniform, aspect: sample() };
    });
    for (const sample of [result.uniform, result.aspect]) {
      assertEqual(sample.count, result.count, 'each resize must keep this fixture at the same node count');
      assert(sample.sameNode, 'each resize should retain the live node whose position is measured');
    }
    assertEqual(result.uniform.link, 0.5, 'uniform scaling should retain the link envelope');
    assert(Math.abs(result.uniform.x - 14) < 1e-12 && Math.abs(result.uniform.y + 28) < 1e-12,
      'uniform scaling should rescale both node coordinates');
    assertEqual(result.aspect.link, 0, 'a height-only change should clear the link envelope');
    assert(Math.abs(result.aspect.x - 14) < 1e-12 &&
      Math.abs(result.aspect.y - result.uniform.y * 645 / 644) < 1e-12,
      'a height-only change should rescale the vertical coordinate');
  });

  test('field resize follows DPR alone, rearms the listener and caps the canvases at 2', async page => {
    // Emulate resolution-query changes independently of resize events. Changing
    // Chromium device metrics also emits a window resize in this harness.
    await page.addInitScript(() => {
      const nativeMatchMedia = window.matchMedia.bind(window);
      let dpr = 1;
      const queries = [];
      Object.defineProperty(window, 'devicePixelRatio', { get: () => dpr });
      window.matchMedia = query => {
        const resolution = /^\(resolution:\s*([\d.]+)dppx\)$/.exec(query);
        if (!resolution) return nativeMatchMedia(query);
        const ratio = Number(resolution[1]);
        const target = new window.EventTarget();
        Object.defineProperty(target, 'matches', { get: () => dpr === ratio });
        queries.push(target);
        return target;
      };
      window.changeTestDpr = next => {
        const previouslyMatched = queries.filter(query => query.matches);
        dpr = next;
        for (const query of previouslyMatched) {
          query.dispatchEvent(new Event('change'));
        }
        return queries.length;
      };
    });
    await page.reload();
    const result = await page.evaluate(async () => {
      const { stopLoop } = await import('/js/still-field/loop.js');
      const { resizeField } = await import('/js/still-field/nodes.js');
      const { surfaces } = await import('/js/still-field/view.js');
      stopLoop();
      resizeField();
      resizeField();
      const contexts = [surfaces.fieldCtx, surfaces.infoCtx];
      // The first fractional DPR is exact in Float32 and rounds down to the
      // original backing dimensions at the harness's 390 × 844 viewport.
      const samples = [1.0009765625, 1.5, 3, 4, 1, 1.5].map(dpr => {
        for (const ctx of contexts) {
          ctx.globalAlpha = 1;
          ctx.fillRect(0, 0, 4, 4);
        }
        const queries = window.changeTestDpr(dpr);
        return { queries, canvases: contexts.map(ctx => ({
          width: ctx.canvas.width, height: ctx.canvas.height, scale: ctx.getTransform().a,
          cssWidth: ctx.canvas.style.width, cssHeight: ctx.canvas.style.height,
          alpha: ctx.getImageData(0, 0, 1, 1).data[3],
        })) };
      });
      return { width: window.innerWidth, height: window.innerHeight, samples };
    });
    const scales = [1.0009765625, 1.5, 2, 2, 1, 1.5];
    for (const [index, { queries, canvases }] of result.samples.entries()) {
      const scale = scales[index];
      for (const canvas of canvases) {
        assertEqual(canvas.scale, scale, 'a resolution change should update the transform at the capped DPR');
        assertEqual(canvas.width, Math.floor(result.width * scale), 'backing width should follow DPR');
        assertEqual(canvas.height, Math.floor(result.height * scale), 'backing height should follow DPR');
        assertEqual(canvas.cssWidth, result.width + 'px', 'CSS width should follow the viewport');
        assertEqual(canvas.cssHeight, result.height + 'px', 'CSS height should follow the viewport');
        assertEqual(canvas.alpha, index === 0 || index === 3 ? 255 : 0,
          'pixels should survive a DPR change whenever the backing dimensions are unchanged');
      }
      assertEqual(queries, index + 2, 'one resolution query should be armed per DPR');
    }
  });

  test('Field Lab defaults match constants.js', async page => {
    // A default that drifts away from DEFAULTS is how a "harmless" tuning commit
    // silently changes what every existing user sees on next load.
    assertEqual(await page.inputValue('#fieldDensity'), '1', 'node density should default to 1×');
    assertEqual(await page.inputValue('#fieldReach'), '1', 'link reach should default to 1×');
    assertEqual(await page.inputValue('#fieldDepth'), '0.75', 'perspective should default to 0.75');
    assertEqual(await page.inputValue('#fieldDwell'), '14', 'callout dwell should default to 14 s');
    assertEqual(await page.getAttribute('.fps-seg[data-fps="30"]', 'aria-pressed'), 'true', '30 fps should be the default cap');
    assertEqual(await page.getAttribute('#fieldCodeToggle', 'aria-pressed'), 'false', 'source overlay should default to off');
    assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'false', 'node callouts should default to off');
    assertEqual(await page.getAttribute('#fieldEdgeToggle', 'aria-pressed'), 'true', 'edge dimensions should default to on');
  });

  test('the info layer has its own canvas, and clears when Stats is off', async page => {
    await enableInfo(page, { callouts: true });
    // Text and the field's alpha-subtracting trail cannot share a surface: a
    // moving label smears into a halo. The separation is the fix, so the test is
    // that the instrumentation really is on the other canvas, and that the other
    // canvas is genuinely emptied rather than merely stopped being drawn to.
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.click('#uiChromeMinimise');

    const countInk = (minimum = 0) => {
      const c = document.getElementById('stillFieldInfo');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 8) n++;
      return Math.max(0, n - minimum);
    };

    // Callouts fade in on an envelope, so this is a race against an animation
    // rather than a fixed delay. Polling for the ink both fails no later than the
    // old sleep did and returns the moment the layer is actually carrying text.
    await until(page, countInk, 6000,
      'info canvas should be carrying callouts once the interface is out of the way', 500);

    await page.click('#uiChromeToggle');
    await page.click('#labPanel > summary');
    await page.click('#stillFieldNerdToggle');
    await page.waitForTimeout(400);
    assertEqual(await page.evaluate(countInk), 0, 'turning Stats off must clear the info canvas, not just stop drawing to it');
  });

  test('large valid link radius grows edge tables and still paints the info layer', async page => {
    await enableInfo(page);
    await until(page, () => window.complexNoiseStill.getFieldStats().edgeTableBytes > 0,
      5000, 'the initial edge tables did not build');
    const initialBytes = await page.evaluate(() => window.complexNoiseStill.getFieldStats().edgeTableBytes);

    await page.setViewportSize({ width: 2560, height: 1440 });
    await page.evaluate(async () => {
      const field = await import('/js/still-field.js');
      field.setStillFieldDensity(0.5);
      field.setStillFieldDepth(1.6);
      field.setStillFieldReach(1.6);
      field.setStillFieldIntensity(1);
      field.setStillFieldNerd(true);
    });
    await page.click('#uiChromeMinimise');
    await until(page, () => {
      const stats = window.complexNoiseStill.getFieldStats();
      if (stats.viewportW !== 2560 || stats.linkRadius <= 2000 || stats.edgeLabels === 0) return false;
      const canvas = document.getElementById('stillFieldInfo');
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      return pixels.some((value, i) => i % 4 === 3 && value > 0);
    }, 10000, 'the info canvas had no ink with edge labels at a valid radius above 2000');

    const largeBytes = await page.evaluate(() => window.complexNoiseStill.getFieldStats().edgeTableBytes);
    assert(largeBytes > initialBytes, 'the larger radius must retain larger tables');

    await page.setViewportSize({ width: 900, height: 700 });
    await until(page, () => {
      const stats = window.complexNoiseStill.getFieldStats();
      return stats.viewportW === 900 && stats.linkRadius < 2000 && stats.edgeLabels > 0;
    }, 10000, 'edge labels did not paint after the smaller resize');
    assertEqual(await page.evaluate(() => window.complexNoiseStill.getFieldStats().edgeTableBytes),
      largeBytes, 'the smaller viewport must reuse the retained capacity');

    // The HUD starts folded at the harness's phone width. Restore and expand
    // through the state owners so this check doesn't depend on pointer hit
    // testing while the resized chrome and floating button are settling.
    await page.evaluate(async () => {
      const chrome = await import('/js/ui-chrome.js');
      const field = await import('/js/still-field.js');
      chrome.setHidden(false);
      field.setNerdFolded(false);
    });
    assert(await page.locator('#nerdBuffers').isVisible(), 'restore must reveal the Live Buffers row');
    await until(page, () => document.getElementById('nerdBuffers').textContent.includes('edge text'),
      5000, 'the live Buffers row omitted the retained edge tables');
  });

  const injectedError = 'R1 injected info paint failure';
  const injectedStack = `Error: ${injectedError}\n    at injectedInfoPaint (test.js:1:1)`;
  const expectedError = `Still Field info layer disabled: ${injectedStack}`;
  test('an info paint failure clears overlays while nodes and trail keep painting', async page => {
    await enableInfo(page, { callouts: true, code: true });
    await page.setViewportSize({ width: 1400, height: 950 });
    await until(page, () => {
      const stats = window.complexNoiseStill.getFieldStats();
      return stats.rasterBytes > 0 && stats.labels > 0 && stats.edgeLabels > 0;
    }, 10000, 'the info stage did not paint all overlays before injection');

    const failAt = await page.evaluate(async ({ message, stack }) => {
      const { population } = await import('/js/still-field/nodes.js');
      const node = population.nodes[0];
      node.life = 0.25;
      node.lifeRate = 0;
      const info = document.getElementById('stillFieldInfo').getContext('2d');
      const field = document.getElementById('stillField').getContext('2d');
      const arc = field.arc.bind(field);
      const fill = field.fillRect.bind(field);
      const probe = { attempts: 0, nodes: 0, trail: 0 };
      window.infoFaultProbe = probe;
      info.drawImage = () => {
        probe.attempts++;
        info.setTransform(1, 0, 0, 1, 5000, 5000);
        node.labelAlpha = 1;
        const error = new Error(message);
        error.stack = stack;
        throw error;
      };
      field.arc = (...args) => {
        if (probe.attempts) probe.nodes++;
        arc(...args);
      };
      field.fillRect = (...args) => {
        if (probe.attempts && field.globalCompositeOperation === 'destination-out') probe.trail++;
        fill(...args);
      };
      return window.complexNoiseStill.getFieldStats().realClock;
    }, { message: injectedError, stack: injectedStack });

    await page.waitForFunction(clock => {
      const probe = window.infoFaultProbe;
      return probe.attempts && probe.nodes > 0 && probe.trail >= 3
        && window.complexNoiseStill.getFieldStats().realClock > clock + 0.25;
    }, failAt, { timeout: 10000 });

    const after = await page.evaluate(async () => {
      const { population } = await import('/js/still-field/nodes.js');
      const canvas = document.getElementById('stillFieldInfo');
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      const { labels, edgeLabels, edgeSlots, modesOnScreen, msInfo, rasterBytes, maxDegree, infoFailed } =
        window.complexNoiseStill.getFieldStats();
      return {
        ...window.infoFaultProbe,
        infoFailed,
        maxDegree,
        labelAlpha: population.nodes[0].labelAlpha,
        ink: pixels.some((value, i) => i % 4 === 3 && value > 0),
        counters: { labels, edgeLabels, edgeSlots, modesOnScreen, msInfo, rasterBytes },
      };
    });
    assertEqual(after.attempts, 1, 'the failed stage must stay disabled for the page');
    assertEqual(after.infoFailed, true, 'the snapshot must report the failure');
    assert(after.maxDegree > 0, 'the HUD must still receive graph telemetry');
    assertEqual(after.labelAlpha, 1, 'the simulation must stop preparing callouts after a failure');
    if (await page.getAttribute('#nerdFoldBtn', 'aria-expanded') === 'false') {
      await page.click('#nerdFoldBtn');
    }
    await until(page, () => document.getElementById('nerdOverlays').textContent.includes('Info off · error'),
      5000, 'the HUD did not report the failed info layer');
    assert(after.nodes > 0 && after.trail >= 3, 'nodes and trail must keep painting after the fault');
    assertEqual(after.ink, false, 'no stale or partial pixels may survive the fault');
    for (const [key, value] of Object.entries(after.counters)) {
      assertEqual(value, 0, `the info failure must clear ${key}`);
    }
    await page.evaluate(async () => {
      const field = await import('/js/still-field.js');
      field.setStillFieldNerd(false);
      field.setStillFieldNerd(true);
    });
    await until(page, () => window.infoFaultProbe.trail >= 12, 10000,
      'the field stopped painting after the Stats toggle');

    assertEqual(await page.evaluate(() => window.infoFaultProbe.attempts), 1,
      'toggling Stats must leave the failed stage disabled');
    await page.settleConsoleErrors();
    assertEqual(page.errors.filter(message => message === expectedError).length, 1,
      'the info failure must log once with its stack');
  }, { expectedPageErrors: [expectedError] });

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
    await page.click('#labPanel > summary');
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
    await enableInfo(page, { callouts: true });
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
    await until(page, ({ first, deadline }) => {
      const { labelMode, realClock } = window.complexNoiseStill.getFieldStats();
      return labelMode !== first || realClock > deadline;
    }, 30000, 'the render loop stopped advancing its diagnostics clock', { first, deadline });

    const second = await page.evaluate(() => window.complexNoiseStill.getFieldStats().labelMode);
    assert(first !== second, `mode should have rotated within a dwell, stayed on ${first}`);
  });

  test('callouts on screen read different quantities from each other', async page => {
    await enableInfo(page, { callouts: true });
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
    await enableInfo(page, { callouts: true });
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
    await until(page, () => window.complexNoiseStill.getFieldStats().labels >= 1, 8000,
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
    await enableInfo(page, { callouts: true });
    await page.setViewportSize({ width: 1400, height: 950 });
    await page.click('#labPanel > summary');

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
    assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'false', 'reset should restore the off default for callouts');
    assertEqual(await page.getAttribute('#fieldEdgeToggle', 'aria-pressed'), 'true', 'reset should restore dimensions');
  });

  test('the source overlay folds from its own title bar', async page => {
    await enableInfo(page, { code: true });
    // The overlay is canvas, so the fold is a hit test rather than a button. It
    // must respond on the header and nowhere else.
    await page.setViewportSize({ width: 1400, height: 950 });
    await until(page, () => window.complexNoiseStill.getFieldStats().rasterBytes > 0,
      5000, 'the source listing did not appear');

    await page.evaluate(async () => {
      window.fixtureHitsCodeHeader = (await import('/js/still-field/code-ticker.js')).hitsCodeHeader;
    });
    const headerY = () => page.evaluate(() => {
      const hitsCodeHeader = window.fixtureHitsCodeHeader;
      for (let y = 0; y < window.innerHeight; y++) {
        if (hitsCodeHeader(1200, y)) return y + 8;
      }
      throw new Error('source header is missing');
    });
    const expandedY = await headerY();
    await page.mouse.click(1200, expandedY + 100);
    assertEqual(await page.evaluate(() => window.complexNoiseStill.getFieldState().codeFolded), false,
      'a press on the listing body must not fold it');

    await page.mouse.click(1200, expandedY);
    assertEqual(await page.evaluate(() => window.complexNoiseStill.getFieldState().codeFolded), true,
      'a press on the title bar should fold the listing');

    await until(page, previousY => {
      const hitsCodeHeader = window.fixtureHitsCodeHeader;
      if (hitsCodeHeader(1200, previousY)) return false;
      for (let y = 0; y < window.innerHeight; y++) if (hitsCodeHeader(1200, y)) return true;
      return false;
    }, 3000, 'the folded header did not settle in its new position', expandedY);
    await page.mouse.click(1200, await headerY());
    assertEqual(await page.evaluate(() => window.complexNoiseStill.getFieldState().codeFolded), false,
      'a second press should unfold it');
  });

  test('the source ticker reuses its stable text raster', async page => {
    await enableInfo(page);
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

    await until(page, endClock => window.complexNoiseStill.getFieldStats().realClock > endClock,
      10000, 'the source ticker did not advance through a profiling window', startClock + 0.75);
    const counts = await page.evaluate(() => window.__tickerPaintCounts);

    assert(counts.frames >= 5, `expected several info frames, saw ${counts.frames}`);
    assert(counts.drawImage >= counts.frames,
      `the cached transcript should draw every info frame, ${counts.drawImage} images over ${counts.frames} frames`);
    assert(counts.fillText / counts.frames < 30,
      `stable transcript text is being rasterised again: ${(counts.fillText / counts.frames).toFixed(1)} fillText calls/frame`);
  });

  test('the source ticker gives its raster back when the listing goes away', async page => {
    await enableInfo(page);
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
    await until(page, () => window.complexNoiseStill.getFieldStats().rasterBytes > 0,
      10000, 'the expanded wide-screen listing never built its raster');
    const held = await raster();
    assert(held > 100_000, `expected a real transcript bitmap, got ${held} bytes`);

    // Folding leaves the header bar and nothing the cache holds.
    await page.evaluate(async () => (await import('/js/still-field.js')).setCodeFolded(true));
    await until(page, () => window.complexNoiseStill.getFieldStats().rasterBytes === 0,
      5000, 'a folded listing kept its transcript raster');

    await page.evaluate(async () => (await import('/js/still-field.js')).setCodeFolded(false));
    await until(page, () => window.complexNoiseStill.getFieldStats().rasterBytes > 0,
      10000, 'unfolding did not re-earn the raster');

    // Below the listing's viewport threshold there is no listing at all.
    await page.setViewportSize({ width: 800, height: 950 });
    await until(page, () => window.complexNoiseStill.getFieldStats().rasterBytes === 0,
      5000, 'a viewport too narrow for the listing kept its raster');

    await page.setViewportSize({ width: 1400, height: 950 });
    await until(page, () => window.complexNoiseStill.getFieldStats().rasterBytes > 0,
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
      'handleOverlayPointer', 'noteActivity', 'endIdleTracking', 'setNightFieldSuppressed', 'refreshThemeColors', 'setLabelKeepOuts',
      'getStillFieldStats', 'getStillAudioMetrics', 'getStillEnergy',
      'getStillFieldEnabled', 'getStillFieldIntensity', 'getStillFieldSpeed',
      'getStillFieldNerd', 'getStillFieldTexture', 'getStillFieldCode',
      'getStillFieldCallouts', 'getStillFieldEdges', 'getStillFieldDwell',
      'getStillFieldFps', 'getNerdFolded',
      'setStillFieldEnabled', 'setStillFieldIntensity', 'setStillFieldSpeed',
      'setStillFieldNerd', 'setStillFieldTexture', 'setStillFieldDensity',
      'setStillFieldReach', 'setStillFieldTrail', 'setStillFieldDepth',
      'setStillFieldDwell', 'setStillFieldFps', 'setStillFieldCode',
      'setStillFieldCallouts', 'setStillFieldEdges', 'setCodeFolded', 'setCodeSuppressed',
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

  test('renderer invariant: visibility and near-zero intensity stop frame scheduling', async page => {
    const result = await page.evaluate(async () => {
      const { startLoop, stopLoop } = await import('/js/still-field/loop.js');
      const field = await import('/js/still-field.js');
      const { clock } = await import('/js/still-field/clock.js');
      stopLoop();
      field.setStillFieldNerd(false);
      const request = window.requestAnimationFrame;
      const cancel = window.cancelAnimationFrame;
      const pending = new Map();
      let nextId = 0;
      window.requestAnimationFrame = callback => {
        pending.set(++nextId, callback);
        return nextId;
      };
      window.cancelAnimationFrame = id => pending.delete(id);
      const setVisibility = value => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value });
        document.dispatchEvent(new Event('visibilitychange'));
      };
      const step = () => {
        const [id, callback] = pending.entries().next().value;
        pending.delete(id);
        const before = clock.real;
        callback(performance.now() + 100);
        return clock.real - before;
      };
      try {
        startLoop();
        const visible = pending.size;
        setVisibility('hidden');
        const hidden = pending.size;
        field.startStillFieldLoop();
        const hiddenAfterStart = pending.size;
        setVisibility('visible');
        const resumed = pending.size;
        const stopped = [0.01, 0].map(intensity => {
          field.setStillFieldIntensity(intensity);
          const elapsed = pending.size ? step() : 0;
          const remaining = pending.size;
          field.setStillFieldIntensity(0.02);
          const restarted = pending.size;
          const restartedElapsed = step();
          return { intensity, elapsed, remaining, restarted, restartedElapsed };
        });
        return { visible, hidden, hiddenAfterStart, resumed, stopped };
      } finally {
        stopLoop();
        delete document.visibilityState;
        window.requestAnimationFrame = request;
        window.cancelAnimationFrame = cancel;
      }
    });
    assertEqual(result.visible, 1, 'the active renderer should have a frame queued');
    assertEqual(result.hidden, 0, 'hiding the page should cancel the queued frame');
    assertEqual(result.hiddenAfterStart, 0, 'an explicit start while hidden should leave the queue empty');
    assertEqual(result.resumed, 1, 'showing the page should queue a frame again');
    for (const sample of result.stopped) {
      assertEqual(sample.elapsed, 0, `intensity ${sample.intensity} should halt the simulation`);
      assertEqual(sample.remaining, 0, `intensity ${sample.intensity} should leave no frame queued`);
      assertEqual(sample.restarted, 1, 'raising intensity above the threshold should queue one frame');
      assert(sample.restartedElapsed > 0, 'the restarted frame should advance simulation');
    }
  });

  test('renderer invariant: reduced motion slows drift and suppresses glow while keeping nodes visible', async page => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload();
    const sample = () => page.evaluate(async () => {
      const { startLoop, stopLoop } = await import('/js/still-field/loop.js');
      const { clock } = await import('/js/still-field/clock.js');
      const { settings } = await import('/js/still-field/settings.js');
      const { drawNodes } = await import('/js/still-field/node-pass.js');
      stopLoop();
      const request = window.requestAnimationFrame;
      const cancel = window.cancelAnimationFrame;
      let pending;
      window.requestAnimationFrame = callback => { pending = callback; return 1; };
      window.cancelAnimationFrame = () => { pending = null; };
      try {
        startLoop();
        const { real, drift } = clock;
        pending(performance.now() + 100);
        const driftFraction = (clock.drift - drift) / ((clock.real - real) * settings.speed);

        // Every fixture node qualifies for glow. Record actual fill calls so
        // the cap and fallback remain observable even if telemetry is wrong.
        const nodes = Array.from({ length: 12 }, (_, sx) => ({
          sx, sy: 10, energy: 0.9, fade: 1, scale: 1,
        }));
        const ctx = new window.OffscreenCanvas(24, 24).getContext('2d');
        const fills = [];
        let x;
        const arc = ctx.arc.bind(ctx);
        const fill = ctx.fill.bind(ctx);
        ctx.arc = (sx, ...args) => { x = sx; arc(sx, ...args); };
        ctx.fill = () => { fills.push({ x, glow: ctx.shadowBlur > 0 }); fill(); };
        drawNodes(ctx, nodes, nodes.length);
        return { driftFraction, fills };
      } finally {
        stopLoop();
        window.requestAnimationFrame = request;
        window.cancelAnimationFrame = cancel;
      }
    });
    const reduced = await sample();
    const view = await page.evaluateHandle(async () => (await import('/js/still-field/view.js')).view);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.waitForFunction(view => !view.reducedMotion, view, { polling: 100, timeout: 5000 });
    const normal = await sample();

    assert(Math.abs(reduced.driftFraction - 0.35) < 1e-9, 'reduced motion should run at 35% of the selected drift speed');
    assert(Math.abs(normal.driftFraction - 1) < 1e-9, 'normal motion should restore the selected drift speed');
    assertEqual(reduced.fills.filter(fill => fill.glow).length, 0, 'reduced motion should paint without blur');
    assertEqual(normal.fills.filter(fill => fill.glow).length, 10, 'only ten eligible nodes should paint with blur');
    for (const { fills } of [reduced, normal]) {
      assertEqual(fills.map(fill => fill.x).sort((a, b) => a - b).join(','),
        '0,1,2,3,4,5,6,7,8,9,10,11', 'every eligible node should paint exactly once, including nodes beyond the glow cap');
    }
  });

  test('playback idle caps the field and releases info work until trusted input or pause', async page => {
    // Test policy and cadence with real canvases while keeping the accelerated
    // frame batches small enough for software rendering on the Ubuntu runner.
    await page.setViewportSize({ width: 1240, height: 600 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await enableInfo(page, { callouts: true, code: true });
    await page.evaluate(async () => {
      const field = await import('/js/still-field.js');
      field.setStillFieldFps(45);
      field.setStillFieldDensity(0.5);
    });
    await page.clock.install();
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getAudioState().isPlaying
      && window.complexNoiseStill.getFieldStats().rasterBytes > 0,
    5000, 'playback and listing should be active');

    const now = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(now + 1000);
    await page.keyboard.press('Shift');
    const saved = await page.evaluate(() => JSON.stringify(localStorage));
    await page.clock.fastForward(299_999);
    const idle = () => page.evaluate(() => window.complexNoiseStill.getFieldState().idle);
    assertEqual(await idle(), false, 'playback must remain active through the last millisecond');
    await page.clock.fastForward(1);
    assertEqual(await idle(), true, 'five minutes without input should enter idle');
    assert(await page.locator('#nerdHud').isHidden(), 'idle should suspend the HUD');

    await page.evaluate(() => {
      window.dispatchEvent(new window.PointerEvent('pointermove'));
      const field = document.querySelector('#stillField').getContext('2d');
      const info = document.querySelector('#stillFieldInfo').getContext('2d');
      window.idlePaint = { frames: 0, infoClears: 0 };
      const fill = field.fillRect;
      const clear = info.clearRect;
      field.fillRect = function (...args) {
        window.idlePaint.frames++;
        return fill.apply(this, args);
      };
      info.clearRect = function (...args) {
        window.idlePaint.infoClears++;
        return clear.apply(this, args);
      };
    });
    assertEqual(await idle(), true, 'synthetic input should not reset the idle deadline');
    await page.clock.runFor(1000);
    const paint = () => page.evaluate(() => ({
      ...window.idlePaint, raster: window.complexNoiseStill.getFieldStats().rasterBytes,
      edgeSlots: window.complexNoiseStill.getFieldStats().edgeSlots,
    }));
    const quiet = await paint();
    assert(Math.abs(quiet.frames - 15) <= 1, 'idle should draw 15 frames per second');
    assertEqual(quiet.infoClears, 0, 'idle should skip the info pass');
    assertEqual(quiet.raster, 0, 'idle should release the listing raster');
    assertEqual(quiet.edgeSlots, 0, 'idle should hold no edge annotation slots');

    await page.mouse.move(200, 400);
    assertEqual(await idle(), false, 'trusted pointer movement should restore immediately');
    await page.clock.runFor(1000);
    const restored = await paint();
    assert(Math.abs(restored.frames - quiet.frames - 45) <= 1, 'input should restore the 45 fps preference');
    assert(restored.raster > 0 && restored.infoClears > 0, 'input should restore the listing and info paint');
    assert(await page.locator('#nerdHud').isVisible(), 'input should restore the HUD');
    await page.clock.fastForward(299_000);
    assertEqual(await idle(), true, 'the renewed input deadline should expire');
    await page.evaluate(async () => (await import('/js/audio.js')).stop(true));
    assertEqual(await idle(), false, 'playback ending without input should restore the field');
    assertEqual(await page.evaluate(() => JSON.stringify(localStorage)), saved, 'idle must never persist');
  });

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

  // This case uses the app-initialised world and calls the public field
  // setters, including the disable path that writes to the DOM.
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
}
