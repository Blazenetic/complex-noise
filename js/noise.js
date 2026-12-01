/**
 * Procedural noise buffer generators.
 *
 * Algorithms sourced from classic noisehack / Paul Kellet methods.
 * These produce continuous-feeling stochastic signals; the buffer is looped
 * forever, so every generator here has to be *periodic*, not merely long.
 *
 * ## Adding a noise colour (the main extension point in this file)
 *
 * 1. Add a fill function to `GENERATORS` below. It receives the Float32Array to
 *    populate, its length, and the context sample rate, and should write
 *    samples in roughly the −1…1 range. Derive frequency-dependent
 *    coefficients from the sample rate and scale output by `whiteDensityGain`.
 * 2. Add the name to `NOISE_TYPES` in constants.js.
 * 3. Add a `<button class="type-btn" data-type="...">` in index.html.
 *
 * app.js wires the button automatically from `data-type`, so no event code
 * needs to change.
 *
 * ## Four rules a new colour has to obey
 *
 * **Match the perceived loudness of the existing colours.** Switching colour
 * mid-session must not change how loud the room is — people are asleep in front
 * of this. Raw RMS is the wrong thing to match on: green's energy sits near
 * 520 Hz where the ear is most sensitive and brown's near 130 Hz where it is
 * not, so at equal RMS green lands several decibels louder. The gains below are
 * set against an *A-weighted* level, the standard low-level loudness
 * approximation, which also happens to agree with how the original three
 * already relate to each other by ear. `tests/run.mjs` measures it, and holds
 * every colour inside ±2 dB of the brown/pink centre.
 *
 * **Leave headroom.** A Gaussian-ish noise of this buffer length peaks around
 * 5.15× its RMS, so an RMS much above 0.18 will clip on the loudest sample. The
 * first cut of green, fan and rain peaked over 1.0.
 *
 * **Be periodic over the buffer, not just long.** Two ways to get this wrong,
 * both of which were measurable:
 *
 * - A filter started from zero state makes a step at every wrap, because
 *   sample 0 comes out of a silent filter and sample N−1 does not. Brown was
 *   doing this before the seam pass below existed: a jump 1.7× larger than
 *   anything else in the signal, every twelve seconds, all night.
 * - An amplitude LFO whose period does not divide the buffer restarts
 *   mid-cycle at every wrap — +0.7 dB (fan) and +1.0 dB (rain) on the first cut
 *   of those two. Derive its rate from `lfoStep()`.
 *
 * **Keep the spectrum stable across sample rates.** Derive coefficients from
 * the context sample rate (fs) in Hz, using the existing 48 kHz sound as the
 * reference. Use `whiteDensityGain(fs)` to compensate for the change in white
 * power per Hz, then check A-weighted matching and headroom at each rate.
 *
 * ## The seam pass
 *
 * A stable IIR filter fed a periodic input settles into a periodic output, but
 * only once its state has forgotten the silence it started from. So each
 * stateful generator keeps the head of its white-noise sequence in a small
 * scratch array (`seamScratch`), fills the whole buffer, and then runs that
 * head through *again* carrying the state the buffer ended on. The second lap
 * is the state the filter would really have been in on the next time round, so
 * sample 0 now follows sample N−1 continuously; and because the scratch array
 * is far longer than the filter's memory, the first sample past it is
 * continuous too. Peak and RMS count the head only on the second pass,
 * so both describe the samples that will actually play.
 *
 * The per-sample work is deliberately written out inline in each generator
 * rather than handed to a shared callback. Passing a step function to one shared
 * loop reads better and measured six times slower — the call site sees five
 * different closures, so nothing inlines. Buffer generation blocks the main
 * thread during the 150 ms cross-fade of a colour change, so that cost is a
 * visible one. Keep new colours inline too.
 */

import { BUFFER_DURATION, DEFAULTS } from './constants.js';

const REFERENCE_RATE = 48000;
const SEAM_WARMUP = 16384;
let seamScratch = new Float32Array(SEAM_WARMUP);

/**
 * Re-filter about nineteen time constants of pink's slowest pole (0.99886
 * at 48 kHz). Keep the warmup in seconds as the poles move with sample rate.
 * Reuse the scratch across synchronous generations and grow only as needed.
 */
