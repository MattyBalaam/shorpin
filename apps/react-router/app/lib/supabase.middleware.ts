import { styleText } from "node:util";
import { parseCookieHeader } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { MiddlewareFunction } from "react-router";
import { createContext, href, redirect } from "react-router";
import type { Database, Tables } from "@shorpin/database";
import { supabaseConfig } from "./supabase-backend";
import {
  authUnavailable,
  createSupabaseClient,
  isTransientAuthError,
  logAuthRedirect,
  requestBackend,
} from "./supabase.server";

export type SupaBaseContext = SupabaseClient<Database>;

export type ListItem = Tables<"lists">;

export const supabaseContext = createContext<SupaBaseContext>();

let schemaCheckPromise: Promise<void> | null = null;

async function runListViewsSchemaCheck(supabase: SupaBaseContext) {
  const { error } = await supabase
    .from("list_views")
    .select("list_id", { head: true, count: "exact" })
    .limit(1);

  if (!error) {
    return;
  }

  if (error.code === "PGRST205") {
    console.error(
      "[Startup check] list_views table is missing. Apply migrations (including supabase/migrations/20260312000000_list_views.sql) in this environment.",
    );
    return;
  }

  console.warn("[Startup check] Unable to verify list_views migration state:", error);
}

// Per request: preview builds can switch project (supabase-backend.ts).
function supabaseStorageKey(backend: string | undefined) {
  return `sb-${new URL(supabaseConfig(backend).url).hostname.split(".")[0]}-auth-token`;
}

function tokenSecondsLeft(cookieHeader: string, storageKey: string): number | null {
  const cookies = parseCookieHeader(cookieHeader);
  const authCookie = cookies.find(
    (c) => (c.name === storageKey || c.name === `${storageKey}.0`) && c.value,
  );
  if (!authCookie?.value) return null;
  try {
    let value = authCookie.value;
    if (value.startsWith("base64-")) {
      value = Buffer.from(value.slice(7), "base64url").toString();
    }
    const tokenMatch = value.match(/"access_token":"([^"]+)"/);
    if (!tokenMatch) return null;
    const parts = tokenMatch[1].split(".");
    if (parts.length !== 3) return null; // not a real JWT (e.g. mock token)
    const { exp } = JSON.parse(Buffer.from(parts[1], "base64url").toString()) as { exp: number };
    return exp - Math.floor(Date.now() / 1_000);
  } catch {
    return null;
  }
}

const publicRoutes = [
  "/perf",
  href("/login"),
  href("/forgot-password"),
  href("/auth/confirm"),
  href("/set-password"),
  href("/request-access"),
  href("/version"),
];

export const supabaseMiddleware: MiddlewareFunction<Response> = async (
  { request, context },
  next,
) => {
  const start = performance.now();

  const logger = (message: string, showMeta = false) => {
    console.log(
      `${styleText("yellow", "[Supabase]")} ${message}`,
      showMeta
        ? `\n${styleText("cyan", `[${Math.round(performance.now() - start)}ms]`)} ${styleText("magentaBright", new Date().toISOString())} | ${styleText("green", request.url)}`
        : "",
    );
  };

  const { supabase, cookieHeaders } = createSupabaseClient(request);

  logger(`Initialized Supabase client`, true);

  context.set(supabaseContext, supabase);

  const url = new URL(request.url);
  const pathname = url.pathname.endsWith(".data") ? url.pathname.slice(0, -5) : url.pathname;

  if (!publicRoutes.includes(pathname)) {
    if (!schemaCheckPromise) {
      schemaCheckPromise = runListViewsSchemaCheck(supabase).catch((error) => {
        console.warn("[Startup check] list_views schema check failed:", error);
      });
    }

    const cookie = request.headers.get("Cookie");
    const hasAuthCookie = cookie?.includes("sb-") ?? false;

    if (!cookie || !hasAuthCookie) {
      logger(`no auth cookie, redirect to login`, true);
      // Also hit by first visits and bots, but a returning user landing
      // here means their cookie disappeared.
      logAuthRedirect("no auth cookie", null, "info");

      throw redirect(href("/login"), { headers: cookieHeaders });
    }

    const secs = tokenSecondsLeft(cookie, supabaseStorageKey(requestBackend(request)));

    logger(
      `token ${secs === null ? "unreadable" : secs > 0 ? `expires in ${Math.floor(secs / 60)}m ${secs % 60}s` : `expired ${-secs}s ago`}`,
    );

    if (secs === null || secs <= 60) {
      logger(`session expiring - trying to refresh`, true);

      const {
        data: { session },
        error,
      } = await supabase.auth.getSession();

      if (!session) {
        // Typically the first request after >1h offline, when the access
        // token has expired and must be refreshed — a network blip here
        // must not look like a logout. supabase-js keeps the session
        // cookies intact on retryable failures, so the next request retries.
        if (isTransientAuthError(error)) {
          logger(`refresh failed transiently (${error?.status}), serving 503`, true);
          throw authUnavailable(error, cookieHeaders);
        }

        logger(`failed getting session (${error?.code ?? "no session"}), redirect to login`, true);
        logAuthRedirect("session refresh failed", error);

        throw redirect(href("/login"), { headers: cookieHeaders });
      }

      logger(`session refreshed`, true);
    }
  }

  const response = await next();

  // Apply token refresh (and login/logout) cookie changes to the response
  for (const [key, value] of cookieHeaders.entries()) {
    response.headers.append(key, value);
  }

  logger(`complete`, true);

  return response;
};
