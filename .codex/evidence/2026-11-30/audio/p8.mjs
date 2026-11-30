import { run } from './harness.mjs';
const r = await run(async page => {
  await page.click('#playBtn', { force: true });
  await page.waitForTimeout(1200);
  return await page.evaluate(async () => {
    const audio = await import('/js/audio.js'); const ctx = audio.getAudioContext();
    const out = {};
    await ctx.suspend();                    // OS/other-app interruption stand-in
    await new Promise(r => setTimeout(r, 300));
    out.afterSuspend = { state: ctx.state, status: audio.getState().status, isPlaying: audio.getState().isPlaying };
    // wait 3 s: does anything try to recover without a visibility change/tap?
    await new Promise(r => setTimeout(r, 3000));
    out.after3s = { state: ctx.state, status: audio.getState().status };
    // Simulate iOS: resume() promise stays pending until interruption ends
    const realResume = ctx.resume.bind(ctx); let calls = 0;
    ctx.resume = () => { calls++; return new Promise(() => {}); };
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise(r => setTimeout(r, 100));
    ctx.resume = (...a) => { calls++; return realResume(...a); };
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise(r => setTimeout(r, 500));
    out.resumeCallsAfterSecondVisibility = calls;   // 1 => second attempt blocked by resumePending
    out.stateAfter = ctx.state;
    return out;
  });
});
console.log(JSON.stringify(r, null, 1));
