import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testIgnore: "**/server-extensions-live.spec.ts",
  timeout: 120_000,
  expect: { timeout: 30_000 },
  // 测试之间不共享状态：使用 Server 的测试各自启动 Standalone Host。
  // Tests share no state: every test that uses the Server starts its own Standalone Host.
  fullyParallel: true,
  workers: 2,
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
