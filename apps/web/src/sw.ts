/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { precacheAndRoute, cleanupOutdatedCaches, createHandlerBoundToURL } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { NetworkFirst, NetworkOnly, StaleWhileRevalidate } from 'workbox-strategies';
import { BackgroundSyncPlugin } from 'workbox-background-sync';

declare const self: ServiceWorkerGlobalScope;

self.skipWaiting();
clientsClaim();

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// SPA navigation fallback so every route (including /q/fac/... and /q/ses/...) loads offline
const handler = createHandlerBoundToURL('/index.html');
const navigationRoute = new NavigationRoute(handler, {
  denylist: [/^\/api\//, /^\/socket\.io\//],
});
registerRoute(navigationRoute);

// Cache permanent QR / facility status GET requests with NetworkFirst so local server data stays fresh when reachable
registerRoute(
  ({ url, request }) =>
    request.method === 'GET' &&
    (url.pathname.startsWith('/api/v1/qr/facility/') ||
      url.pathname.startsWith('/api/v1/qr/zone/')),
  new NetworkFirst({
    cacheName: 'parking-qr-facility-cache',
    networkTimeoutSeconds: 3,
  })
);

// Cache static fonts/images if any
registerRoute(
  ({ request }) => request.destination === 'image' || request.destination === 'font',
  new StaleWhileRevalidate({
    cacheName: 'parking-media-assets',
  })
);

// Background Sync fallback for /api/v1/sync/push requests (supplemented by Dexie SyncEngine)
const bgSyncPlugin = new BackgroundSyncPlugin('parking-outbox-sync', {
  maxRetentionTime: 24 * 60,
});

registerRoute(
  ({ url, request }) => request.method === 'POST' && url.pathname === '/api/v1/sync/push',
  new NetworkOnly({
    plugins: [bgSyncPlugin],
  }),
  'POST'
);

self.addEventListener('sync', (event) => {
  if (event.tag === 'parking-outbox-sync' || event.tag === 'parking-manual-sync') {
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        for (const client of clients) {
          client.postMessage({ type: 'SYNC_NOW' });
        }
      })
    );
  }
});
