A todo style app built with React Router SSR Framework mode. Oringally running on Netlify, but now using Coolify.

This is partly for me and my friends to use (product need), but also for me to grow my skills using Agentic AI to assist the build - for now mostly Claude Code.

- **Framework**: React Router v8 (SSR)
- **Language**: TypeScript
- **Styling**: Vanilla Extract CSS-in-JS
- **Build Tool**: Vite
- **Testing**: Playwright with accessibility testing
- **Package Manager**: pnpm

## Docs

- [CONTRIBUTING.md](CONTRIBUTING.md) — TypeScript, React, and testing conventions
- [integration-tests/README.md](packages/specs/integration-tests/README.md) — running integration tests, architecture, CI
- [e2e/README.md](packages/specs/e2e/README.md) — running e2e tests against real Supabase
- [docs/mocking.md](docs/mocking.md) — mock server and MSW strategy

## Monorepo

The repo holds several implementations of the same app, so they can be compared like for like. They share one test suite, one mock backend and one database. Plain pnpm workspaces, no task runner:

```
apps/react-router/     React Router SSR: production, documented in the rest of this README
packages/specs/        Playwright suites (integration-tests/, e2e/), run against any app
  apps/<app>.ts        each app's adapter: how to serve it, its wire format, its parity gaps
packages/mocks/        MSW mock of the Supabase API: dev loops, preview builds, specs
packages/database/     types generated from the shared schema, and tests of its SQL
supabase/              the shared schema's migrations
deploy/apps.json       each app's subdomain, image, Coolify webhook and preview settings
```

- **One suite, many apps.** `APP=<name> pnpm test:integration` runs the shared specs against one app (React Router by default). Specs describe what a user sees: roles, labels and URLs, which every app must share. When a test has to touch the wire (wait for a save, cut the network to one endpoint, fake a redirect), it asks the app's adapter by intent, e.g. `isPost(app.requests.list("shopping"))`, rather than matching React Router's `.data` URLs. A spec an app doesn't pass yet goes in that adapter's `parityGaps`, which marks it `test.fixme` with a reason, so the gap shows in every report instead of being deleted. Visual baselines are per app (`<spec>-snapshots/<app>/`), since each app renders its own pixels.
- **One database.** Every app reads and writes the same Supabase project, so `supabase/migrations` must stay compatible with all of them. The mock is shared for the same reason.
- **Shared versions.** Dependencies used by more than one package are pinned once in the `catalog:` of [pnpm-workspace.yaml](pnpm-workspace.yaml).
- **One Dockerfile.** The root [Dockerfile](Dockerfile) builds the app named by the `APP` build argument and copies just that package and its dependencies into the image with `pnpm deploy`. The production dependencies come from their own stage, which sees only the lockfile and the `package.json` files, so a source change reuses that layer: copying the packages is the slowest step on the Coolify host's disks. The built app is added on top with `pnpm pack`. The stage has no source, so an app that needs a workspace package at runtime must bundle it or have that package copied in there.
- **Pinned rollup plugins.** `pnpm deploy` resolves dependencies again rather than reading the lockfile, and fails on any package whose published `package.json` names a catalog it doesn't define. `@rollup/pluginutils` 5.6.0 and 5.6.1, `@rollup/plugin-terser` 1.1.0, `@rollup/plugin-node-resolve` 16.1.0 and `@rollup/plugin-replace` 6.1.0 were published with `"rollup": "catalog:rollup-next"` in their devDependencies, so `pnpm.overrides` in the root [package.json](package.json) holds them at 5.5.1, 1.0.2, 16.0.3 and 6.0.3. They come in through `vite-plugin-pwa`, a dev dependency, but `pnpm deploy --prod` fails on them too. Remove the pins once newer releases publish a resolved version. CI's `pnpm-deploy` job runs the same `pnpm deploy --prod` for every app, so a package like this fails the PR instead of only the Coolify preview.
- **Subdomains.** React Router stays on `shorpin.matthewbalaam.co.uk`. Other apps get a subdomain under it, for example `html.` and `solid.`, listed in [deploy/apps.json](deploy/apps.json). CI's integration and e2e jobs run once per app there, and `deploy` ships every app marked `deploy: true` (see [Deployment](#deployment)). Branch protection requires `integration` and `e2e-supabase`; those are gate jobs that pass only when every app's run passed, so adding an app needs no settings change.

Root scripts (`pnpm dev`, `pnpm build`, `pnpm test:integration`) default to React Router. For other apps, use `pnpm --filter @shorpin/<app> <script>`, or set `APP=<app>` for the specs.

## Environment Files

These live in each app's folder ([apps/react-router/](apps/react-router/) for the files below). Vite loads `.env.<mode>` for whatever `--mode` a script passes (falling back to plain `.env` for anything the mode file doesn't set). Each file below only matters for the commands that use its mode — you don't need all of them at once.

| File                                                    | Mode      | Used by                                         | Notes                                                                                                                              |
| ------------------------------------------------------- | --------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `.env.mock`                                             | `mock`    | `pnpm dev`, `pnpm test:integration`             | Points at the local mock server (`packages/mocks/server.ts`); checked in, no setup needed — this is the default day-to-day loop.   |
| `.env.preview`                                          | `preview` | `pnpm build:preview`                            | Placeholder Supabase values for preview/deploy-preview builds where the mock server isn't running.                                 |
| `.env.test.local` (copy from `.env.test.local.example`) | `test`    | `pnpm dev:e2e`, `pnpm test:e2e`                 | Your own **test** Supabase project's real credentials (gitignored). Full details in [e2e/README.md](packages/specs/e2e/README.md). |
| `.env` (copy from `.env.example`)                       | none set  | `pnpm dev:supabase`, `pnpm build`, `pnpm start` | Real Supabase project credentials for running against an actual backend instead of mocks, or for production.                       |

`.env.mock`/`.env.preview` are checked into the repo (no real secrets, just enough to point at a mock/placeholder backend). `.env` and `.env.test.local` are gitignored — copy the matching `.example` file and fill in real values from your Supabase project's **Settings → API** page.

## Development Workflow

