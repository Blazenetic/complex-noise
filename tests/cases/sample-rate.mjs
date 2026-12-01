import { assert, assertEqual } from '../lib/helpers.mjs';

export const sampleRates = [44100, 48000, 96000];
export const referenceRate = 48000;
export const bandEdges = [25, 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800];

export function seededRandom(seed) {
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

// Average one-sided power over Hann-windowed blocks. Use approximately the
// same window duration at all rates and integrate bins in physical Hz bands.
export function spectrumLevels(data, rate) {
  const size = rate > 50000 ? 32768 : 16384;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const reversed = new Uint16Array(size);
  const window = new Float64Array(size);
  const weights = new Float64Array(size / 2);
  const matchWeights = new Float64Array(size / 2);
  // The existing colour match uses a digital one-pole cascade. Evaluate its
  // response here so its tolerances still apply at each rate. Use analogue
  // A-weighting separately for drift so the meter does not change with rate.
  const highPoles = [20.598997, 20.598997, 107.65265, 737.86223]
    .map(hz => 1 / (1 + Math.tan(Math.PI * hz / rate)));
  const lowPole = 1 / (1 + Math.tan(Math.PI * 12194.217 / rate));
  const bands = bandEdges.slice(1).map(() => 0);
  let windowPower = 0;
  for (let i = 0; i < size; i++) {
    reversed[i] = (reversed[i >> 1] >> 1) | ((i & 1) * (size >> 1));
    window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size);
    windowPower += window[i] ** 2;
  }
  for (let k = 1; k < weights.length; k++) {
    const f2 = (k * rate / size) ** 2;
    // Analogue A-weighting, omitting the common 1 kHz normalisation.
    weights[k] = (12194.217 ** 2 * f2 ** 2 /
      ((f2 + 20.598997 ** 2) * (f2 + 12194.217 ** 2) *
        Math.sqrt((f2 + 107.65265 ** 2) * (f2 + 737.86223 ** 2)))) ** 2;
    const delta = 4 * Math.sin(Math.PI * k / size) ** 2;
    const denominator = pole => (1 - pole) ** 2 + pole * delta;
    matchWeights[k] = ((1 - lowPole) ** 2 / denominator(lowPole)) ** 2;
    for (const pole of highPoles) matchWeights[k] *= pole ** 2 * delta / denominator(pole);
  }
  let weighted = 0;
  let matchPower = 0;
  const blocks = Math.floor(data.length / size);
  for (let block = 0; block < blocks; block++) {
    const offset = block * size;
    im.fill(0);
    for (let i = 0; i < size; i++) re[reversed[i]] = data[offset + i] * window[i];
    for (let span = 2; span <= size; span *= 2) {
      const half = span / 2;
      for (let j = 0; j < half; j++) {
        const phase = -2 * Math.PI * j / span;
        const c = Math.cos(phase);
        const s = Math.sin(phase);
        for (let i = j; i < size; i += span) {
          const k = i + half;
          const r = re[k] * c - im[k] * s;
          const v = re[k] * s + im[k] * c;
          re[k] = re[i] - r;
          im[k] = im[i] - v;
          re[i] += r;
          im[i] += v;
        }
      }
    }
    let band = 0;
    for (let k = 1; k < weights.length; k++) {
      const hz = k * rate / size;
      const power = re[k] ** 2 + im[k] ** 2;
      weighted += power * weights[k];
      matchPower += power * matchWeights[k];
      while (hz >= bandEdges[band + 1]) band++;
      if (hz >= bandEdges[0] && band < bands.length) bands[band] += power;
    }
  }
  const scale = 2 / (blocks * size * windowPower);
  return {
    weighted: weighted * scale,
    matchPower: matchPower * scale,
    bands: bands.map(power => power * scale),
  };
}

