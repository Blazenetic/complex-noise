import { run } from './harness.mjs';

const result = await run(async page => {
  await page.click('#playBtn', { force: true });
  await page.waitForFunction(() => window.complexNoiseStill.getAudioState().isPlaying);

  return page.evaluate(async () => {
    const audio = await import('/js/audio.js');
    const context = audio.getAudioContext();
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const snapshot = () => ({ state: context.state, status: audio.getState().status,
      isPlaying: audio.getIsPlaying(),
      sourceStarts: audio.getPlaybackDiagnostics().events.filter(e => e.event === 'source-start').length });

    await context.suspend(); // Stand-in for a visible-page interruption
    await wait(3000);
    const visibleInterruption = snapshot();

    // Install the hang before the interruption so automatic and
    // visibility-triggered implementations both see it on their first attempt.
    const resume = context.resume.bind(context);
    let resumeCalls = 0;
    context.resume = () => ++resumeCalls === 1 ? new Promise(() => {}) : resume();
    await context.suspend();
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(100);
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(3200);
    return { visibleInterruption, resumeCalls, afterHungResume: snapshot() };
  });
});
console.log(JSON.stringify(result, null, 2));
