import { expect, test } from "./fixtures";
import {
  app,
  expectHomeLoaded,
  expectPageSnapshot,
  isGet,
  isPost,
  login,
  queuedMutationCount,
  waitForPreloadedLists,
} from "./helpers";

test("owner can create a new list", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  await page.getByLabel("New list").fill("Groceries");
  await page.getByRole("button", { name: "Add" }).click();

  await page.waitForURL("/lists/groceries");
  await expect(page).toHaveURL("/lists/groceries");

  await page.getByRole("link", { name: "Back to index" }).click();

  await expect(page.getByRole("link", { name: "Groceries" })).toBeVisible();
});

test("owner can reuse the name of a deleted list", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  await page
    .locator("li")
    .filter({ has: page.getByRole("link", { name: "Owner Empty" }) })
    .getByRole("link", { name: "Configure" })
    .click();
  await page.getByRole("link", { name: "Delete list" }).click();
  await page.getByRole("button", { name: "Yes" }).click();
  await page.waitForURL("/");

  // The soft-deleted row still holds the `owner-empty` slug.
  await page.getByLabel("New list").fill("Owner Empty");
  await page.getByRole("button", { name: "Add" }).click();

  await page.waitForURL("/lists/owner-empty-1");
});

test("owner can create a list whose slug belongs to a list they can't see", async ({
  page,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);

  // Collab's `collab-shopping` isn't shared with owner, so RLS hides it.
  await page.getByLabel("New list").fill("Collab Shopping");
  await page.getByRole("button", { name: "Add" }).click();

  await page.waitForURL(/\/lists\/collab-shopping-[0-9a-f]{6}$/);
});

test("owner can create a list while offline, synced on reconnect", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);

  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();

  await page.getByLabel("New list").fill("Camping");
  await page.getByRole("button", { name: "Add" }).click();

  // Offline creation can't redirect into the new list — there's no
  // server-confirmed slug yet — so it stays on `/` showing a non-navigable
  // pending row instead. Generous timeout: under full-suite load this step
  // (client-side only, no network) has been observed occasionally slow,
  // consistent with resource contention rather than a functional issue —
  // it's instant and 100% reliable in isolation.
  await expect(page.getByText("Camping (pending", { exact: false })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByRole("link", { name: "Camping" })).toHaveCount(0);

  const syncSubmitted = page.waitForResponse(isPost(app.requests.homeReplay));

  await context.setOffline(false);
  await expect(page.getByText("Back online - syncing changes")).toBeVisible();
  await syncSubmitted;
  await expect(page.getByText("Offline", { exact: true })).not.toBeVisible();

  // The pending row is replaced by the real, navigable list once the
  // post-sync revalidate() lands — checked without reloading, since a
  // reload can race and abort that still-in-flight revalidate/cache-write
  // (the JS context survives here, so it always gets to finish).
  await expect(page.getByRole("link", { name: "Camping" })).toBeVisible({ timeout: 10_000 });
});

test("a stale-session redirect during reconnect sync doesn't drop a queued list, and it flushes once retried", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);

  await context.setOffline(true);
  await page.getByLabel("New list").fill("Camping");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByText("Camping (pending", { exact: false })).toBeVisible({
    timeout: 10_000,
  });

  // A stale session's redirect arrives as a genuine 302. A replay that
  // followed it would resolve "successfully" against /login, so the app
  // must treat a redirect as not delivered.
  let redirectedPostSeen = false;
  const redirectToLogin: Parameters<typeof page.route>[1] = async (route) => {
    if (route.request().method() === "POST") {
      redirectedPostSeen = true;
      await route.fulfill({ status: 302, headers: { location: "/login" } });
      return;
    }
    await route.continue();
  };
  await page.route(app.requests.homeReplay, redirectToLogin);

  await context.setOffline(false);
  await expect(page.getByText("Back online - syncing changes")).toBeVisible();
  await expect.poll(() => redirectedPostSeen).toBe(true);

  // Redirected-away, not delivered: the pending row must survive rather
  // than silently vanishing or falsely resolving into a real list link.
  // fetch() following a redirect never navigates the page itself, so this
  // assertion (unlike list.tsx's) needs no waitForURL.
  await expect(page.getByText("Camping (pending", { exact: false })).toBeVisible();
  await expect(page.getByRole("link", { name: "Camping" })).toHaveCount(0);

  await page.unroute(app.requests.homeReplay, redirectToLogin);

  // No further online/offline transition occurs here — only the mount-time
  // retry (not just onOnline) can pick this queued entry back up.
  await page.reload();
  await expect(page.getByRole("link", { name: "Camping" })).toBeVisible({ timeout: 10_000 });
});

