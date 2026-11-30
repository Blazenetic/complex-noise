export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}\n      expected: ${JSON.stringify(expected)}\n      actual:   ${JSON.stringify(actual)}`);
  }
}

export const storage = (page, key) => page.evaluate(k => localStorage.getItem(k), key);

/**
 * Poll an in-page predicate until it holds, or fail with `message` at `timeout`.
 *
 * The timeout is a *budget*, not a duration: a passing run leaves as soon as the
 * condition holds. Swapping a `waitForTimeout(3000)` for this never weakens the
 * assertion — the old code would have slept the full three seconds and then
 * checked the same predicate once, so anything that fails here failed there too.
 *
 * @param {import('playwright').Page} page
 * @param {Function} fn evaluated in the page; truthy return ends the wait
 * @param {number} timeout milliseconds before giving up
 * @param {string} message shown on timeout
 * @param {*} [arg] optional argument for the page function
 */
export async function until(page, fn, timeout, message, arg) {
  // A function can be compiled once. Playwright re-evaluates predicate strings
  // on every poll, which is blocked by the page's CSP after the first call.
  try {
    return await page.waitForFunction(fn, arg, { timeout, polling: 100 });
  } catch (err) {
    if (err.name !== 'TimeoutError') throw err;
    throw new Error(`${message} (waited ${timeout}ms)`, { cause: err });
  }
}

/** Force the click because the animated play button never becomes stable. */
export function clickPlay(page) {
  return page.click('#playBtn', { force: true });
}