export function registerSampleRateCases(test) {
  test('white density gain stays capped above 96 kHz', async page => {
    const peaks = await page.evaluate(async () => {
      const { GENERATORS } = await import('/js/noise.js');
      const random = Math.random;
      try {
        Math.random = () => 0;
        return [48000, 96000, 192000].map(rate => GENERATORS.white(new Float32Array(1), 1, rate).peak);
      } finally {
        Math.random = random;
      }
    });
    assertEqual(peaks[0], 0.5, 'white reference peak');
    assertEqual(peaks[1], Math.fround(Math.SQRT1_2), 'white 96 kHz peak');
    assertEqual(peaks[2], peaks[1], 'white headroom at 192 kHz');
  });

  test('native sample rates preserve noise level, spectrum, headroom and the 12-second loop', async page => {
    const reports = await page.evaluate(async () => {
      const { generateMeasuredNoiseBuffer, GENERATORS } = await import('/js/noise.js');
      const { sampleRates, seededRandom, spectrumLevels } = await import('/tests/cases/sample-rate.mjs');
      const reports = [];
      for (const rate of sampleRates) {
        for (const colour of Object.keys(GENERATORS)) {
          const context = new OfflineAudioContext(1, rate * 12 + 256, rate);
          const random = Math.random;
          let generated;
          try {
            Math.random = seededRandom(42);
            generated = generateMeasuredNoiseBuffer(context, colour);
          } finally {
            Math.random = random;
          }
          const { buffer, rms, peak } = generated;
          const source = context.createBufferSource();
          source.buffer = buffer;
          source.loop = true;
          source.connect(context.destination);
          source.start();
          const rendered = (await context.startRendering()).getChannelData(0);
          const data = rendered.subarray(0, rate * 12);
          let repeatError = 0;
          let renderError = 0;
          let renderedPeak = 0;
          const input = buffer.getChannelData(0);
          for (let i = 0; i < data.length; i++) {
            renderedPeak = Math.max(renderedPeak, Math.abs(data[i]));
            renderError = Math.max(renderError, Math.abs(data[i] - input[i]));
          }
          for (let i = 0; i < 256; i++) {
            repeatError = Math.max(repeatError, Math.abs(rendered[data.length + i] - data[i]));
          }
          // Compare the wrap with ordinary steps in this same seeded signal.
          const steps = Float32Array.from({ length: 40000 }, (_, i) =>
            Math.abs(data[i + rate + 1] - data[i + rate]));
          steps.sort();
          reports.push({
            rate, colour, duration: buffer.duration, bufferRate: buffer.sampleRate,
            frames: buffer.length, rms, peak, renderedPeak, renderError, repeatError,
            wrapStep: Math.abs(rendered[data.length] - data[data.length - 1]),
            p999: steps[39960], ...spectrumLevels(data, rate),
          });
        }
      }
      return reports;
    });

    const db = ratio => 10 * Math.log10(ratio);
    for (const m of reports) {
      const label = `${m.colour} at ${m.rate} Hz`;
      assertEqual(m.bufferRate, m.rate, `${label} buffer rate`);
      assertEqual(m.duration, 12, `${label} duration`);
      assertEqual(m.frames, 12 * m.rate, `${label} frame count`);
      assert(m.renderError < 1e-6 && m.repeatError < 1e-6, `${label} did not repeat at the exact frame`);
      const expectedPeak = m.colour === 'white' ? m.peak : 5.15 * m.rms;
      assert(m.rms > 0.05 && expectedPeak <= 1.15 && m.renderedPeak <= 1.15, `${label} RMS ${m.rms}, peak ${m.renderedPeak}`);
      assert(Math.abs(m.peak - m.renderedPeak) < 1e-6, `${label} peak telemetry differs from playback`);
      assert(m.wrapStep <= 1.25 * m.p999, `${label} loop step ${m.wrapStep} exceeds ordinary noise`);

      const atRate = colour => reports.find(r => r.rate === m.rate && r.colour === colour).matchPower;
      const centre = (Math.sqrt(atRate('brown')) + Math.sqrt(atRate('pink'))) / 2;
      const match = db(m.matchPower / centre ** 2);
      assert(Math.abs(match) <= 2, `${label} is ${match.toFixed(2)} dB from the brown/pink centre`);

      const reference = reports.find(r => r.rate === referenceRate && r.colour === m.colour);
      const drift = db(m.weighted / reference.weighted);
      assert(Math.abs(drift) <= 1, `${label} A-weighted drift ${drift.toFixed(2)} dB`);
      for (const [i, power] of m.bands.entries()) {
        const bandDrift = db(power / reference.bands[i]);
        assert(Math.abs(bandDrift) <= 2,
          `${label} drift in ${bandEdges[i]}–${bandEdges[i + 1]} Hz: ${bandDrift.toFixed(2)} dB`);
      }
    }
  });
}
