/* Service worker: app shell caching. Supabase API traffic is never cached.
   IMPORTANT: the CACHE name includes the build stamp. Bump it on EVERY deploy
   (match BUILD in app.js) — the browser only reinstalls this file when its
   bytes change, and a stale cache name means phones keep serving old code. */
const CACHE = "atk-shell-2026-10-03-v82";
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./config.js",
  "./qr.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
  "./login-bg.jpg",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// The page and the app code are network-first: always pull fresh deploys,
// fall back to the cache when offline. Everything else is cache-first.
// (config.js is network-first too — a stale cached key breaks email reports.)
function isLiveDoc(url) {
  return url.origin === self.location.origin &&
    (url.pathname === "/" || url.pathname.endsWith("/index.html") || url.pathname.endsWith("/app.js") || url.pathname.endsWith("/config.js"));
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.hostname.includes("supabase.co")) return; // never cache API traffic
  if (e.request.method !== "GET") return;
  if (isLiveDoc(url)) {
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => caches.match(e.request))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then((hit) => {
      if (hit) return hit;
      return fetch(e.request).then((res) => {
        if (res.ok && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      });
    })
  );
});
