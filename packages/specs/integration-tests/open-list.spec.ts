import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  app,
  holdRequests,
  isGet,
  isPost,
  login,
  queuedMutationCount,
  waitForPreloadedLists,
} from "./helpers";

// Opening a list, or going back home from one, shows its saved copy while the
// server's is on its way.

const baseURL = `http://localhost:${process.env.APP_SERVER_PORT ?? "5174"}`;
const shoppingData = app.requests.list("shopping");

const holdList = (page: Page) => holdRequests(page, shoppingData);

async function loginWithSavedLists(page: Page, email: string, count: number) {
  await login(page, email);
  await waitForPreloadedLists(page, count);
}

async function addItem(page: Page, value: string) {
  await page.getByLabel("New item").fill(value);
  await page.getByRole("button", { name: "Add" }).click();
}

async function editItem(page: Page, from: string, to: string) {
  await page.getByLabel(`Edit ${from}`, { exact: true }).click();
  await page.getByRole("dialog").getByLabel("Item").fill(to);
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByLabel(`Edit ${to}`, { exact: true })).toBeVisible();
}

test("a saved list opens before the server answers, which still brings the new markers", async ({
  page,
  ctx,
}) => {
  await loginWithSavedLists(page, ctx.ownerEmail, 2);
  const release = await holdList(page);

  await page.getByRole("link", { name: "Shopping" }).click();
  await expect(page.getByLabel("Edit Milk")).toBeVisible();
  await expect(page.locator('[data-new="true"]')).toHaveCount(0);

  release();
  await expect(page.locator('[data-new="true"]')).toHaveCount(30);

  // Opening it counted as a view.
  await page.getByRole("link", { name: "Back to index" }).click();
  await expect(page.getByLabel("New list")).toBeVisible();
  await expect(page.getByText(/unread/)).not.toBeVisible();

  // Nothing is new the second time.
  const answered = page.waitForResponse((response) => shoppingData(new URL(response.url())));
  await page.getByRole("link", { name: "Shopping" }).click();
  await expect(page.getByLabel("Edit Milk")).toBeVisible();
  await (await answered).finished();
  await expect(page.locator('[data-new="true"]')).toHaveCount(0);
});

test("leaving a list before the server answers still counts as a view", async ({ page, ctx }) => {
  await loginWithSavedLists(page, ctx.ownerEmail, 2);
  await expect(page.getByText("30 unread")).toBeVisible();
  const release = await holdList(page);

  await page.getByRole("link", { name: "Shopping" }).click();
  await expect(page.getByLabel("Edit Milk")).toBeVisible();
  await page.getByRole("link", { name: "Back to index" }).click();
  await expect(page.getByLabel("New list")).toBeVisible();
  // The view is recorded before the list is answered. The root loader's own
  // request, to the same address, says nothing about it.
  const answered = page.waitForResponse(
    (response) =>
      isGet(shoppingData)(response) &&
      new URL(response.url()).searchParams.get("_routes") !== "root",
  );
  release();
  await (await answered).finished();
  await expect(page.getByText("30 unread")).not.toBeVisible();

  // As the server has it, not just the saved copy.
  await page.reload();
  await expect(page.getByRole("link", { name: "Shopping" })).toBeVisible();
  await expect(page.getByText("30 unread")).not.toBeVisible();
});