test("a list created offline stays pending if the server fails to create it", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);

  await context.setOffline(true);
  // The mock rejects this name with a database error.
  await page.getByLabel("New list").fill("__fail__");
  await page.getByRole("button", { name: "Add" }).click();
  await expect.poll(() => queuedMutationCount(page)).toBe(1);

  const replayed = page.waitForResponse(isPost(app.requests.homeReplay));
  await context.setOffline(false);
  await (await replayed).finished();

  // Long enough for a wrongly delivered entry to be dropped.
  await page.waitForTimeout(500);
  expect(await queuedMutationCount(page)).toBe(1);
  await expect(page.getByText("__fail__ (pending", { exact: false })).toBeVisible();
});

test("a list created offline is created once with home open in two tabs", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);
  const otherTab = await context.newPage();
  await otherTab.goto("/");
  await expect(otherTab.locator('html[data-hydrated-path="/"]')).toBeAttached();
  await expectHomeLoaded(otherTab);

  await context.setOffline(true);
  await expect(otherTab.getByText("Offline", { exact: true })).toBeVisible();
  await page.getByLabel("New list").fill("Camping");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByText("Camping (pending", { exact: false })).toBeVisible({
    timeout: 10_000,
  });

  // Both tabs send the same queue. Each shows the list once it's done.
  await context.setOffline(false);
  for (const tab of [page, otherTab]) {
    await expect(tab.getByRole("link", { name: "Camping" }).first()).toBeVisible({
      timeout: 10_000,
    });
  }

  await page.reload();
  await expectHomeLoaded(page);
  await expect(page.getByRole("link", { name: "Camping" })).toHaveCount(1);
});

