import { run } from './harness.mjs';
// TECH-04 variants through the real UI path
for (const [label, setup] of [
  ['stored 1e300', async page => { await page.evaluate(() => localStorage.setItem('complexNoise_timer', '1e300')); }],
  ['stored 700 (h)', async page => { await page.evaluate(() => localStorage.setItem('complexNoise_timer', '700')); }],
  ['stored 596.5 (h)', async page => { await page.evaluate(() => localStorage.setItem('complexNoise_timer', '596.6')); }],
  ['stored 10 (control)', async page => { await page.evaluate(() => localStorage.setItem('complexNoise_timer', '10')); }],
  ['stored Infinity', async page => { await page.evaluate(() => localStorage.setItem('complexNoise_timer', 'Infinity')); }],
  ['api setTimerHours(Infinity)', null],
]) {
  const res = await run(async page => {
    if (setup) { await setup(page); await page.reload({ waitUntil: 'load' }); await page.waitForFunction(() => window.complexNoiseStill); }
    await page.evaluate(async () => {
      window.__calls = 0; const st = window.setTimeout;
      window.setTimeout = function (fn, ms, ...r) { if (ms > 1e6 || ms === Infinity || ms <= 5) window.__calls++; return st.call(window, fn, ms, ...r); };
      if (!window.__init) {}
    });
    if (!setup) await page.evaluate(async () => { (await import('/js/audio.js')).setTimerHours(Infinity); });
    await page.click('#playBtn', { force: true });
    await page.waitForTimeout(100);
    const c0 = await page.evaluate(() => window.__calls);
    await page.waitForTimeout(1000);
    return await page.evaluate(async c0 => ({ calls_first_100ms: c0, calls_after: window.__calls, playing: window.complexNoiseStill.getIsPlaying(), timerHours: window.complexNoiseStill.getAudioState().timerHours, slider: document.getElementById('timer').value, remainingMs: window.complexNoiseStill.getTimerRemainingMs(), status: window.complexNoiseStill.getAudioState().status }), c0);
  });
  console.log(label, JSON.stringify(res));
}
