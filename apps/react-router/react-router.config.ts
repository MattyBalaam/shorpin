import { sentryOnBuildEnd } from "@sentry/react-router/vite";
import type { Config } from "@react-router/dev/config";

export default {
  ssr: true,
  // Every route's manifest entry ships with the first load (about 2KB
  // gzipped). By default they're fetched from `/__manifest` as links appear,
  // which fails offline: home opened from the service worker's cache couldn't
  // then open a list, even one saved on the device (README "Offline").
  routeDiscovery: { mode: "initial" },
  // React Router 8.3.1+ rejects action (POST) requests whose `Origin` header
  // doesn't match the origin of `request.url`. Behind the Coolify/Traefik TLS
  // proxy the app server builds `request.url` as `http://…` (react-router-serve
  // doesn't honour `X-Forwarded-Proto`), so the browser's `https://…` Origin
  // never matches and every list mutation 400s. Allow-list the public host(s)
  // here; the custom server that trusts the proxy (see README "Deployment")
  // makes this redundant but harmless. Supports micromatch globs (`*`, `**`).
  // The wildcard covers the staging site (README "Staging") and Coolify PR
  // previews (`<pr>.shorpin.matthewbalaam.co.uk`). `*` matches one label only.
  allowedActionOrigins: ["shorpin.matthewbalaam.co.uk", "*.shorpin.matthewbalaam.co.uk"],
  buildEnd: async ({ viteConfig, reactRouterConfig, buildManifest }) => {
    await sentryOnBuildEnd({
      viteConfig: viteConfig,
      reactRouterConfig: reactRouterConfig,
      buildManifest: buildManifest,
    });
  },
} satisfies Config;
