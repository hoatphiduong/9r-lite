// Runs the API suite against a fresh mock upstream and an isolated data directory.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";

const PASSWORD = "e2e-password";
const HOST = "127.0.0.1";

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate an isolated test port."));
        return;
      }
      server.close((error) => error ? reject(error) : resolvePort(address.port));
    });
  });
}

const [apiPort, mockPort] = await Promise.all([freePort(), freePort()]);
const PORT = String(apiPort);
const MOCK_BASE = `http://${HOST}:${mockPort}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "9r-lite-api-e2e-"));
// CLI-tools apply writes into the user profile; keep it out of the real home.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "9r-lite-e2e-home-"));

async function reachable(url: string) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
    return res.status > 0;
  } catch {
    return false;
  }
}

async function waitFor(url: string, label: string) {
  for (let i = 0; i < 120; i++) {
    if (await reachable(url)) return;
    await Bun.sleep(100);
  }
  throw new Error(`${label} did not start`);
}

const children: Bun.Subprocess<"ignore", "inherit", "inherit">[] = [];
let exitCode = 1;

try {
  for (const unitFile of [
    "tests/unit-translate.ts",
    "tests/unit-key-export.ts",
    "tests/unit-pricing.ts",
    "tests/compression.test.ts",
    "tests/update-check.test.ts",
    "tests/migrate-prefixes.test.ts",
  ]) {
    const unit = Bun.spawn([process.execPath, unitFile], { stdout: "inherit", stderr: "inherit" });
    const unitCode = await unit.exited;
    if (unitCode !== 0) throw new Error(`${unitFile} failed`);
  }

  children.push(
    Bun.spawn([process.execPath, "tests/mock-upstream.ts"], {
      env: { ...process.env, PORT: String(mockPort) },
      stdout: "inherit",
      stderr: "inherit",
    })
  );
  await waitFor(`${MOCK_BASE}/__stats`, "isolated mock upstream");

  children.push(
    Bun.spawn([process.execPath, "src/server/index.ts"], {
      env: {
        ...process.env,
        HOST,
        PORT,
        DATA_DIR,
        INITIAL_PASSWORD: PASSWORD,
        JWT_SECRET: "e2e-jwt-secret",
        APP_SECRET: "e2e-app-secret",
        AUTH_COOKIE_SECURE: "false",
        UPSTREAM_TIMEOUT_MS: "1000",
        USERPROFILE: FAKE_HOME,
        HOME: FAKE_HOME,
        // Keep the destructive in-place update path out of tests.
        SELF_UPDATE_DISABLED: "1",
        // Point the OAuth-only providers at the local mock.
        PROVIDER_CODEX_BASE_URL: `${MOCK_BASE}/codex`,
        PROVIDER_KIRO_BASE_URL: `${MOCK_BASE}/kiro`,
        PROVIDER_ANTIGRAVITY_BASE_URL: `${MOCK_BASE}/antigravity`,
        PROVIDER_GROQ_BASE_URL: `${MOCK_BASE}/groq/openai/v1`,
        PROVIDER_QODER_BASE_URL: `${MOCK_BASE}/qoder/qsvr/v1`,
        PROVIDER_QODER_QUOTA_URL: `${MOCK_BASE}/qoder/quota/usage`,
        "PROVIDER_MINIMAX-CODE-GLOBAL_BASE_URL": `${MOCK_BASE}/minimax/mavis/api/v1/llm/v1/messages`,
        "PROVIDER_MINIMAX-CODE-GLOBAL_MODELS_URL": `${MOCK_BASE}/minimax/mavis/api/v1/models?region=en&buildEnv=prod`,
        "PROVIDER_MINIMAX-CODE-GLOBAL_QUOTA_URL": MOCK_BASE,
        "PROVIDER_MINIMAX-CODE-GLOBAL_PLAN_URL": MOCK_BASE,
        OAUTH_CODEX_CLIENT_ID: "mock-codex-client",
        OAUTH_CODEX_LOOPBACK_PORT: "0",
        OAUTH_CODEX_AUTHORIZE_URL: `${MOCK_BASE}/oauth/authorize`,
        OAUTH_CODEX_TOKEN_URL: `${MOCK_BASE}/oauth/token`,
        OAUTH_KIRO_CLIENT_ID: "mock-kiro-client",
        OAUTH_KIRO_DEVICE_URL: `${MOCK_BASE}/oauth/device`,
        OAUTH_KIRO_TOKEN_URL: `${MOCK_BASE}/oauth/token`,
        OAUTH_ANTIGRAVITY_CLIENT_ID: "mock-ag-client",
        OAUTH_ANTIGRAVITY_AUTHORIZE_URL: `${MOCK_BASE}/oauth/authorize`,
        OAUTH_ANTIGRAVITY_TOKEN_URL: `${MOCK_BASE}/oauth/token`,
        OAUTH_ANTIGRAVITY_USERINFO_URL: `${MOCK_BASE}/oauth/userinfo`,
        OAUTH_ANTIGRAVITY_LOAD_CODE_ASSIST_URL: `${MOCK_BASE}/antigravity/v1internal:loadCodeAssist`,
        OAUTH_ANTIGRAVITY_ONBOARD_USER_URL: `${MOCK_BASE}/antigravity/v1internal:onboardUser`,
        PROVIDER_ANTIGRAVITY_QUOTA_URL: `${MOCK_BASE}/antigravity/v1internal:retrieveUserQuotaSummary`,
        "OAUTH_MINIMAX-CODE-GLOBAL_CLIENT_ID": "mcode-public",
        "OAUTH_MINIMAX-CODE-GLOBAL_DEVICE_URL": `${MOCK_BASE}/oauth/minimax/device`,
        "OAUTH_MINIMAX-CODE-GLOBAL_TOKEN_URL": `${MOCK_BASE}/oauth/minimax/token`,
        // Provider usage APIs and CLI credential stores for the M4 checks.
        PROVIDER_KIRO_QUOTA_URL: `${MOCK_BASE}/kiro/usage`,
        PROVIDER_CLAUDE_QUOTA_URL: `${MOCK_BASE}/quota/claude`,
        PROVIDER_COARENA_QUOTA_URL: `${MOCK_BASE}/coarena/limits`,
        PROVIDER_ONEAIAPIKEY_QUOTA_URL: `${MOCK_BASE}/oneaiapikey/subscription`,
        "PROVIDER_FREE-PI_QUOTA_URL": `${MOCK_BASE}/free-pi/me`,
        PROVIDER_OPENROUTER_QUOTA_URL: `${MOCK_BASE}/openrouter/key`,
        IMPORT_ROOT: resolve("./tests/fixtures/cli-home"),
        // Free-Pi serves account, catalog and CLI chat from one origin; pasted
        // inference keys use the inference host (the mock here).
        FREEPI_BASE_URL: MOCK_BASE,
        FREEPI_INFERENCE_BASE_URL: `${MOCK_BASE}/v1`,
      },
      stdout: "inherit",
      stderr: "inherit",
    })
  );
  await waitFor(`http://127.0.0.1:${PORT}/api/health`, "test server");

  const suite = Bun.spawn([process.execPath, "tests/e2e.ts"], {
    env: { ...process.env, BASE: `http://${HOST}:${PORT}`, MOCK_BASE, DATA_DIR, FAKE_HOME, INITIAL_PASSWORD: PASSWORD },
    stdout: "inherit",
    stderr: "inherit",
  });
  exitCode = await suite.exited;
} finally {
  for (const child of children) child.kill();
  await Promise.all(children.map((child) => child.exited));
  rmSync(DATA_DIR, { recursive: true, force: true });
  rmSync(FAKE_HOME, { recursive: true, force: true });
}

process.exit(exitCode);
