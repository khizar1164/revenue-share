/* The crew page's service worker (3 Dec 2026): only for notifications.
   It caches nothing, so the page always loads fresh. A tap opens the page. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: "Immediate Movers", body: e.data ? e.data.text() : "" }; }
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || "Immediate Movers", {
      body: d.body || "", tag: d.tag || "crew", data: { url: d.url || "/me" },
      icon: "/static/icon-192.png", badge: "/static/icon-192.png"
    }),
    /* a page already open shows the new task straight away (3 Dec) */
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (all) {
      all.forEach(function (c) { c.postMessage({ type: "crew-tasks-changed", tag: d.tag || "" }); });
    })
  ]));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/me";
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) {
      if (new URL(c.url).origin === self.location.origin) { await c.focus(); c.navigate(url).catch(() => {}); return; }
    }
    await self.clients.openWindow(url);
  })());
});
