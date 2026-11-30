import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, assertEqual, storage, until } from '../lib/helpers.mjs';

/** Register the boot browser cases. */
export function registerBootCases(test) {
  test('boot preloads every shipped JavaScript module with a relative URL', async page => {
    const files = await readdir(new URL('../../js/', import.meta.url), {
      recursive: true,
      withFileTypes: true,
    });
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const modules = files.filter(file => file.isFile() && file.name.endsWith('.js'))
      .map(file => './' + relative(root, join(file.parentPath, file.name)).split(sep).join('/'));
    const preloads = await page.locator('link[rel="modulepreload"]').evaluateAll(links =>
      links.map(link => link.getAttribute('href')));
    assertEqual(preloads.sort().join('\n'), modules.sort().join('\n'),
      'modulepreload links must match the shipped modules');
  });

  test('boot starts dependency requests while the entry module is in flight', async page => {
    const context = await page.context().browser().newContext();
    try {
      const freshPage = await context.newPage();
      const cdp = await context.newCDPSession(freshPage);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 150,
        downloadThroughput: 200 * 1024,
        uploadThroughput: 100 * 1024,
      });
      await freshPage.goto(page.url());
      const lateDependencies = await freshPage.evaluate(() => {
        const entryUrl = document.querySelector('script[type="module"]').src;
        const entry = performance.getEntriesByName(entryUrl)[0];
        return Array.from(document.querySelectorAll('link[rel="modulepreload"]'))
          .filter(link => link.href !== entryUrl)
          .filter(link => !performance.getEntriesByName(link.href)
            .some(request => request.startTime < entry.responseEnd))
          .map(link => link.getAttribute('href'));
      });
      assertEqual(lateDependencies.join(', '), '', 'dependencies started after the entry module finished');
      assert(await freshPage.locator('#playBtn').isEnabled(), 'throttled navigation must finish booting');
    } finally {
      await context.close();
    }
  });

  test('boot keeps playback disabled until the app is ready', async page => {
    const { promise, resolve } = Promise.withResolvers();
    await page.route('**/js/app.js', async route => {
      await promise;
      await route.continue();
    });
    try {
      await page.reload({ waitUntil: 'commit' });
      assertEqual(await page.locator('#status').textContent(), 'Loading…', 'loading status');
      assert(await page.locator('#playBtn').isDisabled(), 'Play must be disabled while loading');
      assert(await page.locator('#minimisedPlayBtn').isDisabled(), 'mini Play must be disabled while loading');
    } finally {
      resolve();
    }
    await page.waitForLoadState('load');
    assertEqual(await page.locator('#status').textContent(), 'Ready', 'ready status');
    assert(await page.locator('#playBtn').isEnabled(), 'Play must be enabled after boot');
    assert(await page.locator('#minimisedPlayBtn').isEnabled(), 'mini Play must be enabled after boot');
  });

  test('boot reaches Ready without a securitypolicyviolation', async page => {
    await page.addInitScript(() => {
      window.cspViolations = [];
      document.addEventListener('securitypolicyviolation', event => {
        window.cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
      });
    });
    await page.reload();
    assertEqual(await page.locator('meta[http-equiv="Content-Security-Policy"]').count(), 1,
      'boot must have an active Content Security Policy');
    assertEqual(await page.locator('#status').textContent(), 'Ready', 'ready status under CSP');
    const violations = await page.evaluate(() => window.cspViolations);
    assertEqual(violations.join('\n'), '', 'boot CSP violations');
  });

  test('boot CSP rejects the guard when its hash is stale', async page => {
    // Keep the deliberately blocked script out of the main page's error log.
    const control = await page.context().newPage();
    try {
      await control.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', event => {
          if (event.effectiveDirective === 'script-src-elem' && event.blockedURI === 'inline') {
            window.guardBlocked = true;
          }
        });
      });
      await control.route(page.url(), async route => {
        const response = await route.fetch();
        const source = await response.text();
        // A whitespace edit leaves the logic intact but invalidates its hash.
        await route.fulfill({ response, body: source.replace('<script>\n', '<script>\n\n') });
      });
      await control.route('**/js/app.js', route => route.abort());
      await control.goto(page.url());
      await until(control, () => window.guardBlocked, 3000, 'CSP must block the changed guard');
      assertEqual(await control.locator('#status').textContent(), 'Loading…',
        'the blocked guard must leave the initial status in place');
    } finally {
      await control.close();
    }
  });

  test('boot offers a reload when a dependency fails to load', async page => {
    await page.route('**/js/constants.js', route => route.fulfill({ status: 503 }));
    await page.reload();
    assertEqual(await page.locator('#status').textContent(),
      'Complex Noise could not start. Reload the page to try again.', 'module failure status');
    assert(await page.locator('#playBtn').isDisabled(), 'Play must stay disabled after a module failure');
    assert(await page.locator('#minimisedPlayBtn').isDisabled(), 'mini Play must stay disabled after a module failure');
  }, { expectedPageErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'] });

  test('boot offers a reload when initialisation throws', async page => {
    await page.route('**/js/app.js', async route => {
      const response = await route.fetch();
      const source = await response.text();
      await route.fulfill({
        response,
        body: source.replace('  measureKeepOuts();\n\n  els.playBtn.disabled',
          '  throw new Error("injected boot failure");\n\n  els.playBtn.disabled'),
      });
    });
    await page.reload();
    assertEqual(await page.locator('#status').textContent(),
      'Complex Noise could not start. Reload the page to try again.', 'initialisation failure status');
    assert(await page.locator('#playBtn').isDisabled(), 'Play must stay disabled after a boot failure');
    assert(await page.locator('#minimisedPlayBtn').isDisabled(), 'mini Play must stay disabled after a boot failure');
  }, { expectedPageErrors: ['pageerror: injected boot failure'] });

  test('boot keeps playback disabled when opened as a local file', async page => {
    // Chromium reports CORS errors for local module requests. Use a separate
    // page so those expected errors do not enter the HTTP page's error log.
    const filePage = await page.context().newPage();
    try {
      await filePage.goto(new URL('../../index.html', import.meta.url).href);
      assertEqual(await filePage.locator('#status').textContent(),
        'Playback is unavailable in this local file. Open Complex Noise on the web.', 'local file status');
      assert(await filePage.locator('#playBtn').isDisabled(), 'Play must stay disabled in a local file');
      assert(await filePage.locator('#minimisedPlayBtn').isDisabled(), 'mini Play must stay disabled in a local file');
    } finally {
      await filePage.close();
    }
  });

  test('loads with no console or page errors', async page => {
    assertEqual(page.errors.length, 0, `page reported errors: ${page.errors.join(' | ')}`);
    const booted = await page.evaluate(() => typeof window.complexNoiseStill);
    assertEqual(booted, 'object', 'app did not boot (window.complexNoiseStill missing)');
  });

  test('defaults: Stats button uses aria-pressed and deep-bone colour is set', async page => {
    assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'true', 'Stats (Info labels) should default to on');
    assertEqual(await page.getAttribute('#stillFieldTextureToggle', 'aria-checked'), 'true', 'Background texture should default to on');
    assertEqual(await page.getAttribute('.type-btn[data-type="brown"]', 'aria-pressed'), 'true', 'brown should be the default type');
    assertEqual(await page.getAttribute('#stillFieldToggle', 'aria-checked'), 'true', 'Still Field should default to on');
  });

  test('keyboard focus starts at Play on phone and desktop', async page => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
      await page.setViewportSize(viewport);
      await page.reload({ waitUntil: 'load' });
      await page.waitForFunction(() => window.complexNoiseStill);

      assertEqual(await page.evaluate(() => document.activeElement === document.body), true,
        `boot must leave focus on the body at ${viewport.width}px`);
      await page.keyboard.press('Tab');
      assertEqual(await page.evaluate(() => document.activeElement.id), 'playBtn',
        `first Tab must reach Play at ${viewport.width}px`);
      for (const colour of ['brown', 'pink', 'white', 'green', 'fan', 'rain']) {
        await page.keyboard.press('Tab');
        assertEqual(await page.evaluate(() => document.activeElement.dataset.type), colour,
          'Tab must reach each noise colour in order');
      }
      for (const id of ['volume', 'timer']) {
        await page.keyboard.press('Tab');
        assertEqual(await page.evaluate(() => document.activeElement.id), id,
          `Tab must reach ${id} after the noise colours`);
      }
    }
  });

  test('headings name the app and its existing control groups', async page => {
    assertEqual(await page.getByRole('heading', { level: 1 }).textContent(), 'Complex Noise',
      'the app title must be the level-one heading');
    for (const name of ['Still Field', 'Still Equaliser', 'Field Lab']) {
      assertEqual(await page.getByRole('heading', { level: 2, name, exact: true }).count(), 1,
        `${name} must have a level-two heading`);
    }
  });

  test('playback buttons share the current action label', async page => {
    const controls = ['#playBtn', '#minimisedPlayBtn'];
    for (const selector of controls) {
      assertEqual(await page.getAttribute(selector, 'aria-label'), 'Play noise', 'initial action must be Play');
      assertEqual(await page.getAttribute(selector, 'aria-pressed'), null, 'action button must omit pressed state');
    }
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await until(page, () => document.getElementById('playBtn').ariaLabel === 'Pause noise', 3000,
      'playing must change the primary action to Pause');
    await page.click('#uiChromeMinimise');
    assertEqual(await page.getAttribute('#minimisedPlayBtn', 'aria-label'), 'Pause noise',
      'mini player must offer Pause in immersion');
    await page.click('#minimisedPlayBtn', { force: true });
    for (const selector of controls) {
      assertEqual(await page.getAttribute(selector, 'aria-label'), 'Play noise', 'pausing must restore Play');
    }
  });
}

