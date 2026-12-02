// GhostPost service worker — offline shell, live data.
//
// Caching rules, in order:
// - API and auth routes are NEVER cached or intercepted: Buffer data,
//   sign-in and sync stay live. A stale queue is worse than no queue.
// - App-shell navigations are network-first with the cached shell as the
//   offline fallback, so the installed app still opens without a connection.
// - `/_next/static/*` chunks are hashed and immutable, so they are
//   cache-first.
// - Other same-origin static assets (manifest, icons) are
//   stale-while-revalidate.
// - Cross-origin requests (Buffer media, platform sites) are left alone.
//
// Updates: the worker skips waiting on install and claims clients on
// activate, so a new deploy takes over on the next load; old versioned
// caches are deleted on activate. The page reloads once when an update
// takes control (see registerServiceWorker in src/main.ts) so nobody sits
// on a stale shell.
const CACHE_VERSION = "ghostpost-v1";
const SHELL_CACHE = `ghostpost-shell-${CACHE_VERSION}`;
const STATIC_CACHE = `ghostpost-static-${CACHE_VERSION}`;
const SHELL_URLS = ["/", "/manifest.webmanifest", "/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith("ghostpost-") &&
                key !== SHELL_CACHE &&
                key !== STATIC_CACHE,
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // API and auth stay live — never serve them from a cache.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/"))
    return;
  if (url.origin !== self.location.origin) return;

  // Full page loads: live first, cached shell when offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.ok) {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() =>
          caches
            .match(request)
            .then((hit) => hit || caches.match("/")),
        ),
    );
    return;
  }

  // Hashed Next.js chunks: immutable, cache-first.
  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(
      caches.open(STATIC_CACHE).then((cache) =>
        cache.match(request).then(
          (hit) =>
            hit ||
            fetch(request).then((response) => {
              if (response.ok) cache.put(request, response.clone());
              return response;
            }),
        ),
      ),
    );
    return;
  }

  // Other same-origin static assets: serve the cache while revalidating.
  event.respondWith(
    caches.match(request).then((hit) => {
      const network = fetch(request)
        .then(async (response) => {
          if (response.ok) {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() => hit);
      return hit || network;
    }),
  );
});
