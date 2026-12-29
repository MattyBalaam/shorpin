import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { app } from "../apps/index.ts";
import { CREDS_FILE } from "./supabase-setup.ts";

const { email, password } = JSON.parse(readFileSync(CREDS_FILE, "utf-8")) as {
  email: string;
  password: string;
};

test("supabase smoke", async ({ page }) => {
  const listName = `smoke-${Date.now()}`;
  const listSlug = listName; // already lowercase and URL-safe

  // Resolves once a save of the list has been answered. A change shows on
  // the page before it's saved, so wait for this before a reload or closing
  // the page, either of which aborts a save still in flight. A change made
  // before the server's copy of the list arrives is sent as a replay.
  const isListSave = [app.requests.list(listSlug), app.requests.listReplay(listSlug)];
  const listSaved = (on: Page) =>
    on.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        isListSave.some((matches) => matches(new URL(response.url()))),
    );

  await test.step("login", async () => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL("/");
  });

  await test.step("view lists", async () => {
    await expect(page.getByLabel("New list")).toBeVisible();
  });

  await test.step("add a list", async () => {
    await page.getByLabel("New list").fill(listName);
    await page.getByRole("button", { name: "Add" }).click();
    await page.waitForURL(`/lists/${listSlug}`);
  });

  await test.step("add an item", async () => {
    await page.getByLabel("New item").fill("Test item");
    await page.getByRole("button", { name: "Add" }).click();
    await expect(page.getByLabel("Edit Test item")).toBeVisible();
    await expect(
      page.locator('[data-new="true"]').filter({ has: page.getByLabel("Edit Test item") }),
    ).toHaveCount(0);
  });

  await test.step("go back to home - own item should not be unread", async () => {
    await page.getByRole("link", { name: "Back to index" }).click();
    await page.waitForURL("/");
    const listRow = page.locator("li").filter({ has: page.getByRole("link", { name: listName }) });
    await expect(listRow.getByText("unread")).not.toBeVisible();
  });

  await test.step("open the list - this marks items as viewed", async () => {
    await page.getByRole("link", { name: listName }).click();
    await page.waitForURL(`/lists/${listSlug}`);
    await expect(
      page.locator('[data-new="true"]').filter({ has: page.getByLabel("Edit Test item") }),
    ).toHaveCount(0);
  });

  await test.step("go back to home - unread badge should be gone", async () => {
    await page.getByRole("link", { name: "Back to index" }).click();
    await page.waitForURL("/");
    // Home hides the badge itself at first; a reload shows what's stored.
    await page.reload();
    await expect(page.getByRole("link", { name: listName })).toBeVisible();
    const listRow = page.locator("li").filter({ has: page.getByRole("link", { name: listName }) });
    await expect(listRow.getByText("unread")).not.toBeVisible();
  });

  await test.step("an add from a stale page keeps items it hasn't seen", async () => {
    // A second tab whose realtime never connects, so it misses the add below.
    const stalePage = await page.context().newPage();
    await stalePage.routeWebSocket(/\/realtime\//, () => {});
    await stalePage.goto(`/lists/${listSlug}`);
    await expect(stalePage.getByLabel("Edit Test item")).toBeVisible();

    await page.getByRole("link", { name: listName }).click();
    await page.waitForURL(`/lists/${listSlug}`);
    await page.getByLabel("New item").fill("Unseen item");
    const unseenSaved = listSaved(page);
    await page.getByRole("button", { name: "Add" }).click();
    await unseenSaved;
    await expect(page.getByLabel("Edit Unseen item")).toBeVisible();

    await stalePage.getByLabel("New item").fill("Stale add");
    const staleSaved = listSaved(stalePage);
    await stalePage.getByRole("button", { name: "Add" }).click();
    await staleSaved;
    await expect(stalePage.getByLabel("Edit Stale add")).toBeVisible();
    await stalePage.close();

    await page.reload();
    await expect(page.getByLabel("Edit Unseen item")).toBeVisible();
    await expect(page.getByLabel("Edit Stale add")).toBeVisible();
  });

  await test.step("delete the item", async () => {
    const deleted = listSaved(page);
    await page.getByRole("button", { name: "Delete Test item" }).click();
    await deleted;
    await expect(page.getByLabel("Edit Test item")).not.toBeVisible();

    await page.reload();
    await expect(page.getByLabel("Edit Test item")).not.toBeVisible();
    await expect(page.getByLabel("Edit Unseen item")).toBeVisible();
  });

  await test.step("clean up: delete the list", async () => {
    await page.getByRole("link", { name: "Back to index" }).click();
    await page.waitForURL("/");
    await page
      .locator("li")
      .filter({ has: page.getByRole("link", { name: listName }) })
      .getByRole("link", { name: "Configure" })
      .click();
    await page.getByRole("link", { name: "Delete list" }).click();
    await page.getByRole("button", { name: "Yes" }).click();
    await page.waitForURL("/");
    await expect(page.getByRole("link", { name: listName })).not.toBeVisible();
  });
});
