import { chromium, firefox, webkit } from 'playwright';
import { startServer } from './server.mjs';

export const browserTypes = { chromium, firefox, webkit };

/** Start the shared browser and server. Each case receives a fresh context. */
export async function startBrowserSuite(root, opts, rendererSeed) {
  const server = await startServer(root);
  let browser;
  try {
    const launchOptions = { headless: !opts.headed };
    if (opts.browser === 'chromium') {
      launchOptions.executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined;
      launchOptions.args = ['--autoplay-policy=no-user-gesture-required'];
    } else if (opts.browser === 'firefox') {
      launchOptions.firefoxUserPrefs = { 'media.autoplay.default': 0 };
    }
    browser = await browserTypes[opts.browser].launch(launchOptions);
  } catch (error) {
    await server.close();
    throw error;
  }

  return {
    run: entry => runBrowserCase(browser, server.origin, rendererSeed, entry),
    async close() {
      try {
        await browser.close();
      } finally {
        await server.close();
      }
    },
  };
}

/**
 * A fresh context isolates localStorage, permissions and the page for each run.
 */
async function runBrowserCase(browser, origin, rendererSeed, entry) {
  let context;
  const pageErrors = [];
  const pendingConsoleErrors = [];
  const errors = [];
  try {
    context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: entry.hasTouch,
      // Route-based cases must see network requests even after a reload.
      serviceWorkers: entry.allowServiceWorkers ? 'allow' : 'block',
    });
    const page = await context.newPage();
    page.errors = pageErrors;
    page.settleConsoleErrors = () => Promise.all(pendingConsoleErrors);
    page.on('console', message => {
      if (message.type() !== 'error') return;
      const text = message.text();
      const index = pageErrors.push(text) - 1;
      const arg = message.args().at(-1);
      // DevTools clients can render Error arguments without their stack.
      const start = text.lastIndexOf(' Error');
      if (arg && start >= 0 && /^ Error(?::|$)/.test(text.slice(start))) {
        const readStack = arg.evaluate(value => value instanceof Error ? value.stack : null)
          .then(stack => {
            if (stack) pageErrors[index] = text.slice(0, start + 1) + stack;
          }).catch(() => { /* Keep the original error text if the page navigated. */ });
        pendingConsoleErrors.push(readStack);
      }
    });
    page.on('pageerror', e => pageErrors.push(`pageerror: ${e.message}`));

    if (entry.seedRenderer) {
      await page.addInitScript(seed => {
        // A fresh 32-bit linear congruential stream on each navigation.
        let state = seed;
        Math.random = () => {
          state = (Math.imul(1664525, state) + 1013904223) >>> 0;
          return state / 2 ** 32;
        };
      }, rendererSeed);
    }

    await page.goto(`${origin}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.complexNoiseStill, null, { timeout: 15000 });
    await entry.fn(page);
  } catch (err) {
    errors.push(err.message);
  } finally {
    try {
      await Promise.all(pendingConsoleErrors);
      await context?.close();
    } catch (err) {
      errors.push(`context cleanup: ${err.message}`);
    }
  }

  const unexpected = [...new Set(pageErrors)]
    .filter(message => !entry.expectedPageErrors.includes(message));
  if (unexpected.length) {
    errors.push(`unexpected browser errors:\n${unexpected.join('\n')}`);
  }
  return errors;
}
