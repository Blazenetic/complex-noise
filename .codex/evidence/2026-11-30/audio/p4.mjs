// Run from this checkout with an optional path to a baseline checkout or archive.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bandEdges, referenceRate, sampleRates, seededRandom, spectrumLevels } from '../../../../tests/cases/sample-rate.mjs';

const { GENERATORS } = await import(process.argv[2]
  ? pathToFileURL(resolve(process.argv[2], 'js/noise.js'))
  : new URL('../../../../js/noise.js', import.meta.url));

const seeds = [1, 42, 20261130];
const random = Math.random;
const db = power => +(10 * Math.log10(power)).toFixed(2);
const results = [];
for (const [colour, generate] of Object.entries(GENERATORS)) {
  for (const rate of sampleRates) {
    const length = rate * 12;
    const data = new Float32Array(length);
    const powers = bandEdges.slice(1).map(() => 0);
    let weighted = 0;
    let peak = 0;
    let meanSquare = 0;
    const generationMs = [];
    const hash = createHash('sha256');
    for (const seed of [0, ...seeds]) {
      let metrics;
      try {
        Math.random = seededRandom(seed);
        const t0 = performance.now();
        metrics = generate(data, length, rate);
        if (seed !== 0) generationMs.push(performance.now() - t0);
      } finally {
        Math.random = random;
      }
      if (seed === 0) continue; // Warm up the generator before measuring.
      hash.update(new Uint8Array(data.buffer));
      peak = Math.max(peak, metrics.peak);
      meanSquare += metrics.rms ** 2 / seeds.length;
      const spectrum = spectrumLevels(data, rate);
      weighted += spectrum.weighted / seeds.length;
      spectrum.bands.forEach((power, i) => { powers[i] += power / seeds.length; });
    }
    generationMs.sort((a, b) => a - b);
    results.push({ colour, rate, meanSquare, weighted, powers, peak, digest: hash.digest('hex'), generationMs: generationMs[1] });
  }
}

console.log(JSON.stringify({
  seeds, bandEdges, referenceRate, results: results.map(row => {
    const ref = results.find(r => r.colour === row.colour && r.rate === referenceRate);
    return {
      colour: row.colour,
      rate: row.rate,
      rmsDb: db(row.meanSquare),
      rmsDriftDb: db(row.meanSquare / ref.meanSquare),
      aWeightedDb: db(row.weighted),
      aWeightedDriftDb: db(row.weighted / ref.weighted),
      bandDriftDb: row.powers.map((power, i) => db(power / ref.powers[i])),
      peak: +row.peak.toFixed(4),
      digest: row.digest,
      generationMs: +row.generationMs.toFixed(2),
    };
  }),
}, null, 2));
