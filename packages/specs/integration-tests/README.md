# Integration Tests

Integration tests run against an app pointed at a local mock server (MSW) instead of a real Supabase instance. Both servers start on free ports so concurrent runs never collide.

One suite covers every app in the monorepo (README "Monorepo"). `APP=<name>` picks the app, React Router by default:

```
APP=react-router pnpm test:integration
```

## Writing specs for every app

- **Assert what a user sees.** Roles, labels, text and URLs are the contract every app shares.
- **Ask the adapter for the wire.** To wait for, block or fake a request, use `app.requests` from `helpers.ts` with `isPost`/`isGet`, e.g. `page.waitForResponse(isPost(app.requests.list("shopping")))`. Each app implements them in [`../apps/<app>.ts`](../apps/types.ts). Add a request to `AppAdapter` when a spec needs a new one, named for what it does, not how one framework sends it.
- **Known gaps.** A spec an app doesn't pass yet goes in that adapter's `parityGaps` with a reason. The `parityGap` fixture in `fixtures.ts` marks it `test.fixme`, so it shows as skipped with the reason in every report. Remove the entry once the app catches up.
- **Visual baselines are per app**, in `<spec>-snapshots/<app>/`.

## Running tests

```
pnpm test:integration                 # headless (finds free ports automatically)
pnpm test:integration --ui            # interactive Playwright UI
pnpm test:integration --headed        # headed browser
pnpm test:integration integration-tests/home.spec.ts  # single file
```

`pnpm test:integration` runs [`scripts/test-integration.mjs`](../scripts/test-integration.mjs) which probes for free ports starting at `9001` (mock) and `5174` (app) before handing off to Playwright. This means you can run tests while `pnpm dev` is already using those ports.

## Architecture

### Mock server ([`packages/mocks/server.ts`](../../mocks/server.ts))

A single Node HTTP server that proxies requests through MSW handlers. The port is read from `MOCK_SERVER_PORT` (default `9001`) so it shifts automatically when the port-finding script picks a different one.

It exposes two endpoints used by tests:

- `GET /` — health check; Playwright polls this before running tests
- `POST /test/reset` — wipe and re-seed data for a given test context (see below)

The server handles SIGTERM and SIGINT gracefully, closing the HTTP listener before exiting. This ensures Playwright's webServer teardown (and Ctrl+C in local dev) does not leave orphaned processes.

### Parallel isolation

Tests run with `fullyParallel: true`. Each test gets its own isolated slice of the shared in-memory DB through three mechanisms:

