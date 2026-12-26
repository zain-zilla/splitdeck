const CACHE_NAME = "splitdeck-shell-punk-code-v1";
const SHELL_ASSETS = [
  "/static/look/logo_top.webp",
  "/static/look/logo_punk.webp",
  "/static/code-room.css",
  "/static/code-room.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache /api calls — always go straight to the live local server.
  if (url.pathname.startsWith("/api/")) {
    return;
  }

  // Network-first for index.html, app.js, and static assets so we never serve stale files while the server is running.
  event.respondWith(
    fetch(req, { cache: "no-store" })
      .then((networkRes) => {
        if (networkRes && networkRes.ok) {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return networkRes;
      })
      .catch(() => caches.match(req))
  );
});
