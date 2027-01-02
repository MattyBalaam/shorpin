import { expect, test } from "./fixtures";
import { app, isPost, login } from "./helpers";

// Otherwise "Offline support ready" can join the queue and shift the counts.
test.use({ serviceWorkers: "block" });

test("a success notification clears itself", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL("/login");

  const panel = page.getByRole("region", { name: "Notifications" });
  await expect(panel.getByText("You have been logged out.")).toBeVisible();
  await expect(panel).toHaveJSProperty("offsetHeight", 0, { timeout: 10_000 });
});

test("shows the newest notification with a count, and clears one or all", async ({ page, ctx }) => {
  const panel = page.getByRole("region", { name: "Notifications" });
  const clear = panel.getByRole("button", { name: "Clear", exact: true });
  const clearAll = panel.getByRole("button", { name: "Clear all" });
  const offlineMessage = panel.getByText("You're offline - changes saved locally");
  const groupedMessage = panel.getByText("Already grouped by tag");

  async function addOffline(item: string) {
    await page.getByLabel("New item").fill(item);
    await page.getByRole("button", { name: "Add" }).click();
  }
  const group = () => page.getByRole("button", { name: "Group", exact: true }).click();

  await login(page, ctx.ownerEmail);
  await page.goto("/lists/owner-empty");
  await expect(page.locator('html[data-hydrated-path="/lists/owner-empty"]')).toBeAttached();
  await page.context().setOffline(true);

  await addOffline("Offline butter");
  await expect(offlineMessage).toBeVisible();
  await expect(clearAll).toHaveCount(0);

  await group();
  await expect(groupedMessage).toBeVisible();
  await expect(panel.getByText("+1 more")).toBeVisible();

  // Clearing the newest reveals the one behind it.
  await clear.click();
  await expect(offlineMessage).toBeVisible();
  await expect(clearAll).toHaveCount(0);

  // A repeat moves the queued one to the front rather than stacking a copy.
  await group();
  await expect(groupedMessage).toBeVisible();
  await addOffline("More butter");
  await expect(offlineMessage).toBeVisible();
  await expect(panel.getByText("+1 more")).toBeVisible();

  await clearAll.click();
  await expect(panel).toHaveJSProperty("offsetHeight", 0);
});

test("reconnecting clears the offline notification, and nothing else", async ({ page, ctx }) => {
  const panel = page.getByRole("region", { name: "Notifications" });
  await login(page, ctx.ownerEmail);
  await page.goto("/lists/owner-empty");
  await expect(page.locator('html[data-hydrated-path="/lists/owner-empty"]')).toBeAttached();

  await page.context().setOffline(true);
  await page.getByRole("button", { name: "Group", exact: true }).click();
  await page.getByLabel("New item").fill("Offline butter");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(panel.getByText("You're offline - changes saved locally")).toBeVisible();

  const synced = page.waitForResponse(isPost(app.requests.listReplay("owner-empty")));
  await page.context().setOffline(false);
  await expect(panel.getByText("Back online - syncing changes")).toBeVisible();
  await synced;
  // "Back online" goes by itself, leaving only what's still true.
  await expect(panel.getByText("Already grouped by tag")).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByRole("button", { name: "Clear all" })).toHaveCount(0);
});
