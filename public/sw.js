// Makes the site installable as an app. It caches nothing and only passes this site's own
// requests straight to the network. Anything else (card images from Scryfall) is left to the
// browser: a worker fetch would be blocked by the page's connect-src 'self' policy.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(fetch(event.request));
});
