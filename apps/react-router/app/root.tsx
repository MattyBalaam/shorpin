import { Suspense, useEffect, useRef } from "react";
import {
  data,
  href,
  isRouteErrorResponse,
  LayoutRouteProps,
  matchPath,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  type ShouldRevalidateFunctionArgs,
  useLocation,
  useNavigation,
  useRouteError,
  useRouteLoaderData,
} from "react-router";
import { getToast, toastMiddleware } from "remix-toast/middleware";
import { activateWaitingWorker, watchForUpdates } from "~/lib/service-worker.client";
import { rememberBuild } from "~/lib/build";
import { toast } from "~/lib/toast";
import { reportError } from "~/lib/monitoring.client";
import { isNetworkOrServerError } from "~/lib/network-error";
import { mocksBanner } from "~/lib/supabase-backend";
import { supabaseContext, supabaseMiddleware } from "~/lib/supabase.middleware";
import {
  APP_STYLE_ATTRIBUTE,
  DEFAULT_APP_STYLE,
  parseAppStyle,
  readAppStyleCookie,
  serializeAppStyleCookie,
} from "~/lib/app-style";
import { readAccountAppStyle } from "~/lib/app-style.server";
import { COLOR_SCHEME_ATTRIBUTE, parseColorScheme } from "~/lib/color-scheme";
import type { Route } from "./+types/root";
import "~/styles/reset.css";

import "~/styles/typography.css";
import "~/styles/app-styles.css";

import { useEffectiveAppStyle } from "./components/app-style/use-app-style";
import { useColorScheme } from "./components/color-scheme/color-scheme";
import { ErrorState } from "./components/error-state/error-state";
import { Link } from "./components/link/link";
import { Spinner } from "./components/spinner/spinner";
import * as styles from "./root.css";
import { themeClass } from "./styles/theme.css";

// Web vitals and navigation timing, beaconed to /perf. Loaded after
// hydration rather than with the root route: nothing is reported until the
// page is running anyway, and its observers are buffered, so entries from
// before it loads aren't lost.
let performanceModule: Promise<typeof import("~/lib/performance.client")> | undefined;
function loadPerformance() {
  performanceModule ??= import("~/lib/performance.client");
  return performanceModule;
}

export const middleware = [toastMiddleware(), supabaseMiddleware];

// export const links: LinksFunction = () => [
//   { rel: "preconnect", href: "https://fonts.googleapis.com" },
//   {
//     rel: "preconnect",
//     href: "https://fonts.gstatic.com",
//     crossOrigin: "anonymous",
//   },
//   {
//     rel: "stylesheet",
//     href: "https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&display=swap",
//   },
// ];

export const loader = async ({ context, request }: Route.LoaderArgs) => {
  const toast = getToast(context);
  const cookieHeader = request.headers.get("Cookie");
  const colorScheme = parseColorScheme(cookieHeader);
  // Preview builds on the in-process mock show a banner (see Layout).
  const banner = mocksBanner(cookieHeader);

  // The cookie caches the account's style (see app/lib/app-style.ts). Home
  // always consults the profile too, so a change made on another device
  // reaches this one's cookie; elsewhere the profile is only read when the
  // cookie is missing — signed out, or the first request after signing in.
  const cached = readAppStyleCookie(cookieHeader);
  // Single-fetch data requests arrive as `/_.data` for home, `<path>.data`
  // otherwise.
  const pathname = new URL(request.url).pathname.replace(/_?\.data$/, "");
  if (cached && pathname !== href("/"))
    return { toast, colorScheme, mocksBanner: banner, appStyle: cached };

  const accountStyle = await readAccountAppStyle(context.get(supabaseContext));
  if (!accountStyle)
    return { toast, colorScheme, mocksBanner: banner, appStyle: cached ?? DEFAULT_APP_STYLE };
  if (accountStyle === cached) return { toast, colorScheme, mocksBanner: banner, appStyle: cached };

  return data(
    { toast, colorScheme, mocksBanner: banner, appStyle: accountStyle },
    { headers: { "Set-Cookie": serializeAppStyleCookie(accountStyle) } },
  );
};

// The root loader revalidates on client navigations too, so when the network
// is down but navigator.onLine hasn't caught up yet (shouldRevalidate below
// can't skip it), its failed fetch would take the whole app — including
// home/list's perfectly good offline caches — down to the root error
// boundary. Its only payload is a flash toast, so dropping it is harmless.
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  try {
    return await serverLoader();
  } catch (error) {
    if (isNetworkOrServerError(error)) {
      return {
        toast: undefined,
        colorScheme: parseColorScheme(document.cookie),
        mocksBanner: mocksBanner(document.cookie),
        appStyle: parseAppStyle(document.cookie),
      };
    }
    throw error;
  }
}