test("home opens from its saved copy when going back, then refreshes", async ({ browser, ctx }) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();
    await loginWithSavedLists(ownerPage, ctx.ownerEmail, 2);
    await login(collabPage, ctx.collabEmail);
    await expect(ownerPage.getByText("30 unread")).toBeVisible();

    const opened = ownerPage.waitForResponse(isGet(shoppingData));
    await ownerPage.getByRole("link", { name: "Shopping" }).click();
    await expect(ownerPage.getByLabel("Edit Milk")).toBeVisible();
    await (await opened).finished();

    // Every request home makes, the root loader's included.
    const release = await holdRequests(ownerPage, app.requests.home);
    await ownerPage.getByRole("link", { name: "Back to index" }).click();
    await expect(ownerPage.getByRole("link", { name: "Shopping" })).toBeVisible();
    await expect(ownerPage.getByText(/unread/)).not.toBeVisible();

    await collabPage.goto("/lists/shopping");
    await addItem(collabPage, "Margarine");
    await expect(collabPage.getByLabel("Edit Margarine")).toBeVisible();

    release();
    await expect(ownerPage.getByText("1 unread")).toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("edits made before the server answers keep another member's changes", async ({
  browser,
  ctx,
}) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();
    // Home would hear of the change and save the list again.
    await ownerPage.routeWebSocket(/\/realtime\//, () => {});
    await loginWithSavedLists(ownerPage, ctx.ownerEmail, 2);
    await login(collabPage, ctx.collabEmail);

    // The owner's saved copy is now out of date.
    await collabPage.goto("/lists/shopping");
    await addItem(collabPage, "Margarine");
    await expect(collabPage.getByLabel("Edit Margarine")).toBeVisible();
    await collabPage.getByLabel("Edit Milk").click();
    await collabPage.getByRole("dialog").getByLabel("Item").fill("Oat milk");
    await collabPage.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(collabPage.getByLabel("Edit Oat milk")).toBeVisible();

    const release = await holdList(ownerPage);
    await ownerPage.getByRole("link", { name: "Shopping" }).click();
    await expect(ownerPage.getByLabel("Edit Milk")).toBeVisible();
    await expect(ownerPage.getByLabel("Edit Margarine")).toHaveCount(0);

    await addItem(ownerPage, "Pickles");
    await expect(ownerPage.getByLabel("Edit Pickles")).toBeVisible();
    await addItem(ownerPage, "Olives");
    await expect(ownerPage.getByLabel("Edit Olives")).toBeVisible();
    release();

    // On the owner's page, then as the server has it.
    await expect(ownerPage.getByLabel("Edit Margarine")).toBeVisible();
    await collabPage.waitForTimeout(500);
    await collabPage.goto("/lists/shopping");
    for (const page of [ownerPage, collabPage]) {
      for (const item of ["Margarine", "Oat milk", "Pickles", "Olives"]) {
        await expect(page.getByLabel(`Edit ${item}`, { exact: true })).toHaveCount(1);
      }
      await expect(page.getByLabel("Edit Milk", { exact: true })).toHaveCount(0);
    }
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

// Queued edits decide for themselves what's an add, apart from the server
// (see the same test in list.spec.ts for edits sent directly).
for (const when of ["before the server answers", "offline"] as const) {
  test(`text left in the add box isn't added by a delete made ${when}`, async ({ page, ctx }) => {
    await loginWithSavedLists(page, ctx.ownerEmail, 2);
    const release = when === "offline" ? undefined : await holdList(page);
    await page.getByRole("link", { name: "Shopping" }).click();
    await expect(page.getByLabel("Edit Bread")).toBeVisible();
    if (when === "offline") await page.context().setOffline(true);

    await page.getByLabel("New item").fill("Not added yet");
    await page.getByRole("button", { name: "Delete Bread" }).click();
    await expect(page.getByLabel("Edit Bread")).toHaveCount(0);
    await expect.poll(() => queuedMutationCount(page)).toBe(1);

    if (release) release();
    else await page.context().setOffline(false);
    await expect.poll(() => queuedMutationCount(page)).toBe(0);

    // Still there to add on purpose.
    await expect(page.getByLabel("New item")).toHaveValue("Not added yet");
    await page.goto("/lists/shopping");
    await expect(page.getByLabel("Edit Milk")).toBeVisible();
    await expect(page.getByLabel("Edit Bread")).toHaveCount(0);
    await expect(page.getByLabel("Edit Not added yet")).toHaveCount(0);
  });
}

test("edits made while the first ones are being sent keep another member's changes", async ({
  browser,
  ctx,
}) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();
    await loginWithSavedLists(ownerPage, ctx.ownerEmail, 2);
    await login(collabPage, ctx.collabEmail);

    const release = await holdList(ownerPage);
    // Saves the first edits, but holds back the response.
    let markSaved!: () => void;
    let answer!: () => void;
    const saved = new Promise<void>((resolve) => (markSaved = resolve));
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let sends = 0;
    await ownerPage.route(app.requests.listReplay("shopping"), async (route, request) => {
      if (request.method() !== "POST") return route.continue();
      sends += 1;
      if (sends > 1) return route.continue();
      const response = await route.fetch();
      markSaved();
      await answered;
      await route.fulfill({ response });
    });

    await ownerPage.getByRole("link", { name: "Shopping" }).click();
    await editItem(ownerPage, "Bread", "Rye bread");
    release();
    await saved;

    // Both something the owner left alone, and what they've just changed.
    await collabPage.goto("/lists/shopping");
    await editItem(collabPage, "Milk", "Oat milk");
    await editItem(collabPage, "Rye bread", "Sourdough");
    await collabPage.goto("/lists/shopping");
    await expect(collabPage.getByLabel("Edit Sourdough")).toBeVisible();

    await addItem(ownerPage, "Olives");
    await expect(ownerPage.getByLabel("Edit Olives")).toBeVisible();
    answer();

    // On the owner's page, then as the server has it.
    await expect(ownerPage.getByLabel("Edit Sourdough")).toBeVisible();
    expect(sends).toBe(2);
    await collabPage.goto("/lists/shopping");
    for (const page of [ownerPage, collabPage]) {
      for (const item of ["Oat milk", "Sourdough", "Olives"]) {
        await expect(page.getByLabel(`Edit ${item}`, { exact: true })).toHaveCount(1);
      }
    }
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("a change heard while a list is opening doesn't lose its new markers", async ({
  browser,
  ctx,
}) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();
    await login(collabPage, ctx.collabEmail);
    await collabPage.goto("/lists/shopping");

    // Without a saved copy, home stays until the server answers.
    await ownerPage.route(app.requests.listPreload, (route) => route.abort());
    const heard = new Promise<void>((resolve) => {
      void ownerPage.routeWebSocket(/\/realtime\//, (ws) => {
        ws.connectToServer().onMessage((message) => {
          ws.send(message);
          if (String(message).includes('"changed"')) resolve();
        });
      });
    });
    await login(ownerPage, ctx.ownerEmail);
    // Joined, and refreshed for it.
    await ownerPage.waitForTimeout(1_000);

    // The server records the view, but its answer is held back.
    let markViewed!: () => void;
    let answer!: () => void;
    const viewed = new Promise<void>((resolve) => (markViewed = resolve));
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await ownerPage.route(shoppingData, async (route) => {
      const response = await route.fetch();
      markViewed();
      await answered;
      await route.fulfill({ response }).catch(() => {});
    });
    await ownerPage.getByRole("link", { name: "Shopping" }).click();
    await viewed;

    await addItem(collabPage, "Margarine");
    await heard;
    // Longer than home waits before refreshing.
    await ownerPage.waitForTimeout(500);
    answer();
    // Not just Margarine, which a second request would still call new.
    await expect(
      ownerPage.locator('[data-new="true"]').filter({ has: ownerPage.getByLabel("Edit Milk") }),
    ).toHaveCount(1);
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("a list opens from its saved copy after starting on its delete page", async ({
  page,
  ctx,
}) => {
  await loginWithSavedLists(page, ctx.ownerEmail, 2);
  await page.goto("/lists/shopping/confirm-delete");
  await expect(
    page.locator('html[data-hydrated-path="/lists/shopping/confirm-delete"]'),
  ).toBeAttached();
  await page.getByRole("link", { name: "I do not" }).click();
  await expect(page.getByLabel("New list")).toBeVisible();

  const release = await holdList(page);
  await page.getByRole("link", { name: "Shopping" }).click();
  await expect(page.getByLabel("Edit Milk")).toBeVisible();
  release();
});

test("an edit made before the server answers is saved even after leaving the list", async ({
  page,
  ctx,
}) => {
  await loginWithSavedLists(page, ctx.ownerEmail, 2);
  const release = await holdList(page);

  await page.getByRole("link", { name: "Shopping" }).click();
  await addItem(page, "Pickles");
  await expect(page.getByLabel("Edit Pickles")).toBeVisible();
  await page.getByRole("link", { name: "Back to index" }).click();

  const saved = page.waitForResponse(isPost(app.requests.listReplay("shopping")));
  release();
  expect((await saved).ok()).toBe(true);

  await page.goto("/lists/shopping");
  await expect(page.getByLabel("Edit Pickles")).toHaveCount(1);
});
