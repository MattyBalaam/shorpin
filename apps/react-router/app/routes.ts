import type { RouteConfig } from "@react-router/dev/routes";
import { layout, route } from "@react-router/dev/routes";

export default [
  route("health", "routes/health.ts"),
  route("perf", "routes/perf.ts"),
  route("version", "routes/version.ts"),
  layout("routes/auth/layout.tsx", [
    route(
      "login",
      // In mock/preview mode, swap in the dev login that shows quick-login shortcuts
      import.meta.env.MODE === "mock" || import.meta.env.MODE === "preview"
        ? "routes/auth/login.dev.tsx"
        : "routes/auth/login.tsx",
    ),
    route("logout", "routes/auth/logout.tsx"),
    route("forgot-password", "routes/auth/forgot-password.tsx"),
    route("auth/confirm", "routes/auth/confirm.tsx"),
    route("set-password", "routes/auth/set-password.tsx"),
    route("request-access", "routes/auth/request-access.tsx"),
  ]),
  layout("routes/app/layout.tsx", [
    route("/", "routes/home/home.tsx", [
      route("sign-ups", "routes/sign-ups.tsx"),
      route("config/:list", "routes/list/config.tsx"),
      route("style", "routes/home/style.tsx"),
    ]),
    route("lists/:list", "routes/list/list.tsx", [
      route("style", "routes/list/style.tsx"),
      route("bin", "routes/list/bin.tsx"),
    ]),
    route("preload-lists", "routes/list/preload.ts"),
    route("lists/:list/edits", "routes/list/edits.ts"),
    route("lists/:list/confirm-delete", "routes/delete.tsx"),
    // Manual testing aid, only in the mock and preview builds.
    ...(import.meta.env.MODE === "mock" || import.meta.env.MODE === "preview"
      ? [route("dev/notifications", "routes/dev/notifications.tsx")]
      : []),
  ]),
  route("/sentry-example-page", "routes/sentry-example-page.tsx"),
  route("/api/sentry-example-api", "routes/api.sentry-example-api.ts"),
] satisfies RouteConfig;
