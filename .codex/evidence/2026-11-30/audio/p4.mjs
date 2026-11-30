import { GENERATORS } from '../../../../js/noise.js';
// generation time + RMS + spectral share by band at several sample rates
function dft(data, fs, f) { // single-bin power via Goertzel-ish on a decimated slice
  let re = 0, im = 0; const w = 2 * Math.PI * f / fs; for (let i = 0; i < data.length; i++) { re += data[i] * Math.cos(w * i); im += data[i] * Math.sin(w * i); } return (re * re + im * im) / data.length;
}
for (const type of ['brown','pink','white','green','fan','rain']) {
  for (const fs of [44100, 48000, 96000]) {
    const n = fs * 12; const d = new Float32Array(n);
    const t = performance.now(); GENERATORS[type](d, n, fs); const ms = performance.now() - t;
    let s = 0, pk = 0; for (const v of d) { s += v * v; pk = Math.max(pk, Math.abs(v)); }
    // share of power below 20 Hz via welch-lite: use long-window averages — approximate by lowpass energy of 1s block means
    const block = Math.floor(fs / 20); let low = 0; for (let b = 0; b + block <= n; b += block) { let m = 0; for (let i = 0; i < block; i++) m += d[b + i]; m /= block; low += m * m * block; }
    const bands = [30, 60, 120, 250, 500, 1000, 2000, 4000].map(f => Math.round(10 * Math.log10(dft(d.subarray(0, 48000), fs, f) + 1e-12)));
    console.log(type.padEnd(6), fs, 'gen', ms.toFixed(0) + 'ms', 'rms', Math.sqrt(s / n).toFixed(3), 'peak', pk.toFixed(2), 'sub20Hz-ish power share', (low / s).toFixed(3), 'dB@30..4k', bands.join(','));
  }
}
