import { run } from './harness.mjs';
// TECH-01: inject a one-time failure in createGain, then retry.
for (const fault of ['createGain', 'connect-destination', 'createAnalyser', 'createBiquadFilter']) {
  const res = await run(async page => {
    const out = {};
    await page.evaluate(f => {
      const P = AudioContext.prototype;
      window.__armed = true;
      if (f === 'createGain' || f === 'createAnalyser' || f === 'createBiquadFilter') {
        const orig = P[f];
        P[f] = function (...a) { if (window.__armed) { window.__armed = false; throw new Error('inj ' + f); } return orig.apply(this, a); };
      } else {
        const origConnect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (dest, ...r) {
          if (window.__armed && dest instanceof AudioDestinationNode) { window.__armed = false; throw new Error('inj connect'); }
          return origConnect.call(this, dest, ...r);
        };
      }
    }, fault);
    await page.click('#playBtn', { force: true });
    await page.waitForTimeout(500);
    out.first = await page.evaluate(() => ({ s: window.complexNoiseStill.getAudioState(), ctx: !!window.complexNoiseStill.getAudioContext() }));
    // retry (fault now disarmed)
    await page.click('#playBtn', { force: true });
    await page.waitForTimeout(800);
    out.second = await page.evaluate(() => window.complexNoiseStill.getAudioState());
    // is there actually sound? measure analyser energy
    out.metrics = await page.evaluate(async () => { const a = (await import('/js/audio.js')).getAnalyser(); if (!a) return 'no analyser'; const d = new Uint8Array(a.frequencyBinCount); a.getByteFrequencyData(d); return Math.max(...d); });
    out.errors = page.errors.slice(0, 3);
    return out;
  });
  console.log(fault, JSON.stringify(res, null, 1));
}
