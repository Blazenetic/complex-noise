/** Complex Noise test discovery and command-line options. */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerPlaybackCases, registerWakeLockAndTimerCases } from './cases/audio.mjs';
import { registerBootCases, registerThemeAndStatsCases, registerMobileCases, registerTouchTargetCases } from './cases/ui.mjs';
import { registerFieldCases } from './cases/field.mjs';
import { registerHudCases } from './cases/hud.mjs';
import { registerPersistenceCases, registerStorageRecoveryCases } from './cases/storage.mjs';
import { registerFieldAndHudUnits, registerNoiseUnits } from './cases/unit.mjs';
import { runSuite } from './lib/worker-pool.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const seedText = process.env.TEST_SEED ?? '1';
const seedNumber = Number(seedText);
if (!seedText.trim() || !Number.isFinite(seedNumber)) {
  console.error('TEST_SEED must be a finite number (for example, 1).');
  process.exit(1);
}
const RENDERER_SEED = seedNumber >>> 0;

/** `--flag`, `--key=value` and `-t value` in one small pass. */
function parseArgs(argv) {
  const opts = { headed: false, list: false, filter: '', workers: 0, repeat: 1 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.replace(/^--/, '');
    const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (arg === '--headed') opts.headed = true;
    else if (arg === '--list') opts.list = true;
    else if (key === 'filter' || arg === '-t') { opts.filter = value || ''; if (eq < 0) i++; }
    else if (key === 'workers') { opts.workers = Number(value) || 0; if (eq < 0) i++; }
    else if (key === 'repeat') { opts.repeat = Math.max(1, Number(value) || 1); if (eq < 0) i++; }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

const tests = [];
const registerBrowser = (register, seedRenderer = false) => {
  // Intentional browser errors can be allowed by exact message on one test.
  register((name, fn, { expectedPageErrors = [], allowServiceWorkers = false } = {}) => {
    tests.push({ name, fn, expectedPageErrors, allowServiceWorkers, seedRenderer });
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
registerNode(registerNoiseUnits);
registerBrowser(registerWakeLockAndTimerCases);
registerBrowser(registerPersistenceCases);
registerBrowser(registerMobileCases);
registerBrowser(registerStorageRecoveryCases);
registerBrowser(registerTouchTargetCases);

const selected = tests.filter(t => !opts.filter || t.name.includes(opts.filter));

if (opts.list) {
  for (const t of tests) console.log(t.name);
  process.exit(0);
}

if (!selected.length) {
  console.log(`no test matches --filter=${JSON.stringify(opts.filter)}`);
  process.exit(1);
}

await runSuite(selected, opts, ROOT, RENDERER_SEED);
