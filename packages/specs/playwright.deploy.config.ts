import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.APP_URL;
if (!baseURL) throw new Error("Set APP_URL to the deployed app's origin");

/** Checks a live deployment, so it starts no server and needs no test data. */
export default defineConfig({
  testDir: "./deploy",
  // A load that only works the second time is what this is here to catch.
  retries: 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    // Playwright doesn't report every request a service worker answers.
    serviceWorkers: "block",
    trace: "retain-on-failure",
  },
});
