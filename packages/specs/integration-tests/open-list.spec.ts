import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { app, isGet, login, type RequestMatcher, waitForPreloadedLists } from "./helpers";

// Opening a list, or going back home from one, shows its saved copy while the
// server's is on its way.

const baseURL = `http://localhost:${process.env.APP_SERVER_PORT ?? "5174"}`;
const shoppingData = app.requests.list("shopping");

/** Holds every GET that `match` names until `release()`. */
async function holdRequests(page: Page, match: RequestMatcher) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(match, async (route, request) => {
    if (request.method() === "GET") await released;
    // The page may have moved on meanwhile.
    await route.continue().catch(() => {});
  });
  return release;
}

const holdList = (page: Page) => holdRequests(page, shoppingData);

async function loginWithSavedLists(page: Page, email: string, count: number) {
  await login(page, email);
  await waitForPreloadedLists(page, count);
}

async function addItem(page: Page, value: string) {
  await page.getByLabel("New item").fill(value);
  await page.getByRole("button", { name: "Add" }).click();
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
  const refreshed = page.waitForResponse(isGet(app.requests.home));
  release();
  await (await refreshed).finished();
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

  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/lists/shopping",
  );
  release();
  expect((await saved).ok()).toBe(true);

  await page.goto("/lists/shopping");
  await expect(page.getByLabel("Edit Pickles")).toHaveCount(1);
});
