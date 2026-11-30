import { run } from './harness.mjs';
const init = () => {
  const P = AudioContext.prototype, og = P.createGain;
  window.__gains = [];
  P.createGain = function (...a) { const g = og.apply(this, a); window.__gains.push(g); return g; };
};
// sanity + TECH-03 + fade-in/volume
const res = await run(async page => {
  const out = {};
  await page.click('#playBtn', { force: true });
  await page.waitForTimeout(1500);
  out.sanityMetric = await page.evaluate(async () => { const a = (await import('/js/audio.js')).getAnalyser(); const d = new Uint8Array(a.frequencyBinCount); a.getByteFrequencyData(d); return Math.max(...d); });
  // TECH-03: colour switch then volume input
  for (const withVol of [false, true]) {
    out['tech03_' + withVol] = await page.evaluate(async withVol => {
      const gain = window.__gains[0];
      const ctx = (await import('/js/audio.js')).getAudioContext();
      const audio = await import('/js/audio.js');
      const startedAt = [];
      const origStart = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...a) { startedAt.push(gain.gain.value); return origStart.apply(this, a); };
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const next = audio.getCurrentType() === 'white' ? 'pink' : 'white';
      document.querySelector(`.type-btn[data-type="${next}"]`).click();
      if (withVol) { await wait(20); const v = document.getElementById('volume'); v.value = String(parseFloat(v.value) + 0.01); v.dispatchEvent(new Event('input')); }
      await wait(600);
      AudioBufferSourceNode.prototype.start = origStart;
      return { gainAtNewSourceStart: startedAt, finalGain: gain.gain.value, vol: audio.getCurrentVolume() };
    }, withVol);
  }
  return out;
}, { init });
console.log(JSON.stringify(res, null, 1));
