import { defineConfig } from "@playwright/test";

const isCI = Boolean(process.env.CI);

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  ...(isCI ? { workers: 4 } : {}),
  timeout: 120_000,
  expect: {
    timeout: 15_000,
  },
  reporter: isCI ? [["github"], ["list"]] : [["list"]],
  globalSetup: "./src/global-setup.ts",
  use: {
    timezoneId: "UTC",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
});
