import { assert, assertEqual, clickPlay, storage, until } from '../lib/helpers.mjs';

/** Register the HUD browser cases. */
export function registerHudCases(test) {
  test('every stats-panel row reaches an element', async page => {
    // `hud.js` produces an object of strings and `app.js` maps each key to an
    // element. `defineRowMap()` rejects missing and retired keys at boot; this
    // interaction guard proves the other half of the contract, that every mapped
    // element really receives a value from the running application.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(async () => {
      const field = await import('/js/still-field.js');
      field.setStillFieldNerd(true);
      const fold = document.getElementById('nerdFoldBtn');
      if (fold.getAttribute('aria-expanded') === 'false') fold.click();
    });
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 5000, 'playback must start for the uptime row');

    for (const view of ['live', 'math', 'code']) {
      await page.locator(`[data-nerd-view="${view}"]`).evaluate(button => button.click());
      const id = `nerdView${view[0].toUpperCase()}${view.slice(1)}`;
      const staleRows = viewId => {
        const root = document.getElementById(viewId);
        return [...root.querySelectorAll('dd[id], em[id], span[id]')]
          .filter(el => el.textContent.trim() === '—').map(el => el.id);
      };
      try {
        await until(page, ({ id, selector }) => {
          const panel = document.getElementById(id);
          return getComputedStyle(panel).display !== 'none'
            && [...panel.querySelectorAll(selector)].every(el => el.textContent.trim() !== '—');
        }, 5000, `${view} must show populated rows`, { id, selector: 'dd[id], em[id], span[id]' });
      } catch (error) {
        throw new Error(`${error.message}. Rows still blank: ${(await page.evaluate(staleRows, id)).join(', ')}`);
      }
    }
  });
  test('immersion pauses the HUD and source listing while saved callouts keep drawing', async page => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      for (const key of ['Nerd', 'Code', 'Callouts']) {
        localStorage.setItem('complexNoise_stillField' + key, 'true');
      }
    });
    await page.reload();
    const panel = page.locator('#nerdHud');
    if (await page.getAttribute('#nerdFoldBtn', 'aria-expanded') === 'false') {
      await page.click('#nerdFoldBtn');
    }
    await until(page, () => window.complexNoiseStill.getFieldStats().rasterBytes > 0,
      5000, 'the saved Source chip should show a listing');
    await page.click('#uiChromeMinimise');
    assert(await panel.isHidden(), 'the HUD should hide in immersion');

    const clock = page.locator('#nerdClock');
    const lastText = await clock.textContent();
    const start = await page.evaluate(() => window.complexNoiseStill.getFieldStats().realClock);
    await until(page, start => {
      const { labels, realClock } = window.complexNoiseStill.getFieldStats();
      return labels > 0 && realClock >= start + 1;
    }, 8000, 'saved callouts should draw during immersion', start);
    assertEqual(await clock.textContent(), lastText, 'the hidden HUD should stop updating');
    assertEqual(await page.evaluate(() => window.complexNoiseStill.getFieldStats().rasterBytes), 0,
      'immersion should release the source raster');
    for (const key of ['Nerd', 'Code', 'Callouts']) {
      assertEqual(await storage(page, 'complexNoise_stillField' + key), 'true', 'immersion should preserve ' + key);
    }

    await page.keyboard.press('Escape');
    assert(await panel.isVisible(), 'the HUD should return on restore');
    await until(page, lastText => document.getElementById('nerdClock').textContent !== lastText,
      3000, 'the HUD should resume updating', lastText);
    await until(page, () => window.complexNoiseStill.getFieldStats().rasterBytes > 0,
      5000, 'the source listing should return on restore');
  });

}
