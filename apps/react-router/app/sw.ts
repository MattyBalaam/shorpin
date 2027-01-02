/// <reference lib="webworker" />

// Precache/shell-boot service worker — deliberately narrow scope. It never
// intercepts or fabricates POST responses or `.data` GET responses (React
// Router's own wire protocol); offline reads/writes are handled one layer up
// by each route's clientLoader/clientAction, backed by IndexedDB (see
// app/lib/offline-store.client.ts). This SW only precaches hashed static
// assets, runtime-caches home/list's rendered HTML (network-first, so a
// hard reload/cold-open while offline shows the user's own last-seen page
// instead of a generic message), and provides a fallback shell for
// navigations made with no network at all and no runtime-cached copy, plus
// a best-effort Background Sync backstop for sending queued mutations. See README.md's "Offline / Local-first" section.

import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { ExpirationPlugin } from "workbox-expiration";
import { matchPrecache, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { NetworkFirst } from "workbox-strategies";
import { LAUNCH_PARAM } from "~/lib/default-list";
import { sendHomeQueue } from "~/lib/home-queue.client";
import { isCacheablePageUrl, PAGE_CACHE_NAME } from "~/lib/page-cache";
import { SKIP_WAITING } from "~/lib/service-worker-messages";
import { sendListEdits } from "~/routes/list/queued-edits.client";

declare const self: ServiceWorkerGlobalScope;

// The Background Sync API isn't part of TypeScript's built-in webworker lib.
interface SyncEvent extends ExtendableEvent {
  readonly tag: string;
  readonly lastChance: boolean;
}

precacheAndRoute(self.__WB_MANIFEST);

// Only ever populated with home ("/") and list ("/lists/:list") responses —
// see isCacheablePageUrl. Cleared on logout (app/routes/auth/logout.tsx)
// alongside clearAllOfflineData(), since this is per-user SSR HTML.
const pageCache = new NetworkFirst({
  cacheName: PAGE_CACHE_NAME,
  plugins: [
    new CacheableResponsePlugin({ statuses: [200] }),
    new ExpirationPlugin({ maxEntries: 50, purgeOnQuotaError: true }),
    {
      // The manifest's start_url is `/?launch`, which online always
      // redirects (never cached). Offline, look it up as plain `/` so the
      // home clientLoader can hydrate and do the launch redirect itself.
      cacheKeyWillBeUsed: async ({ request }) => {
        const url = new URL(request.url);
        url.searchParams.delete(LAUNCH_PARAM);
        return url.href;
      },
    },
  ],
});

registerRoute(
  ({ request }) => request.mode === "navigate",
  async (args) => {
    const { request, url } = args;
    try {
      return isCacheablePageUrl(url.pathname) ? await pageCache.handle(args) : await fetch(request);
    } catch {
      // Either a plain network failure on a non-cacheable route, or
      // NetworkFirst exhausted both network and cache (a cacheable route
      // never visited while online) — same fallback either way.
      //
      // Not a plain caches.match("/offline.html") — workbox's precache
      // stores non-hashed entries under a cache key with a
      // ?__WB_REVISION__=... query param appended for cache-busting, so a
      // literal-URL lookup misses; matchPrecache resolves that correctly.
      const offlineShell = await matchPrecache("offline.html");
      return offlineShell ?? Response.error();
    }
  },
);

// Every POST and every `.data` GET request falls through untouched (no
// registerRoute match), passing straight to the network exactly like the
// old (removed) public/sw.js did for POSTs — this SW never participates in
// React Router's wire protocol.

// No skipWaiting on install: a redeployed worker waits behind the current
// one rather than taking over pages still running the previous build's JS.
// The page posts SKIP_WAITING once the user accepts its reload prompt, or
// when version-guard.client.ts needs the new build to retry a failed action
// (see app/lib/service-worker.client.ts). A first-ever install has nothing
// to wait behind, so it activates immediately.
self.addEventListener("message", (event) => {
  if (event.data?.type === SKIP_WAITING) void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Best-effort backstop for sending changes made offline if the app is closed
// before it reconnects. Not supported on Safari/iOS (no SyncManager there);
// the page's own sync (useIsOnline) remains the universal, primary trigger.
//
// List edits are left to a page on screen: it holds them back while it opens a
// list, and a sync is also registered, and fires at once, for those.
async function sendQueuedChanges() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const isOnScreen = windows.some(({ visibilityState }) => visibilityState === "visible");

  const [, lists] = await Promise.all([sendHomeQueue(), isOnScreen ? null : sendListEdits()]);
  // A rejection is what makes the browser try again later.
  if (lists?.outcome === "unreachable") throw new Error("Couldn't send list edits");
}

self.addEventListener("sync", (event) => {
  const syncEvent = event as SyncEvent;
  if (syncEvent.tag !== "drain-mutation-queue") return;

  syncEvent.waitUntil(sendQueuedChanges());
});
