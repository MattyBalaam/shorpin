import { expect, test } from "@playwright/test";

const HYDRATION_TIMEOUT = 20_000;

test("the login page loads its scripts and hydrates", async ({ page, baseURL }) => {
  const appOrigin = new URL(baseURL ?? "").origin;
  const problems: string[] = [];

  // By extension as well as type, so a `modulepreload` counts too.
  function isAppScript(url: string, resourceType: string) {
    const { origin, pathname } = new URL(url);
    return origin === appOrigin && (resourceType === "script" || /\.m?js$/.test(pathname));
  }

  page.on("pageerror", (error) => problems.push(`Uncaught ${error}`));
  page.on("requestfailed", (request) => {
    if (!isAppScript(request.url(), request.resourceType())) return;
    problems.push(`${request.url()} failed: ${request.failure()?.errorText}`);
  });
  page.on("response", (response) => {
    if (!isAppScript(response.url(), response.request().resourceType())) return;
    const type = response.headers()["content-type"] ?? "no content type";
    if (response.ok() && /javascript/.test(type)) return;
    problems.push(`${response.url()} answered ${response.status()} (${type})`);
  });

  await page.goto("/login");

  // A missing script also stops hydration, so report the scripts first: they
  // say why.
  const hydrated = page.locator('html[data-hydrated-path="/login"]');
  await hydrated.waitFor({ state: "attached", timeout: HYDRATION_TIMEOUT }).catch(() => {});
  // Scripts imported after hydration, e.g. monitoring.
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});

  expect(problems).toEqual([]);
  await expect(hydrated).toBeAttached();
});
