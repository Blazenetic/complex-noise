import { assertEqual, clickPlay, until } from '../lib/helpers.mjs';

/** Register the HUD browser cases. */
export function registerHudCases(test) {
  test('every stats-panel row reaches an element', async page => {
    // `hud.js` produces an object of strings and `app.js` maps each key to an
    // element. `defineRowMap()` rejects missing and retired keys at boot; this
    // interaction guard proves the other half of the contract, that every mapped
    // element really receives a value from the running application.
    await page.setViewportSize({ width: 1440, height: 900 });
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
      await until(page, `!!document.getElementById('${id}') && !document.getElementById('${id}').hidden`,
        3000, `${view} view never became visible`);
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
}