1. **UUID-namespaced users** — `createTestContext(testInfo)` generates unique emails per test. The uuid is derived from the test id (so it's stable between runs, which keeps emails on screen the same for visual snapshots):

   | Field           | Example                    |
   | --------------- | -------------------------- |
   | `ownerEmail`    | `owner-3f2a1b…@test.com`   |
   | `collabEmail`   | `collab-3f2a1b…@test.com`  |
   | `waitlistEmail` | `pending-3f2a1b…@test.com` |

2. **Per-test DB reset** — the `ctx` fixture calls `POST /test/reset` before each test, which deletes and re-seeds only that worker's users and their data.

3. **Scoped user and waitlist queries** — the mock's profiles and waitlist endpoints only return rows whose email has the requester's uuid ([`mocks/scope.ts`](../../mocks/scope.ts)), so the config and sign-ups modals and the pending count only show this test's data.

4. **User-scoped slug conflicts** — the slug prefix query (used when creating a list to avoid duplicate slugs) is scoped to the requesting user's `user_id`, so one worker creating a "Groceries" list cannot inflate the slug counter of another worker's "Groceries" list.

### Seed data

Each worker's seed contains:

- **Owner** — 2 lists: `Shopping` (30 items, starting Milk, Bread, Eggs, Butter, Cheese, Bananas, Apples, Yogurt, Orange juice, Coffee — long enough to scroll) and `Owner Empty`
- **Collab** — 2 lists: `Collab Shopping` (Coffee, Tea, Sugar) and `Collab Empty`
- Some seeded items carry a tag (e.g. `Cheese [dairy]`, `Bananas [fruit]`). Milk, Bread and Eggs are untagged. Row labels like `Edit Cheese` use the text alone.
- Collab is a member of owner's Shopping list
- One pending waitlist entry (first name "Pending", last name "User")

### Hydration gate

`login()` in `integration-tests/helpers.ts` waits for the app to hydrate at `/` before returning. The app writes `data-hydrated-path="/"` to `<html>` inside a `useEffect` (client-only) after every route render. The helper asserts that attribute is present within 300ms:

```ts
await expect(page.locator('html[data-hydrated-path="/"]')).toBeAttached({ timeout: 300 });
```

If this fails it means React has not taken over the page within 300ms of navigation — likely a slow-hydration regression — and the test fails with a clear Playwright assertion message rather than a confusing URL mismatch later.

### Debug logging

The `ctx` fixture forwards all browser console messages and uncaught page errors to the test runner's stdout, prefixed with `[browser][type]`. On CI these appear in the Actions log alongside the Playwright webServer output (which is piped via `stdout: "pipe"`).

### Touch project (`touch.spec.ts`)

`playwright.config.ts` defines two projects: `desktop` (every spec except `touch.spec.ts`) and `touch` (only `touch.spec.ts`, on an emulated Pixel 7). Run just one with `pnpm test:integration --project=touch`.

Playwright's `page.touchscreen` can only tap, so `touch.spec.ts` drives swipes and drags through Chromium's CDP `Input.dispatchTouchEvent`. That's genuine touch input: the browser converts it to pointer events (`pointerType: "touch"`), honours `touch-action`, and fires `pointercancel` if it decides to scroll — so these tests fail if a drag handle loses `touch-action: none`, which mouse-driven tests can't detect. It's still Chromium, not iOS Safari: iOS-specific gesture handling needs a real device.

### Visual snapshots

Route specs end with a `@visual` test that calls `expectPageSnapshot(page, name)`. It waits for hydration and web fonts, then screenshots the full page with `toHaveScreenshot`. Baselines live next to the spec in `<spec>.spec.ts-snapshots/`.

| Project          | Device                          | Browser  |
| ---------------- | ------------------------------- | -------- |
| `iphone-pro-max` | iPhone 17 Pro Max (440×763 @3x) | WebKit   |
| `laptop`         | 1440×900 @1x                    | Chromium |

These projects run only `@visual` tests, and `desktop`/`touch` skip them. `pnpm test:integration` runs everything, `pnpm test:visual` runs just the snapshots, and `pnpm test:visual:update` rewrites the baselines after an intended UI change. Look over the changed PNGs before committing them. A failed comparison writes `-actual` and `-diff` images to `test-results/`, which `pnpm exec playwright show-report` shows side by side. The iPhone project needs WebKit: `pnpm exec playwright install webkit`.

- **Local only.** Baselines are macOS renders (`-darwin` suffix), so the visual projects are left out when `CI` is set. Running them in CI needs a pinned Docker image.
- **Service workers are blocked** in these projects, because the "Offline support ready" notification appears at a timing-dependent point.
- **Masks** paint over content that changes between runs. Currently that's only the sign-up dates.
- **`--repeat-each`** gives every repeat its own uuid, so screenshots showing emails won't match on repeats. Check stability with separate runs instead.
- Left out: `/logout` (action only), `/auth/confirm` (always redirects), `/sentry-example-page` (depends on reaching Sentry), and resource routes.

### Service worker (`offline.spec.ts`)

The current SW (`app/sw.ts`) precaches the app shell and falls back to `public/offline.html` for navigations made with no network — see README.md's "Offline / Local-first" section for the full design. It only registers in production-ish builds (`import.meta.env.PROD`); since the integration tests use `--mode mock` (which Vite treats as a production build), it's active during tests, but only for the default (non-`--dev`) build variant — SW-dependent tests don't run under `pnpm test:integration --dev`.

**Background Sync can't be reliably asserted directly** — headless Chromium (including this test environment) commonly disables it outright (`UnknownError: Background Sync is disabled`), independent of `"SyncManager" in window` reporting `true`. `offline-store.client.ts`'s `enqueueMutation` treats the registration call as strictly best-effort for exactly this reason (wrapped in its own try/catch); the test verifies that property — an offline edit still queues successfully — rather than the registration call's own success, which this environment can't guarantee either way.

**Workbox precache cache keys aren't literal URLs** — non-hashed precached entries (like `offline.html`) get a `?__WB_REVISION__=...` query param appended to their cache key for cache-busting. A plain `caches.match("/offline.html")` misses; `app/sw.ts` uses `workbox-precaching`'s `matchPrecache("offline.html")` instead, which resolves this correctly.

The per-route offline CRUD specs (list.spec.ts's and home.spec.ts's own offline tests) live in their respective files, not here — `offline.spec.ts` is reserved for assertions that need SW/browser-level state (Service Worker registration, Cache Storage) rather than app UI.

## Test files

| File               | What it covers                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------- |
| `auth.spec.ts`     | Sign-out flow                                                                                |
| `config.spec.ts`   | Admin config modal — open, view collaborators, add collaborator                              |
| `delete.spec.ts`   | Soft-delete a list via the config modal                                                      |
| `home.spec.ts`     | Home page — create list, list visibility per role, admin link counts, offline create/reorder |
| `list.spec.ts`     | List detail — display items, add/delete item, offline sync, concurrent-edit rebase           |
| `offline.spec.ts`  | Service worker — registration/precache, offline navigation fallback, Background Sync         |
| `sign-ups.spec.ts` | Waitlist — pending count badge, modal view, mark as handled                                  |
| `touch.spec.ts`    | Touch gestures (`touch` project) — swipe-to-delete, fling, spring-back, touch reorder        |

## Helpers (`helpers.ts`)

| Export                           | Purpose                                                             |
| -------------------------------- | ------------------------------------------------------------------- |
| `createTestContext(testInfo)`    | Generate unique `{ownerEmail, collabEmail, waitlistEmail}` per test |
| `login(page, email)`             | Navigate to `/login`, sign in, and wait for hydration at `/`        |
| `resetDb(page, ctx)`             | POST to `/test/reset` to wipe and re-seed this worker's data        |
| `expectPageSnapshot(page, name)` | Wait for hydration and fonts, then compare a full-page screenshot   |

## CI

On CI (GitHub Actions), the suite runs inside the official Playwright container (`mcr.microsoft.com/playwright`), split into four shards per app that run at the same time (`integration (<app>, 1/4)` and so on). The required `integration` check passes only when every shard does.

Playwright gives each shard the same number of tests, not the same amount of work, so shards finish at different times. Each one also spends about a minute on setup and building the app, which is why adding more shards saves little. To change the count, edit the `shard` list in [ci.yml](../../../.github/workflows/ci.yml).

To reproduce one shard locally, run `CI=1 pnpm test:integration --shard=3/4`. `CI=1` leaves out the visual projects, which would change the split.

When a shard fails, the `integration-report` job merges the failed shards' reports into one. Shards that passed aren't in it. The job then:

1. Uploads the HTML report as a `playwright-report-<app>` artifact (retained 7 days).
2. Deploys the report to GitHub Pages (`reports/<app>/` on the `gh-pages` branch) and prints a link to the job summary.

`integration-report` requires `permissions: contents: write` (to push to `gh-pages`). GitHub Pages must be configured to deploy from the `gh-pages` branch in repository Settings → Pages.
