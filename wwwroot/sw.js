// sw.js — WaZWeather v6 Service Worker (Offline Shell + Forced Updates + Web Push)

const APP_BUILD_VERSION = "20261207-164500";
const CACHE_NAME = "wazweather-" + APP_BUILD_VERSION;
const SHELL_ASSETS = ["/", "/index.html", "/manifest.webmanifest", "/css/waz.css", "/icon-192.png"];

self.addEventListener("message", (event) => {
  if (!event.data) return;
  if (event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  } else if (event.data.type === "NUKE_CACHES") {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    );
  }
});

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/subscribe" || url.pathname === "/unsubscribe" || url.pathname === "/check-weather") return;

  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp && resp.status === 200 && !resp.redirected) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone));
        }
        return resp;
      })
      .catch(() => caches.match(event.request).then((c) => c || caches.match("/index.html")))
  );
});

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let title = "WaZWeather Alert";
      let body = "New local weather update available.";
      if (event.data) {
        try {
          const d = event.data.json();
          title = d.title || title;
          body = d.body || d.message || body;
        } catch {
          body = event.data.text() || body;
        }
      } else {
        try {
          const res = await fetch("/api/latest-notification");
          if (res.ok) {
            const d = await res.json();
            title = d.title || title;
            body = d.body || d.message || body;
          }
        } catch {}
      }
      await self.registration.showNotification(title, {
        body,
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        tag: "wazweather-v6-alert",
        renotify: true,
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow("/"));
});