/** Register the theme and stats browser cases. */
export function registerThemeAndStatsCases(test) {
  test('theme toggles to bone and uses deep-bone #E0D6C8', async page => {
    assertEqual(await page.getAttribute('html', 'data-still-theme'), 'dark', 'should start dark');
    await page.click('.theme-seg[data-theme="bone"]');
    await page.waitForTimeout(150);
    assertEqual(await page.getAttribute('html', 'data-still-theme'), 'bone', 'should switch to bone');
    assertEqual(await page.getAttribute('#themeColorMeta', 'content'), '#E0D6C8', 'theme-color meta should follow');
    assertEqual(await page.getAttribute('meta[name="color-scheme"]', 'content'), 'light', 'color-scheme meta should follow');
    assertEqual(await storage(page, 'complexNoise_stillTheme'), 'bone', 'theme should persist');
  });

  test('Stats card button toggles and persists', async page => {
    await page.click('#stillFieldNerdToggle');
    await page.waitForTimeout(100);
    assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'false', 'Stats button should read unpressed');
    assertEqual(await storage(page, 'complexNoise_stillFieldNerd'), 'false', 'nerd preference should persist');
    await page.reload({ waitUntil: 'load' });
    assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'false', 'Stats should restore as off');
    await page.click('#stillFieldNerdToggle');
    await page.waitForTimeout(100);
    assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'true', 'Stats should be back on');
  });
}

