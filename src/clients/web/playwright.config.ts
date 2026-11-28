import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testIgnore: "**/server-extensions-live.spec.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://127.0.0.1:3101",
    trace: "retain-on-failure",
  },
  webServer: {
    command:
      "pnpm exec next build && pnpm exec serve .next-e2e --listen tcp://127.0.0.1:3101 --no-request-logging",
    env: { NEXT_OUTPUT_MODE: "export", AGW_E2E: "1" },
    url: "http://127.0.0.1:3101/agentflows/",
    reuseExistingServer: false,
    timeout: 600_000,
    stdout: "pipe",
  },
  projects: [
    {
      name: "desktop-chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "mobile-chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 } },
    },
  ],
});
