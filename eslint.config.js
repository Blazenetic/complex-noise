/**
 * Flat ESLint config. Deliberately light: this project has no build step and
 * no framework, so linting is here to catch typos and dead code, not to
 * enforce a house style.
 */

/** Browser globals used by the app. */
const browser = {
  window: 'readonly',
  document: 'readonly',
  navigator: 'readonly',
  location: 'readonly',
  localStorage: 'readonly',
  Storage: 'readonly',
  console: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  getComputedStyle: 'readonly',
  performance: 'readonly',
  Event: 'readonly',
  AbortController: 'readonly',
  CanvasRenderingContext2D: 'readonly',
  Uint8Array: 'readonly',
  Float32Array: 'readonly',
  OfflineAudioContext: 'readonly',
};

/** Node globals used by the test harness. */
const node = {
  process: 'readonly',
  console: 'readonly',
  URL: 'readonly',
};

const rules = {
  'no-constant-binary-expression': 'error',
  'no-dupe-args': 'error',
  'no-dupe-keys': 'error',
  'no-duplicate-case': 'error',
  'no-fallthrough': 'error',
  'no-invalid-regexp': 'error',
  'no-loss-of-precision': 'error',
  'no-unexpected-multiline': 'error',
  'no-unreachable': 'error',
  'no-unsafe-finally': 'error',
  'no-unsafe-negation': 'error',
  'use-isnan': 'error',
  'valid-typeof': 'error',
  'no-unused-vars': ['error', { args: 'after-used', caughtErrors: 'none' }],
  'no-undef': 'error',
  'no-var': 'error',
  'prefer-const': 'error',
  eqeqeq: ['error', 'smart'],
};

export default [
  {
    files: ['js/**/*.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: browser },
    rules,
  },
  {
    // The test harness runs in Node, but its page.evaluate() callbacks are
    // serialised into the browser — so both global sets are legitimate here.
    files: ['tests/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...browser, ...node },
    },
    rules,
  },
  {
    // Screenshot scripts also serialize callbacks into Chromium.
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...browser, ...node },
    },
    rules,
  },
];
