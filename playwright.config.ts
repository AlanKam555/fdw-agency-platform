import { defineConfig, devices } from "@playwright/test";

const skipServer = process.env.PLAYWRIGHT_SKIP_WEBSERVER === "1";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 180_000,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3000",
    trace: "retain-on-failure",
    navigationTimeout: 20_000,
    actionTimeout: 15_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: skipServer
    ? undefined
    : {
        command: "npm run start",
        url: "http://127.0.0.1:3000/api/health",
        env: {
          ...process.env,
          BOT_PROTECTION: "off",
          EMAIL_DRIVER: "console",
          PASSWORD_RESET_ALLOW_CONSOLE: "true",
        },
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
      },
});
