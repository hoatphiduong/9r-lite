// Playwright entry point: fresh data dir + the built SPA on port 20242.
// Started by playwright.config.ts; reset happens on every test run.
import { rmSync } from "node:fs";
import { resolve } from "node:path";

rmSync(resolve("./data-test"), { recursive: true, force: true });

process.env.PORT = "20242";
process.env.DATA_DIR = "./data-test";
process.env.JWT_SECRET = "test-only-jwt-secret";
process.env.APP_SECRET = "test-only-app-secret";
process.env.INITIAL_PASSWORD = "test-password-123";
process.env.AUTH_COOKIE_SECURE = "false";
process.env.TAILSCALE_URL = "https://test-device.example.ts.net";
// CLI logins to import and the mock provider usage endpoints for the quota view.
process.env.IMPORT_ROOT = resolve("./tests/fixtures/cli-home");
process.env.PROVIDER_CLAUDE_QUOTA_URL = "http://127.0.0.1:20129/quota/claude";
process.env.PROVIDER_COARENA_QUOTA_URL = "http://127.0.0.1:20129/coarena/limits";
process.env.PROVIDER_ONEAIAPIKEY_QUOTA_URL = "http://127.0.0.1:20129/oneaiapikey/subscription";

const { app } = await import("../src/server/app.ts");

Bun.serve({ port: 20242, idleTimeout: 120, fetch: app.fetch });
console.log("[9r-lite:test] listening on http://127.0.0.1:20242");