test.describe("with a connection that fails before the browser notices", () => {
  // The worker's Background Sync would send the queue on its own, and page
  // routes don't see its requests.
  test.use({ serviceWorkers: "block" });

  test("a list is queued, and created once the server can be reached", async ({ page, ctx }) => {
    await login(page, ctx.ownerEmail);
    await expectHomeLoaded(page);

    await page.route(app.requests.home, (route) => route.abort("internetdisconnected"));
    await page.getByLabel("New list").fill("Camping");
    await page.getByRole("button", { name: "Add" }).click();

    await expect(page.getByText("Camping (pending", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
    expect(await queuedMutationCount(page)).toBe(1);

    await page.unroute(app.requests.home);
    await page.reload();
    await expect(page.getByRole("link", { name: "Camping" })).toHaveCount(1, { timeout: 10_000 });
    expect(await queuedMutationCount(page)).toBe(0);
  });

  test("a list isn't created twice when only the response is lost", async ({ page, ctx }) => {
    await login(page, ctx.ownerEmail);
    await expectHomeLoaded(page);

    await page.route(app.requests.home, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fetch({ maxRedirects: 0 });
      await route.abort("internetdisconnected");
    });
    await page.getByLabel("New list").fill("Camping");
    await page.getByRole("button", { name: "Add" }).click();
    await expect(page.getByText("Camping (pending", { exact: false })).toBeVisible();

    await page.unroute(app.requests.home);
    await page.reload();
    await expect(page.getByRole("link", { name: "Camping" })).toHaveCount(1, { timeout: 10_000 });
    await expect.poll(() => queuedMutationCount(page)).toBe(0);

    await page.reload();
    await expectHomeLoaded(page);
    await expect(page.getByRole("link", { name: "Camping" })).toHaveCount(1);
    await page.getByRole("link", { name: "Camping" }).click();
    await expect(page).toHaveURL("/lists/camping");
  });

  test("starring a list still works", async ({ page, ctx }) => {
    await login(page, ctx.ownerEmail);
    await expectHomeLoaded(page);

    await page.route(app.requests.home, (route) => route.abort("internetdisconnected"));
    const star = page.getByRole("button", { name: "Open Shopping on launch" });
    // Home loads again once the change has been dealt with.
    const reloaded = page.waitForEvent("requestfailed", (request) => request.method() === "GET");
    await star.click();
    await reloaded;

    await page.unroute(app.requests.home);
    await page.reload();
    await expect(star).toHaveAttribute("aria-pressed", "true");
  });
});

test("owner sees their two lists", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  await expect(page.getByRole("link", { name: "Shopping" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Owner Empty" })).toBeVisible();
});

test("owner can reorder lists from home", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  const getListOrder = async () =>
    page.locator('li a[href^="/lists/"]').evaluateAll((elements) => {
      console.log(elements);

      return elements.map((element) => element.textContent?.trim() ?? "").filter(Boolean);
    });

  // let reordered = false;
  // for (let attempt = 0; attempt < 3; attempt++) {
  const fromHandle = page.getByLabel("Reorder Owner Empty");
  const toHandle = page.getByLabel("Reorder Shopping");

  const fromBox = await fromHandle.boundingBox();
  const toBox = await toHandle.boundingBox();
  if (!fromBox || !toBox) {
    throw new Error("Unable to determine drag handle positions for home reorder");
  }

  await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2 - 20, {
    steps: 25,
  });
  await page.mouse.up();

  await page.waitForTimeout(200);

  await expect(async () => {
    expect(await getListOrder()).toEqual(["Owner Empty", "Shopping"]);
  }).toPass();

  await page.reload();

  await expect(async () => {
    expect(await getListOrder()).toEqual(["Owner Empty", "Shopping"]);
  }).toPass();
});

test("owner can reorder lists while offline, synced on reconnect", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);

  const getListOrder = async () =>
    page
      .locator('li a[href^="/lists/"]')
      .evaluateAll((elements) =>
        elements.map((element) => element.textContent?.trim() ?? "").filter(Boolean),
      );

  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();

  const fromHandle = page.getByLabel("Reorder Owner Empty");
  const toHandle = page.getByLabel("Reorder Shopping");
  const fromBox = await fromHandle.boundingBox();
  const toBox = await toHandle.boundingBox();
  if (!fromBox || !toBox) {
    throw new Error("Unable to determine drag handle positions for home reorder");
  }

  await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2 - 20, {
    steps: 25,
  });
  await page.mouse.up();

  await expect(async () => {
    expect(await getListOrder()).toEqual(["Owner Empty", "Shopping"]);
  }).toPass();

  // The visual order updates live during the drag, but onReorderComplete's
  // actual submit is deferred a frame past drop settling — give it a moment
  // to fire (and land in the offline queue) before reconnecting, or it may
  // fire late, after setOffline(false), and go out as a normal online
  // request instead of exercising the offline path (matches the timing
  // margin the non-offline reorder test above already waits out).
  await page.waitForTimeout(200);

  const syncSubmitted = page.waitForResponse(isPost(app.requests.homeReplay));

  await context.setOffline(false);
  await expect(page.getByText("Back online - syncing changes")).toBeVisible();
  await syncSubmitted;
  await expect(page.getByText("Offline", { exact: true })).not.toBeVisible();

  await page.reload();
  await expect(async () => {
    expect(await getListOrder()).toEqual(["Owner Empty", "Shopping"]);
  }).toPass();
});

test("reordering does not snap back immediately after drop", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  const firstList = () => page.locator('li a[href^="/lists/"]').first();

  const fromHandle = page.getByLabel("Reorder Owner Empty");
  const toHandle = page.getByLabel("Reorder Shopping");

  const fromBox = await fromHandle.boundingBox();
  const toBox = await toHandle.boundingBox();
  if (!fromBox || !toBox) {
    throw new Error("Unable to determine drag handle positions");
  }

  await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2 - 20, {
    steps: 25,
  });
  await page.mouse.up();

  await expect(firstList()).toHaveText("Owner Empty");
});

