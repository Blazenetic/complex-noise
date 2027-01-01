import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { startBrowserFixture } from '../lib/server.mjs';
import { assert, assertEqual, clickPlay, storage, until } from '../lib/helpers.mjs';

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
    const context = await page.context().browser().newContext({ serviceWorkers: 'block' });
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
    const fixture = await startBrowserFixture(page, async path => {
      if (path === '/js/app.js') await promise;
    });
    try {
      await page.goto(fixture.url, { waitUntil: 'commit' });
      for (const id of ['playBtn', 'minimisedPlayBtn']) {
        const button = page.locator('#' + id);
        await button.waitFor({ state: 'attached' });
        assert(await button.isDisabled(), `${id} must be disabled while loading`);
      }
      assertEqual(await page.locator('#status').textContent(), 'Loading…', 'loading status');
      resolve();
      await page.waitForLoadState('load');
      assertEqual(await page.locator('#status').textContent(), 'Ready', 'ready status');
      assert(await page.locator('#playBtn').isEnabled(), 'Play must be enabled after boot');
      assert(await page.locator('#minimisedPlayBtn').isEnabled(), 'mini Play must be enabled after boot');
    } finally {
      resolve();
      await fixture.close();
    }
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
    await checkBootFailure(page, path => path === '/js/constants.js' ? { status: 503 } : undefined);
  }, { expectedPageErrors: [
    'Failed to load resource: the server responded with a status of 503 (Service Unavailable)',
  ] });

  test('boot offers a reload when initialisation throws', async page => {
    await checkBootFailure(page, path => path === '/js/app.js' ? {
      transform(source) {
        const marker = '  measureKeepOuts();\n\n  els.playBtn.disabled';
        assert(source.includes(marker), 'the boot fault injection point must exist');
        return source.replace(marker,
          '  throw new Error("injected boot failure");\n\n  els.playBtn.disabled');
      },
    } : undefined);
  }, { expectedPageErrors: ['pageerror: injected boot failure'] });

  async function checkBootFailure(page, fault) {
    const fixture = await startBrowserFixture(page, fault);
    try {
      await page.goto(fixture.url);
      assertEqual(await page.locator('#status').textContent(),
        'Complex Noise could not start. Reload the page to try again.', 'boot failure status');
      assert(await page.locator('#playBtn').isDisabled(), 'Play must stay disabled after boot fails');
      assert(await page.locator('#minimisedPlayBtn').isDisabled(), 'mini Play must stay disabled after boot fails');
      await page.goto('about:blank');
    } finally {
      await fixture.close();
    }
  }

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

  test('fresh profile starts with collapsed Look and Lab and callouts on', async page => {
    assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'true', 'Stats should default to on');
    assert(await page.locator('#nerdHud').isVisible(), 'HUD should be visible on first run');
    assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'true', 'Callouts should default to on');
    assertEqual(await page.getAttribute('#fieldCodeToggle', 'aria-pressed'), 'false', 'Source should default to off');
    assert(await page.locator('#labPanel > summary').isVisible(), 'Show the lab should be available immediately');
    assert(await page.locator('#stillFieldNerdToggle').isHidden(), 'Lab should start closed');
    assert(await page.locator('#stillFieldToggle').isHidden(), 'Look should start closed');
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
    await page.click('#lookPanel > summary');
    for (const name of ['Still Field', 'Still Equaliser', 'Look', 'Show the lab']) {
      assertEqual(await page.getByRole('heading', { level: 2, name, exact: true }).count(), 1,
        `${name} must have a level-two heading`);
    }
    await page.locator('#labPanel > summary').click();
    assertEqual(await page.getByRole('heading', { level: 2, name: 'Lab', exact: true }).count(), 1,
      'the open lab uses a concise heading');
    assertEqual(await page.getByRole('heading', { level: 2, name: 'Show the lab', exact: true }).count(), 0,
      'only the current lab heading appears in the accessibility tree');
  });

  test('Look and Lab disclosures have a violet affordance in both themes', async page => {
    for (const theme of ['dark', 'bone']) {
      await page.evaluate(async name => (await import('/js/theme.js')).applyStillTheme(name), theme);
      for (const id of ['lookPanel', 'labPanel']) {
        const cue = await page.locator(`#${id} > summary`).evaluate(el => ({
          chevron: getComputedStyle(el, '::after').color,
          opacity: getComputedStyle(el, '::after').opacity,
          background: getComputedStyle(el).backgroundColor,
          accent: getComputedStyle(el).getPropertyValue('--purple-bright').trim(),
        }));
        assertEqual(cue.opacity, '1', 'disclosure chevron should be fully visible');
        assert(cue.accent !== '' && cue.background !== 'rgba(0, 0, 0, 0)', 'disclosure should have a theme accent and tint');
        assertEqual(cue.chevron, theme === 'dark' ? 'rgb(167, 139, 250)' : 'rgb(91, 33, 168)',
          'disclosure chevron should use the theme violet');
      }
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

  test('offline cache exactly covers the shipped files and boots and plays without a network', async page => {
    const expected = ['index.html', 'manifest.json'];
    for (const dir of ['css', 'js', 'icons']) {
      for (const entry of await readdir(new URL(`../../${dir}/`, import.meta.url), {
        recursive: true, withFileTypes: true,
      })) {
        if (entry.isFile()) {
          const root = fileURLToPath(new URL('../../', import.meta.url));
          expected.push(relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
        }
      }
    }
    const fixture = await startBrowserFixture(page);
    try {
      await page.goto(fixture.url);
      assertEqual(await page.evaluate(async () => {
        await window.caches.open('unrelated-test-cache');
        return Boolean(await navigator.serviceWorker.getRegistration());
      }), false, 'localhost should leave service workers off without an opt-in');
      await page.goto(fixture.url + '?sw=1');
      await waitForActivatedWorker(page);
      await page.goto(fixture.url + '?sw=1&control=1', { timeout: 10000 });
      assert(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
        'the online shell must be controlled before removing the origin');
      const cached = await page.evaluate(async () => {
        const names = await window.caches.keys();
        const prefix = `complex-noise:${(await navigator.serviceWorker.ready).scope}:assets:`;
        const name = names.find(cache => cache.startsWith(prefix));
        if (!name) throw new Error('Complex Noise cache was not installed');
        const keys = await (await window.caches.open(name)).keys();
        return keys.map(key => new URL(key.url).pathname.slice(1)).sort();
      });
      assertEqual(cached.join('\n'), expected.sort().join('\n'), 'installed precache inventory');

      await fixture.close();
      await page.goto(fixture.url + '?sw=1&offline=1', { timeout: 10000 });
      assertEqual(await page.locator('#status').textContent(), 'Ready', 'offline boot status');
      assert(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), 'offline page is controlled');
      await page.click('#playBtn', { force: true });
      await until(page, () => window.complexNoiseStill.getIsPlaying()
        && window.complexNoiseStill.getAudioContext().state === 'running', 5000,
      'offline app must start audio');
    } finally {
      await fixture.close();
    }
  }, { allowServiceWorkers: true });

  test('offline navigation skips the held network response when the shell is cached', async page => {
    const origin = new URL(page.url()).origin;
    let held = false;
    const server = createServer(async (request, response) => {
      const url = new URL(request.url, origin);
      if (url.searchParams.has('hold')) {
        held = true;
        return;
      }
      const upstream = await globalThis.fetch(url);
      response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('Content-Type') });
      response.end(new Uint8Array(await upstream.arrayBuffer()));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = `http://127.0.0.1:${server.address().port}/?sw=1`;
      await page.goto(address);
      await waitForActivatedWorker(page);
      await page.goto(address + '&hold=1', { timeout: 10000 });
      assert(!held, 'a cached navigation must never request the held response');
      assertEqual(await page.locator('#status').textContent(), 'Ready', 'cached shell boots');
      assert(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), 'worker handled the reload');
    } finally {
      // Stop the client before removing the origin so delayed metadata
      // requests cannot race fixture teardown.
      await page.close();
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  }, { allowServiceWorkers: true });

  test('offline update keeps releases coherent on a Pages subpath and reloads only the accepting tab', async page => {
    const { Buffer } = await import('node:buffer');
    const origin = new URL(page.url()).origin;
    const path = '/complex-noise/';
    let release = 1;
    const server = createServer(async (request, response) => {
      const url = new URL(request.url, origin);
      if (!url.pathname.startsWith(path)) {
        response.end('Sibling Pages app');
        return;
      }
      const file = url.pathname.slice(path.length) || 'index.html';
      const upstream = await globalThis.fetch(new URL(file, origin));
      response.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('Content-Type'),
        'Cache-Control': 'no-store',
      });
      let body = Buffer.from(await upstream.arrayBuffer());
      // Different shell and module bytes model a deployment while v1 controls.
      if (file === 'index.html') body = body.toString().replace('</body>', `<p id="fixtureRelease">${release}</p></body>`);
      if (file === 'js/constants.js') body = body.toString() + `\n// fixture release ${release}\n`;
      if (file === 'sw.js' && release === 2) {
        body = body.toString().replace(/^const VERSION = '[^']+';/m, "const VERSION = 'fixture-2';");
      }
      response.end(body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const context = page.context();
    const second = await context.newPage();
    try {
      const appUrl = `http://127.0.0.1:${server.address().port}${path}`;
      const optInUrl = new URL('?sw=1', appUrl).href;
      await page.addInitScript(() => {
        window.cspViolations = [];
        document.addEventListener('securitypolicyviolation', event => {
          window.cspViolations.push(event.effectiveDirective);
        });
      });
      await page.goto(optInUrl);
      await waitForActivatedWorker(page);
      const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
      assertEqual(scope, appUrl, 'worker scope is relative to the app');
      await page.reload();
      await second.goto(optInUrl);
      await page.evaluate(async () => {
        await window.caches.open('sibling-pages-cache');
        await window.caches.open(`complex-noise:${location.origin}/other/:assets:1`);
      });

      await page.click('#playBtn', { force: true });
      await until(page, () => window.complexNoiseStill.getIsPlaying(), 5000, 'play before installing update');
      release = 2;
      await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
      const update = page.locator('#offlineUpdate');
      await update.waitFor({ state: 'visible' });
      assertEqual(await update.textContent(), 'Update ready · Pause to reload', 'playing update label');
      assertEqual(await page.getByRole('status').filter({ hasText: 'Complex Noise update ready.' }).count(), 1,
        'the waiting worker is announced politely');
      assert(await update.isDisabled(), 'updates cannot interrupt playback');
      assert(await page.evaluate(() => window.complexNoiseStill.getIsPlaying()), 'update leaves playback running');

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate(async () => {
        (await import('/complex-noise/js/still-field.js')).setStillFieldNerd(true);
        const fold = document.querySelector('#nerdFoldBtn');
        if (fold.getAttribute('aria-expanded') === 'false') fold.click();
      });
      for (const width of [521, 600, 601, 650, 734]) {
        await page.setViewportSize({ width, height: 844 });
        await waitForViewport(page, width);
        await until(page, width => {
          const button = document.querySelector('#offlineUpdate').getBoundingClientRect();
          const header = document.querySelector('header').getBoundingClientRect();
          const hud = document.querySelector('#nerdHud').getBoundingClientRect();
          return hud.width > 0 && button.width > 0 && button.left >= hud.right
            && button.right <= width && button.bottom <= header.top;
        }, 3000, `update control must clear Stats and the title at ${width}px`, width);
      }

      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('#uiChromeMinimise').evaluate(button => button.click());
      assertEqual(await page.getAttribute('html', 'data-ui-chrome'), 'hidden', 'check immersion layout');
      const restore = page.locator('#uiChromeToggle');
      for (const width of [360, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await waitForViewport(page, width);
        await until(page, () => {
          const button = document.querySelector('#offlineUpdate').getBoundingClientRect();
          const toggle = document.querySelector('#uiChromeToggle');
          const box = toggle.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + 1, box.top + box.height / 2);
          return button.width > 0 && button.right <= box.left && hit?.closest('#uiChromeToggle') === toggle;
        }, 3000, `the update control must leave Show controls tappable at ${width}px`);
      }
      await restore.click();
      assertEqual(await page.getAttribute('html', 'data-ui-chrome'), 'visible', 'restore the primary controls');

      await second.reload();
      assertEqual(await second.locator('#fixtureRelease').textContent(), '1', 'waiting update pins the old shell');
      const module = await second.evaluate(async () => (await window.fetch('./js/constants.js')).text());
      assert(module.endsWith('// fixture release 1\n'), 'old shell uses the old module graph');
      await second.locator('#offlineUpdate').waitFor({ state: 'visible' });
      await second.evaluate(() => {
        window.keptDocument = true;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          window.controllerChanged = true;
        }, { once: true });
      });

      await page.locator('#playBtn').evaluate(button => button.click());
      await until(page, () => !window.complexNoiseStill.getIsPlaying(), 5000, 'pause before accepting an update');
      assertEqual(await update.textContent(), 'Update ready · Reload', 'pausing only enables consent');
      assertEqual(await page.locator('#fixtureRelease').textContent(), '1', 'pausing does not reload');
      await page.evaluate(async () => {
        const pending = (await navigator.serviceWorker.ready).waiting;
        pending.postMessage = () => { window.sentUpdate = true; };
        window.retryUpdate = () => {
          Object.defineProperty(pending, 'state', { configurable: true, value: 'redundant' });
          pending.dispatchEvent(new Event('statechange'));
          delete pending.state;
          delete pending.postMessage;
          pending.dispatchEvent(new Event('statechange'));
        };
      });
      await update.click();
      assert(await page.evaluate(() => window.sentUpdate), 'the first acceptance reached the waiting worker');
      await page.evaluate(() => window.retryUpdate());
      await Promise.all([page.waitForNavigation(), update.click()]);
      assertEqual(await page.locator('#fixtureRelease').textContent(), '2', 'accepting tab reloads to the new shell');
      assertEqual(await page.locator('#status').textContent(), 'Ready', 'updated app boots');
      await until(second, () => window.controllerChanged, 5000, 'the other tab observes activation');
      assert(await second.evaluate(() => window.keptDocument), 'another tab accepting does not reload this tab');

      const names = await page.evaluate(() => window.caches.keys());
      assertEqual(names.sort().join('\n'), [
        `complex-noise:${appUrl}:assets:fixture-2`,
        `complex-noise:${new URL(appUrl).origin}/other/:assets:1`,
        'sibling-pages-cache',
      ].sort().join('\n'), 'activation removes only the previous app cache');
      assertEqual(await page.evaluate(() => window.cspViolations.join(',')), '', 'CSP violations after update');

      await second.goto(new URL('/other/', appUrl).href);
      assertEqual(await second.locator('body').textContent(), 'Sibling Pages app', 'sibling navigation passes through');
      assertEqual(await second.evaluate(() => navigator.serviceWorker.controller), null, 'sibling app is uncontrolled');
    } finally {
      await Promise.all([page.close(), second.close()]);
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  }, { allowServiceWorkers: true });
}

async function waitForActivatedWorker(page) {
  await page.evaluate(() => {
    navigator.serviceWorker.ready.then(registration => {
      const worker = registration.active;
      const update = () => { window.fixtureWorkerActivated = worker.state === 'activated'; };
      worker.addEventListener('statechange', update);
      update();
    });
  });
  await until(page, () => window.fixtureWorkerActivated === true,
    10000, 'service worker must finish activating');
}

async function waitForViewport(page, width) {
  await until(page, value => window.matchMedia(`(width: ${value}px)`).matches,
    3000, 'the browser must apply the requested viewport', width);
}

/** Register the theme and stats browser cases. */
export function registerThemeAndStatsCases(test) {
  test('theme toggles to bone and uses deep-bone #E0D6C8', async page => {
    assertEqual(await page.getAttribute('html', 'data-still-theme'), 'dark', 'should start dark');
    await page.click('#lookPanel > summary');
    await page.click('.theme-seg[data-theme="bone"]');
    await page.waitForTimeout(150);
    assertEqual(await page.getAttribute('html', 'data-still-theme'), 'bone', 'should switch to bone');
    assertEqual(await page.getAttribute('#themeColorMeta', 'content'), '#E0D6C8', 'theme-color meta should follow');
    assertEqual(await page.getAttribute('meta[name="color-scheme"]', 'content'), 'light', 'color-scheme meta should follow');
    assertEqual(await storage(page, 'complexNoise_stillTheme'), 'bone', 'theme should persist');
  });

  test('saved Stats and overlay choices survive reload', async page => {
    await page.click('#labPanel > summary');
    await page.click('#fieldCalloutToggle');
    await page.click('#fieldCalloutToggle');
    await page.click('#fieldCodeToggle');
    await page.reload();
    assert(await page.locator('#nerdHud').isVisible(), 'saved Stats should reopen the HUD');
    assert(await page.locator('#stillFieldNerdToggle').isHidden(), 'Lab should stay collapsed on reload');
    await page.click('#labPanel > summary');
    for (const id of ['stillFieldNerdToggle', 'fieldCalloutToggle', 'fieldCodeToggle']) {
      assertEqual(await page.getAttribute('#' + id, 'aria-pressed'), 'true', `${id} should restore as on`);
    }
    await page.click('#stillFieldNerdToggle');
    await page.reload();
    assert(await page.locator('#nerdHud').isHidden(), 'explicitly disabled Stats should stay off');
    assertEqual(await storage(page, 'complexNoise_stillFieldNerd'), 'false', 'Stats off should persist');
    assertEqual(await storage(page, 'complexNoise_stillFieldCallouts'), 'true', 'Stats should preserve Callouts');
    assertEqual(await storage(page, 'complexNoise_stillFieldCode'), 'true', 'Stats should preserve Source');
    await page.click('#labPanel > summary');
    assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'false', 'suppressed Callouts should read off');
    assert(await page.locator('#fieldCalloutToggle').isEnabled(), 'Callouts must be actionable with Stats off');
    await page.click('#fieldCalloutToggle');
    assertEqual(await page.getAttribute('#stillFieldNerdToggle', 'aria-pressed'), 'true', 'Callouts should restore Stats');
    assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'true', 'Callouts should be active again');
    assertEqual(await page.getAttribute('#fieldCodeToggle', 'aria-pressed'), 'true', 'Source preference should be restored');
    await page.click('#fieldCalloutToggle');
    assertEqual(await storage(page, 'complexNoise_stillFieldCallouts'), 'false', 'explicit Callouts off should persist');
    await page.reload();
    assertEqual(await page.getAttribute('#fieldCalloutToggle', 'aria-pressed'), 'false', 'saved Callouts off survives reload');
  });

  test('the safety note stays dismissed on reload', async page => {
    const note = page.locator('#safetyNote');
    assert(await note.isVisible(), 'fresh profile should show the safety note');
    await page.getByRole('button', { name: 'Dismiss safety note' }).click();
    assert(await note.isHidden(), 'dismissing should hide the note immediately');
    await page.reload();
    assert(await note.isHidden(), 'dismissing should survive reload');
  });

  test('playback diagnostics opt in, copy a cutout mark and clear saved entries', async page => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.testDiagnosticReport = JSON.parse(text); } },
      });
    });
    await page.reload({ waitUntil: 'load' });
    await until(page, () => window.complexNoiseStill, 12000, 'app initialises');

    const openDiagnostics = async () => {
      await page.locator('#labPanel > summary').click();
      await page.locator('#diagnosticsPanel > summary').click();
    };
    await openDiagnostics();
    const record = page.getByRole('switch', { name: 'Record playback events' });
    const mark = page.getByRole('button', { name: 'Heard a cutout' });
    const copy = page.getByRole('button', { name: 'Copy report' });
    const count = page.locator('#diagnosticsCount');
    const feedback = page.locator('#diagnosticsFeedback');
    const reportText = page.getByRole('textbox', { name: 'Diagnostics report' });
    assertEqual(await feedback.getAttribute('role'), 'status', 'feedback region is present before the first action');
    assertEqual(await feedback.getAttribute('hidden'), null, 'the empty live region stays exposed');
    assertEqual(await feedback.textContent(), '', 'no initial announcement');
    assertEqual(await record.getAttribute('aria-checked'), 'false', 'recording starts off');
    assert(await mark.isDisabled() && await copy.isDisabled(), 'no report actions are available on a fresh profile');

    await record.click();
    assertEqual(await record.getAttribute('aria-checked'), 'true', 'the switch opts in');
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 12000, 'playback starts');
    await mark.click();
    assert(/^Marked \d{2}:\d{2}:\d{2}$/.test(await feedback.textContent()), 'show the cutout confirmation');
    await copy.click();
    await until(page, () => window.testDiagnosticReport, 5000, 'the clipboard received a report');
    const report = await page.evaluate(() => window.testDiagnosticReport);
    assertEqual(report.version, 1, 'report has a version');
    assert(report.entries.some(entry => entry.event === 'source-start'), 'the report receives real transport events');
    const cutout = report.entries.find(entry => entry.event === 'cutout');
    assert(Number.isFinite(cutout?.loopPosition) && cutout.loopPosition >= 0 && cutout.loopPosition < 12,
      'the cutout names a position within the loop');
    assert(Number.isFinite(cutout.contextTime) && cutout.contextState === 'running',
      'the mark carries the context time and state');
    assertEqual(await feedback.textContent(), 'Report copied', 'copy feedback is visible');
    await copy.click();
    await until(page, () => document.getElementById('diagnosticsFeedback').textContent === 'Report copied again',
      3000, 'the second copy publishes new feedback');
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    assertEqual(await feedback.textContent(), '', 'a new record clears copy feedback');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
    await copy.click();
    assert(await reportText.isVisible(), 'the report remains available when Clipboard API is unavailable');
    assertEqual(await reportText.getAttribute('readonly'), '', 'the manual copy report is read-only');
    assert(JSON.parse(await reportText.inputValue()).entries.some(entry => entry.event === 'cutout'),
      'manual copy includes the cutout mark');

    await page.reload({ waitUntil: 'load' });
    await openDiagnostics();
    assertEqual(await record.getAttribute('aria-checked'), 'true', 'the opt-in survives reload');
    assert(await copy.isEnabled(), 'the saved report survives reload');
    await record.click();
    assert(await mark.isDisabled() && await copy.isEnabled(), 'turning recording off leaves the saved report available');
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    assertEqual(await count.textContent(), '0 events saved on this device', 'Clear empties the report');
    assert(await copy.isDisabled(), 'the cleared report cannot be copied');
    for (const key of ['complexNoise_diagnosticsEntries', 'complexNoise_diagnosticsHeartbeats']) {
      assertEqual(JSON.parse(await storage(page, key)).entries.length, 0, 'Clear persists immediately');
    }
  });

  test('diagnostics reports memory-only retention when storage is blocked', async page => {
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => { throw new window.DOMException('blocked', 'SecurityError'); };
    });
    await page.reload({ waitUntil: 'load' });
    await until(page, () => window.complexNoiseStill, 12000, 'app initialises without storage');
    await page.locator('#labPanel > summary').click();
    await page.locator('#diagnosticsPanel > summary').click();
    await page.getByRole('switch', { name: 'Record playback events' }).click();
    await page.getByRole('button', { name: 'Heard a cutout' }).click();
    assertEqual(await page.locator('#diagnosticsCount').textContent(), '1 event kept in memory only',
      'a blocked write must not claim the log was saved');
  });

  test('minimised status fits every colour with the timer on at 360px', async page => {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const colours = await page.locator('button.type-btn').evaluateAll(buttons => buttons.map(button => ({
      type: button.dataset.type, label: button.textContent.trim(),
    })));
    await page.getByRole('group', { name: 'Sleep timer presets' })
      .getByRole('button', { name: '15 min', exact: true }).click();
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 12000, 'playback starts');
    await page.locator('#uiChromeMinimise').evaluate(button => button.click());

    for (const { type, label } of colours) {
      await page.evaluate(async type => (await import('/js/audio.js')).setType(type), type);
      const expected = `${label} noise playing · timer on`;
      await until(page, message => document.getElementById('minimisedStatus').textContent === message,
        5000, 'the minimised timer status names the active colour', expected);
      const fits = await page.locator('#minimisedStatus').evaluate(el => {
        const card = el.parentElement.getBoundingClientRect();
        return el.clientWidth > 0 && el.scrollWidth <= el.clientWidth &&
          card.left >= 0 && card.right <= window.innerWidth;
      });
      assert(fits, `${expected} should fit without clipping or leaving the viewport`);
    }
  });

  test('sleep timer presets and the duration slider stay in sync', async page => {
    const presets = page.getByRole('group', { name: 'Sleep timer presets' }).getByRole('button');
    assertEqual((await presets.allTextContents()).join(', '), 'Off, 15 min, 30 min, 45 min, 60 min, 1.5 h, 8 h',
      'offer the requested preset choices');
    const oneHour = page.locator('[data-timer-hours="1"]');
    await oneHour.click();
    assertEqual(await page.inputValue('#timer'), '1', 'preset should update the duration');
    assertEqual(await oneHour.getAttribute('aria-pressed'), 'true', 'selected preset should read pressed');
    const slider = page.locator('#timer');
    await slider.press('ArrowRight');
    assertEqual(await slider.inputValue(), '1.25', 'a keyboard step adds 15 minutes');
    assertEqual(await slider.getAttribute('aria-valuetext'), '1 h 15 min', 'screen readers get hours and minutes');
    assertEqual(await oneHour.getAttribute('aria-pressed'), 'false', 'intermediate duration should clear the preset');
    assert(await page.locator('#timerCountdownRow').isHidden(), 'a duration setting alone does not arm a countdown');
  });

  test('sleep timer shows an unavailable Stop at choice and clamps a focused fade input', async page => {
    await page.clock.setFixedTime(await page.evaluate(() => new Date(2026, 0, 2, 7, 5).getTime()));
    await page.locator('#timerOptions > summary').click();
    await page.locator('#timerStopAt').fill('07:00');
    await page.getByRole('button', { name: 'Set time' }).click();
    const line = page.locator('#timerCountdown');
    const unavailable = 'Stop at 07:00 is more than 12 h away · timer off';
    assertEqual(await line.textContent(), unavailable, 'the preview explains a distant stop time');

    const fade = page.locator('#timerFadeSeconds');
    await fade.evaluate(input => {
      input.focus();
      const change = value => {
        input.value = value;
        input.dispatchEvent(new Event('change'));
      };
      change('300');
      change('999');
    });
    assertEqual(await fade.inputValue(), '300', 'a focused field shows the validated maximum again');

    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getIsPlaying(), 12000, 'playback starts without a timer');
    assertEqual(await line.textContent(), unavailable, 'the refusal remains visible during playback');
    assert(await page.locator('#timerExtend').isHidden(), 'a timer was not armed');
    assertEqual(await page.locator('#timerStopAt').inputValue(), '07:00', 'the saved choice remains selected');
    assertEqual(await page.locator('#status').textContent(), 'Brown noise playing', 'the live status stays truthful');
  });

  test('sleep timer options arm a local stop time, extend it and save the fade', async page => {
    await page.clock.setFixedTime(await page.evaluate(() => new Date(2026, 0, 2, 1, 2).getTime()));
    const options = page.locator('#timerOptions > summary');
    await options.click();
    assertEqual(await page.inputValue('#timerFadeSeconds'), '60', 'fade defaults to 60 seconds');
    await page.locator('#timerFadeSeconds').fill('90');
    await page.locator('#timerFadeSeconds').press('Tab');
    await page.locator('#timerStopAt').fill('02:14');
    // A subscribed audio render must preserve an unapplied native time input.
    await page.evaluate(async () => (await import('/js/audio.js')).setVolume(0.2));
    assertEqual(await page.inputValue('#timerStopAt'), '02:14', 'pending time survives other setting changes');
    await page.getByRole('button', { name: 'Set time' }).click();
    assertEqual(await page.locator('#timer').getAttribute('aria-valuetext'), 'Off (duration setting)',
      'the slider announces its duration setting during clock mode');
    assertEqual(await page.locator('[data-timer-hours="0"]').getAttribute('aria-pressed'), 'false',
      'clock mode must not show Off selected');
    const line = page.locator('#timerCountdown');
    assertEqual(await line.textContent(), 'Stop at 02:14 · in 1 h 12 m', 'preview before Play');
    assert(await page.locator('#timerExtend').isHidden(), 'Extend is available after Play');
    assertEqual(await line.getAttribute('aria-live'), null, 'the preview stays quiet');
    await options.click();
    await clickPlay(page);
    await until(page, () => document.getElementById('timerCountdown').textContent === 'Ends 02:14 · 1 h 12 m left',
      12000, 'Play arms the clock timer and renders its countdown');

    assertEqual(await page.locator('#status').textContent(), 'Brown noise playing · timer on', 'the live region uses a fixed status');
    await page.getByRole('button', { name: '+15 min, extend timer' }).click();
    assertEqual(await page.locator('#status').textContent(), 'Brown noise playing · timer on', 'extension keeps the live region quiet');
    assertEqual(await page.locator('#timerCountdown').textContent(), 'Ends 02:29 · 1 h 27 m left',
      'extension uses the active deadline');
    await page.locator('[data-timer-hours="0"]').click();
    assert(await page.locator('#timerCountdownRow').isHidden(), 'Off removes the countdown and extend control');
    assertEqual(await page.locator('#timerStopAt').inputValue(), '', 'Off clears the stop-at choice');

    await page.reload();
    assertEqual(await page.inputValue('#timerFadeSeconds'), '90', 'fade setting survives reload');
  });

}

