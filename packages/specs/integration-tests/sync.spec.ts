import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  app,
  holdRequests,
  isPost,
  login,
  queuedMutationCount,
  waitForPreloadedLists,
} from "./helpers";

// Changes to lists made offline are sent from wherever the user is in the app.

const baseURL = `http://localhost:${process.env.APP_SERVER_PORT ?? "5174"}`;

async function goOffline(page: Page) {
  // Pages not opened yet need their code from its precache.
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
  await page.context().setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
}

async function addItem(page: Page, value: string) {
  await page.getByLabel("New item").fill(value);
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByLabel(`Edit ${value}`, { exact: true })).toBeVisible();
}

async function goHome(page: Page) {
  await page.getByRole("link", { name: "Back to index" }).click();
  await expect(page.getByLabel("New list")).toBeVisible();
}

async function editItem(page: Page, from: string, to: string) {
  await page.getByLabel(`Edit ${from}`, { exact: true }).click();
  await page.getByRole("dialog").getByLabel("Item").fill(to);
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByLabel(`Edit ${to}`, { exact: true })).toBeVisible();
}

/** Opens home with every list saved, then makes offline changes to two. */
async function changeTwoListsOffline(page: Page, email: string) {
  await login(page, email);
  await waitForPreloadedLists(page, 2);
  await goOffline(page);
  await page.getByRole("link", { name: "Shopping" }).click();
  await addItem(page, "Jam");
  await goHome(page);
  await page.getByRole("link", { name: "Owner Empty" }).click();
  await addItem(page, "Torch");
  await goHome(page);
  expect(await queuedMutationCount(page)).toBe(2);
}

async function expectSaved(page: Page, slug: string, item: string) {
  await page.goto(`/lists/${slug}`);
  await expect(page.getByLabel(`Edit ${item}`, { exact: true })).toHaveCount(1);
}

test("changes to several lists sync from home on reconnecting", async ({ page, context, ctx }) => {
  await changeTwoListsOffline(page, ctx.ownerEmail);

  await context.setOffline(false);
  await expect(page.getByText("Back online - syncing changes")).toBeVisible();
  await expect.poll(() => queuedMutationCount(page)).toBe(0);
  await expect(page).toHaveURL("/");
  // Not left behind "Back online", to come back once that clears itself.
  await expect(page.getByText("You're offline")).toHaveCount(0);
  const panel = page.getByRole("region", { name: "Notifications" });
  await expect(panel).toHaveJSProperty("offsetHeight", 0, { timeout: 10_000 });

  // The saved copies have them too, for going offline again straight away.
  await context.setOffline(true);
  await page.getByRole("link", { name: "Shopping" }).click();
  await expect(page.getByLabel("Edit Jam")).toHaveCount(1);
  await context.setOffline(false);
  // The service worker can take a moment longer to notice, and until then
  // answers with its offline page.
  await expect(async () => {
    await page.goto("/");
    await expect(page.getByLabel("New list")).toBeVisible({ timeout: 1_000 });
  }).toPass();

  await expectSaved(page, "shopping", "Jam");
  await expectSaved(page, "owner-empty", "Torch");
});

test("changes left from an earlier visit sync when the app opens", async ({
  page,
  context,
  ctx,
}) => {
  await changeTwoListsOffline(page, ctx.ownerEmail);
  await page.goto("about:blank");
  await context.setOffline(false);

  await page.goto("/");
  await expect.poll(() => queuedMutationCount(page)).toBe(0);
  await expectSaved(page, "shopping", "Jam");
  await expectSaved(page, "owner-empty", "Torch");
});

test("one list the server won't save doesn't hold back another", async ({ page, context, ctx }) => {
  await changeTwoListsOffline(page, ctx.ownerEmail);
  const shoppingReplay = app.requests.listReplay("shopping");
  await page.route(shoppingReplay, async (route, request) => {
    if (request.method() === "POST") await route.fulfill({ status: 500 });
    else await route.continue();
  });

  await context.setOffline(false);
  await expect.poll(() => queuedMutationCount(page)).toBe(1);
  await page.unroute(shoppingReplay);

  // Tried again by itself.
  await expect.poll(() => queuedMutationCount(page), { timeout: 20_000 }).toBe(0);
  await expectSaved(page, "shopping", "Jam");
  await expectSaved(page, "owner-empty", "Torch");
});

async function withCollaborator(
  context: BrowserContext,
  email: string,
  run: (page: Page) => Promise<void>,
) {
  const page = await context.newPage();
  await login(page, email);
  await page.goto("/lists/shopping");
  await expect(page.locator('html[data-hydrated-path="/lists/shopping"]')).toBeAttached();
  await run(page);
}