function fillSeamHead(length, sampleRate) {
  const n = Math.min(Math.ceil(SEAM_WARMUP * sampleRate / REFERENCE_RATE), length);
  if (n > seamScratch.length) seamScratch = new Float32Array(n);
  for (let i = 0; i < n; i++) seamScratch[i] = Math.random() * 2 - 1;
  return n;
}

/**
 * Match the pole's decay in seconds and keep its DC gain. The output gain
 * separately compensates for white power per Hz falling as the rate rises.
 */
function lowpassPole(pole, feed, sampleRate) {
  const decay = pole ** (REFERENCE_RATE / sampleRate);
  return [decay, feed * ((1 - decay) / (1 - pole))];
}

// Keep the reference recurrence's division and rounding, including when
// the coefficients are adjusted for a different clock.
function brownCoeffs(sampleRate) {
  if (sampleRate === REFERENCE_RATE) return [1, 0.02];
  const [pole, feed] = lowpassPole(1 / 1.02, 0.02 / 1.02, sampleRate);
  return [pole * 1.02, feed * 1.02];
}

function whiteDensityGain(sampleRate) {
  return Math.sqrt(sampleRate / REFERENCE_RATE);
}

function pinkPoles(sampleRate) {
  return [
    lowpassPole(0.99886, 0.0555179, sampleRate),
    lowpassPole(0.99332, 0.0750759, sampleRate),
    lowpassPole(0.96900, 0.1538520, sampleRate),
    lowpassPole(0.86650, 0.3104856, sampleRate),
    lowpassPole(0.55000, 0.5329522, sampleRate),
  ];
}

/**
 * Angular step, in radians per sample, for an amplitude LFO that completes a
 * whole number of cycles across the buffer.
 *
 * The buffer loops forever, so an LFO whose period does not divide the buffer
 * length jumps back to its starting phase at every wrap — a step change in
 * level every BUFFER_DURATION seconds, which in an app people sleep to is the
 * one thing that must not happen. Rounding to whole cycles removes it outright,
 * at the cost of pulling the period to the nearest divisor of the buffer, so
 * pick a target that already lands near one.
 *
 * Exported only so `tests/run.mjs` can assert the whole-cycle property
 * directly. It cannot be checked from the samples instead: the wrap step it
 * prevents is around 0.6 dB, and the intended modulation and the noise's own
 * short-window level both move further than that.
 *
 * @param {number} targetPeriodSec the period the sound wants, in seconds
 * @param {number} length buffer length in samples
 * @param {number} sampleRate
 * @returns {number} radians per sample
 */
export function lfoStep(targetPeriodSec, length, sampleRate) {
  const cycles = Math.max(1, Math.round(length / (sampleRate * targetPeriodSec)));
  return 2 * Math.PI * cycles / length;
}

/**
 * Robert Bristow-Johnson constant-0-dB-peak bandpass, normalised by a0. `b1`
 * is always zero in this form, so it is not returned.
 *
 * @param {number} f0 centre frequency in Hz
 * @param {number} q
 * @param {number} sampleRate
 * @returns {{b0: number, b2: number, a1: number, a2: number}}
 */
function bandpassCoeffs(f0, q, sampleRate) {
  const w0 = 2 * Math.PI * f0 / sampleRate;
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0,
    b2: -alpha / a0,
    a1: (-2 * Math.cos(w0)) / a0,
    a2: (1 - alpha) / a0,
  };
}

/**
 * Output gains for the three newer colours, set by measurement rather than by
 * ear: each lands its colour inside a decibel of the brown/pink A-weighted
 * centre while keeping the peak under about 0.95. Green sits deliberately a
 * little above centre — it is the only narrow-band colour here, and a single
 * band reads quieter than a broadband one at equal weighted level.
 */
const GREEN_GAIN = 1.28;
const FAN_GAIN = 1.08;
const RAIN_GAIN = 0.72;

