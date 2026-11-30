import { assert, assertEqual, clickPlay, storage, until } from '../lib/helpers.mjs';

/** Register the HUD browser cases. */
export function registerHudCases(test) {
  test('every stats-panel row reaches an element', async page => {
    // `hud.js` produces an object of strings and `app.js` maps each key to an
    // element. `defineRowMap()` rejects missing and retired keys at boot; this
    // interaction guard proves the other half of the contract, that every mapped
    // element really receives a value from the running application.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.click('#labPanel > summary');
    await page.click('#stillFieldNerdToggle');
    // The panel boots folded at this suite's phone-sized default viewport, and a
    // folded panel deliberately paints nothing into a `display: none` body.
    // Resizing does not unfold it — the fold is a choice, not a layout — so the
    // test has to make the same click a reader would.
    if (await page.getAttribute('#nerdFoldBtn', 'aria-expanded') === 'false') {
      await page.click('#nerdFoldBtn');
    }
    await clickPlay(page);

    const stale = async view => {
      const id = `nerdView${view[0].toUpperCase()}${view.slice(1)}`;
      // `until` passes no argument through to the page, so the id is baked into
      // the expression rather than closed over.
      await until(page, viewId => document.getElementById(viewId)?.hidden === false,
        3000, `${view} view never became visible`, id);
      // Give the panel's 250 ms tick a few passes, plus the second the on-canvas
      // values refresh on, before deciding a row is stuck.
      await page.waitForTimeout(1600);
      return page.evaluate(v => {
        const root = document.getElementById(`nerdView${v[0].toUpperCase()}${v.slice(1)}`);
        return Array.from(root.querySelectorAll('dd[id], em[id], span[id]'))
          .filter(el => el.textContent.trim() === '—')
          .map(el => el.id);
      }, view);
    };

    assertEqual((await stale('live')).join(', '), '', 'these Live rows never received a value');
    await page.click('[data-nerd-view="math"]');
    assertEqual((await stale('math')).join(', '), '', 'these Math rows never received a value');
    await page.click('[data-nerd-view="code"]');
    assertEqual((await stale('code')).join(', '), '', 'these Code rows never received a value');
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
