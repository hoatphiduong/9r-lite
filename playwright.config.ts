import { defineConfig } from "@playwright/test";

const BUN = process.platform === "win32" ? "node_modules\\.bin\\bun.cmd" : "node_modules/.bin/bun";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 7_500 },
  reporter: [["list"]],
  outputDir: "test-results",
  use: {
    baseURL: "http://127.0.0.1:20242",
    channel: "chrome",
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
  },
  projects: [
    { name: "setup", testMatch: /global\.setup\.ts/ },
    {
      name: "chrome",
      testMatch: /.*\.spec\.ts/,
      dependencies: ["setup"],
      use: { storageState: "e2e/.auth/state.json" },
    },
  ],
  webServer: [
    {
      command: `${BUN} tests/mock-upstream.ts`,
      url: "http://127.0.0.1:20129/v1/models",
      reuseExistingServer: true,
      timeout: 15_000,
      // Bun auto-loads the project .env, which sets a dev PORT; pin the mock port.
      env: { ...process.env, PORT: "20129" } as Record<string, string>,
    },
    {
      command: `${BUN} tests/start-test-server.ts`,
      url: "http://127.0.0.1:20242/api/health",
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