// Keep the 48 kHz rounding path separate from the multiply-only recurrence.
// A per-sample choice slowed the 96 kHz fill. Both paths use the same seam pass.
function fillReferenceBrown(data, length) {
  const warm = fillSeamHead(length, REFERENCE_RATE);
  let lastOut = 0;
  let peak = 0;
  let squares = 0;
  for (let pass = 0; pass < 2; pass++) {
    const end = pass === 0 ? length : warm;
    for (let i = 0; i < end; i++) {
      const white = i < warm ? seamScratch[i] : Math.random() * 2 - 1;
      lastOut = (lastOut + 0.02 * white) / 1.02;
      const sample = Math.fround(lastOut * 3.5);
      data[i] = sample;
      if (pass !== 0 || i >= warm) {
        peak = Math.max(peak, Math.abs(sample));
        squares += sample * sample;
      }
    }
  }
  return { peak, rms: Math.sqrt(squares / length) };
}

/**
 * Sample generators keyed by noise colour.
 *
 * Defaults to the original tuning rate for direct calls without a context.
 *
 * @type {Record<string, (data: Float32Array, length: number, sampleRate?: number) => {peak: number, rms: number}>}
 */
export const GENERATORS = {
  /** Flat spectrum — equal energy per hertz. Stateless, so already periodic. */
  white(data, length, sampleRate = REFERENCE_RATE) {
    // Preserve in-band density through 96 kHz. Above that, accept drift to
    // keep white's raw peak at or below the 96 kHz bound (about 0.71).
    const gain = 0.5 * Math.min(whiteDensityGain(sampleRate), Math.SQRT2);
    let peak = 0;
    let squares = 0;
    for (let i = 0; i < length; i++) {
      const sample = Math.fround((Math.random() * 2 - 1) * gain);
      data[i] = sample;
      peak = Math.max(peak, Math.abs(sample));
      squares += sample * sample;
    }
    return { peak, rms: Math.sqrt(squares / length) };
  },

  /** Brownian / red noise — leaky integrator of white noise (−6 dB/octave). */
  brown(data, length, sampleRate = REFERENCE_RATE) {
    if (sampleRate === REFERENCE_RATE) return fillReferenceBrown(data, length);
    let peak = 0;
    let squares = 0;
    const warm = fillSeamHead(length, sampleRate);
    const [pole, feed] = lowpassPole(1 / 1.02, 0.02 / 1.02, sampleRate);
    const gain = 3.5 * whiteDensityGain(sampleRate);
    let lastOut = 0;
    for (let pass = 0; pass < 2; pass++) {
      const end = pass === 0 ? length : warm;
      for (let i = 0; i < end; i++) {
        const white = i < warm ? seamScratch[i] : Math.random() * 2 - 1;
        lastOut = pole * lastOut + feed * white;
        const sample = Math.fround(lastOut * gain);
        data[i] = sample;
        if (pass !== 0 || i >= warm) {
          peak = Math.max(peak, Math.abs(sample));
          squares += sample * sample;
        }
      }
    }
    return { peak, rms: Math.sqrt(squares / length) };
  },

  /** Pink noise — Paul Kellet refined multi-pole approximation (−3 dB/octave). */
  pink(data, length, sampleRate = REFERENCE_RATE) {
    const gain = 0.11 * whiteDensityGain(sampleRate);
    let peak = 0;
    let squares = 0;
    const warm = fillSeamHead(length, sampleRate);
    const [[p0, f0], [p1, f1], [p2, f2], [p3, f3], [p4, f4]] = pinkPoles(sampleRate);
    // Keep Kellet's near-Nyquist correction (negative pole and one-sample tap)
    // tied to the digital band edge. The positive poles shape the audible slope.
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let pass = 0; pass < 2; pass++) {
      const end = pass === 0 ? length : warm;
      for (let i = 0; i < end; i++) {
        const white = i < warm ? seamScratch[i] : Math.random() * 2 - 1;
        b0 = p0 * b0 + white * f0;
        b1 = p1 * b1 + white * f1;
        b2 = p2 * b2 + white * f2;
        b3 = p3 * b3 + white * f3;
        b4 = p4 * b4 + white * f4;
        b5 = -0.7616 * b5 - white * 0.0168980;
        const sample = Math.fround((b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * gain);
        data[i] = sample;
        b6 = white * 0.115926;
        if (pass !== 0 || i >= warm) {
          peak = Math.max(peak, Math.abs(sample));
          squares += sample * sample;
        }
      }
    }
    return { peak, rms: Math.sqrt(squares / length) };
  },

  /**
   * Green noise — mid-range emphasis for stream / soft foliage character.
   *
   * Why this shape: white is too bright to listen to for eight hours and brown
   * is too dark to have any texture at all. A moderate-Q bandpass near 520 Hz
   * puts the energy where soft running water and moving leaves live, for the
   * cost of one biquad. The ear is much more sensitive here than in brown's
   * bass-heavy range, so its output is matched perceptually rather than by RMS.
   */
  green(data, length, sampleRate = REFERENCE_RATE) {
    const gain = GREEN_GAIN * whiteDensityGain(sampleRate);
    let peak = 0;
    let squares = 0;
    const { b0, b2, a1, a2 } = bandpassCoeffs(520, 1.0, sampleRate);
    const warm = fillSeamHead(length, sampleRate);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let pass = 0; pass < 2; pass++) {
      const end = pass === 0 ? length : warm;
      for (let i = 0; i < end; i++) {
        const x0 = i < warm ? seamScratch[i] : Math.random() * 2 - 1;
        const y0 = b0 * x0 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = x0;
        y2 = y1; y1 = y0;
        const sample = Math.fround(y0 * gain);
        data[i] = sample;
        if (pass !== 0 || i >= warm) {
          peak = Math.max(peak, Math.abs(sample));
          squares += sample * sample;
        }
      }
    }
    return { peak, rms: Math.sqrt(squares / length) };
  },

  /**
   * Fan / airflow — soft mechanical whir.
   *
   * Why this shape: pink for the natural 1/f slope, a gentle one-pole lowpass
   * to take the hiss off it, and an extremely shallow slow LFO for the sense of
   * a blade going round. The cutoff is deliberately no lower than this. Down at
   * a few hundred hertz it stops sounding like moving air and starts sounding
   * like traffic through a wall, and it sheds so much of the band the ear is
   * sensitive to that matching the other colours' loudness needs a gain that
   * clips — at 900 Hz the peak lands at 1.03 before it is even level with pink.
   *
   * The modulation is sub-rhythmic and shallow on purpose: enough that the
   * sound is not dead flat, nowhere near enough to read as a beat. It runs a
   * whole number of cycles per buffer — see `lfoStep()`.
   */
  fan(data, length, sampleRate = REFERENCE_RATE) {
    let peak = 0;
    let squares = 0;
    const dt = 1 / REFERENCE_RATE;
    const referenceAlpha = dt / (1 / (2 * Math.PI * 2600) + dt);
    const alphaLp = sampleRate === REFERENCE_RATE
      ? referenceAlpha
      : 1 - (1 - referenceAlpha) ** (REFERENCE_RATE / sampleRate);
    const gain = FAN_GAIN * whiteDensityGain(sampleRate);
    // One slow cycle per buffer. Written as a period that already divides
    // BUFFER_DURATION so `lfoStep` has nothing to round and the number here is
    // the number you hear.
    const lfo = lfoStep(12, length, sampleRate);
    const lfoSin = Math.sin(lfo);
    const lfoCos = Math.cos(lfo);
    const depth = 0.11;
    const warm = fillSeamHead(length, sampleRate);
    const [[p0, f0], [p1, f1], [p2, f2], [p3, f3], [p4, f4]] = pinkPoles(sampleRate);
    // Keep Kellet's near-Nyquist correction (negative pole and one-sample tap)
    // tied to the digital band edge. The positive poles shape the audible slope.
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    let lp = 0;
    for (let pass = 0; pass < 2; pass++) {
      const end = pass === 0 ? length : warm;
      let sinPhase = 0;
      let cosPhase = 1;
      for (let i = 0; i < end; i++) {
        const white = i < warm ? seamScratch[i] : Math.random() * 2 - 1;
        b0 = p0 * b0 + white * f0;
        b1 = p1 * b1 + white * f1;
        b2 = p2 * b2 + white * f2;
        b3 = p3 * b3 + white * f3;
        b4 = p4 * b4 + white * f4;
        b5 = -0.7616 * b5 - white * 0.0168980;
        const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
        b6 = white * 0.115926;
        lp += alphaLp * (pink - lp);
        const sample = Math.fround(lp * (1 + depth * sinPhase) * gain);
        data[i] = sample;
        const nextSin = sinPhase * lfoCos + cosPhase * lfoSin;
        cosPhase = cosPhase * lfoCos - sinPhase * lfoSin;
        sinPhase = nextSin;
        if (pass !== 0 || i >= warm) {
          peak = Math.max(peak, Math.abs(sample));
          squares += sample * sample;
        }
      }
    }
    return { peak, rms: Math.sqrt(squares / length) };
  },

  /**
   * Rain — calm continuous rain texture. No thunder, no discrete drops.
   *
   * Why this shape: a brown bed for the steady wet body, a bandpass layer near
   * 1400 Hz for the brighter granular surface, and a very slow swell on the
   * surface layer only. Both layers are driven from one white sequence rather
   * than two — they sit in different bands, so they are uncorrelated where it
   * matters, and it halves the random draws.
   *
   * Everything stays a continuous stochastic process, so there is no event to
   * be startled by and nothing that has to line up with the loop point.
   */
  rain(data, length, sampleRate = REFERENCE_RATE) {
    let peak = 0;
    let squares = 0;
    const { b0, b2, a1, a2 } = bandpassCoeffs(1400, 1.2, sampleRate);
    // Two cycles per buffer — again an exact divisor of BUFFER_DURATION.
    const swell = lfoStep(6, length, sampleRate);
    const swellSin = Math.sin(swell);
    const swellCos = Math.cos(swell);
    const depth = 0.14;
    const warm = fillSeamHead(length, sampleRate);
    const [pole, feed] = brownCoeffs(sampleRate);
    const gain = RAIN_GAIN * whiteDensityGain(sampleRate);
    let bed = 0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let pass = 0; pass < 2; pass++) {
      const end = pass === 0 ? length : warm;
      let sinPhase = 0;
      let cosPhase = 1;
      for (let i = 0; i < end; i++) {
        const white = i < warm ? seamScratch[i] : Math.random() * 2 - 1;
        bed = (pole * bed + feed * white) / 1.02;
        const y0 = b0 * white + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = white;
        y2 = y1; y1 = y0;
        const surface = y0 * 0.9 * (1 + depth * sinPhase);
        const sample = Math.fround((bed * 3.5 * 0.65 + surface) * gain);
        data[i] = sample;
        const nextSin = sinPhase * swellCos + cosPhase * swellSin;
        cosPhase = cosPhase * swellCos - sinPhase * swellSin;
        sinPhase = nextSin;
        if (pass !== 0 || i >= warm) {
          peak = Math.max(peak, Math.abs(sample));
          squares += sample * sample;
        }
      }
    }
    return { peak, rms: Math.sqrt(squares / length) };
  },
};

