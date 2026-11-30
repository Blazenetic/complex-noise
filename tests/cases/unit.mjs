import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { assert, assertEqual } from '../lib/helpers.mjs';

/** Register the browser-independent renderer and HUD cases. */
export function registerFieldAndHudUnits(test) {
  test('unit: theme colours parse and ramp', async () => {
    const { parseColor, buildPalette, COLOR_STEPS } = await import('../../js/still-field/palette.js');
    const ramp = new Array(COLOR_STEPS).fill('');
    buildPalette(ramp,
      { r: 0, g: 0, b: 0, a: 1 },
      { r: 128, g: 128, b: 128, a: 1 },
      { r: 255, g: 255, b: 255, a: 1 });
    const r = {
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

  test('unit: edge measurement tables retain sampled values and grow in bands', async () => {
    const edge = await import('../../js/still-field/edge-labels.js');
    const { world } = await import('../../js/still-field/world.js');
    const { view } = await import('../../js/still-field/view.js');
    const { w, h } = view;
    const originalRadius = world.linkRadius;
    const captions = [];
    const noop = () => {};
    const ctx = {
      save: noop, restore: noop, translate: noop, rotate: noop,
      beginPath: noop, moveTo: noop, lineTo: noop, stroke: noop,
      fillText: text => captions.push(text),
    };
    const a = { id: 1, z: 0, energy: 0, degree: 0 };
    const span = { ...a, id: 2 };
    const reach = { ...a, id: 6 };
    const track = (b, y, distance) =>
      edge.trackEdgeAnnotation(a, b, 100, y, 250, y, distance, 0.2, 0.5, 6);

    try {
      view.w = 800;
      view.h = 600;
      assertEqual(edge.edgeTableBytes(), 0, 'edge tables are lazy');

      world.linkRadius = 2214;
      track(span, 100, 2140.6);
      track(reach, 200, 2070);
      edge.drawEdgeAnnotations(ctx, 0.1);
      const initialBytes = edge.edgeTableBytes();
      assert(captions.includes('2141 u') && captions.includes('r 2214 u'),
        'samples taken before the first draw must print their actual measurements');

      captions.length = 0;
      world.linkRadius = 2260;
      track(span, 100, 2250.4);
      edge.drawEdgeAnnotations(ctx, 0.1);
      assertEqual(edge.edgeTableBytes(), initialBytes, 'growth within a band reuses its strings');

      captions.length = 0;
      world.linkRadius = 2800;
      track(span, 100, 2701);
      edge.drawEdgeAnnotations(ctx, 0.1);
      const grownBytes = edge.edgeTableBytes();
      assert(grownBytes > initialBytes && captions.includes('2701 u'),
        'a sample taken before growth must survive the next paint');

      captions.length = 0;
      world.linkRadius = 1000;
      edge.beginEdgeLabelFrame();
      edge.drawEdgeAnnotations(ctx, 0.1);
      assertEqual(edge.edgeTableBytes(), grownBytes, 'shrinking retains the high-water band');
      assert(captions.includes('2701 u') && captions.includes('r 2214 u'),
        'fading captions must keep their sampled measurements after a shrink');
    } finally {
      edge.resetEdgeSlots();
      world.linkRadius = originalRadius;
      Object.assign(view, { w, h });
    }
  });

  test('unit: source listing values match their transcript slots', async () => {
    const code = await import('../../js/still-field/code-lines.js');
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

    const r = {
      count: code.CODE_VALUE_COUNT,
      summary: code.CODE_SUMMARY_SLOT,
      namedSummary: code.CODE_VALUE_SLOT.summary,
      ordered: code.defineCodeValueMap(values),
      lineSlots,
      missing: mapError(Object.fromEntries(Object.entries(values).slice(1))),
      extra: mapError({ ...values, retired: 'stale' }),
    };

    assertEqual(r.count, 22, 'the source listing has twenty-one line values and one footer summary');
    assertEqual(r.summary, r.namedSummary, 'the footer summary must use the named slot contract');
    assertEqual(r.ordered[0], 'value-0', 'a named producer must land in its declared integer slot');
    assertEqual(r.ordered[r.summary], `value-${r.summary}`, 'the summary producer must remain in the contract');
    assertEqual(new Set(r.lineSlots).size, r.lineSlots.length, 'no two transcript lines may share one live slot');
    assertEqual(r.lineSlots.length, r.count - 1, 'every live slot except the footer summary must reach one line');
    assert(r.missing.includes('missing dt'), 'a missing source value producer must fail at boot');
    assert(r.extra.includes('extra retired'), 'a retired source value producer must fail at boot');
  });

  test('unit: the stats panel formats what the renderer measured', async () => {
    const hud = await import('../../js/hud.js');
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
      linkBytes: 7744, gridBytes: 640, edgeTableBytes: 0, rasterBytes: 0,
      clock: 8, realClock: 4, keepOuts: 3,
      probeZ: 0.469, probeScale: 0.74, probeEnergy: 0.842,
      probeBreath: 0.98, probeWave: 0.99, probeAudio: 0.68,
      sampleDistance: 260, sampleTarget: 0.402, sampleStrength: 0.4, attackK: 0.148,
    };
    const metrics = { low: 0.61, mid: 0.418, high: 0.338 };
    const source = { type: 'brown', sampleRate: 44100 };
    const rows = hud.liveRows(base, metrics, source, 1000 / 30, 3400);

    const r = {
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
      withRaster: hud.liveRows({ ...base, edgeTableBytes: 65_536, rasterBytes: 1_785_856 }, metrics, source, 1000 / 30, 0).buffers,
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
    assertEqual(r.withRaster, '8.2 KiB · ~64.0 KiB edge text · 1.70 MiB raster · 0 alloc/frame',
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
}

/** Register the browser-independent noise maths case. */
export function registerNoiseUnits(test) {
  test('modulated colours complete whole LFO cycles across the buffer', async () => {
    // An LFO whose period does not divide the buffer snaps back to its starting
    // phase at every wrap, which is a step in level every twelve seconds, all
    // night. It is asserted here rather than on the samples because the step is
    // around 0.6 dB and both the intended modulation and the noise's own
    // short-window level move further than that.
    const { lfoStep } = await import('../../js/noise.js');
    const { BUFFER_DURATION } = await import('../../js/constants.js');
    const checks = [];
    for (const sr of [44100, 48000]) {
      const length = Math.floor(sr * BUFFER_DURATION);
      for (const target of [13.5, 6, 0.5, 400]) {
        const cycles = lfoStep(target, length, sr) * length / (2 * Math.PI);
        checks.push({ sr, target, cycles });
      }
    }

    for (const { sr, target, cycles } of checks) {
      assert(Math.abs(cycles - Math.round(cycles)) < 1e-9,
        `a ${target}s LFO at ${sr}Hz spans ${cycles} cycles per buffer — must be a whole number`);
      assert(Math.round(cycles) >= 1,
        `a ${target}s LFO at ${sr}Hz rounded down to ${cycles} cycles; it must never reach zero, `
        + 'which would freeze the modulation at full level');
    }
  });
}

// The CLI imports the registrations for discovery. Node executes this file to run them.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  registerFieldAndHudUnits(test);
  registerNoiseUnits(test);
}
