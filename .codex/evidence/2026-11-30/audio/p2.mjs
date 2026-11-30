import { run } from './harness.mjs';
const init = () => {
  const P = AudioContext.prototype, og = P.createGain;
  window.__gains = [];
  P.createGain = function (...a) { const g = og.apply(this, a); window.__gains.push(g); return g; };
};
// sanity + TECH-03 + fade-in/volume
const res = await run(async page => {
  const out = {};
  await page.evaluate(scale => { window.__inputScale = scale; }, Number(process.env.AUDIO_PROBE_SCALE ?? 0.5));
  await page.click('#playBtn', { force: true });
  await page.waitForTimeout(1500);
  out.sanityMetric = await page.evaluate(async () => { const a = (await import('/js/audio.js')).getAnalyser(); const d = new Uint8Array(a.frequencyBinCount); a.getByteFrequencyData(d); return Math.max(...d); });
  // TECH-03: colour switch then volume input
  for (const withVol of [false, true]) {
    out['tech03_' + withVol] = await page.evaluate(async withVol => {
      const outputGain = () => window.__gains.reduce((product, node) => product * node.gain.value, 1 / window.__inputScale);
      const ctx = (await import('/js/audio.js')).getAudioContext();
      const audio = await import('/js/audio.js');
      const startedAt = [];
      const startPreparationMs = [];
      let bufferAt;
      const origBuffer = ctx.createBuffer;
      ctx.createBuffer = function (...a) { bufferAt = performance.now(); return origBuffer.apply(this, a); };
      const origStart = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...a) { startedAt.push(outputGain()); startPreparationMs.push(performance.now() - bufferAt); return origStart.apply(this, a); };
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const next = audio.getCurrentType() === 'white' ? 'pink' : 'white';
      document.querySelector(`.type-btn[data-type="${next}"]`).click();
      if (withVol) { await wait(20); const v = document.getElementById('volume'); v.value = String(parseFloat(v.value) + 0.01); v.dispatchEvent(new Event('input')); }
      await wait(600);
      AudioBufferSourceNode.prototype.start = origStart;
      ctx.createBuffer = origBuffer;
      return { gainAtNewSourceStart: startedAt, finalGain: outputGain(), startPreparationMs, vol: audio.getCurrentVolume() };
    }, withVol);
  }
  return out;
}, { init });
console.log(JSON.stringify(res, null, 1));
