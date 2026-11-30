import { run } from './harness.mjs';
const init = () => { const P = AudioContext.prototype, og = P.createGain; window.__gains = []; P.createGain = function (...a) { const g = og.apply(this, a); window.__gains.push(g); return g; }; };
// 1) volume nudge during the 0.9 s start fade-in
let r = await run(async page => {
  await page.evaluate(scale => { window.__inputScale = scale; }, Number(process.env.AUDIO_PROBE_SCALE ?? 0.5));
  await page.evaluate(() => { document.getElementById('playBtn').click(); });
  await page.waitForTimeout(150);
  return await page.evaluate(async () => {
    const outputGain = () => window.__gains.reduce((product, node) => product * node.gain.value, 1 / window.__inputScale); const samples = [];
    const v = document.getElementById('volume'); const t0 = performance.now();
    samples.push(['before nudge', +outputGain().toFixed(3)]);
    v.value = '0.23'; v.dispatchEvent(new Event('input'));
    for (let i = 0; i < 6; i++) { await new Promise(r => setTimeout(r, 10)); samples.push([Math.round(performance.now() - t0), +outputGain().toFixed(3)]); }
    return samples;
  });
}, { init });
console.log('volume nudge during fade-in', JSON.stringify(r));
// 2) volume nudge while fade-out? isPlaying false -> ignored: check gain continues to 0
// 3) stored volume 22 / -5 / abc
for (const val of ['22', '1.5', '-3', 'abc', '0']) {
  const rr = await run(async page => {
    await page.evaluate(v => localStorage.setItem('complexNoise_volume', v), val);
    await page.reload({ waitUntil: 'load' }); await page.waitForFunction(() => window.complexNoiseStill);
    return await page.evaluate(() => window.complexNoiseStill.getAudioState().volume);
  });
  console.log('stored volume', val, '->', rr);
}