/**
 * Generate a mono AudioBuffer filled with the requested noise type.
 *
 * Unknown types fall back to the default colour rather than returning silence,
 * so a typo in a new noise colour is audible and logged instead of producing a
 * dead-quiet player at 2 a.m.
 *
 * @param {BaseAudioContext} ctx
 * @param {string} type one of the keys of GENERATORS
 * @param {number} [durationSec=BUFFER_DURATION]
 * @returns {AudioBuffer}
 */
export function generateNoiseBuffer(ctx, type, durationSec = BUFFER_DURATION) {
  return generateMeasuredNoiseBuffer(ctx, type, durationSec).buffer;
}

/**
 * Generate a loop with the peak and RMS of the final Float32 samples.
 * @param {BaseAudioContext} ctx
 * @param {string} type one of the keys of GENERATORS
 * @param {number} [durationSec=BUFFER_DURATION]
 * @returns {{buffer: AudioBuffer, peak: number, rms: number}}
 */
export function generateMeasuredNoiseBuffer(ctx, type, durationSec = BUFFER_DURATION) {
  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * durationSec);
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);

  let generate = GENERATORS[type];
  if (!generate) {
    console.warn(`[complex-noise] unknown noise type "${type}" — falling back to "${DEFAULTS.type}"`);
    generate = GENERATORS[DEFAULTS.type];
  }
  return { buffer, ...generate(data, length, sampleRate) };
}