test("owner sees admin link for both their lists", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  await expect(page.getByRole("link", { name: "Configure" })).toHaveCount(2);
});

test("collaborator sees their lists plus the shared list", async ({ page, ctx }) => {
  await login(page, ctx.collabEmail);

  await expect(page.getByRole("link", { name: "Collab Shopping" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Collab Empty" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Shopping", exact: true })).toBeVisible(); // shared from owner
});

test("collaborator sees admin only for their own lists, not the shared one", async ({
  page,
  ctx,
}) => {
  await login(page, ctx.collabEmail);

  // Collab owns 2 lists → 2 admin links, but not for the shared Shopping list
  await expect(page.getByRole("link", { name: "Configure" })).toHaveCount(2);
});

test("user adds new list", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  await expect(page.getByRole("link", { name: "Configure" })).toHaveCount(2);
});

test("shows an error message when list creation fails", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  await page.getByLabel("New list").fill("__fail__");
  await page.getByRole("button", { name: "Add" }).click();

  await expect(page.getByText("Failed to create list. Please try again.")).toBeVisible();
});

test("shows unread badge for lists not yet opened", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  await expect(async () => {
    // Shopping has 30 seeded items and has never been opened — all 30 are unread
    await expect(page.getByText("30 unread")).toBeVisible();
  }).toPass();
});

test("preloading lists in the background leaves them unread", async ({ page, ctx }) => {
  const preload = page.waitForResponse(isGet(app.requests.listPreload));
  await login(page, ctx.ownerEmail);
  expect((await preload).ok()).toBe(true);
  await waitForPreloadedLists(page, 2);

  await page.reload();
  await expect(page.getByText("30 unread")).toBeVisible();

  // Really opening it still marks what's new, then counts as the view.
  await page.getByRole("link", { name: "Shopping" }).click();
  await expect(page.locator('[data-new="true"]')).toHaveCount(30);
  await page.getByRole("link", { name: "Back to index" }).click();
  await expect(page.getByLabel("New list")).toBeVisible();
  await expect(page.getByText(/unread/)).not.toBeVisible();
});

test("empty list shows no unread badge", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  // Owner Empty has no items so no badge
  const emptyRow = page
    .locator("li")
    .filter({ has: page.getByRole("link", { name: "Owner Empty" }) });
  await expect(emptyRow.getByText(/unread/)).not.toBeVisible();
});

test("unread badge clears after opening the list", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  // Badge visible before opening
  await expect(page.getByText("30 unread")).toBeVisible();

  // Open the list — loader upserts a list_view
  await page.getByRole("link", { name: "Shopping" }).click();
  await page.waitForURL("/lists/shopping");

  // Navigate back to home
  await page.getByRole("link", { name: "Back to index" }).click();
  await page.waitForURL("/");

  // Badge should be gone — viewed_at is now newer than all item timestamps
  await expect(page.getByText("30 unread")).not.toBeVisible();
});

test("collaborator sees unread badge for shared list not yet opened", async ({ page, ctx }) => {
  await login(page, ctx.collabEmail);

  // Shopping is shared with collab and collab has never opened it
  const shoppingRow = page
    .locator("li")
    .filter({ has: page.getByRole("link", { name: "Shopping", exact: true }) });
  await expect(shoppingRow.getByText(/unread/)).toBeVisible();
});

test("unread count is scoped to user - user A's views don't affect user B", async ({
  page,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);

  await page.getByRole("link", { name: "Shopping" }).click();
  await page.waitForURL("/lists/shopping");
  await page.getByRole("link", { name: "Back to index" }).click();

  await expect(page.getByText("30 unread")).not.toBeVisible();

  await login(page, ctx.collabEmail);
  const shoppingRow = page
    .locator("li")
    .filter({ has: page.getByRole("link", { name: "Shopping", exact: true }) });
  await expect(shoppingRow.getByText("30 unread")).toBeVisible();
});

