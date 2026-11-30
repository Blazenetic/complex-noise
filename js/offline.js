/** Own the service-worker lifecycle and the pending update for this tab. */
const listeners = new Set();
let registration;
let workers;
let mayReload;
let acceptedWorker;
let reloadReady = false;
let available = false;

/** @returns {{available: boolean}} Whether the tab can offer a reload. */
export function getState() {
  return { available };
}

/** Publish the initial update state and subsequent changes. */
export function subscribe(fn) {
  listeners.add(fn);
  fn(getState());
  return () => listeners.delete(fn);
}

function publish() {
  const next = reloadReady || Boolean(workers.controller && registration.waiting);
  if (next === available) return;
  available = next;
  const state = getState();
  listeners.forEach(fn => fn(state));
}

/** Apply a waiting update after this tab's listener explicitly accepts it. */
export function acceptUpdate() {
  if (!available || !mayReload() || acceptedWorker) return;
  if (reloadReady) {
    location.reload();
  } else if (workers.controller && registration.waiting) {
    acceptedWorker = registration.waiting;
    acceptedWorker.postMessage({ type: 'SKIP_WAITING' });
  }
}

/** Register the scoped worker and guard reloads with the playback state. */
export async function start(canReload) {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  if (local) {
    if (new window.URLSearchParams(location.search).get('sw') !== '1') return;
  } else if (location.protocol !== 'https:') {
    return;
  }

  if (window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true) {
    // A denied persistence request leaves ordinary best-effort caching available.
    navigator.storage?.persist?.().catch(() => {});
  }

  workers = navigator.serviceWorker;
  if (!workers) return;
  mayReload = canReload;
  registration = await workers.register('./sw.js');

  workers.addEventListener('controllerchange', () => {
    reloadReady = Boolean(acceptedWorker && workers.controller === acceptedWorker);
    acceptedWorker = undefined;
    if (reloadReady && mayReload()) location.reload();
    publish();
  });

  const watchInstall = () => registration.installing?.addEventListener('statechange', publish);
  registration.addEventListener('updatefound', watchInstall);
  watchInstall();
  publish();
}
