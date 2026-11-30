import { run } from './harness.mjs';

const mode = process.argv[2];
const inputScale = Number(process.env.AUDIO_PROBE_SCALE ?? 0.5);
const colours = ['brown', 'pink', 'white', 'green', 'fan', 'rain'];

async function measureColour(page, type) {
  const rows = await page.evaluate(async ({ mode, type, inputScale }) => {
    const { renderEqGraph, scanEqCorners, scanEqSteps } = await import('/tests/cases/audio.mjs');
    if (mode === 'corners') return scanEqCorners(type, [1, 2, 3], inputScale);
    if (mode === 'steps') {
      const band = { brown: 0, green: 1, white: 2 }[type];
      if (band === undefined) return [];
      return (await scanEqSteps(type, band)).map(row => ({ type, band, ...row }));
    }
    if (mode !== 'timing') throw new Error('Choose corners, steps or timing');
    const results = [];
    for (const volume of [0.22, 1]) for (const seed of [1, 2, 3]) {
      const eq = volume === 1 ? [12, 12, 12] : [0, 0, 0];
      const { preparationMs } = await renderEqGraph({ type, volume, seed, eq, seconds: 1, inputScale });
      results.push({ type, volume, seed, preparationMs });
    }
    return results;
  }, { mode, type, inputScale });
  for (const row of rows) {
    console.log(JSON.stringify(row));
    if (mode === 'steps' && !(row.db <= 0.5)) process.exitCode = 1;
    if (mode === 'corners') {
      const flat = row.eq.every(gain => gain === 0);
      if (flat ? row.trim !== 1 : !(row.pre > 0 && row.pre <= 1)) process.exitCode = 1;
      if (!(row.post > 0 && row.post <= 0.900001)) process.exitCode = 1;
    }
  }
}

if (mode === 'corners') {
  // Release the offline contexts and their rendered buffers between colours.
  for (const type of colours) await run(page => measureColour(page, type));
} else {
  await run(async page => {
    for (const type of colours) await measureColour(page, type);
  });
}
