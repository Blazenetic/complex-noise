const VERSION = '6e69ff83d9c4';
const scope = self.registration.scope;
const cachePrefix = `complex-noise:${scope}:assets:`;
const cacheName = cachePrefix + VERSION;
const shell = new URL('index.html', scope).href;

const assets = [
  'index.html',
  'manifest.json',
  'css/styles.css',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/mark.svg',
  'js/app.js',
  'js/audio.js',
  'js/constants.js',
  'js/hud.js',
  'js/noise.js',
  'js/offline.js',
  'js/still-field.js',
  'js/still-field/audio-metrics.js',
  'js/still-field/callout-content.js',
  'js/still-field/callouts.js',
  'js/still-field/clock.js',
  'js/still-field/code-lines.js',
  'js/still-field/code-ticker.js',
  'js/still-field/edge-labels.js',
  'js/still-field/energy.js',
  'js/still-field/grid.js',
  'js/still-field/keep-outs.js',
  'js/still-field/link-pass.js',
  'js/still-field/loop.js',
  'js/still-field/math.js',
  'js/still-field/modes.js',
  'js/still-field/node-pass.js',
  'js/still-field/nodes.js',
  'js/still-field/palette.js',
  'js/still-field/settings.js',
  'js/still-field/stats.js',
  'js/still-field/telemetry.js',
  'js/still-field/view.js',
  'js/still-field/world.js',
  'js/storage.js',
  'js/theme.js',
  'js/ui-chrome.js',
].map(path => new URL(path, scope).href);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(assets.map(url => new Request(url, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith(cachePrefix) && name !== cacheName)
      .map(name => caches.delete(name)));
  })());
});

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING' && event.source?.url.startsWith(scope)) {
    event.waitUntil(self.skipWaiting());
  }
});

async function navigate(request) {
  const snapshot = await caches.match(shell, { cacheName });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch(request, { cache: 'no-cache', signal: controller.signal });
    if (!snapshot) return response;
    // While a new worker waits, the active worker must serve its own HTML
    // alongside its precached, unversioned module URLs.
    if (response.ok && await response.clone().text() === await snapshot.clone().text()) {
      return response;
    }
  } catch (error) {
    if (!snapshot) throw error;
  } finally {
    clearTimeout(timeout);
  }
  return snapshot;
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('Range')) return;
  const url = new URL(request.url);
  if (request.mode === 'navigate') {
    url.search = '';
    if (url.href === scope || url.href === shell) event.respondWith(navigate(request));
  } else if (assets.includes(url.href)) {
    event.respondWith((async () => await caches.match(request, { cacheName }) ?? fetch(request))());
  }
});