/** Register the mobile browser cases. */
export function registerMobileCases(test) {
  test('mobile Stats stays above controls and fits short screens', async page => {
    for (const width of [320, 390, 520]) {
      await page.setViewportSize({ width, height: 640 });
      const layout = await page.evaluate(() => {
        const hud = document.getElementById('nerdHud').getBoundingClientRect();
        const header = document.querySelector('header').getBoundingClientRect();
        return { right: hud.right, left: hud.left, bottom: hud.bottom, headerTop: header.top };
      });
      assert(layout.left >= 0 && layout.right <= width, `Stats overflows at ${width}px`);
      assert(layout.bottom <= layout.headerTop, `Stats covers the header at ${width}px`);
    }
    await page.setViewportSize({ width: 844, height: 390 });
    await page.click('#nerdFoldBtn');
    const panel = await page.locator('#nerdHud').boundingBox();
    assert(panel.y + panel.height <= 390, 'expanded Stats must fit a short landscape viewport');
  });

  test('mobile Stats launcher uses flow while immersion keeps it floating', async page => {
    await page.click('#stillFieldNerdToggle');
    const launcher = page.locator('.nerd-mobile-toggle');
    assert(await launcher.isVisible(), 'Stats launcher should remain available');
    const clear = await page.evaluate(() =>
      document.querySelector('.nerd-mobile-toggle').getBoundingClientRect().bottom
        <= document.querySelector('header').getBoundingClientRect().top);
    assert(clear, 'Stats launcher must not cover the header');
    await page.click('#uiChromeMinimise');
    assertEqual(await launcher.evaluate(el => getComputedStyle(el).position), 'fixed',
      'immersion keeps the Stats launcher within reach');
    await launcher.click();
    assert(await page.locator('#nerdHud').isVisible(), 'Stats should reopen in immersion');
    await page.keyboard.press('Escape');
    assertEqual(await page.locator('#nerdHud').evaluate(el => getComputedStyle(el).position), 'relative',
      'restoring controls puts Stats back into the flow');
  });

  test('mobile document scroll remeasures the Still Field keep-outs', async page => {
    await page.setViewportSize({ width: 390, height: 844 });
    const initialTop = await page.locator('main').evaluate(async el => {
      // Drain the resize measurement before observing the next measurement.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const measure = el.getBoundingClientRect.bind(el);
      el.getBoundingClientRect = () => {
        const rect = measure();
        window.lastKeepOutTop = rect.top;
        return rect;
      };
      return measure().top;
    });
    await page.mouse.move(380, 700);
    await page.mouse.wheel(0, 400);
    await until(page, () => window.scrollY > 0 && Number.isFinite(window.lastKeepOutTop), 3000,
      'wheel input must scroll the document and trigger a keep-out measurement');
    const { measuredTop, y, bodyY } = await page.evaluate(() => ({
      measuredTop: window.lastKeepOutTop, y: window.scrollY, bodyY: document.body.scrollTop,
    }));
    assertEqual(bodyY, 0, 'body must have no independent scroll offset');
    assertEqual(measuredTop, initialTop - y, 'keep-outs must reflect the new viewport position');
  });

  test('mobile immersion locks document scroll and restores the reading position', async page => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#nerdFoldBtn');
    const readingPosition = () => page.evaluate(() => {
      const footer = document.querySelector('footer').getBoundingClientRect();
      return { y: window.scrollY, width: document.documentElement.clientWidth, footer: footer.bottom };
    });
    // Enter from the bottom, where taking expanded Stats out of the flow
    // would otherwise clamp the document's scroll offset.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const before = await readingPosition();
    assert(before.y > 0, 'the document must be scrolled');
    await page.locator('#uiChromeMinimise').evaluate(el => {
      el.focus({ preventScroll: true });
      el.click();
    });
    assertEqual(await page.evaluate(() => document.activeElement.id), 'uiChromeToggle',
      'immersion must focus Show controls without scrolling to it');
    assertEqual(await page.locator('main').evaluate(el => getComputedStyle(el).visibility), 'hidden',
      'controls must hide before floating Stats shifts their position');
    await page.mouse.move(380, 700);
    await page.mouse.wheel(0, -400);
    const view = page.locator('#nerdViewLive');
    const box = await view.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 180);
    await until(page, () => document.getElementById('nerdViewLive').scrollTop > 0, 3000,
      'expanded Stats must still scroll internally in immersion');
    const hidden = await readingPosition();
    assertEqual(hidden.y, before.y, 'immersion must keep the document scroll offset');
    assertEqual(hidden.width, before.width, 'scroll locking must preserve the layout width');
    await page.keyboard.press('Escape');
    const restored = await readingPosition();
    assertEqual(restored.y, before.y, 'restoring must return to the same scroll offset');
    assertEqual(restored.footer, before.footer, 'restoring must return to the same content position');
    assertEqual(await page.evaluate(() => document.activeElement.id), 'uiChromeMinimise',
      'Escape must restore focus to Minimise without moving the page');
  });

  test('immersion focus follows the visible controls across repeated transitions', async page => {
    assertEqual(await page.locator('.minimised-chrome').evaluate(el => el.inert), true,
      'invisible mini player must be inert at boot');
    await page.locator('#minimisedPlayBtn').evaluate(el => el.focus());
    assertEqual(await page.evaluate(() => document.activeElement.id === 'minimisedPlayBtn'), false,
      'the invisible mini player must not accept focus');
    for (let i = 0; i < 3; i++) {
      await page.click('#uiChromeMinimise');
      assertEqual(await page.evaluate(() => document.activeElement.id), 'uiChromeToggle',
        'minimising should focus the way back');
      assertEqual(await page.locator('.minimised-chrome').evaluate(el => el.inert), false,
        'visible mini player must be interactive');
      await page.keyboard.press('Escape');
      assertEqual(await page.evaluate(() => document.activeElement.id), 'uiChromeMinimise',
        'Escape should restore focus to the full interface');
      assertEqual(await page.locator('.minimised-chrome').evaluate(el => el.inert), true,
        'restoring must remove the mini player from keyboard navigation');
    }
  });

  test('immersion focus moves from another main control and returns on Show controls', async page => {
    await page.locator('#volume').focus();
    await page.evaluate(async () => {
      const { setHidden } = await import('./js/ui-chrome.js');
      setHidden(false);
    });
    assertEqual(await page.evaluate(() => document.activeElement.id), 'volume',
      'rendering the same visibility must leave focus alone');
    await page.evaluate(async () => {
      const { setHidden } = await import('./js/ui-chrome.js');
      setHidden(true);
    });
    assertEqual(await page.evaluate(() => document.activeElement.id), 'uiChromeToggle',
      'hiding with volume focused should focus Show controls');
    await page.keyboard.press('Enter');
    assertEqual(await page.evaluate(() => document.activeElement.id), 'uiChromeMinimise',
      'Show controls must return focus to the full interface');
  });

  test('mobile viewport permits browser zoom', async page => {
    const viewport = await page.getAttribute('meta[name="viewport"]', 'content');
    assert(!/user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(?:\D|$)/i.test(viewport),
      'visitors must be able to enlarge small controls and text');
    const prevented = await page.evaluate(() => {
      const event = new Event('gesturestart', { bubbles: true, cancelable: true });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assertEqual(prevented, false, 'gesturestart must not be cancelled');
  });
}

/** Register the touch target browser cases. */
export function registerTouchTargetCases(test) {
  test('interactive controls are labelled and reach 44px touch targets', async page => {
    const audit = await page.evaluate(() => {
      const problems = [];
      document.querySelectorAll('input, select, button').forEach(el => {
        const labelled = el.getAttribute('aria-label')
          || el.getAttribute('aria-labelledby')
          || (el.id && document.querySelector(`label[for="${el.id}"]`))
          || el.textContent.trim();
        if (!labelled) problems.push(el.id || el.className || el.tagName);
      });
      return problems;
    });
    assertEqual(audit.length, 0, `unlabelled controls: ${audit.join(', ')}`);

    const small = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll('button').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.height < 44) out.push(`${el.id || el.className}: ${Math.round(r.height)}px`);
      });
      return out;
    });
    assertEqual(small.length, 0, `touch targets under 44px: ${small.join(', ')}`);
  });
}