- Run `pnpm verify` before opening a PR or asking an agent to commit. It applies formatting, runs lint, runs typecheck, then confirms formatting is clean with `pnpm fmt:check`.
- `pnpm install` runs `prepare`, which installs a repo-managed Git pre-commit hook from `.githooks/pre-commit` into `.git/hooks/pre-commit` when possible.
- The installer will not overwrite a non-Shorpin custom pre-commit hook; if you already have one, merge in `pnpm verify` manually.
- CI uses the same `pnpm verify` command so local checks and pull-request checks stay aligned.
- **Performance tracking:** a daily workflow benchmarks prod against staging under phone-like throttling, keeps the trend on the `bench-data` branch, and charts it at [mattybalaam.github.io/shorpin/bench](https://mattybalaam.github.io/shorpin/bench/). Run it locally with `pnpm bench`. See [scripts/bench/README.md](scripts/bench/README.md).

## Architecture

### Routing Structure

The app uses React Router 7's file-based routing with explicit route definitions in [app/routes.ts](apps/react-router/app/routes.ts):

```
/ (home)                              → app/routes/home.tsx
/lists/:list                          → app/routes/list/list.tsx
/lists/:list/bin                      → app/routes/list/bin.tsx (dialog over the list)
/lists/:list/confirm-delete           → app/routes/delete.tsx
```

**Route Hierarchy:**

- Root Layout: [app/root.tsx](apps/react-router/app/root.tsx) - Provides main container (max-width: 60ch), toast notifications, and breadcrumbs
- Flat routing structure with one level of nesting for the delete confirmation modal
- Dynamic route parameter `:list` maps to list slugs in the database

**Data Loading:**

- Loaders fetch data server-side (Supabase queries)
- Real-time updates via Supabase broadcast channels
- Form actions handle mutations with optimistic UI updates via Conform
- List item mutations are consolidated into a single Supabase RPC (`public.mutate_list`) to keep add/edit/reorder/delete/undelete, deleted-item pruning, and list view timestamp writes transactional

### UI & Layout Patterns

**Root Layout** ([app/root.tsx](apps/react-router/app/root.tsx)):

- Single `<main>` container with centered max-width
- Page header with the breadcrumbs and the page's actions (see [Page header](#page-header))
- Notification panel under the breadcrumbs (see [Notifications](#notifications))

**On-screen keyboard sizing:**

The layout is a fixed-height app shell, so it has to shrink above the on-screen keyboard to keep the add-item bar in view.

- The viewport meta sets `interactive-widget=resizes-content`, and `<main>` falls back to `height: 100%`, which follows the resized viewport. This is the CSS-only path and works in Chrome and Firefox on Android.
- iOS Safari doesn't support `interactive-widget` yet. It keeps the layout full-height and scrolls the page, which pushes the header off-screen and exposes blank space under the layout. As a temporary workaround, `trackKeyboardViewport` in [app/root.tsx](apps/react-router/app/root.tsx) writes `visualViewport.height` to `--visual-viewport-height` and resets the scroll. Modal dialogs use it too, so they centre above the keyboard rather than behind it.
- **Remove the workaround once Safari ships `interactive-widget`.** WebKit added it in August 2026, and it's behind a flag in Safari Technology Preview 252. A monthly workflow ([safari-interactive-widget.yml](.github/workflows/safari-interactive-widget.yml), running [scripts/check-interactive-widget.mjs](scripts/check-interactive-widget.mjs)) checks MDN's browser-compat-data and opens an issue once iOS Safari ships it. It can also be run by hand from the Actions tab. Then delete the effect, drop the `var()`s in `root.css.ts` and `modal.css.ts` and confirm on a device.

**Top edge on iOS:**

`viewport-fit=cover` runs the page under the status bar, so `<main>` pads its top by `env(safe-area-inset-top)`. Since iOS 26/27, home-screen apps also get a progressive blur over the top edge, which reaches past the inset and blurs the header. No CSS property or meta tag turns it off. `theme-color` is ignored, and the status-bar style made no difference here: the app has always used `default`.

WebKit skips the blur when a `position: fixed` box with a background spans the top edge, and tints the status bar from that box instead. Reports put the threshold at about 6px tall, at least 80-90% of the width, and within 4px of the top. `statusBarBackdrop` in [app/root.css.ts](apps/react-router/app/root.css.ts) is that box: a real element rendered first in `<body>` (pseudo-elements aren't sampled), at least 11px tall so WebKit reads its colour from style rather than sampling pixels, in `Canvas` to match the page. It only shows in standalone mode on iOS (`@supports (-webkit-touch-callout: none)`).

In standalone mode, `prefers-color-scheme` is frozen for the life of the process, so after an OS light/dark switch the status bar keeps its old colour until the app is relaunched. The rest of the page is frozen the same way, so they still match. Drop the strip once WebKit gives web apps control over the edge effect.

**Modal dialogs:**

Every dialog uses [modal.css.ts](apps/react-router/app/components/modal/modal.css.ts): `dialog` > `content` > heading, `body`, `actions`. The open dialog is a flex column capped at the visible viewport and never scrolls itself. Only `body` scrolls (`Modal.Body` in route modals), so the heading and actions stay in view however long the content gets or however small the screen. `body` is padded and pulled back by the same amount so focus rings inside it aren't clipped by the scroll container. The open dialog's `display: flex` is set only under `[open]`, because setting it unconditionally would override the browser's hiding of a closed `<dialog>`.

**Scroll indicators:**

[ScrollArea](apps/react-router/app/components/scroll-area/scroll-area.tsx) shows a soft shade on an edge only when there's more content past it. Each edge is a zero-height sticky strip with a shadow, at `opacity: 0` until shown, with a 150ms fade. The shadow is the text colour in light mode and black in dark mode, where the text is light and would lighten the content instead of shading it. The scroller is a `scroll-state` container, and `scroll-state(scrollable: top | bottom)` queries reveal the strips; no JS runs where those are supported. Browsers without them (WebKit, so iOS, and Firefox at the time of writing) get a fallback: `trackScrollEdges`, a ref callback on the scroller, mirrors the same state as `data-scrollable-top` / `data-scrollable-bottom` from scroll events and a `ResizeObserver` on the scroller and its content, and attribute selectors set the same opacity. Scroll-driven animations (`animation-timeline: scroll()`) were used before, but are deliberately not: one approach plus one fallback is simpler than layering two CSS mechanisms. Once every target browser has scroll-state queries, delete `trackScrollEdges` and the attribute selectors; nothing else depends on them.

**Component Structure:**

- Semantic HTML preferred (nav, ol, li elements)
- Form components using React Aria and Conform
- Reusable clickable elements with shared styles

### Styling Approach

**Vanilla Extract** (`@vanilla-extract/css`):

- All styles in `.css.ts` files (zero-runtime CSS-in-JS), with no plain `.css` files. Global rules use `globalStyle`.
- Theme system with CSS variables via [app/styles/theme.css.ts](apps/react-router/app/styles/theme.css.ts); app styles are applied with `createGlobalTheme` (see "App styles" below)
- CSS layers for cascade control ([layers.css.ts](apps/react-router/app/styles/layers.css.ts)): `reset`, then `app` (typography). Every global element rule sits in one of them, so any component class overrides it without extra specificity. Component styles stay unlayered.
- Per-variant values are `createVar`s that a shared base reads, composed with `style([...])`/`styleVariants`, rather than functions spread into each variant. See [clickable-element.css.ts](apps/react-router/app/components/shared/clickable-element.css.ts).
- Container queries name their container with `createContainer`, so they can't match an unrelated ancestor container.

**Design Patterns:**

- CSS Grid with named grid lines for complex layouts
- Subgrid for nested alignment
- Flexbox for simpler layouts
- Logical properties (paddingInline, insetInline) for internationalization
- Shared `clickable` class for interactive elements

**CSS build target:** `build.cssTarget` in [vite.config.ts](apps/react-router/vite.config.ts) names the latest major browsers. Vite's default "widely available" baseline predates `light-dark()`, so LightningCSS rewrote it into `--lightningcss-light`/`--lightningcss-dark` fallbacks. Those variables are only defined where it also rewrites a `color-scheme` declaration, and this app sets `color-scheme: dark` only inside a dark-mode media query. So in light mode every `light-dark()` colour computed as invalid. That's why `textOnPalette` used to fall back to white text on pale list rows. Keep the target at versions that support `light-dark()` and `@scope`, or both will be transpiled again.

**Default palette:** home, and any list without its own palette, use an "ocean sunset" pair from the palette generator: cyan `primary` and pink `secondary`, adapted for dark mode with `toAdaptiveCss` like list palettes. Home's list rows use `palette.surface`, a deep shade of the primary hue with white ink (`textOnSurface`) in both schemes. `chrome` stays a neutral grey for icons and secondary ink. Primary's hex (`#0fc1e5`) is repeated in the `theme-color` meta tag, the manifest and `offline.html`. The PWA icons and the manifest's `background_color` still use the original sage (`#A9CBB7`, see [pwa-assets.config.ts](apps/react-router/pwa-assets.config.ts)), because the icon's near-white glyph needs a darker backdrop than the new cyan.

**Theme Variables:**

```typescript
vars.spacing.appMargin; // Consistent horizontal padding
vars.palette.primary; // Primary color
vars.palette.secondary; // Secondary color
```

**List Palettes:**

Per-list `primary`/`secondary` colours come from [app/lib/palette.ts](apps/react-router/app/lib/palette.ts), a port of the OKLCH strategies in [delphitools' Palette Generator](https://delphi.tools/tools/palette-genny/) (0BSD). Clicking 🎨 picks a random strategy (colour-theory harmonies, moods, eras, nature, art/culture) and opens a preview dialog ([theme.tsx](apps/react-router/app/components/theme/theme.tsx), [palette-preview.tsx](apps/react-router/app/components/theme/palette-preview.tsx)) with a wireframe mockup of the light and dark result before it's applied — Shuffle re-rolls, "Use these colours" commits and submits. Only the light colours are stored, as `oklch()` strings in `lists.theme_primary`/`theme_secondary`; lightness is remapped into OKLCH 0.65–0.85 (`BACKGROUND_L`) and chroma reduced to fit sRGB so black text stays legible on them. That band is deliberately not pushed lighter: max in-gamut chroma for warm/cool hues falls off sharply above ~L 0.75 (a colour can be light _or_ vivid, rarely both above that point), so 0.65–0.85 is chosen to stay closer to "vivid but readable" than "pastel" — even its darkest end keeps a worst-case ~5.5:1 contrast against black text, comfortably past WCAG AA's 4.5:1.

**Dark mode for palette colours:** rather than generating and storing a second dark pair, `toDarkModeCss` derives one from the stored light `oklch()` string: same hue, lightness remapped from `BACKGROUND_L` into a dark band (`DARK_BACKGROUND_L`, 0.35–0.48, chosen the same way — its lightest end keeps ≥5.8:1 contrast against white text), then chroma independently gamut-fit against a generous ceiling — _not_ scaled down from the light colour's own chroma, which is what keeps the dark variant vivid rather than washed toward grey. Older stored values that predate the OKLCH generator (plain `hsl()`) don't carry parseable L/c/h, so they fall back to `color-mix(in oklch, <light> 30%, black)`, a cruder but format-agnostic darkening. `Theme` injects both into a single custom property via `light-dark(<light>, <dark>)` (`toAdaptiveCss`), so it needs no `@media` query. `vars.palette.textOnPalette` (`light-dark(black, white)`) is the adaptive ink colour for anything painted directly on `primary`/`secondary`; it's deliberately a separate token from `vars.palette.text`, which stays a fixed `black` because it also backs fixed elements (e.g. the solid "Add" pill) that must not flip. `light-dark()` tracks the OS preference correctly here only because `color-scheme: dark` is set exclusively inside the existing `@media (prefers-color-scheme: dark)` block in [app.css](app/app.css) — never `light dark` unconditionally — so nothing else on the page (native form controls, the settings dialog, etc.) changes rendering as a side effect of this.

**Colour scheme (light/dark):** a button on home cycles Auto → Light → Dark ([color-scheme.tsx](apps/react-router/app/components/color-scheme/color-scheme.tsx)). Auto follows the OS through the `prefers-color-scheme` rule in [reset.css.ts](apps/react-router/app/styles/reset.css.ts). Light and Dark set `data-color-scheme` on `<html>`, and an attribute rule pins `color-scheme`, which every `light-dark()` colour and system colour (`Canvas`, `CanvasText`) follows. So dark-mode styling must use `light-dark()` rather than its own `prefers-color-scheme` media query, or it will ignore the pinned scheme. It's a device preference, not an account one, so it's stored only in a cookie (`shorpin-color-scheme`, which Auto expires). The root loader reads the cookie so `<html>` is server-rendered in the right scheme with no flash. The toggle writes `document.cookie` directly and the attribute is read through `useSyncExternalStore`, the same way as the app style, so a change applies at once, even offline. It survives sign-out.

**App styles:**

Seven app-wide looks: Classic (the original), Minimal, User agent, Brutalist, GOV.UK, Y2K and MySpace, defined in [app/lib/app-style.ts](apps/react-router/app/lib/app-style.ts). A style is separate from a list's palette. It changes type, shape, borders, shadows, focus treatment and surfaces. The "Style" link on home sets the account's style, and the one on a list page sets that list's override. Each opens a dialog route, `/style` and `/lists/:list/style`, in the same way as the config modal: a child route rendering `<Modal>` ([style-dialog.tsx](apps/react-router/app/components/app-style/style-dialog.tsx)) with a `<Form>`. Its own action saves the choice and redirects back to the parent, so Save is an ordinary navigation and leaves the parent's `actionData` alone. Picking an option only moves the selection, and each option previews itself in miniature. Nothing applies until Save, and Cancel, Escape or a backdrop click go back without saving. The list route's `shouldRevalidate` keeps its data when the dialog opens or closes, and its loader doesn't count a revalidation coming from the dialog as a visit.

- **Tokens, not overrides.** Everything a style can change is a `vars.style.*` custom property in [theme.css.ts](apps/react-router/app/styles/theme.css.ts), with Classic as the default ([classic-style.ts](apps/react-router/app/styles/classic-style.ts)). Components read those tokens. [app-styles.css.ts](apps/react-router/app/styles/app-styles.css.ts) reassigns the whole group for each `[data-app-style="…"]`, using `assignVars` so TypeScript rejects a style that leaves a token out. Custom properties inherit, so the nearest attribute wins. That lets each picker option set its own attribute and preview real components in its style while the page uses another one.
- **Buttons come in four variants**, all in [clickable-element.css.ts](apps/react-router/app/components/shared/clickable-element.css.ts), shared by `Button` and button-styled `Link`s: `primary` (palette-filled), `solid` (a bar's main action, such as Add, which needs to stand out on a palette-filled bar where `primary` would vanish), `outline` and `destructive`. Each style decides how they look through `vars.style` tokens (`control*`, `solid*`, `outlineBorder`), so components shouldn't override a button's colours, border or shape. Pass a variant, and keep any extra class to layout and sizing.
- **`initial` means "keep the component's own value".** A custom property set to `initial` is guaranteed-invalid, so `fallbackVar` falls back to a value each component chooses. Classic uses this with a `revert` fallback, which substitutes as the CSS keyword, so buttons keep the browser's own font and border while button-styled links keep none. The surface tokens (`controlBackground`, `barBackground`, `rowBackground`, `itemBackground` and their inks) use it to fall back to the palette.
- **Palette-filled or accent.** Classic, Brutalist, Y2K and MySpace paint bars, rows and buttons with the palette. Minimal, User agent and GOV.UK keep surfaces to the page's own colours (`Canvas`/`CanvasText`, so dark mode follows). They use the palette only as accents: a rule over the action bar in `primary`, list items divided in the list's `secondary`, badges and focus rings.
- **User agent can't be expressed in tokens.** A custom property can't hold "use the browser default". This style reverts the author styles on text and controls with `revert !important`, inside `@scope ([data-app-style="user-agent"]) to ([data-app-style]:not(…))`. The `!important` beats component classes and their `:hover`/`:focus` states. The scope limit stops it at a nested preview of another style.
- **Account style: `profiles.app_style`, cached in a cookie (`shorpin-style`).** NULL on the profile means Classic. The cookie lets the root loader render `<html>` in the right style with no lookup on most requests. On home, and whenever the cookie is missing (signed out, or the first request after signing in on a device), the root loader reads the profile via [app-style.server.ts](apps/react-router/app/lib/app-style.server.ts) and updates the cookie if it differs. Sign-out expires the cookie alongside the offline data it already clears, so signed-out pages, and the next person on a shared device, get the default.
  - **Saving** is online-only. The `/style` action updates the profile, re-issues the cookie and redirects home, and the root loader's revalidation picks up the new style. Offline, the route's clientAction (`saveStyleOnline`) keeps the dialog open with a toast.
  - **Other devices:** because home always reads the profile, a change made elsewhere shows up on the next visit home.
  - **Reading it:** `useAccountAppStyle` in [use-app-style.ts](apps/react-router/app/components/app-style/use-app-style.ts) reads the root loader's `appStyle`.
- **List override: `lists.theme_style`** (NULL means the list follows each viewer's own style). Like the account style, saving is online-only: the `/lists/:list/style` action makes a direct update (any member may update the list) and redirects back to the list, whose loader then returns the new value. Offline, it declines with a toast instead of queueing. It's never part of the list form, so a stale tab adding an item can't reset another member's choice. The list loader returns it as `appStyleOverride`, and root uses the deepest match carrying that key. `"inherit"` (`INHERIT_APP_STYLE`) clears the override. Values are validated in the app (`zSetListStyle` in [style.server.ts](apps/react-router/app/routes/list/style.server.ts)), not by a CHECK constraint, so adding a style needs no migration. `mutate_list` still accepts a `themeStyle` payload key, but the app no longer sends it.

### Component Architecture

**Key Components:**

- [Link](apps/react-router/app/components/link/link.tsx) - Wrapper around React Router Link with variant support
- [Button](apps/react-router/app/components/button/button.tsx) - Styled button using clickable styles
- [Items](apps/react-router/app/components/items.tsx) - Drag-to-reorder list with swipe-to-delete (see [Drag, reorder & swipe](#drag-reorder--swipe))
- [Item](apps/react-router/app/components/item.tsx) - Individual list item with swipe-to-delete
- [Breadcrumbs](apps/react-router/app/components/breadcrumbs/breadcrumbs.tsx) - Navigation breadcrumbs using route handles
- [PageHeader](apps/react-router/app/components/page-header/page-header.tsx) - Breadcrumbs with the page's actions beside them (see [Page header](#page-header))

**Patterns to Follow:**

- Named functions in useEffect callbacks (see [CONTRIBUTING.md](CONTRIBUTING.md))
- Grid layouts with template areas and named grid lines
- Co-located styles using Vanilla Extract
- Conform for form validation and state management

### List Mutations (Add/Delete)

The list route (`apps/react-router/app/routes/list/list.tsx`) does **not** use Conform's `__INTENT__`/`intents:` custom-intent system for add-item or delete-item. Conform's formal intent handlers always call `preventDefault()` for any named intent — only a bare `type: 'submit'` submission ever reaches the network — so anything routed through `__INTENT__` for a server mutation silently never fires (see PR #64 for the full investigation).

Instead:

- **Add** is an ordinary submit with a non-empty `new` field and `submitAction=add` — no intent needed. `mutate_list` (and its mock in `packages/mocks/api/rest/v1/list_items.ts`) inserts whenever it's given `new`, so the server action decides whether to pass it on.
- **Only an add adds `new`.** The add box is a named field of the list form, so a plain HTML submit (Add, or Enter, which presses the form's first submit button, a hidden Add) can add an item. Every other save (edit, delete, reorder, Group, colours) submits the whole form too, so it carries the box's text along. The server action and the page's offline queue therefore add `new` only when `submitAction` is `add` or `undelete` (`addsNewItem` in [data.ts](apps/react-router/app/routes/list/data.ts)), and drop it from `mutate_list`'s payload otherwise. They used to add any non-empty `new`. That added a second copy when an edit went out before the add's reset had cleared the box (seen in CI), and saved text the user had typed but never added. A save that isn't an add still echoes `new` back in Conform's `targetValue`, so text not yet added stays in the box. `mutate_list` itself is unchanged.
- **Without JS:** the list page works before hydration and with JS off: you can add an item, and it's still there after a reload. How it works:
  - The route has no `HydrateFallback`, so the server renders the list and its form rather than skeleton rows. `clientLoader.hydrate` stays, so hydration still syncs the IndexedDB snapshot and flags cached data `fromCache`. On hydration, `serverLoader()` returns the server-rendered data without fetching again.
  - After an offline reload, the form starts from the service worker's cached page, which can be older than the list's saved copy. `applyServerItems` therefore takes the saved copy's rows even offline, or the next edit would delete everything added since.
  - Those rows include the edits still queued (`withQueuedEdits` in [queued-edits.client.ts](apps/react-router/app/routes/list/queued-edits.client.ts)), as does every other load of the list, online or not.
  - `entry.server.tsx` sets `progressiveChunkSize` to `Infinity`. By default React sends a Suspense boundary that has already finished rendering _after_ its fallback once a page passes 12,800 bytes, and swaps it in with an inline script. A long list passes that, so root's `<Suspense>` around `<main>` went out as its spinner. With JS off the list never appeared, and with JS on `data-hydrated-path` could be set while the spinner was still up. Boundaries that are really waiting on data still stream.
  - The shared spec _"without JavaScript, Add and Enter still add items"_ covers it.
- **Delete** is explicit: the delete path sends the removed row's id in `deletedIds`, and `mutate_list` deletes only those ids (migration `20261111000000`). The client still submits the full `items[]` array on every request, but an active row missing from it is kept and moved after the submitted rows, because it's one this page hasn't seen yet, typically added on another device. Deletion used to be inferred from what `items[]` left out, so any submit from a stale page (a backgrounded tab that missed broadcasts) deleted every item it hadn't seen.
- **Only what changed is written.** Every submission also carries `seen`, the server's rows the form last took. The action compares the two (`changesSince` in [changes-since.ts](apps/react-router/app/routes/list/changes-since.ts)) and tells `mutate_list` which rows' text to write (`editedIds`) and whether to write positions at all (`reordered`, migration `20261229000000`). Before that, every save wrote every row, so adding an item from a page that was out of date put back whatever others had edited since. `seen` has to change exactly when the form does, so `list.tsx` sets it in the two places the form takes the server's rows: after our own save, and in `applyServerItems`. Rendering it from `loaderData` would run ahead of the form, and make another member's edit look like ours. Two people editing the same item, or a move from a page that's out of date, are still last-write-wins.
- **Only new text makes an item unread.** `mutate_list` changes an item's `updated_at` when its value changes, not when it moves. A move isn't news, and a delete moves every row below it. Any item change does update `lists.updated_at`, which is how home knows its saved copy is stale (`updatedKey`).
- **Compatibility with older pages:** every submission carries a hidden `explicitDeletes` field, and the server action (`toRpcPayload` in [list.server.ts](apps/react-router/app/routes/list/list.server.ts)) only passes `deletedIds` to `mutate_list` when it's present. A submission without it comes from a page loaded before this change, and the payload's lack of a `deletedIds` key makes `mutate_list` fall back to inferring that page's deletions, so they still work until it reloads. Either the migration or the app can deploy first: the previous function ignores `deletedIds`. The same goes for `seen`: without it, every submitted value and position is written. Once old pages are gone, both fallbacks can be removed.
- Conform itself is still used for schema validation and its **built-in** array intents (`intent.update`/`intent.remove`, used by `reorderViaConform`/`removeViaConform` in [reorder-strategies.ts](apps/react-router/app/components/reorderable/reorder-strategies.ts)) — only the custom named-intent layer was removed.

**Delete sequencing matters:** shrinking Conform's tracked items array renumbers every later item's field name (e.g. `items[2]` becomes `items[1]`). If that happens while the outgoing row's `<input>`s are still mid-exit-animation, two inputs can briefly share one name and corrupt the submission, writing the wrong value or position to a row. `items.tsx`'s `ReorderableItem` closes this two ways:

- It never calls `intent.remove()` until the row's own exit animation has actually finished (the delete button's collapse and a swipe's fly-out both animate first, then commit in the animation's completion callback) — the array only shrinks once the node is already invisible.
- There is no separate exit animation after removal: once the array shrinks, React unmounts the row in the same commit, so a stale, soon-to-be-renumbered node is never kept mounted alongside its renumbered sibling.

**Bin:** `/lists/:list/bin` lists the list's deleted items, newest first, for any member. It opens from an icon link in the add bar. It replaced a browser-only "Recreate last deleted" button there, which only knew this tab's last delete. There's no paging: `mutate_list` keeps only the 10 most recently deleted rows per list. Undelete re-adds the value as a new item rather than reviving the deleted row, so it needs no migration. The re-add goes through the list page's own form (`readd`, passed down by `<Outlet context>`), not an action of the bin's own, because `mutate_list` takes the whole list and a submission without the page's current items would delete them. That submission navigates to the list, which closes the dialog, and the list loader doesn't count it as a visit. Since the deleted row stays behind, the bin's loader leaves out values that are on the list again and shows each value once.

**Editing:** item values are shown as plain text and submitted from a hidden `items[n].value` input. They're no longer inline textareas, which were easy to focus by accident while scrolling or dragging. The row's edit button opens a `<dialog>` with a textarea. Saving writes the new value into the hidden input, dispatches `input` so Conform's `useFormData` updates `edited` and the shown text, and submits the list form.

- The dialog renders inside the list `<Form>`, so its textarea has no `name`, and its buttons are `type="button"` rather than a nested `<form method="dialog">`.
- Each row's edit button is labelled `Edit <text>`, so tests and assistive tech find rows by that label.

**Tags:** an item can carry one tag. It's stored inside the value as a trailing `[tag]` (e.g. `Milk [dairy]`) rather than in its own column. So tags need no migration, and they ride along on every path that already carries a value: add, edit, undo-delete and offline replay. [item-tag.ts](apps/react-router/app/lib/item-tag.ts) parses and formats them:

- Only the last bracket group, at the very end, counts. `Call [Sam] tomorrow` stays untagged, and a value that's only `[tag]` is shown as typed.
- Typing `text [tag]` in the add box tags the new item.
- The add bar also has a tag field: the same combobox as the edit dialog, so you can pick an existing tag or type a new one. It has no `name`. Instead, the form's `onSubmitCapture` folds its tag into the typed value as `[tag]` before anything reads the form, so online adds, offline queueing and replay all carry it unchanged. A tag typed into the value wins. The tag is React state, not a form field, so Conform's reset after each add leaves it alone and a run of items can share a tag until the page reloads. Enter in the tag field adds the item, like Enter in the item input.
- The edit dialog splits the value into an Item textarea and a Tag field, then joins them back on save. Brackets are stripped from the tag.
- The Tag field is a hybrid combobox ([tag-combobox.tsx](apps/react-router/app/components/tag-combobox/tag-combobox.tsx), following the WAI-ARIA APG "list autocomplete" pattern).
  - Opening it by focus, click or the arrow keys lists every tag, with the current one ticked, like a select. Only typing filters, so a chosen tag doesn't narrow the list to itself.
  - A typed tag that doesn't exist yet is offered as `Add "…"`.
  - Arrow keys move through the options and Enter picks one. With nothing highlighted, Enter saves the dialog. Escape closes the list without closing the dialog.
- The listbox is a manual popover in the top layer, placed under the input with CSS anchor positioning (`flip-block` when there's no room below, as in the add bar). Each instance sets its own anchor name inline. With a shared name, the dialog's list could attach to the add bar's input. The dialog's scrolling body can't clip it, and opening or closing it never moves the dialog's contents, so it can simply close on blur. While open it can cover Save: pick a tag, press Escape or tap elsewhere first.
- The row shows the text, with the tag as a pill in its own grid column just before the edit button. Every row has an edit button, so tags line up on the right whatever else a row shows. Row labels (`Edit`, `Reorder`, `Delete`) use the text alone, so adding a tag doesn't rename a row.
- **Group** (list header) reorders the list once and saves it through the same `reorderViaConform` path as a drag. The grouped order is the list's real order, shared with every member, rather than a local view. Each group sits where its first item was, and items keep their order inside a group. Untagged items count as a group, so grouping twice changes nothing. On narrow screens the button is icon-only so the header fits.

### Drag, reorder & swipe

Reorderable lists (list items and home lists) use a small in-house gesture hook, [use-drag-list.ts](apps/react-router/app/components/reorderable/use-drag-list.ts), built on pointer events and the Web Animations API, instead of Motion. Motion added ~48 KB gzipped to every `/app` route (its `Reorder` components pull in the full feature set, so `LazyMotion` couldn't defer it); the hook is ~2 KB gzipped and covers exactly what the lists use:

- **Gesture intent:**
  - **Swipe:** a gesture becomes a swipe-to-delete once it moves 10px, mostly horizontally. This only applies where the row opts in via `swipe`.
  - **Reorder:** reordering only starts after a full row's vertical travel. Small drift never shuffles the list, and crossing that line cancels any swipe in progress, so the row can't be deleted.
  - **Touch scrolling:** on touch, the handle uses `touch-action: pan-y`, so a vertical thumb movement over it scrolls the list. To reorder on touch, long-press the handle (300ms) first. The row lifts and the hook cancels `touchmove` so the browser doesn't scroll.
- **Reorder** — a row swaps with its neighbour once its leading edge crosses the neighbour's centre. Layout is measured with `offsetTop`, which ignores transforms, so in-flight animations and the lifted scale never skew the thresholds. Pointer travel is measured relative to the list, so scrolling mid-drag keeps the row under the pointer.
- **Sibling animation (FLIP)** — before each reorder or removal the hook snapshots every row's position; after React commits it animates each sibling from its old position to its new slot.
- **Swipe-to-delete** — dismisses past 140px or above 500px/s (velocity over the last 100ms); otherwise springs back.
- **Springs** — sampled once into CSS `linear()` easings, so WAAPI plays them with no physics runtime.
- Gesture listeners attach to `window` rather than using pointer capture, because React reorders rows by moving DOM nodes, which can drop capture mid-drag.

[`useReorderable`](apps/react-router/app/components/reorderable/use-reorderable.ts) owns the optimistic order and wires itself to the hook; persistence stays in [reorder-strategies.ts](apps/react-router/app/components/reorderable/reorder-strategies.ts).

### Offline / Local-first (Home + List)

The home (`/`) and list (`/lists/:list`) routes work offline: reads are served from a local cache, writes queue locally and sync once reconnected, and the app shell itself boots from a service worker cache with zero network. Other routes (auth, sign-ups, config) are online-only — they have no local cache to fall back to, but still degrade gracefully rather than erroring raw; see "Error boundaries & network-down UX" below.

**Why not a service worker that fabricates `action` responses:** React Router 8's `.data` protocol encodes loader/action payloads with a vendored, unversioned `turbo-stream` serializer (`node_modules/react-router/dist/*/vendor/turbo-stream-v2/`), not JSON. A service worker hand-constructing that shape would be brittle against any React Router version bump and would duplicate logic that already works one layer up. Instead, offline handling lives in each route's `clientLoader`/`clientAction` — React Router's native extension point, which runs in JS _before_ any network request is attempted — backed by IndexedDB for durability across reloads. The service worker's job is narrower: precache the app shell/static assets, and act as a best-effort reliability backstop (via Background Sync) for draining the mutation queue.

**IndexedDB (`shorpin-offline`, v1)** — three object stores, accessed through `apps/react-router/app/lib/offline-store.client.ts`:

- `home-cache` — singleton snapshot of the lists-of-lists view, replacing what used to be a `localStorage` cache.
- `list-snapshots` (keyed by slug) — a `baseline` (last confirmed-from-server item state, frozen the moment the app goes offline) alongside `desired` (net local edits). Keeping both is what makes reconnect sync correct rather than just "replay the last thing we sent."
- `mutation-queue` — durable FIFO of queued submissions, serialized as `[key, value][]` pairs (not a plain object — `FormData` isn't structured-clone-safe, and some forms repeat a key, e.g. `list-order`, which an object would collapse).

A small hand-rolled promisifying wrapper (`apps/react-router/app/lib/idb.client.ts`) is used instead of a dependency like `idb` — the schema is a single version with only get/put/cursor/index operations, well inside "the platform is fine here."

**Reconnect sync — why list mutations need a rebase, not a replay:** `list.server.ts`'s `action` calls a single Postgres RPC, `mutate_list`, which takes the _entire submitted `items[]` array_. A queued submission only knows what the page was showing when it was made, and `mutate_list` originally wrote every row in it, so blindly replaying one would undo other devices' edits and reorders, and before explicit deletions (`deletedIds`, see "List Mutations" above) it also deleted every item they'd added. To avoid that, the sync first fetches fresh server state, then computes a bounded three-way merge (`apps/react-router/app/lib/offline-merge.ts`'s `rebaseListItems`, given `baseline`/`desired`/`fresh`): concurrent additions/edits by other devices survive by default; our own deletions and edits win only for the specific ids we touched; only our own reordering overrides relative order. The rebased result is submitted as a single POST — collapsing the whole offline session into one request — with our own deletions named in `deletedIds`. `mutate_list` is idempotent on final state for `items[]`, and offline additions carry their client-generated ids (see below), so delivering the same sync twice is harmless.

**List edits sync from anywhere in the app** (`apps/react-router/app/routes/list/queued-edits.client.ts`, `sync.client.ts` beside it, and `components/list-sync/`). The sync used to live in the list page, submitting its form, so edits waited until someone opened that list again. Now the app layout starts it, on reconnecting, on opening the app and on coming back to it, whichever page is open; then that page refreshes.

- **One save per list, not a bulk endpoint.** `/preload-lists` returns every list in one request, so only the saves are separate. A list the server won't save then can't hold back the others, and there's no partly failed batch to describe.
- **Its own route, `/lists/:list/edits`**, which runs the list's action and nothing else. A plain `fetch()` to the list page's address would render that page, record a view and flash its notifications on whichever page is open.
- **Each edit is queued as its own change**: what it left of the rows its page was showing (`seen`), applied to the `desired` items already queued (`enqueueListEdit`). A page that isn't showing everything, or a second tab, can't undo an earlier edit by leaving it out. Loading the list rebases what's queued onto the new rows (`saveListSnapshot`).
- **While a list has edits queued, new ones queue behind them**, even online. Sent straight away, a later edit would be overwritten by the older one.
- **Colours are only queued if the edit changed them**, as every save carries them and a later sync would undo another member's choice.
- **Lists are matched by id**, as renaming one can change its address. If the server says a list is gone (404), its edits are dropped and the user is told.
- **One sender at a time**, through a Web Lock, as for home's queue below. Requests time out after 30 seconds, so a hung one can't hold the lock.
- **The service worker sends them too**, through Background Sync, unless a page is on screen: that page holds edits back while it opens a list, and a sync is registered, and fires at once, for those as well.
- **Syncing isn't viewing.** Saves from an open list mark it as read; these send `viewed: false`, so whatever others changed meanwhile is still unread. The user's own changes aren't: `mutate_list` records who last changed an item's text (`updated_by`, migration `20270102000000`), and `isUnread` in [unread.ts](apps/react-router/app/routes/list/unread.ts) leaves theirs out, on home and for the list's "new" markers.

Home's list-reordering doesn't need the rebase: it updates `sort_order` per-row directly (no diff-against-submitted-array), so it structurally can't resurrect or delete anything — last-write-wins is correct there, not just simpler. List creation is append-only and already de-duplicates slugs server-side, so it just replays in order.

**A list is created once, however often it's sent.** Every new list gets its id in the browser (`newListId`, set as the form is submitted). If the insert fails because that id is taken, `home.server.ts` finds the list by id and redirects to it, or to home if it has been deleted since. So home can also queue a change when a request fails while `navigator.onLine` still says online: if only the response was lost, sending it again changes nothing. Home doesn't retry those by itself; they go on the next reconnect or visit.

**One sender for home's queue** (`apps/react-router/app/lib/home-queue.client.ts`): every open tab and the service worker's Background Sync try to send it on reconnecting. They share `sendHomeQueue`, which takes a Web Lock and reads the queue once it has it, so each change is sent by one of them. A tab checks the queue before waiting for the lock, so it still refreshes to show what another one sent.

**Service worker (`apps/react-router/app/sw.ts`, via `vite-plugin-pwa`'s `injectManifest` strategy):** precaches hashed static assets (`generateSW`/hand-rolling a precache list was ruled out — hashed chunk filenames change every build, so a hand-maintained list goes stale on the next deploy, which is exactly the kind of build-time problem the platform can't solve on its own). Navigation requests fall back to a static offline shell when the network is unavailable and nothing better is cached. Every POST and every `.data` GET passes straight through untouched — the service worker never participates in React Router's wire protocol. It also listens for a Background Sync event as a best-effort backstop for sending queued mutations even if the tab has closed; this has no effect on Safari/iOS, where the `online` event listener (already the primary sync trigger everywhere) remains the only mechanism.

**Updates wait for the user (`apps/react-router/app/lib/service-worker.client.ts`):** a redeployed `sw.js` installs in the background and then _waits_ behind the current worker. `apps/react-router/app/sw.ts` deliberately doesn't call `skipWaiting()` on install, so a tab never runs one build's JS under another build's worker. The page checks for a new build hourly and when the app returns to the foreground (at most every 15 minutes, since each check re-downloads `sw.js`). When one is waiting, the page shows a "A new version is available" toast. Its Reload action posts `SKIP_WAITING` to the waiting worker and reloads once that worker has taken control. A first-ever install has nothing to wait behind, so it activates straight away. The one exception is `version-guard.client.ts`: when a mutation fails because the server is a newer build, it activates the new worker immediately (`applyUpdateNow`) and retries without prompting. This is built on the platform `ServiceWorkerRegistration` API rather than `vite-plugin-pwa`'s `useRegisterSW`, which would add `workbox-window` to the page bundle for the same behaviour.

**The startup spinner says what it's waiting for** (`apps/react-router/app/components/startup-status/`). Page HTML comes from the network first, so right after a deploy it's the new build's, and its scripts aren't in the old worker's precache: the spinner stays up while they download. That's separate from the update toast above, which is about the worker. Home's `HydrateFallback` therefore reads "Updating app…" when the page's build differs from the last one that ran on this device (kept in `localStorage`), and "Starting app…" otherwise. Once hydrated it reads "Fetching your lists…", for example while an iOS launch asks the server for the starred list. The first choice is made by a small inline script, since the app's own scripts are what's being waited for. The text appears after half a second, so a quick start doesn't flash it.

**Runtime page cache (`shorpin-pages`, via Workbox `NetworkFirst`):** the IndexedDB caches above only serve offline reads to a tab that's already hydrated — a genuine fresh navigation (hard reload, cold open, new tab) while offline is a real browser navigation that the service worker intercepts, and until this cache existed it always fell back to the generic static `offline.html`, even when the user's actual list data was sitting right there in IndexedDB. Home and list navigations (and _only_ those two — see `isCacheablePageUrl` in `apps/react-router/app/lib/page-cache.ts`) now go through a `NetworkFirst` strategy instead: always try the network first, and cache the successful response; only serve the cached copy when the network genuinely fails. `offline.html` remains the last-resort fallback for a page never visited. Bounded with Workbox's `ExpirationPlugin` (`maxEntries: 50`) so a long session doesn't grow it unbounded. Because this is cached _rendered HTML_ from an authenticated SSR route, it's per-user data — cleared on logout (`apps/react-router/app/routes/auth/logout.tsx`) via `caches.delete("shorpin-pages")`, the same shared-device protection `clearAllOfflineData()` already gives the IndexedDB stores. Offline reads (from either cache) never re-verify auth — there's no network to check against — but every request made once back online goes through the normal Supabase auth middleware exactly as always; nothing about caching weakens that.

**Home preloads every list for offline use.** Once home's own data has settled, it downloads all the user's lists in one low-priority request and saves them as `list-snapshots`, so a list never opened on this device still opens offline (`apps/react-router/app/routes/home/preload-lists.client.ts`). It runs again only when home's `updatedKey` changes or the page reloads. Online, the same copies let a list open at once (next section).

- **Why its own route, not `<Link prefetch>`:** the list loader records a view, so prefetching it would clear unread counts for lists nobody opened. It would also make one request per list and never reach IndexedDB. `/preload-lists` (`apps/react-router/app/routes/list/preload.ts`) selects the same columns and shares `toListLoaderData` with the list loader, but never writes to `list_views`.
- **Route discovery is `initial`, not lazy** (`apps/react-router/react-router.config.ts`). By default React Router fetches a route's manifest entry from `/__manifest` when a link to it appears, so home opened offline from the page cache couldn't open any list, saved or not. Shipping every entry up front costs about 2KB gzipped and saves that request online too.
- **A preload never replaces anything newer.** `putPreloadedListSnapshots` skips lists with queued offline edits and lists loaded since the download began, and writes nothing if the user has signed out meanwhile. By the same rules it removes copies of lists the user no longer has. The checks and writes share one IndexedDB transaction.

**Opening a list: saved copy first, then the server's (stale-while-revalidate).** Following a link to a list with a saved copy shows that copy at once, while the server's answer is on its way (`apps/react-router/app/routes/list/opening.client.ts`). A list with no copy yet waits for the server. Loading a list's URL directly is server-rendered as before.

- **The request starts before the page changes.** The list loader records a view unless the `Referer` is the list itself, so a refresh sent once the list is open would never clear its unread count. `loadList` therefore calls the server first, still on the page being left, and the open list's first load picks up that same request. Later refreshes wait for it, and home's refresh waits for it too, so going straight back doesn't show the list as unread.
- **"New" markers arrive with the server's answer.** A saved copy's markers may be from an earlier visit that has since seen them, so they're left out.
- **Edits made before the answer are never sent as they are.** They're based on an old copy, so they could undo other members' changes. They're queued like offline edits, and sent the same way once the list has been opened: an answer already on its way won't have the edit, so sending it sooner would mean loading the list again.
- **The root loader doesn't run when following a link to a list**, or back home from one, as the navigation would wait for it. It runs with the page's first refresh instead.

**Going back to home from a list works the same way** (`apps/react-router/app/routes/home/client-cache.ts`): its saved copy at once, then the server's. Lists opened since the last refresh show no unread count, as the saved one predates the view. Coming from any other page, home waits for the server: that can follow a change such as deleting a list, which the saved copy doesn't have.

**Reconnect sync must only rebase onto genuinely fresh server state:** just after reconnecting, a fetch can fail while the connection is still settling, yet a save a moment later succeeds. The saved copy predates anything other devices changed meanwhile, so the sync never falls back to it: without an answer from `/preload-lists` it sends nothing, and tries again with exponential backoff (1s doubling, capped at 30s). `list.spec.ts`'s "a failed fresh-data fetch on reconnect…" test covers this.

**Reconnect sync must treat a redirected-away response as a failed delivery, not a success:** a stale/unrefreshable session makes `supabaseMiddleware` (`apps/react-router/app/lib/supabase.middleware.ts`) throw a redirect to `/login` _before_ the route's action runs. The mutation-replay paths use a raw `fetch()` (`sendHomeQueue` and `sendListEdits`), so they check where the response came from before dequeuing (`isSuccessfulReplay`) — otherwise `fetch()` would silently follow the redirect, resolve "successfully" against the `/login` page, and the mutation would be dropped from the queue despite never having reached the actual action. After one, the list sync refreshes the page, whose own loaders take the user to sign in. Both syncs also run once on mount (not just on an `online` transition), so an edit left queued by a stale-session redirect gets sent once the user is back.

**A save the server refuses isn't delivered either:** the home and list actions return their errors rather than throwing them, with an error status (400, 404 or 500) so the raw `fetch()` replays can tell. A refused list sync is retried with the same backoff, up to five times in case it can never succeed, then says so and keeps the edits for the next reconnect, edit or visit. Home keeps refused changes for the next reconnect or visit too, but doesn't retry in between.

**Offline additions keep their client-generated ids, so a replayed sync can't duplicate them:** the queue is only dropped once the sync's response arrives, so a reload or tab close while that request is in flight leaves an edit the server already applied still queued, and the next mount sends it again. The rebase handles that for `items[]` (the already-applied row is just "fresh" state), but additions travel separately in `newItems`. So each addition's offline id goes along in the parallel `newItemIds` array, and `mutate_list` uses it as the row id with `ON CONFLICT (id) DO NOTHING` (migration `20261011000000`). It's a parallel array rather than `{ id, value }` objects so either the client or the migration can deploy first: the older function simply ignores `newItemIds`.

**List edits queue on a failed request, not only when the browser reports offline:** `navigator.onLine` lags a dropped connection by several seconds on mobile, so `list.tsx`'s `clientAction` also falls back to the offline queue when the server request fails with a network/5xx error (it reads the form from a clone first, since `serverAction` consumes the body). That fallback can't know whether the server applied the request and only the response was lost. Edits, deletes and reorders are safe to send again because the sync rebases them onto fresh state. Adds are made safe by giving every add a client-generated `newId`; `list.server.ts`'s `toIdempotentAdd` sends it to `mutate_list` as a `newItems`/`newItemIds` entry, so a replay hits `ON CONFLICT DO NOTHING`. A fallback-queued edit has no offline→online transition to trigger the sync, so `queueEdit` starts one itself, and its backoff waits for the server.

**The list refetches whenever it may have missed a broadcast.** Supabase broadcasts aren't redelivered, so a backgrounded or suspended tab (common for the installed PWA) can come back still showing a list without other devices' recent additions. The list page therefore revalidates when the page becomes visible again (`visibilitychange`), when it's restored from the back/forward cache (`pageshow` with `persisted`), and whenever the realtime channel reports `SUBSCRIBED`. That covers rejoins after a dropped connection, and also the first join, since the channel is joined lazily after render and anything broadcast between the loader's fetch and that join would otherwise be missed. Other devices' changes no longer depend on this (see "List Mutations": a save writes only what the page changed, and keeps rows it leaves out), but refetching still keeps what the user sees current, and a move is still based on it.

**Home's counts are live too.** Home listens on every list's channel, so its unread and total counts change as items do, and it refreshes after possibly missing something exactly as the list does: both use `useListChanges` ([use-list-changes.ts](apps/react-router/app/lib/use-list-changes.ts)). Lists being created, shared or deleted elsewhere aren't announced, so those show on the next refresh. The channels are shared and outlive a page by two seconds ([list-channel.client.ts](apps/react-router/app/lib/list-channel.client.ts)): the client keeps one per list and returns it even while it's being left, so home leaving as a list opened would have cut that list off.

**"New" markers last the whole visit.** The loader marks items changed since the user's previous view, then records this view. So every reload after opening (the channel's first join, a save, another member's change) finds nothing newer than the open itself, and would clear the markers moments after they appear. `list.tsx` therefore keeps the visit's marked ids in state and only adds each load's `newItemIds` to them. Another list, or opening this one again, starts afresh. Your own changes never mark items (see `isUnread`).

**"New" markers last the whole visit.** The loader marks items changed since the user's previous view, then records this view. So every reload after opening (the channel's first join, a save, another member's change) finds nothing newer than the open itself, and would clear the markers moments after they appear. `list.tsx` therefore keeps the visit's marked ids in state and only adds each load's `newItemIds` to them. Another list, or opening this one again, starts afresh. Your own changes never mark items (see `isUnread`).

### App icons

Home-screen icons and the favicon are generated from one master image, `apps/react-router/public/icons/icon.png`, by `@vite-pwa/assets-generator` (`pnpm generate-pwa-assets`, configured in [pwa-assets.config.ts](apps/react-router/pwa-assets.config.ts)). The outputs are committed, and the manifest and `<head>` links are hand-maintained to match, because the manifest is a hand-written file and `<head>` is rendered by React Router, not by the plugin's HTML injection. The generator produces a **maskable** icon (glyph padded into Android's safe zone, on the theme colour) and an opaque `apple-touch-icon`, because iOS fills transparent touch icons with black. [pwa.spec.ts](packages/specs/integration-tests/pwa.spec.ts) checks the icons load and are opaque. The original export had its alpha scaled to ~6%, which made the installed icon nearly invisible.

### Default list on launch

Each list row on home has a ☆/★ toggle that picks the list the installed PWA opens into. The manifest's `start_url` is `/?launch`; home's loader always redirects that URL away — to the starred list if it still exists, otherwise to plain `/` — so later revalidations of home never re-trigger it. Existing installs must be removed and re-added once to pick up the new `start_url` (Safari's "Add to Dock" snapshots the manifest at install time, so the default can't be expressed by rewriting the manifest per user).

**iOS ignores `start_url`.** iOS home screen apps open at `/` (or wherever the page was when added), so `?launch` never arrives. The home `clientLoader` therefore also treats a load as a launch when the app is running standalone (`display-mode: standalone` or iOS's `navigator.standalone`), the document was opened fresh (`PerformanceNavigationTiming.type === "navigate"`, so not a pull-to-refresh reload) at `/`, and it's the first home load of that document (`apps/react-router/app/lib/standalone-launch.client.ts`). It then redirects to `/?launch` so the existing server/offline paths resolve the starred list. In-app navigation back to home is client-side and never counts. This also covers installs made before `start_url` changed, with no reinstall.
**Why a cookie, not a DB column:** "what opens when I click the Dock icon" is a per-device choice, and a cookie is readable by the server before render with no extra query or migration. It's set by the action via `Set-Cookie` (server-set cookies aren't subject to Safari's 7-day cap on script-writable storage), stored by list id (survives renames), and re-issued with a fresh 400-day `Max-Age` on every launch. It's deliberately not `HttpOnly`: offline, the home `clientLoader` reads `document.cookie` and performs the same redirect against the IndexedDB snapshot, and an offline star toggle writes `document.cookie` directly. The service worker's page cache strips the `launch` param from its cache key so an offline launch still finds the cached `/` HTML. Helpers live in `apps/react-router/app/lib/default-list.ts`, built on React Router's `createCookie` — unsigned, because a signing secret can't ship to the client that reads it offline. (Supabase's auth cookies stay on `@supabase/ssr`'s parse/serialize: that library owns their format and chunking.)

### Error boundaries & network-down UX

Every route's error boundary funnels network/server failures through one shared check — `isNetworkOrServerError` (`apps/react-router/app/lib/network-error.ts`): a `fetch()` that never got a response (`TypeError`), or a 5xx bubbled up as a route error response — and one shared presentational component, `ErrorState` (`apps/react-router/app/components/error-state/`), instead of each boundary reinventing "is this a dead server or a real bug." Home and list use it directly for their own errors; `root.tsx`'s boundary checks it before falling into its generic "something went wrong" branch, so any route with no offline handling of its own (auth, `/sign-ups`, `/config/:list`) still shows a friendly, retryable message — not a raw `Failed to fetch` — when a client-side (SPA) navigation fails because the app's own server, not just the user's connection, is unreachable.

This is deliberately separate from the service worker's `offline.html` fallback above: the SW only intercepts full/hard navigations, never React Router's in-app `.data` fetches (see "Why not a service worker that fabricates `action` responses" above) — so SPA-navigation failures on routes outside the offline feature's scope had no graceful handling before this existed, regardless of whether the user was offline or the server was simply down. `ErrorState` also distinguishes the two cases via `navigator.onLine` ("You're offline." vs "Couldn't reach the server.") for messaging consistency with `offline.html`'s tone, without depending on `OnlineStatusProvider` (scoped to the authenticated app layout, and not necessarily mounted when an error boundary above it renders). Its "Cancel" action navigates back (or home, if there's no history), since home and list both have offline caches to land on.

**The root loader must never take down an offline-capable route.** The root loader revalidates on client navigations, and `root.tsx`'s offline `shouldRevalidate` guard only helps once `navigator.onLine` has flipped — on a real device there's a window where the connection is gone but the browser still reports online. A failed root fetch there would hit the root error boundary and replace home/list's cached data with the error modal. So `root.tsx` has a `clientLoader` that swallows network/5xx failures (its only payload is a flash toast). `isNetworkOrServerError` also matches each engine's fetch-failure wording (Safari's is "Load failed", which contains no "fetch").

### Authentication (Supabase)

The `/auth/confirm` route handles all Supabase email verification links. It exchanges the OTP token, then redirects:

- `type=recovery` or `type=invite` → `/set-password` (user sets a password)
- All other types (e.g. `signup`) → `/`

**Required Supabase dashboard configuration:**

In **Authentication → Email Templates**, update the link href for each template:

**Reset Password:**

```html
<a href="{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery">Reset Password</a>
```

**Invite User:**

```html
<a href="{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=invite">Accept Invite</a>
```

**Confirm Signup** (if email confirmation is enabled):

```html
<a href="{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=signup">Confirm your email</a>
```

In **Authentication → URL Configuration**, add to **Redirect URLs**:

```
https://shorpin.matthewbalaam.co.uk/auth/confirm
https://shorpin.matthewbalaam.co.uk/set-password
```

Set **Site URL** to your deployment URL (e.g. `https://shorpin.matthewbalaam.co.uk`).

**Only a definitive auth failure logs the user out.** Access tokens last an hour, so the first request after a long offline spell always has to refresh the session server-side (`supabaseMiddleware`), and every loader calls `getUser()` (`requireUser`). Both used to redirect to `/login` on _any_ failure — including a network blip, timeout, 5xx or rate limit from Supabase auth, where supabase-js has deliberately left the session cookies intact. Those now throw a `503` instead (`isTransientAuthError` / `authUnavailable` in `apps/react-router/app/lib/supabase.server.ts`); home and list clientLoaders already fall back to their IndexedDB copy on any 5xx, so the user stays on their data and the next request retries. Only rejections that mean the session is really gone (e.g. `refresh_token_already_used`, `session_not_found`) redirect. Every forced redirect, and every transient 503, is recorded via `Sentry.logger` with the auth error `code`/`status`, since the middleware's `console.log` lines don't reach Sentry.

### Database (Supabase)

**Available Scripts:**

- `pnpm db:push` - Push migrations to the database
- `pnpm db:migrate` - Run pending migrations
- `pnpm db:reset` - Reset database (destructive)

**Type Generation:**

No script configured. Generate types manually with:

```bash
pnpx supabase gen types typescript --local > packages/database/database.types.ts
```

**Testing the SQL:** the mock imitates `mutate_list` rather than running it, so it can hide a bug in the real one. `packages/database` runs every migration in an in-process Postgres (PGlite, with a stub for the parts of Supabase's `auth` schema they use) and tests the functions there, as signed-in users with row-level security on. `pnpm test:unit` includes them.

**Schema:**

- `lists` - Shopping lists with name, slug, state, theme colors
- `list_items` - Items belonging to lists with value, state, sort_order

**Keep-Alive:**

The e2e Supabase project is on the free tier, which auto-pauses after ~7 days
without database activity. `.github/workflows/supabase-keepalive.yml` runs
daily (`pnpm keepalive:supabase`) and inserts then immediately deletes a
marker row (`keepalive@shorpin.invalid`) in `waitlist`. It has to be a write:
two earlier versions, an `/auth/v1/health` ping and a daily anon-keyed
`/rest/v1/lists` read, both returned 200 every day while Supabase kept sending
pause warnings. Writing needs `E2E_SUPABASE_SERVICE_ROLE_KEY` (anon can insert
into `waitlist` but not delete), scoped to the test project only, alongside
`E2E_SUPABASE_URL`. The run log prints the project ref so you can confirm
which project was hit.

### Visual snapshot tests

Each route's integration spec has a `@visual` test that screenshots the page with Playwright's `toHaveScreenshot`, next to that route's other tests. Two extra Playwright projects run only the `@visual` tests: `iphone-pro-max` (iPhone 17 Pro Max in WebKit) and `laptop` (1440×900 in Chromium). The `desktop` and `touch` projects skip them. See [integration-tests/README.md](packages/specs/integration-tests/README.md#visual-snapshots).

- **Local only for now.** Font rendering differs between operating systems, so the committed baselines (suffixed `-darwin`) only match on macOS. The visual projects are left out when `CI` is set. Running them in CI needs a pinned Docker image to generate and compare baselines in.
- **Per-test data the screenshots can rely on.** Each test's user emails come from a uuid derived from its test id, so they're the same on every run. The mock narrows users and waitlist entries to the requester's uuid ([mocks/scope.ts](packages/mocks/scope.ts)), so modals that list "everyone" only show that test's data, even with tests running in parallel.

### WebKit behaviour tests

Integration tests run in Chromium (`desktop`), which hides some bugs real iPhones hit. For example, Chromium's scroll anchoring masks a scroll position clamped when the list briefly shrinks. Tag a test `@webkit` to also run it in the `webkit` project (iPhone 17 Pro Max in WebKit). Unlike the visual projects, it runs in CI, since it compares behaviour rather than pixels.

### CI Playwright container version

The `integration` and `e2e-supabase` jobs run inside the
`mcr.microsoft.com/playwright` Docker image, which bundles a specific browser
build. That build must match the `@playwright/test` version installed from
the pnpm catalog, or tests fail with `browserType.launch: Executable doesn't
exist`. Rather than hardcoding the image tag in both jobs (and re-breaking it
on every Dependabot Playwright bump), a `playwright-version` job reads
`@playwright/test` from the catalog in `pnpm-workspace.yaml` and both jobs consume its output as
`needs.playwright-version.outputs.image` — the container tag always tracks
whatever version is actually installed.

Don't pin `playwright-core` in `pnpm.overrides`. Dependabot doesn't move the
pin when it bumps the catalog, so `playwright-core` stays behind and asks for a
browser build the new image doesn't have. Without a pin,
`@axe-core/playwright`'s loose `playwright-core` peer resolves to the copy
`@playwright/test` uses.

### CI secrets on Dependabot PRs

Workflow runs triggered by `dependabot[bot]` only receive secrets from the
Dependabot secrets store — never repository Actions secrets or environment
secrets, even after an environment approval. So the three `E2E_SUPABASE_*`
API secrets used by `e2e-supabase` are mirrored into the Dependabot store, and
Dependabot PRs run the full E2E suite with no manual step. Rotating those keys
means updating both copies. `E2E_SUPABASE_DB_PASSWORD` is the exception (see
below): it's only in the Actions store.

`e2e-supabase` pushes the PR's pending migrations to the e2e project before it
runs the tests (`E2E_SUPABASE_DB_PASSWORD`; the project ref comes from the
subdomain of `E2E_SUPABASE_URL`), so the
tests always run against the schema the PR's code expects. Dependabot PRs skip
that step, and the preflight doesn't require the password for them: they only
bump dependencies, so they test against the schema maintainers' PRs have
already pushed, and the database password stays out of the Dependabot store. It connects the
same way `migrate-prod` does. If the e2e project is in a different region,
set the `E2E_SUPABASE_POOLER_HOST` repository variable. A migration from a PR
that's closed unmerged stays applied to the e2e project, which is acceptable
only because that project never holds real data.

Only the E2E project's secrets are mirrored. Prod secrets
(`SUPABASE_PROJECT_REF`, `SUPABASE_DB_PASSWORD`) are only needed by
`migrate-prod` on `main` and stay out of the Dependabot store. The trade-off
of no approval gate is that a compromised dependency could read the E2E
project's service-role key, so that project must never hold real data.

The `secret-preflight` job checks the `E2E_SUPABASE_*` secrets on every PR
(including the migration password) and posts a PR comment naming any that are
missing.

### Performance Instrumentation

The app includes lightweight client-side telemetry to help diagnose slow pages and route transitions:

- Web vitals tracked in the browser: `TTFB`, `FCP`, `LCP`, `CLS`, `INP`
- Route transition timing tracked in `apps/react-router/app/root.tsx` using React Router navigation state
- Metrics are sent to `POST /perf` via `navigator.sendBeacon` with a `fetch(..., { keepalive: true })` fallback
- Server-side processing currently logs only slow metrics to reduce noise

Implementation files:

- Client metrics collection: `apps/react-router/app/lib/performance.client.ts`, dynamic-imported by `root.tsx` after hydration rather than shipped with the root route. Its observers use `buffered: true`, so entries from before it loads aren't lost
- Metric ingestion route: `apps/react-router/app/routes/perf.ts`

### Deferred Sentry (client)

The client Sentry SDK (~60 KB gzipped with tracing, plus ~40 KB for replay when it loads) is kept off the critical path. Nothing imports `@sentry/react-router` statically on the client:

- `apps/react-router/app/lib/monitoring.client.ts` is the only entry point. `initMonitoring()` runs after `hydrateRoot` and dynamic-imports `apps/react-router/app/lib/sentry.client.ts` once the browser is idle (`requestIdleCallback`, 3s timeout).
- Uncaught errors and unhandled rejections before then are queued by early `window` listeners, and `reportError()` (used by the root `ErrorBoundary`) queues too; the queue is flushed into Sentry once it initialises.
- `sentry.client.ts` uses named imports so the dynamic chunk still tree-shakes. Don't `await import("@sentry/react-router")` directly — the namespace import pulls in every integration.
- There's deliberately no `manualChunks` rule for `@sentry/`: it dragged `react` into the Sentry chunk, which made the entry import it eagerly.
- Session replay is a chunk of its own ([sentry-replay.client.ts](apps/react-router/app/lib/sentry-replay.client.ts)), dynamic-imported by `sentry.client.ts`: at init for the 10% of sessions recorded from the start, and otherwise on the session's first error event (`afterSendEvent`), from where it records the rest of the session.
- The chunks are precached by the service worker like any other asset, so it works offline. Sentry's CDN `lazyLoadIntegration()` isn't used for that reason.

Trade-offs: the pageload trace starts late, and an error's replay starts at the error, without the lead-up Sentry's on-error buffer would keep (that buffer needs replay loaded in every session from the start). Errors are captured either way. Server-side Sentry (`entry.server.tsx`, `instrument.server.mjs`) is unaffected.

### Page header

Each page under the app layout renders its own [`<PageHeader>`](apps/react-router/app/components/page-header/page-header.tsx), passing its actions (Sign out and pending sign-ups on home; Style, Colours and Group on a list). The layout used to render the breadcrumbs, with each page's actions placed separately in the same grid cell, so neither made room for the other and a long list name ran under the buttons.

- The breadcrumbs and actions share one flex row. The current page's title shrinks and truncates with an ellipsis. The actions take the rest of the row, but never less than their icon-only width.
- The actions are a size container. Below a threshold they show icons only, as square buttons. Each one wraps its text in `<ActionLabel>`, which is visually hidden then, so it stays the control's accessible name.
- The threshold is fixed per header (`compactBelow`) because a container query can't read its content's width. Each is set to what that header's labelled actions need in the widest app style (brutalist): 15rem for home's two, and 27rem for the list's Style, Colours and Group.

### Notifications

Notifications open a panel in the page grid's `notifications` row, between the breadcrumbs and the content, rather than floating over the page. It shows the newest one with a count of the rest. Successes are confirmations, so they clear themselves after 5s, with a small clock showing the time left. The countdown starts when the panel first shows one, so a success queued behind a newer notification waits its turn rather than clearing unseen; once started it keeps going even if covered, so one already seen doesn't come back later. It pauses while the panel is hovered or focused: the store stops its timers and keeps their time left, and the clock's CSS animation pauses with them (it starts part way through for one that's come back to the front). Everything else, and anything with an action (e.g. "Reload"), stays until the user clears it ("Clear", or "Clear all" when there's more than one). Showing one that's already queued (same `id`, which defaults to its type and message) moves it to the front instead of stacking a copy.

- Call `toast.*` from `~/lib/toast` anywhere: loaders' flash messages (`remix-toast`, shown by the app and auth layouts), client actions and effects. It's a small external store, read by `<Notifications>` ([app/components/notifications](apps/react-router/app/components/notifications)) with `useSyncExternalStore`.
- Anything that says "You're offline" takes the id `OFFLINE_NOTIFICATION`. Reconnecting dismisses it, as it would otherwise wait for the user behind "Back online" and reappear once that clears itself.
- It replaced Sonner, which floated toasts over the page, had to be lazy-loaded to stay off the critical path, and dropped toasts emitted before its `<Toaster>` mounted. The store has nothing to load and holds notifications until the panel reads them.
- The panel animates `grid-template-rows` between `0fr` and `1fr` (skipped for reduced motion), and keeps the last notification on screen until the closing animation ends. Its `role="status"` region is always rendered, so screen readers announce new notifications.

## Deployment

Built as a Docker image (`Dockerfile`) and deployed via Coolify, which fronts
the container with a Traefik reverse proxy that terminates TLS and forwards
plain HTTP plus `X-Forwarded-Proto: https` / `X-Forwarded-Host`.

Each push to `main` deploys every app in [deploy/apps.json](deploy/apps.json)
marked `deploy: true`. For each one it builds the root `Dockerfile` with
`APP=<app>`, pushes the app's `image` as `:latest`, triggers the Coolify
webhook in the secret its `coolifyWebhookSecret` names, and smoke tests the
result ([ci.yml](.github/workflows/ci.yml) `deploy`, below). React Router keeps
`ghcr.io/mattybalaam/shorpin` and `COOLIFY_WEBHOOK_URL`, so its Coolify app
needs no change. Each app's deploys run one at a time (`concurrency:
production-<app>`): they share the `:latest` tag and the Coolify app, so two
merges close together raced and production could end up on the earlier commit. A
merge landing while one deploy runs and another waits replaces the waiting one,
so `main`'s latest commit still ships.

Jobs that run once per app (prod `deploy` and the preview jobs) have a matrix
of app names only, and read each app's settings from a `config` output keyed by
name (`fromJSON(needs.apps.outputs.config)[matrix.app].image`). GitHub's default
job name then reads `deploy (react-router)`. A skipped matrix job never
evaluates a `name:` template, so a custom name showed as
`deploy (${{ matrix.app.name }})`. With no custom name it shows as plain
`deploy`. A matrix of whole app objects without a `name:` would list every
field in the job name.

**Smoke test.** During a rollout Coolify can have the old and new containers
serving at once. A page from the new build then asks the old container for
scripts it doesn't have and gets an HTML 404. So the job waits for
`https://<host>/version` to report the commit 20 times in a row, not once,
then checks that a login POST passes the origin check, and opens `/login` in
Chromium ([packages/specs/deploy](packages/specs/deploy)). That fails on an
uncaught error, on a script that's missing or isn't JavaScript, or if the page
doesn't hydrate. Run it against any deployment with
`APP_URL=https://<host> pnpm test:deploy`. It reports a bad deploy; it doesn't
protect visitors during the rollout. Sticky sessions do
([docs/coolify-setup.md](docs/coolify-setup.md)).

**Adding an app's deployment:**

1. Add a Coolify app (Docker Image build pack) for the app's image, with its
   domain, e.g. `https://html.shorpin.matthewbalaam.co.uk`. The DNS wildcard
   for previews already covers it.
2. Add its deploy webhook URL as a repo secret, e.g. `COOLIFY_HTML_FIRST_WEBHOOK_URL`.
3. Add the app to `deploy/apps.json` with that `host`, an `image` such as
   `ghcr.io/mattybalaam/shorpin-html-first`, the secret's name, and
   `deploy: true`.

Its CSRF origin check must allow its own host; the `*.shorpin.matthewbalaam.co.uk`
wildcard below covers every subdomain.

### Forwarded-proto / action origin validation

React Router 8.3.1 added an action-origin CSRF check: a POST to a UI route is
rejected (sanitised `400`) unless its `Origin` header matches the origin of
`request.url`. The server must therefore reconstruct `request.url` with the
_external_ scheme and host, not the proxy's internal `http://…`.

`react-router.config.ts` sets `allowedActionOrigins` to the public host(s) as a
safety net. The durable fix is a custom server that trusts the proxy headers so
`request.url` is correct for every host (including preview deployments) without
an allow-list entry — see the follow-up PR that replaces `react-router-serve`.

### Staging

`https://staging.shorpin.matthewbalaam.co.uk` runs any branch, deployed by hand
from Actions → "Deploy staging" (or `gh workflow run deploy-staging.yml -f ref=<branch>`).
[deploy-staging.yml](.github/workflows/deploy-staging.yml) builds the branch
with its own Dockerfile, pushes `ghcr.io/mattybalaam/shorpin:staging`, and
triggers the staging app's Coolify webhook. It then waits for `/version` to
report the branch's commit.

- **Its own origin, not a path under prod:** IndexedDB, Cache Storage, the
  service worker and cookies are per origin, so a subdomain keeps staging's
  offline data, caches and session apart from prod's. Both apps use the same
  IndexedDB database and cache names, so a path would mix them.
- **The e2e Supabase project, not prod.** The workflow pushes the branch's
  migrations there first, as PR runs do. Its data is throwaway: the e2e suite
  resets it, so sign in with an account in that project.
- **No Sentry:** the build has no `VITE_SENTRY_DSN`, so staging errors don't
  land in prod's project.
- **Origin checks:** `allowedActionOrigins` (above) covers the staging host with
  its `*.shorpin.matthewbalaam.co.uk` wildcard. A branch on TanStack Start
  needs it in its CSRF middleware's allowed origins instead.
- **Setup:** the `STAGING_URL` variable and `COOLIFY_STAGING_WEBHOOK_URL`
  secret (the workflow reuses `COOLIFY_TOKEN`), and a Coolify app for the
  `:staging` image.

### PR preview deployments

Previews are opt-in. Every PR gets a comment from
[preview.yml](.github/workflows/preview.yml) with a **Deploy a preview of this
PR** checkbox. Ticking it has Coolify build the PR from Git and deploy it at
`https://<pr>.shorpin.matthewbalaam.co.uk` (wildcard DNS
`*.shorpin.matthewbalaam.co.uk` → the Coolify host). The comment then shows the
link. Later pushes rebuild it while the box stays ticked, unticking it removes
the preview, and closing the PR removes it too. Previews default to the mock
backend, so they can't touch real data and need no per-PR database or Auth
redirect setup. They can also offer the e2e **test** Supabase project, picked
on the login page, with a one-click user per preview.

- **Built on the Coolify host, unlike production.** Its layer cache is on its
  own disk, so a code change is live 45 to 75 seconds after the build starts,
  even in a new PR, against about 155 when Actions built an image for the
  host to pull. A dependency change still takes about 3 minutes. This relies
  on the Dockerfile's cached dependencies stage and on the **Advanced**
  settings below. Previews were built in CI for a while (#200) because the
  host's old HDDs took up to an hour.
- **Builds share the host with production.** That's one more reason for the
  checkbox. Production answered normally during one build; several at once
  haven't been tested, so keep the server's **Concurrent builds** low.
- **Commit details.** Coolify passes the commit as `SOURCE_COMMIT` and the PR
  as `COOLIFY_BRANCH` (`pull/<n>/head`), and the Dockerfile turns them into
  `VITE_GIT_HASH` and `VITE_PR_NUMBER`. The workflow waits for `/version` to
  show the commit, so a branch whose Dockerfile predates this fails with a
  message to merge main. `/version` has no commit date or branch name in
  previews.
- **One build per commit.** Coolify reuses the image it already has for a
  commit, so after changing a build variable or setting there, push a new
  commit; ticking the box again isn't enough.
- **Opt-in, from a checkbox.** Most PRs don't need a preview, so none are
  built until someone asks. A ticked box is an edit to the bot's comment
  (`issue_comment`), which runs main's copy of `preview.yml` with the repo's
  secrets, so the workflow only acts for senders with write access, and only
  for PRs from this repo. Edits the workflow itself makes with
  `GITHUB_TOKEN` don't start new runs. The box's state is the only record of
  whether a PR wants a preview, so there's no label to keep in step.
- **Dependabot.** The comment is posted on its PRs too, and ticking the box
  works: the edit is yours, so the run gets secrets. Dependabot's own pushes
  run without secrets and can't rebuild, so the comment asks you to untick and
  tick again after a Dependabot rebase.
- **One build per preview at a time.** The deploy, remove and close jobs share
  the concurrency group `preview-<pr>-<app>`, so a newer push, an untick or
  the PR closing cancels a build still running, and a cancelled build can't
  bring a removed preview back. A cancelled run cancels its Coolify build too.
- **Per app.** An app gets previews when its entry in
  [deploy/apps.json](deploy/apps.json) has a `preview` object: the host
  (`{pr}` stands for the PR number) and the UUID of its Coolify previews app.
- **By hand.** Actions → "Preview" → Run workflow with a PR number deploys a
  preview without the comment.

#### One-time setup

1. **A previews app.** In Coolify, add an application from the GitHub repo
   (through Coolify's GitHub App) with the **Dockerfile** build pack. It exists
   only to hold the previews; don't deploy the app itself. Put its UUID in the
   app's `preview.coolifyApp` in `deploy/apps.json`.
2. **Advanced settings.** Under **Advanced**:
   - Turn on **Preview Deployments**.
   - **Build cache:** "Use Docker build cache".
   - **Build arguments:** "Managed manually in Dockerfile". Otherwise Coolify
     puts each PR's URL and branch at the top of every stage, and a new PR
     can't reuse another's layers.
   - **Source commit availability:** "Available during build". Coolify warns
     that this breaks the cache, but with the setting above only the app
     build reads it, and that reruns for every commit anyway.
3. **Domains.** Under **Preview Deployments**, set the URL template to
   `{{pr_id}}.shorpin.matthewbalaam.co.uk` rather than the default
   `{{pr_id}}.{{domain}}`, and keep it the same as the `host` in
   `deploy/apps.json`. The `*.shorpin.matthewbalaam.co.uk` entry in
   `allowedActionOrigins` (`react-router.config.ts`) matches a single label
   only; change all three together. Another app's previews need their own
   previews app with a template such as
   `{{pr_id}}-html.shorpin.matthewbalaam.co.uk`, which stays one label deep.
   Also give the app itself an `https://` domain, such as
   `https://previews.shorpin.matthewbalaam.co.uk`, in place of the
   `http://…sslip.io` one Coolify generates, and turn on its protocol
   redirect. A preview's domain takes its scheme from the app's, so with an
   `http://` domain Traefik routes previews over HTTP only: the HTTPS host
   gets Traefik's default certificate and "Site not available", and the
   workflow's wait for `/version` times out. A preview keeps the domain it
   was created with, so after changing this, edit any existing preview's
   domain under **Preview Deployments** and redeploy it.
4. **Wildcard DNS.** Add an `A` record for `*.shorpin.matthewbalaam.co.uk`
   pointing at the same public IP as the production domain. Traefik requests a
   Let's Encrypt certificate per preview host over HTTP-01, so no wildcard
   certificate is needed.
5. **Variables.** Under **Environment Variables → Preview Deployments**, add:
   - Build time: `BUILD_SCRIPT=build:preview`, and the e2e test project's
     `VITE_TEST_SUPABASE_URL` and `VITE_TEST_SUPABASE_PUBLISHABLE_DEFAULT_KEY`.
     Another app's previews also need `APP`.
   - **Runtime only**, never `VITE_`-prefixed: `TEST_SUPABASE_SERVICE_ROLE_KEY`,
     the test project's service role key, for the one-click preview user. A
     wrong key shows as "Invalid API key" on the one-click sign-in.

   Don't add `VITE_SUPABASE_*` or `VITE_SENTRY_DSN`: previews must never point
   at production or report to its Sentry project. The app's **Production**
   variables are unused, since the app itself is never deployed.

6. **Repo settings.** Add the `COOLIFY_API_URL` variable (the Coolify
   dashboard's URL) and the `COOLIFY_PREVIEW_TOKEN` secret: a Coolify API
   token with **deploy** (start and cancel builds), **read** (see that a build
   failed, instead of waiting the full 15 minutes) and **delete** (remove
   previews). If you can, limit it to the previews app. It's separate from
   production's deploy-only `COOLIFY_TOKEN`.
7. **No automatic builds.** Only the workflow should start previews. If one
   appears without its box ticked, Coolify's GitHub App is receiving pull
   request events: turn those off in the App's settings on GitHub.

#### Choosing the backend

[app/lib/supabase-backend.ts](apps/react-router/app/lib/supabase-backend.ts) holds both
configs. A preview build with `VITE_TEST_SUPABASE_*` set shows a **Backend**
choice on the dev login page: **Mock** or **Supabase test project**. Other
builds compile the choice out and use `VITE_SUPABASE_*` as before.

- **The choice is a `shorpin-backend` cookie**, set by the login action.
  [supabase.server.ts](apps/react-router/app/lib/supabase.server.ts) reads it for every
  request's client, and [supabase.client.ts](apps/react-router/app/lib/supabase.client.ts) for
  realtime, so it isn't `HttpOnly`. The action signs in with a client for the
  chosen backend, since the request's cookie still names the old one.
- **Sessions don't mix.** Supabase names its session cookie after the project
  (`sb-<ref>-auth-token`), so each backend keeps its own, and the middleware
  only reads the one for the backend the cookie names.
- **Switching reloads.** Signing in to a different backend from last time
  answers with `redirectDocument`, so the realtime module is evaluated again
  for the new project.
- **The mocks pass the test project through.** The mock handlers match any
  host (`*/rest/v1/…`), so `entry.server.tsx` puts a `passthrough()` handler
  for the test project's URL first.
- **Quick-login is mock-only**: its seeded users don't exist in the test
  project.
- **"Mocks enabled" banner.** While a preview build answers from the mock, a
  small fixed pill at the top of every page says so, so a deployed preview
  can't be mistaken for real data. The root loader works it out from the
  backend cookie (`mocksBanner` in
  [supabase-backend.ts](apps/react-router/app/lib/supabase-backend.ts)). It ignores clicks, and
  its colours are fixed rather than themed. Local mock builds (`pnpm dev`, the
  integration tests) don't show it, so the visual snapshots don't change,
  unless the mock has been slowed down.
- **Slow backend.** The dev login page can also slow down the mock's answers,
  for one browser at a time. See
  [docs/mocking.md](docs/mocking.md#simulating-a-slow-backend).

#### Preview users

With `TEST_SUPABASE_SERVICE_ROLE_KEY` set, choosing the test project also
shows **Preview users**: the test project's counterparts of the mock's
quick-login users. Each preview gets its own pair, named after its host:
`<pr>.shorpin…` has `preview-<pr>@test.invalid` (owner) and
`preview-<pr>-collab@test.invalid` (collaborator).

- **Seeded like the mock.** The first sign-in creates both users and gives
  them the mock's lists, items and sharing (the owner's Shopping list is
  shared with the collaborator). Both seeds read
  [mocks/seed-data.ts](packages/mocks/seed-data.ts), so they can't drift apart.
  `lists.slug` is unique across the project, so seeded slugs get the preview's
  label as a suffix (`shopping-172`). Seeding only happens when the owner is
  new. If it fails, the new users are deleted again, so the next sign-in
  starts over instead of finding a half-seeded account.
- [preview-user.server.ts](apps/react-router/app/lib/preview-user.server.ts) creates the users
  with `admin.createUser` (already confirmed); the profile trigger adds their
  profiles. Sign-in needs no password: the admin API generates a magic-link
  token (nothing is emailed) and `verifyOtp` exchanges it for session
  cookies.
- The key is only read from `process.env` on the server, and the module is
  only loaded in preview builds that offer the test project.
- The cleanup workflow (see [Preview behaviour](#preview-behaviour)) deletes
  both users when their PR closes. The pair from the old `demo.` deployment
  (`preview-demo@…`) isn't tied to a PR, so delete it by hand.

#### Preview behaviour

- `build:preview` starts MSW inside the server (`entry.server.tsx`), which
  seeds the same in-memory data as `pnpm dev`. Sign in on `/login` with the
  quick-login shortcuts (any password works).
- **Production dependencies only.** `build:preview` bundles `msw` into the
  server (`ssr.noExternal` in `vite.config.ts`), so the image installs
  `--prod` like production. A preview's `pnpm deploy` copies about 150
  packages instead of about 780, which keeps the image small and
  the build's slowest step short. msw's interceptors load `llhttp.wasm` from beside their own module, a
  path the bundler can't follow, so a small plugin in `vite.config.ts` emits
  it next to the chunk that ends up with that code. CI's `pnpm-deploy` job
  starts a preview build from a `--prod` install, so an msw upgrade that
  needs another file fails the PR instead of the preview.
- Point the app's health check at `/version`. `/health` is behind the auth
  middleware and redirects to `/login`, which Coolify counts as unhealthy.
- Data resets whenever the container restarts.
- Realtime is not mocked, so collaborative live updates only work on the
  test project. See [docs/mocking.md](docs/mocking.md).
- Each preview is a running container on the Coolify host, so untick the box
  or close stale PRs to free memory.
- When a PR closes,
  [preview-cleanup.yml](.github/workflows/preview-cleanup.yml) removes its
  preview, and deletes its preview users, `preview-<pr>@test.invalid` and
  `preview-<pr>-collab@test.invalid`, from the e2e test project, if the
  preview created them. It uses the `E2E_SUPABASE_*` repo secrets, and
  deleting a user cascades to its profile, lists and memberships. It runs
  on `pull_request` (closed), not `pull_request_target`: GitHub blocks
  `pull_request_target` on public repos by default, and nothing here needs
  it. Its checkouts take `main`'s scripts, never the PR's code. Each part
  checks for its secrets first and skips with a notice without them, so a
  run with nothing to do passes and says so instead of failing:
  - Fork PRs get no secrets, but they never get previews or users either.
  - Dependabot PRs get the Dependabot store, which has `E2E_SUPABASE_*`
    (see [CI secrets on Dependabot PRs](#ci-secrets-on-dependabot-prs)) but
    not `COOLIFY_PREVIEW_TOKEN`, so their users are deleted but a preview
    isn't removed. Run the workflow by hand (Actions → Preview Cleanup →
    Run workflow, with the PR number): a manual run has every secret.
  - A PR without a preview or preview users gets a "nothing to remove"
    notice.
  - The manual run also cleans up after PRs closed while the workflow
    couldn't run.