// Skip revalidation while offline — the .data fetch would fail and throw the
// whole app into the error boundary (e.g. after an offline clientAction on
// the list route). Route-level shouldRevalidate guards only cover their own route;
// the root loader revalidates after every action without this.
//
// Nor when following a link to a list, or back home from one: those open at
// once from their saved copies (see routes/list/opening.client.ts and
// routes/home/client-cache.ts), which waiting for this would undo. They
// reload as soon as they're open, this loader included.
export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return false;
  }
  if (
    !formMethod &&
    currentUrl.pathname !== nextUrl.pathname &&
    (matchPath("/lists/:list", nextUrl.pathname) ||
      (nextUrl.pathname === href("/") && matchPath("/lists/:list", currentUrl.pathname)))
  ) {
    return false;
  }
  return defaultShouldRevalidate;
}

export const meta: Route.MetaFunction = () => {
  return [{ title: "Shorpin" }];
};

export function Layout({ children }: LayoutRouteProps) {
  const appStyle = useEffectiveAppStyle();
  const colorScheme = useColorScheme();
  // Absent when the root loader failed (the error boundary renders here too).
  const banner = useRouteLoaderData<typeof loader>("root")?.mocksBanner;

  return (
    <html
      lang="en"
      className={themeClass}
      {...{ [APP_STYLE_ATTRIBUTE]: appStyle, [COLOR_SCHEME_ATTRIBUTE]: colorScheme }}
    >
      <head>
        <meta charSet="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"
        />
        <meta name="theme-color" content="#0fc1e5" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content="Shorpin" />
        <link rel="manifest" href="/manifest.webmanifest" />
        <link rel="apple-touch-icon" href="/icons/apple-touch-icon-180x180.png" />
        <Meta />
        <Links />
      </head>
      <body>
        <div aria-hidden className={styles.statusBarBackdrop} />
        {banner && <p className={styles.mocksBanner}>{banner}</p>}
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  const { pathname } = useLocation();
  const navigation = useNavigation();
  const pendingNavigation = useRef<{
    start: number;
    fromPathname: string;
    toPathname: string;
  } | null>(null);

  useEffect(function bootstrapPerformanceTracking() {
    void loadPerformance().then(({ initWebVitalsTracking }) => initWebVitalsTracking());
  }, []);

  useEffect(
    function trackRouteNavigation() {
      const toPathname = navigation.location?.pathname;

      if (navigation.state !== "idle" && toPathname) {
        if (!pendingNavigation.current || pendingNavigation.current.toPathname !== toPathname) {
          pendingNavigation.current = {
            start: performance.now(),
            fromPathname: pathname,
            toPathname,
          };
        }
        return;
      }

      const pending = pendingNavigation.current;
      if (!pending) {
        return;
      }

      pendingNavigation.current = null;

      if (pathname === pending.toPathname) {
        const durationMs = performance.now() - pending.start;
        void loadPerformance().then(({ reportRouteNavigationMetric }) =>
          reportRouteNavigationMetric({
            pathname,
            durationMs,
            fromPathname: pending.fromPathname,
          }),
        );
      }
    },
    [navigation.state, navigation.location?.pathname, pathname],
  );

  useEffect(
    function signalHydration() {
      document.documentElement.dataset.hydratedPath = pathname;
    },
    [pathname],
  );

  useEffect(function rememberRunningBuild() {
    rememberBuild();
  }, []);

  useEffect(function trackKeyboardViewport() {
    // TEMPORARY: iOS Safari doesn't support `interactive-widget=resizes-content`
    // yet, so the keyboard doesn't resize the layout — Safari pans the page
    // instead, exposing blank space below it. Size the layout to the visual
    // viewport and undo the pan so the actions bar sits above the keyboard.
    // Delete this once Safari ships `interactive-widget` (see README
    // "On-screen keyboard sizing").
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;

    function sync() {
      if (!viewport) return;
      root.style.setProperty("--visual-viewport-height", `${viewport.height}px`);
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    }

    const controller = new AbortController();
    viewport.addEventListener("resize", sync, { signal: controller.signal });
    viewport.addEventListener("scroll", sync, { signal: controller.signal });
    sync();

    return () => {
      controller.abort();
      root.style.removeProperty("--visual-viewport-height");
    };
  }, []);

  useEffect(function manageServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    const controller = new AbortController();

    // Clean up any pre-existing registration that isn't our current SW
    // (e.g. the splash-screen SW removed in 4d22c02, still registered in
    // some returning users' browsers) — but leave our own alone, unlike the
    // old unconditional unregister-everything effect this replaces, which
    // would have killed this SW on every load too.
    navigator.serviceWorker.getRegistrations().then((registrations) => {
      for (const registration of registrations) {
        const scriptUrl =
          registration.active?.scriptURL ??
          registration.installing?.scriptURL ??
          registration.waiting?.scriptURL;
        if (scriptUrl && !scriptUrl.endsWith("/sw.js")) {
          registration.unregister();
        }
      }
    });

    // Only registered for real builds — vite-plugin-pwa's devOptions.enabled
    // is false, so there's no compiled sw.js to register under `pnpm dev`.
    if (import.meta.env.PROD) {
      navigator.serviceWorker
        .register("/sw.js")
        .then((registration) => {
          // installing/waiting is only set while a *new* worker is taking
          // over (first-ever install, or an update after a redeploy) — on
          // an ordinary page load where the SW is already active and
          // controlling, both are null and this is a no-op. Surfacing this
          // is mostly for confirming, without digging into DevTools,
          // exactly when a rebuilt SW has actually taken over — the
          // precache/runtime cache it's responsible for isn't usable until
          // this fires.
          const worker = registration.installing ?? registration.waiting;
          worker?.addEventListener("statechange", () => {
            if (worker.state === "activated") {
              toast.success("Offline support ready");
            }
          });

          watchForUpdates(
            registration,
            () =>
              toast.info("A new version is available", {
                id: "app-update",
                action: {
                  label: "Reload",
                  onClick: () => {
                    void activateWaitingWorker(registration).then(() => window.location.reload());
                  },
                },
              }),
            controller.signal,
          );
        })
        .catch((error) => {
          console.error("Service worker registration failed", error);
        });
    }

    return () => controller.abort();
  }, []);

  useEffect(function handleRouteModuleErrors() {
    // Recover from stale/deployed chunk mismatches by clearing Cache Storage
    // and reloading when route module scripts fail to load.
    const handleError = (event: ErrorEvent) => {
      // A module failing to load while genuinely offline isn't a stale
      // deployed chunk — it's just the network being down. Clearing caches
      // here would destroy the offline.html precache and the shorpin-pages
      // runtime cache (see app/sw.ts) right when they're needed most, and
      // the reload this triggers can itself fail to load a chunk offline,
      // re-firing this same handler in a loop.
      if (!navigator.onLine) return;

      if (
        event.message.includes("Error loading route module") ||
        event.message.includes("Importing a module script failed")
      ) {
        console.error("Route module load error, clearing caches and reloading...");
        if ("caches" in window) {
          window.caches.keys().then((names) => {
            names.forEach((name) => window.caches.delete(name));
          });
        }
        window.location.reload();
      }
    };

    window.addEventListener("error", handleError);
    return () => window.removeEventListener("error", handleError);
  }, []);

  return (
    <Suspense
      fallback={
        <main className={styles.loading}>
          <Spinner />
        </main>
      }
    >
      <main className={styles.main}>
        <Outlet />
      </main>
    </Suspense>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();

  // Server-rendered errors are already captured by `handleError` in
  // entry.server.tsx; this reports the ones thrown client-side.
  useEffect(
    function reportUnexpectedError() {
      if (error instanceof Error && !isNetworkOrServerError(error)) {
        reportError(error);
      }
    },
    [error],
  );

  // A dead server or no connection reaches every route the same way — a
  // fetch() that never got a response, or a 5xx bubbled up as a route error
  // response. Routes without their own boundary (auth, /sign-ups, etc.) fall
  // through to this one, so it needs the same network-awareness home.tsx and
  // list.tsx already have, rather than dumping a raw fetch-failure message.
  if (isNetworkOrServerError(error)) {
    return (
      <main className={styles.main}>
        <ErrorState error={error} />
      </main>
    );
  }

  if (isRouteErrorResponse(error)) {
    const message = typeof error.data === "string" ? error.data : error.data?.message;

    return (
      <main className={styles.main}>
        <h1>{error.status}</h1>
        <p>{message}</p>
        <Link to={href("/")}>Back to home</Link>
      </main>
    );
  }

  return (
    <main className={styles.main}>
      <h1>Something went wrong</h1>
      <p>{error instanceof Error ? error.message : "Unknown error"}</p>
    </main>
  );
}