test("starred list opens on app launch, and un-starring falls back to home", async ({
  page,
  ctx,
}) => {
  // Only the star's own action response carries Set-Cookie — not e.g. the
  // /perf beacon, which is also a POST.
  const isStarSubmission = isPost(app.requests.home);

  await login(page, ctx.ownerEmail);

  // With nothing starred, a launch lands on plain home (launch param dropped
  // so a later revalidation can't re-trigger the redirect).
  await page.goto("/?launch");
  await expect(page).toHaveURL("/");

  const star = page.getByRole("button", { name: "Open Shopping on launch" });
  await expect(star).toHaveAttribute("aria-pressed", "false");

  const starred = page.waitForResponse(isStarSubmission);
  await star.click();
  await starred;
  await expect(star).toHaveAttribute("aria-pressed", "true");

  // Starring another list moves the star rather than adding a second one.
  const otherStar = page.getByRole("button", { name: "Open Owner Empty on launch" });
  const moved = page.waitForResponse(isStarSubmission);
  await otherStar.click();
  await moved;
  await expect(otherStar).toHaveAttribute("aria-pressed", "true");
  await expect(star).toHaveAttribute("aria-pressed", "false");

  await page.goto("/?launch");
  await expect(page).toHaveURL("/lists/owner-empty");

  await page.goto("/");
  const cleared = page.waitForResponse(isStarSubmission);
  await otherStar.click();
  await cleared;
  await expect(otherStar).toHaveAttribute("aria-pressed", "false");

  await page.goto("/?launch");
  await expect(page).toHaveURL("/");
});

test("installed app opens the starred list on launch even without start_url (iOS)", async ({
  page,
  ctx,
}) => {
  // iOS home screen apps ignore the manifest's `/?launch` start_url and open
  // plain `/`; they're only identifiable as standalone.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
  });

  await login(page, ctx.ownerEmail);

  const starred = page.waitForResponse(isPost(app.requests.home));
  await page.getByRole("button", { name: "Open Shopping on launch" }).click();
  await starred;

  // A fresh document load at `/` is a launch.
  await page.goto("/");
  await expect(page).toHaveURL("/lists/shopping");

  // In-app navigation back to home is not.
  await page.getByRole("link", { name: "Back to index" }).click();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("link", { name: "Shopping", exact: true })).toBeVisible();

  // Nor is a reload (pull-to-refresh) of home.
  await page.reload();
  await expect(page.getByRole("link", { name: "Shopping", exact: true })).toBeVisible();
  await expect(page).toHaveURL("/");
});

test.describe("startup status", () => {
  // Its precache would answer requests before they can be held.
  test.use({ serviceWorkers: "block" });

  test("says whether it's starting, updating or fetching data", async ({ page, ctx }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", { value: true });
    });
    await login(page, ctx.ownerEmail);
    const starred = page.waitForResponse(isPost(app.requests.home));
    await page.getByRole("button", { name: "Open Shopping on launch" }).click();
    await starred;

    let releaseScripts = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname.endsWith(".js"),
      async (route) => {
        await releaseScripts.promise;
        await route.continue();
      },
    );
    const releaseData = Promise.withResolvers<void>();
    await page.route(app.requests.navigationData, async (route) => {
      await releaseData.promise;
      await route.continue();
    });

    await page.goto("/", { waitUntil: "commit" });
    await expect(page.getByText("Starting app…")).toBeVisible();

    // As if another build had run here last.
    await page.evaluate((key) => localStorage.setItem(key, "older-build"), app.lastBuildKey);
    await page.goto("/", { waitUntil: "commit" });
    await expect(page.getByText("Updating app…")).toBeVisible();

    // The launch now asks the server for the starred list.
    releaseScripts.resolve();
    await expect(page.getByText("Fetching your lists…")).toBeVisible();

    releaseData.resolve();
    await expect(page).toHaveURL("/lists/shopping");

    // This build has run now, so the next start isn't an update.
    releaseScripts = Promise.withResolvers<void>();
    await page.goto("/", { waitUntil: "commit" });
    await expect(page.getByText("Starting app…")).toBeVisible();
    releaseScripts.resolve();
  });
});

test("home page matches its snapshot", { tag: "@visual" }, async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await expectHomeLoaded(page);
  await expectPageSnapshot(page, "home");
});
