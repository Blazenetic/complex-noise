import { run } from './harness.mjs';
const init = () => {
  const P = AudioContext.prototype, og = P.createGain;
  window.__gains = [];
  P.createGain = function (...a) { const g = og.apply(this, a); window.__gains.push(g); return g; };
};
for (const stallMs of [0, 60, 150, 400]) {
const res = await run(async page => {
  await page.evaluate(scale => { window.__inputScale = scale; }, Number(process.env.AUDIO_PROBE_SCALE ?? 0.5));
  await page.click('#playBtn', { force: true });
  await page.waitForTimeout(1500);
  return await page.evaluate(async stall => {
    const ctx = (await import('/js/audio.js')).getAudioContext();
    const outputGain = () => window.__gains.reduce((product, node) => product * node.gain.value, 1 / window.__inputScale);
    const cb = ctx.createBuffer.bind(ctx);
    // simulate slow phone generation by burning main-thread time inside createBuffer
    AudioContext.prototype.createBuffer = function (...a) { const t = performance.now(); while (performance.now() - t < stall); return cb(...a); };
    const samples = [];
    const wait = ms => new Promise(r => setTimeout(r, ms));
    document.querySelector('.type-btn[data-type="pink"]').click();
    const t0 = performance.now();
    const iv = setInterval(() => samples.push([Math.round(performance.now() - t0), +outputGain().toFixed(3)]), 10);
    await wait(900);
    clearInterval(iv);
    return samples.filter((_, i) => i % 2 === 0).slice(0, 40);
  }, stallMs);
}, { init });
console.log('stall', stallMs, JSON.stringify(res));
}
