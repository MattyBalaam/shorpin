import { test, expect } from "./fixtures";
import { expectPageSnapshot, login } from "./helpers";

test("user can sign out", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  await page.getByRole("button", { name: "Sign out" }).click();

  await page.waitForURL("/login");
  await expect(page).toHaveURL("/login");
  await expect(page.getByText("You have been logged out.")).toBeVisible();
});

for (const [name, path] of [
  ["login", "/login"],
  ["forgot-password", "/forgot-password"],
  ["request-access", "/request-access"],
] as const) {
  test(`${name} page matches its snapshot`, { tag: "@visual" }, async ({ page }) => {
    await page.goto(path);
    await expectPageSnapshot(page, name);
  });
}

test("set password page matches its snapshot", { tag: "@visual" }, async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await page.goto("/set-password");
  await expectPageSnapshot(page, "set-password");
});

test("mock backend speed slows Supabase responses for this browser", async ({ page, ctx }) => {
  await page.goto("/login");
  await expect(page.getByText("Slow backend")).toBeHidden();

  await page.getByRole("radio", { name: /^Slow/ }).check();
  await expect(page.getByText("Slow backend")).toBeVisible();

  // Signing in is one request to the mock, so it takes at least one delay.
  const start = Date.now();
  await login(page, ctx.ownerEmail);
  expect(Date.now() - start).toBeGreaterThan(500);

  // The choice survives a visit back, and Normal clears the banner.
  await page.goto("/login");
  await expect(page.getByRole("radio", { name: /^Slow/ })).toBeChecked();
  await page.getByRole("radio", { name: "Normal" }).check();
  await expect(page.getByText("Slow backend")).toBeHidden();
});
