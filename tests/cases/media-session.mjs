import { assert, assertEqual, until } from '../lib/helpers.mjs';

export function registerMediaSessionCases(test) {
  test('Media Session actions and metadata follow noise playback', async page => {
    const engine = page.context().browser().browserType().name();
    if (engine === 'chromium') {
      assert(await page.evaluate(() => Boolean(navigator.mediaSession && window.MediaMetadata)),
        'Chromium exposes the native Media Session API');
    }

    await page.addInitScript(() => {
      // Exercise the same bindings on ports without Media Session. Where it
      // exists, keep native metadata, state and action registration in use.
      if (!navigator.mediaSession) Object.defineProperty(navigator, 'mediaSession', { value: {} });
      if (!window.MediaMetadata) window.MediaMetadata = function (data) { Object.assign(this, data); };
      const session = navigator.mediaSession;
      const setActionHandler = session.setActionHandler?.bind(session);
      const handlers = new Map();
      session.setActionHandler = (action, handler) => {
        handlers.set(action, handler);
        setActionHandler?.(action, handler);
      };
      window.mediaSessionHandlers = handlers;
    });
    await page.reload({ waitUntil: 'load' });
    await until(page, () => window.complexNoiseStill, 15000, 'app is ready');

    const sessionState = () => page.evaluate(() => {
      const { metadata, playbackState } = navigator.mediaSession;
      return { title: metadata?.title, artist: metadata?.artist, playbackState };
    });
    const handlers = await page.evaluate(() => [...window.mediaSessionHandlers.keys()].sort());
    assertEqual(handlers.join(', '), 'pause, play, stop', 'register only transport actions');
    assertEqual((await sessionState()).title, 'Brown noise', 'initial colour metadata');
    assertEqual((await sessionState()).artist, 'Complex Noise', 'metadata identifies the app');
    assertEqual((await sessionState()).playbackState, 'paused', 'initial transport state');

    // Playwright cannot send OS media commands. Use a trusted gesture to invoke
    // the recorded callbacks without depending on the port's autoplay policy.
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'mediaSessionTestAction';
      button.textContent = 'Invoke media action';
      button.style.cssText = 'position: fixed; top: 0; right: 0; z-index: 9999';
      button.onclick = () => window.mediaSessionHandlers.get(button.dataset.action)();
      document.body.append(button);
    });
    const actionButton = page.locator('#mediaSessionTestAction');
    async function invoke(action, playing) {
      await actionButton.evaluate((button, value) => { button.dataset.action = value; }, action);
      await actionButton.click();
      await until(page, expected => window.complexNoiseStill.getIsPlaying() === expected,
        5000, `${action} changes the audio engine state`, playing);
      assertEqual((await sessionState()).playbackState, playing ? 'playing' : 'paused',
        `${action} changes the Media Session state`);
    }

    await invoke('play', true);
    await page.locator('[data-type="pink"]').click();
    assertEqual((await sessionState()).title, 'Pink noise', 'metadata follows the selected colour');
    await invoke('pause', false);
    await invoke('play', true);
    await invoke('stop', false);
  });
}