test("syncing from home keeps what others changed meanwhile", async ({
  page,
  context,
  browser,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await waitForPreloadedLists(page, 2);
  // Seen online, so nothing in it is unread to begin with.
  await page.getByRole("link", { name: "Shopping" }).click();
  await expect(page.locator('[data-new="true"]')).toHaveCount(30);
  await goHome(page);
  await expect(page.getByText(/unread/)).not.toBeVisible();
  await goOffline(page);
  await page.getByRole("link", { name: "Shopping" }).click();
  await editItem(page, "Bread", "Rye bread");
  await page.getByRole("button", { name: "Delete Eggs" }).click();
  await expect.poll(() => queuedMutationCount(page)).toBe(2);
  await goHome(page);

  const collabContext = await browser.newContext({ baseURL });
  try {
    await withCollaborator(collabContext, ctx.collabEmail, async (collabPage) => {
      await editItem(collabPage, "Milk", "Oat milk");
      await addItem(collabPage, "Margarine");
    });
  } finally {
    await collabContext.close();
  }

  await context.setOffline(false);
  await expect.poll(() => queuedMutationCount(page)).toBe(0);

  // Theirs are still unread, as the list hasn't been opened since. The
  // user's own change isn't.
  await expect(page.getByText("2 unread")).toBeVisible();
  await page.getByRole("link", { name: "Shopping" }).click();
  const marked = page.locator('[data-new="true"]');
  await expect(marked).toHaveCount(2);
  for (const item of ["Oat milk", "Margarine"]) {
    await expect(marked.filter({ has: page.getByLabel(`Edit ${item}`) })).toHaveCount(1);
  }

  for (const item of ["Rye bread", "Oat milk", "Margarine"]) {
    await expectSaved(page, "shopping", item);
  }
  await expect(page.getByLabel("Edit Eggs")).toHaveCount(0);
});

test("changes to a list deleted meanwhile are given up, and the user told", async ({
  page,
  context,
  browser,
  ctx,
}) => {
  await changeTwoListsOffline(page, ctx.ownerEmail);

  const otherDevice = await browser.newContext({ baseURL });
  try {
    const otherPage = await otherDevice.newPage();
    await login(otherPage, ctx.ownerEmail);
    await otherPage.goto("/lists/owner-empty/confirm-delete");
    await otherPage.getByRole("button", { name: "Yes" }).click();
    await otherPage.waitForURL("/");
  } finally {
    await otherDevice.close();
  }

  await context.setOffline(false);
  await expect(page.getByText("Couldn't save your changes to Owner Empty")).toBeVisible();
  await expect.poll(() => queuedMutationCount(page)).toBe(0);
  await expectSaved(page, "shopping", "Jam");
});

// Sent straight away, it would be overwritten by the older one behind it.
test("an edit made while an offline one is still syncing is saved after it", async ({
  page,
  context,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await page.goto("/lists/shopping");
  await expect(page.locator('html[data-hydrated-path="/lists/shopping"]')).toBeAttached();
  await goOffline(page);
  await editItem(page, "Bread", "Rye bread");
  await expect.poll(() => queuedMutationCount(page)).toBe(1);

  const release = await holdRequests(page, app.requests.listPreload);
  await context.setOffline(false);
  await expect(page.getByText("Offline", { exact: true })).toHaveCount(0);
  await editItem(page, "Rye bread", "Sourdough");
  // Undoes one of its own, which is a change too.
  await editItem(page, "Milk", "Oat milk");
  await editItem(page, "Oat milk", "Milk");
  await expect.poll(() => queuedMutationCount(page)).toBe(4);
  release();

  await expect.poll(() => queuedMutationCount(page)).toBe(0);
  await expect(page.getByLabel("Edit Sourdough", { exact: true })).toHaveCount(1);
  await expectSaved(page, "shopping", "Sourdough");
  await expect(page.getByLabel("Edit Milk", { exact: true })).toHaveCount(1);
  await expect(page.getByLabel("Edit Rye bread")).toHaveCount(0);
});

test("colours are only synced if they were changed", async ({ page, context, browser, ctx }) => {
  await login(page, ctx.ownerEmail);
  await page.goto("/lists/shopping");
  await expect(page.locator('html[data-hydrated-path="/lists/shopping"]')).toBeAttached();
  await goOffline(page);
  await addItem(page, "Jam");

  const collabContext = await browser.newContext({ baseURL });
  let chosen = "";
  try {
    await withCollaborator(collabContext, ctx.collabEmail, async (collabPage) => {
      const saved = collabPage.waitForResponse(isPost(app.requests.list("shopping")));
      await collabPage.getByRole("button", { name: "Colours", exact: true }).click();
      await collabPage.getByRole("button", { name: "Use these colours" }).click();
      await saved;
      chosen = await collabPage.locator('input[name="themePrimary"]').inputValue();
    });
  } finally {
    await collabContext.close();
  }

  await context.setOffline(false);
  await expect.poll(() => queuedMutationCount(page)).toBe(0);
  await expectSaved(page, "shopping", "Jam");
  await expect(page.locator('input[name="themePrimary"]')).toHaveValue(chosen);
});

// Chromium's Background Sync is off in these tests, so the event is sent by hand.
test("the service worker syncs list changes once the app is closed", async ({
  page,
  context,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await waitForPreloadedLists(page, 2);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await goOffline(page);
  await page.getByRole("link", { name: "Shopping" }).click();
  await addItem(page, "Jam");

  const [worker] = context.serviceWorkers();
  if (!worker) throw new Error("No service worker");
  await page.goto("about:blank");
  await context.setOffline(false);

  const saved = context.waitForEvent("response", {
    predicate: isPost(app.requests.listReplay("shopping")),
  });
  await worker.evaluate(() => {
    const event = Object.assign(new Event("sync"), {
      tag: "drain-mutation-queue",
      waitUntil() {},
    });
    self.dispatchEvent(event);
  });
  expect((await saved).ok()).toBe(true);
  await expectSaved(page, "shopping", "Jam");
});
