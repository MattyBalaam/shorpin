import { reactRouter } from "@react-router/dev/vite";
import { type SentryReactRouterBuildOptions, sentryReactRouter } from "@sentry/react-router/vite";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import { visualizer } from "rollup-plugin-visualizer";
import { readFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { msw } from "msw/vite";
import { defineConfig, type Plugin } from "vite";
import babel from "@rolldown/plugin-babel";
import devtoolsJson from "vite-plugin-devtools-json";
import { VitePWA } from "vite-plugin-pwa";

// Preview builds bundle msw into the server, so the image needs only
// production dependencies (README "Preview behaviour"). msw's interceptors
// read a WebAssembly HTTP parser from beside their own module, at
// `new URL("./llhttp/llhttp.wasm", import.meta.url)`, which the bundler can't
// follow. Emit it next to whichever server chunk ended up with that code.
function mswLlhttpWasm(): Plugin {
  const wasmPath = "./llhttp/llhttp.wasm";

  return {
    name: "shorpin:msw-llhttp-wasm",
    applyToEnvironment: (environment) => environment.name === "ssr",
    async generateBundle(_options, bundle) {
      const chunk = Object.values(bundle).find(
        (file) => file.type === "chunk" && file.code.includes(`"${wasmPath}"`),
      );
      if (!chunk) return;

      const mswEntry = await this.resolve("msw");
      const interceptors = mswEntry && (await this.resolve("@mswjs/interceptors", mswEntry.id));
      if (!interceptors) {
        this.error(`Can't resolve @mswjs/interceptors to copy ${wasmPath}`);
      }

      this.emitFile({
        type: "asset",
        fileName: posix.join(posix.dirname(chunk.fileName), wasmPath),
        source: await readFile(join(dirname(interceptors.id), wasmPath)),
      });
    },
  };
}

function chunkName(id: string): string | null {
  if (id.includes("@supabase/")) return "vendor-supabase";
  // React and React Router in one chunk of their own. Its hash only changes
  // when they're upgraded, so an app-only deploy leaves it cached (HTTP and
  // the service worker's precache) and returning users re-download just the
  // app's chunks.
  if (/[\\/]node_modules[\\/](?:react|react-dom|react-router|scheduler)[\\/]/.test(id)) {
    return "framework";
  }
  return null;
}

const sentryConfig: SentryReactRouterBuildOptions = {
  org: process.env.SENTRY_ORG,
  project: "shorpin",
  authToken: process.env.SENTRY_AUTH_TOKEN,
  sourcemaps: {
    assets: "./build/**",
    // Without an auth token there's nothing to authenticate the upload with —
    // skip it locally instead of failing noisily. CI/deploy sets
    // SENTRY_AUTH_TOKEN, so this stays enabled where it matters.
    disable: !process.env.SENTRY_AUTH_TOKEN,
  },
};

export default defineConfig((config) => {
  const mode = config.mode;

  return {
    resolve: {
      tsconfigPaths: true,
    },
    server: {
      host: true,
    },
    build: {
      // Latest major browsers only (see CLAUDE.md). Vite's default
      // "widely available" baseline predates light-dark(), so LightningCSS
      // rewrites it into --lightningcss-light/dark fallbacks that are only
      // defined where it also rewrites a `color-scheme` declaration — in light
      // mode every light-dark() colour then computes as invalid. These
      // versions support light-dark() (Chrome 123, Safari 17.5) and @scope
      // (Firefox 146), so both pass through untouched.
      cssTarget: ["chrome123", "edge123", "firefox146", "safari17.5", "ios17.5"],
    },
    environments: {
      client: {
        build: {
          rolldownOptions: {
            output: {
              // Rolldown ignores manualChunks once codeSplitting is set, so
              // the same function is a group here.
              codeSplitting: {
                groups: [{ name: chunkName }],
                // Copy shared chunks under 4 KiB (pre-minification) into the
                // chunks that use them: a page loads about half as many JS
                // files (38 → 21 on home) for ~5 KiB more gzip, most of it
                // from the output.strictExecutionOrder this turns on. Larger
                // sizes removed few more files and duplicated much more code.
                inlineChunks: { maxSize: 4 * 1024 },
              },
            },
          },
        },
      },
    },
    ...(mode === "preview" && {
      ssr: { noExternal: ["@msw/data", "msw"] },
    }),
    define: {
      "import.meta.env.VITE_GIT_HASH": JSON.stringify(process.env.VITE_GIT_HASH ?? "unknown"),
      "import.meta.env.VITE_GIT_DATE": JSON.stringify(process.env.VITE_GIT_DATE ?? "unknown"),
      "import.meta.env.VITE_PR_NUMBER": JSON.stringify(process.env.VITE_PR_NUMBER ?? ""),
      "import.meta.env.VITE_BRANCH": JSON.stringify(process.env.VITE_BRANCH ?? ""),
    },
    plugins: [
      devtoolsJson(),
      vanillaExtractPlugin(),
      babel({ plugins: ["babel-plugin-react-compiler"] }),
      reactRouter(),
      // Provides `virtual:msw` (used by entry.server.tsx in preview builds).
      // The worker script is only emitted for client bundles that import it,
      // which none do, so nothing ships to the browser.
      msw(),
      mode === "preview" && mswLlhttpWasm(),
      sentryReactRouter(sentryConfig, config),
      VitePWA({
        strategies: "injectManifest",
        srcDir: "app",
        filename: "sw.ts",
        outDir: "build/client",
        injectManifest: {
          // Hashed JS/CSS/font assets, plus the one static HTML file
          // (offline.html — the SW's navigation fallback). Never precache
          // real route HTML more broadly than that: it's per-user/SSR and
          // would go stale or leak data across accounts (see
          // app/sw.ts's navigation handler and README.md). Home/list page
          // HTML is cached separately, at runtime rather than build time
          // (Workbox NetworkFirst in app/sw.ts, cleared on logout) — that
          // doesn't belong in globPatterns since it's populated by the SW's
          // fetch handler, not precached from this build's output.
          globPatterns: ["**/*.{js,css,woff2}", "offline.html"],
          // Sentry's setup-verification page/API — reachable, but never part
          // of the app a user needs offline, so not worth every install's
          // download.
          globIgnores: ["**/node_modules/**", "**/*sentry-example-*"],
        },
        manifest: false, // public/manifest.webmanifest is already hand-maintained
        injectRegister: false, // registered manually in root.tsx (needs PROD-only gating)
        devOptions: { enabled: false }, // don't run under `pnpm dev`/mock — SW only matters for real builds
      }),
      ...(mode === "analyse"
        ? [
            visualizer({
              open: true,
              filename: "dist/stats.html",
              gzipSize: true,
              brotliSize: true,
            }),
          ]
        : []),
    ],
  };
});
