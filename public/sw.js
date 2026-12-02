// Makes the site installable as an app. It caches nothing: every request goes to the network,
// so decks and card data are always live and a deploy is picked up on the next open.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  event.respondWith(fetch(event.request));
});
