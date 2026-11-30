/** Complex Noise test discovery and command-line options. */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerPlaybackCases, registerWakeLockAndTimerCases } from './cases/audio.mjs';
import { registerSampleRateCases } from './cases/sample-rate.mjs';
import { registerBootCases, registerThemeAndStatsCases, registerMobileCases, registerTouchTargetCases } from './cases/ui.mjs';
import { registerFieldCases } from './cases/field.mjs';
import { registerHudCases } from './cases/hud.mjs';
import { registerMediaSessionCases } from './cases/media-session.mjs';
import { registerPersistenceCases, registerStorageRecoveryCases } from './cases/storage.mjs';
import { registerFieldAndHudUnits, registerNoiseUnits } from './cases/unit.mjs';
import { browserTypes } from './lib/browser.mjs';
import { browserSkips } from './lib/browser-skips.mjs';
import { runSuite } from './lib/worker-pool.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const seedText = process.env.TEST_SEED ?? '1';
const seedNumber = Number(seedText);
if (!seedText.trim() || !Number.isFinite(seedNumber)) {
  console.error('TEST_SEED must be a finite number (for example, 1).');
  process.exit(1);
}
const RENDERER_SEED = seedNumber >>> 0;

/** Parse flags in both `--key=value` and `--key value` form. */
function parseArgs(argv) {
  const opts = {
    headed: false, list: false, filter: '', workers: 0, repeat: 1,
    browser: process.env.BROWSER ?? 'chromium',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.replace(/^--/, '');
    const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (arg === '--headed') opts.headed = true;
    else if (arg === '--list') opts.list = true;
    else if (key === 'browser') { opts.browser = value; if (eq < 0) i++; }
    else if (key === 'filter' || arg === '-t') { opts.filter = value || ''; if (eq < 0) i++; }
    else if (key === 'workers') { opts.workers = Number(value) || 0; if (eq < 0) i++; }
    else if (key === 'repeat') { opts.repeat = Math.max(1, Number(value) || 1); if (eq < 0) i++; }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!Object.hasOwn(browserTypes, opts.browser)) {
  console.error(`Invalid browser ${JSON.stringify(opts.browser ?? '')}. Use chromium, firefox or webkit with --browser or BROWSER.`);
  process.exit(1);
}

const tests = [];
const registerBrowser = (register, seedRenderer = false) => {
  // Intentional browser errors can be allowed by exact message on one test.
  register((name, fn, { expectedPageErrors = [], allowServiceWorkers = false, hasTouch = false } = {}) => {
    tests.push({ name, fn, expectedPageErrors, allowServiceWorkers, hasTouch, seedRenderer });
  });
};
const registerNode = register => register(name => tests.push({ name, node: true }));

// Keep discovery and reporting in the original order. Seed the opening browser
// group from the boot checks through the Stats row check.
registerBrowser(registerBootCases, true);
registerBrowser(registerFieldCases, true);
registerNode(registerFieldAndHudUnits);
registerBrowser(registerHudCases, true);
registerBrowser(registerThemeAndStatsCases);
registerBrowser(registerPlaybackCases);
registerBrowser(registerSampleRateCases);
registerBrowser(registerMediaSessionCases);
registerNode(registerNoiseUnits);
registerBrowser(registerWakeLockAndTimerCases);
registerBrowser(registerPersistenceCases);
registerBrowser(registerMobileCases);
registerBrowser(registerStorageRecoveryCases);
registerBrowser(registerTouchTargetCases);

const selected = tests.filter(t => !opts.filter || t.name.includes(opts.filter));
for (const test of selected) {
  if (!test.node) test.skipReason = browserSkips[opts.browser]?.get(test.name);
}

if (opts.list) {
  for (const t of selected) {
    console.log(t.skipReason ? `${t.name} [skip on ${opts.browser}: ${t.skipReason}]` : t.name);
  }
  process.exit(0);
}

if (!selected.length) {
  console.log(`no test matches --filter=${JSON.stringify(opts.filter)}`);
  process.exit(1);
}

await runSuite(selected, opts, ROOT, RENDERER_SEED);
