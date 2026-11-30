import { writeSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { setTimeout, clearTimeout } from 'node:timers';
import { startBrowserSuite } from './browser.mjs';
import { runNodeCase } from './node.mjs';

const TEST_TIMEOUT_MS = 60_000;

/** Run the selection and report results in discovery order. */
export async function runSuite(selected, opts, root, rendererSeed) {
  const runnable = selected.filter(entry => !entry.skipReason);
  const browser = runnable.some(entry => !entry.node)
    ? await startBrowserSuite(root, opts, rendererSeed)
    : undefined;

  /**
   * Worker count. Headed runs serialise so there is one window to watch, and CI
   * runners are small enough that oversubscribing a browser costs more in context
   * startup than it wins back. Four is plenty: the wall time floor is the single
   * longest test, not the pool size.
   */
  // Ubuntu WebKit lost pages during concurrent canvas and multi-tab tests.
  // Keep those cases enabled and run them serially unless the caller opts in
  // to a larger pool.
  const defaultWorkers = opts.browser === 'webkit' ? 1 : Math.min(4, availableParallelism());
  const workers = opts.headed
    ? 1
    : Math.max(1, opts.workers || Number(process.env.TEST_WORKERS) || defaultWorkers);

  /**
   * The queue every worker pulls from. Repeats are expanded into it rather than
   * looped around the pool, so `--repeat=20 --workers=4` really does keep four
   * workers busy instead of running twenty serial passes four times over.
   */
  const queue = [];
  for (let pass = 0; pass < opts.repeat; pass++) {
    for (let i = 0; i < selected.length; i++) {
      if (!selected[i].skipReason) queue.push({ index: i, pass, ...selected[i] });
    }
  }

  /** Results indexed by `selected` position, so output order never depends on timing. */
  const results = selected.map(t => ({ name: t.name, skipReason: t.skipReason, runs: [] }));
  let cursor = 0;

  async function runOne(entry) {
    const started = Date.now();
    const seedDetail = entry.seedRenderer ? ` (TEST_SEED=${rendererSeed})` : '';
    const deadline = opts.headed ? undefined : setTimeout(() => {
      // A wedged Playwright call can also hang teardown. Exit the runner so no
      // worker can continue with an outstanding test or a half-closed context.
      writeSync(2, `\n✗ ${entry.name}, run ${entry.pass + 1}${seedDetail}: 60 s deadline exceeded (including setup and cleanup)\n`);
      for (const result of results) {
        const failed = result.runs.find(run => !run.ok);
        if (failed) writeSync(2, `  ✗ ${result.name}\n      ${failed.error.replaceAll('\n', '\n      ')}\n`);
      }
      const completed = results.flatMap(result => result.runs);
      const passed = completed.filter(run => run.ok).length;
      writeSync(2, `${opts.browser} (runs before abort): ${passed} passed, ${(selected.length - runnable.length) * opts.repeat} skipped, ${completed.length - passed + 1} failed, ${queue.length - completed.length - 1} unfinished\n`);
      process.exit(1);
    }, TEST_TIMEOUT_MS);

    try {
      const errors = await (entry.node ? runNodeCase(entry) : browser.run(entry));
      if (errors.length && seedDetail) errors.push(`Renderer seed${seedDetail}`);
      return { ok: !errors.length, ms: Date.now() - started, error: errors.join('\n') };
    } finally {
      clearTimeout(deadline);
    }
  }

  async function worker() {
    while (cursor < queue.length) {
      const entry = queue[cursor++];
      const outcome = await runOne(entry);
      results[entry.index].runs.push(outcome);
      // Progress as it happens, so a hung suite shows which tests already landed.
      process.stdout.write(outcome.ok ? '.' : 'F');
    }
  }

  const wallStart = Date.now();
  try {
    await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, worker));
    process.stdout.write('\n\n');
  } finally {
    await browser?.close();
  }

  let passed = 0;
  const failures = [];
  for (const result of results) {
    if (result.skipReason) {
      console.log(`  – ${result.name} (skipped: ${result.skipReason})`);
      continue;
    }
    const failed = result.runs.filter(r => !r.ok);
    // Slowest run is the honest figure: it is the one setting the wall-clock floor.
    const ms = Math.max(...result.runs.map(r => r.ms));
    if (failed.length) {
      failures.push(result.name);
      const detail = failed[0].error.split('\n').join('\n      ');
      const flaky = failed.length < result.runs.length ? ` (${failed.length}/${result.runs.length} runs)` : '';
      console.log(`  ✗ ${result.name}${flaky}  ${ms}ms\n      ${detail}`);
    } else {
      passed++;
      console.log(`  ✓ ${result.name}  ${ms}ms`);
    }
  }

  const wall = ((Date.now() - wallStart) / 1000).toFixed(1);
  const repeated = opts.repeat > 1 ? ` × ${opts.repeat} passes` : '';
  console.log(`\n${opts.browser}: ${passed} passed, ${selected.length - runnable.length} skipped, ${failures.length} failed in ${wall}s`
    + ` (${workers} worker${workers === 1 ? '' : 's'}${repeated})`);
  if (failures.length) {
    console.log(`failed: ${failures.join(', ')}`);
    process.exitCode = 1;
  }
}
