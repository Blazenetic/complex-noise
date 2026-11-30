import { resolve } from 'node:path';
import { chromium } from '../../../../node_modules/playwright/index.mjs';
import { startServer } from '../../../../tests/server.mjs';
export async function run(fn, { init, viewport } = {}) {
  const root = process.env.AUDIO_PROBE_ROOT
    ? resolve(process.env.AUDIO_PROBE_ROOT)
    : decodeURIComponent(new URL('../../../../', import.meta.url).pathname).replace(/\/$/, '');
  const server = await startServer(root);
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ viewport: viewport || { width: 390, height: 844 } });
  const page = await context.newPage();
  page.errors = [];
  page.on('console', m => { if (m.type() === 'error') page.errors.push(m.text()); });
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  if (init) await page.addInitScript(init);
  await page.goto(server.origin + '/index.html', { waitUntil: 'load' });
  await page.waitForFunction(() => window.complexNoiseStill, null, { timeout: 15000 });
  try { return await fn(page, server); } finally { await browser.close(); await server.close(); }
}