/** Register the mobile browser cases. */
export function registerMobileCases(test) {
  test('mobile Stats stays above controls and fits short screens', async page => {
    await page.evaluate(async () => (await import('/js/still-field.js')).setStillFieldNerd(true));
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

  test('mobile document scroll remeasures the Still Field keep-outs', async page => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#lookPanel > summary');
    const baseline = await page.locator('main').evaluate(async el => {
      // Drain the resize measurement before observing the next measurement.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const measure = el.getBoundingClientRect.bind(el);
      el.getBoundingClientRect = () => {
        const rect = measure();
        window.lastKeepOutTop = rect.top;
        return rect;
      };
      // Opening Look may scroll it into view, particularly when the default
      // Stats header occupies space above the main controls.
      return { top: measure().top, y: window.scrollY };
    });
    await page.mouse.move(380, 700);
    await page.mouse.wheel(0, 400);
    const sample = await until(page, start => {
      const y = window.scrollY;
      const measuredTop = window.lastKeepOutTop;
      const expectedTop = start.top - (y - start.y);
      // Scroll and the scheduled animation-frame measurement can arrive on
      // different frames. Capture both in the same successful poll.
      return y > start.y && Number.isFinite(measuredTop) &&
        Math.abs(measuredTop - expectedTop) <= 1 &&
        { measuredTop, expectedTop, bodyY: document.body.scrollTop };
    }, 3000, 'wheel input must scroll the document and remeasure its current viewport position', baseline);
    const { measuredTop, expectedTop, bodyY } = await sample.jsonValue();
    await sample.dispose();
    assertEqual(bodyY, 0, 'body must have no independent scroll offset');
    assert(Math.abs(measuredTop - expectedTop) <= 1, 'keep-outs must reflect the new viewport position');
  });

  test('mobile immersion locks document scroll and restores the reading position', async page => {
    await page.evaluate(async () => (await import('/js/still-field.js')).setStillFieldNerd(true));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#nerdFoldBtn');
    const readingPosition = () => page.evaluate(() => {
      const footer = document.querySelector('footer').getBoundingClientRect();
      return { y: window.scrollY, width: document.documentElement.clientWidth, footer: footer.bottom };
    });
    // Enter from the bottom to catch a scroll clamp if Stats leaves the flow.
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
      'controls must hide immediately on mobile');
    await page.mouse.move(380, 700);
    await page.mouse.wheel(0, -400);
    assert(await page.locator('#nerdHud').isHidden(), 'Stats must be hidden in immersion');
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

  test('Night preserves playback, focus, scroll and field preferences across exit and reload', async page => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(async () => {
      const field = await import('/js/still-field.js');
      field.setStillFieldNerd(true);
      field.setStillFieldCallouts(true);
    });
    await clickPlay(page);
    await until(page, () => window.complexNoiseStill.getAudioState().isPlaying, 5000, 'playback must start');
    await page.click('#uiChromeMinimise');
    const scroll = await page.evaluate(() => window.scrollY);
    assert(scroll > 0, 'minimising should preserve a scrolled mobile reading position');
    const night = page.locator('#nightToggle');
    const play = page.locator('#minimisedPlayBtn');
    const mode = () => page.locator('html').getAttribute('data-ui-chrome');
    const status = async () => assertEqual(await page.locator('#minimisedStatus').textContent(),
      await page.evaluate(() => window.complexNoiseStill.getAudioState().status),
      'Night status should mirror playback state');
    const saved = await page.evaluate(() => JSON.stringify(localStorage));

    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    assertEqual(await mode(), 'night', 'keyboard should enter Night from the minimised controls');
    assertEqual(await night.textContent(), 'Exit Night mode', 'the exit should be discoverable');
    assertEqual(await page.evaluate(() => document.activeElement.id), 'nightToggle', 'the exit should retain focus');
    assert(await page.locator('#uiChromeToggle').isHidden(), 'full restore should be hidden in Night');
    assert(await page.locator('#nerdHud').isHidden(), 'Night should hide Stats');
    assert(await page.locator('.still-texture').isHidden(), 'Night should hide the texture');
    assertEqual(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor),
      'rgb(0, 0, 0)', 'Night should have a black background');
    assertEqual(await play.getAttribute('aria-label'), 'Pause noise', 'entering Night should keep playback running');
    await status();

    const readClock = () => page.evaluate(() => window.complexNoiseStill.getFieldStats().realClock);
    const stopped = await readClock();
    await page.clock.runFor(500);
    assertEqual(await readClock(), stopped, 'Night should stop rendering');
    await night.tap({ force: true });
    assertEqual(await mode(), 'hidden', 'tapping Exit should restore immersion');
    assertEqual(await play.getAttribute('aria-label'), 'Pause noise', 'leaving Night should keep playback running');
    await until(page, value => window.complexNoiseStill.getFieldStats().realClock > value,
      3000, 'leaving Night should resume field frames', stopped);
    assertEqual(await page.evaluate(() => window.scrollY), scroll, 'Night should preserve the scroll offset');

    await night.click({ force: true });
    await play.click({ force: true });
    assertEqual(await play.getAttribute('aria-label'), 'Play noise', 'Night transport should pause');
    await status();
    await play.click({ force: true });
    await until(page, () => window.complexNoiseStill.getAudioState().isPlaying, 5000, 'Night transport should play');
    await page.keyboard.press('Escape');
    assertEqual(await mode(), 'hidden', 'Escape should leave Night for immersion');
    assertEqual(await page.evaluate(() => document.activeElement.id), 'nightToggle', 'Escape should return focus to Night entry');
    await night.click({ force: true });
    assertEqual(await page.evaluate(() => JSON.stringify(localStorage)), saved, 'Night should preserve stored preferences');
    await page.reload();
    await until(page, () => window.complexNoiseStill, 3000, 'app should boot after reload');
    assertEqual(await mode(), 'hidden', 'reload should restore saved immersion without Night');
    await page.keyboard.press('Escape');
    assertEqual(await mode(), 'visible', 'normal immersion escape should still restore the controls');
    assert(await page.locator('#nerdHud').isVisible(), 'saved Stats should return with the controls');
  }, { hasTouch: true });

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
