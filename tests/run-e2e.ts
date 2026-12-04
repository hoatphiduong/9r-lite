// Runs the API suite against a throwaway server on :20243 with a fresh DB.
// Reuses a mock upstream if one is already listening on :20129.
import { rmSync } from "node:fs";
import { resolve } from "node:path";

const PORT = "20243";
const DATA_DIR = "./data-e2e";
const PASSWORD = "e2e-password";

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

rmSync(resolve(DATA_DIR), { recursive: true, force: true });

const children: Bun.Subprocess<"ignore", "inherit", "inherit">[] = [];
let exitCode = 1;

try {
  const unit = Bun.spawn([process.execPath, "tests/unit-translate.ts"], { stdout: "inherit", stderr: "inherit" });
  const unitCode = await unit.exited;
  if (unitCode !== 0) throw new Error("translator unit checks failed");

  if (!(await reachable("http://127.0.0.1:20129/v1/chat/completions"))) {
    children.push(
      Bun.spawn([process.execPath, "tests/mock-upstream.ts"], { stdout: "inherit", stderr: "inherit" })
    );
    await waitFor("http://127.0.0.1:20129/v1/chat/completions", "mock upstream");
  }

  children.push(
    Bun.spawn([process.execPath, "src/server/index.ts"], {
      env: {
        ...process.env,
        PORT,
        DATA_DIR,
        INITIAL_PASSWORD: PASSWORD,
        JWT_SECRET: "e2e-jwt-secret",
        APP_SECRET: "e2e-app-secret",
        AUTH_COOKIE_SECURE: "false",
        // Point the OAuth-only providers at the local mock.
        PROVIDER_CODEX_BASE_URL: "http://127.0.0.1:20129/codex",
        PROVIDER_KIRO_BASE_URL: "http://127.0.0.1:20129/kiro",
        PROVIDER_ANTIGRAVITY_BASE_URL: "http://127.0.0.1:20129/antigravity",
        "PROVIDER_MINIMAX-CODE-GLOBAL_BASE_URL": "http://127.0.0.1:20129/minimax/mavis/api/v1/llm/v1/messages",
        "PROVIDER_MINIMAX-CODE-GLOBAL_MODELS_URL": "http://127.0.0.1:20129/minimax/mavis/api/v1/models?region=en&buildEnv=prod",
        "PROVIDER_MINIMAX-CODE-GLOBAL_QUOTA_URL": "http://127.0.0.1:20129",
        "PROVIDER_MINIMAX-CODE-GLOBAL_PLAN_URL": "http://127.0.0.1:20129",
        OAUTH_CODEX_CLIENT_ID: "mock-codex-client",
        OAUTH_CODEX_AUTHORIZE_URL: "http://127.0.0.1:20129/oauth/authorize",
        OAUTH_CODEX_TOKEN_URL: "http://127.0.0.1:20129/oauth/token",
        OAUTH_KIRO_CLIENT_ID: "mock-kiro-client",
        OAUTH_KIRO_DEVICE_URL: "http://127.0.0.1:20129/oauth/device",
        OAUTH_KIRO_TOKEN_URL: "http://127.0.0.1:20129/oauth/token",
        OAUTH_ANTIGRAVITY_CLIENT_ID: "mock-ag-client",
        OAUTH_ANTIGRAVITY_AUTHORIZE_URL: "http://127.0.0.1:20129/oauth/authorize",
        OAUTH_ANTIGRAVITY_TOKEN_URL: "http://127.0.0.1:20129/oauth/token",
        "OAUTH_MINIMAX-CODE-GLOBAL_CLIENT_ID": "mcode-public",
        "OAUTH_MINIMAX-CODE-GLOBAL_DEVICE_URL": "http://127.0.0.1:20129/oauth/minimax/device",
        "OAUTH_MINIMAX-CODE-GLOBAL_TOKEN_URL": "http://127.0.0.1:20129/oauth/minimax/token",
        // Provider usage APIs and CLI credential stores for the M4 checks.
        PROVIDER_KIRO_QUOTA_URL: "http://127.0.0.1:20129/kiro/usage",
        PROVIDER_CLAUDE_QUOTA_URL: "http://127.0.0.1:20129/quota/claude",
        PROVIDER_COARENA_QUOTA_URL: "http://127.0.0.1:20129/coarena/limits",
        PROVIDER_ONEAIAPIKEY_QUOTA_URL: "http://127.0.0.1:20129/oneaiapikey/subscription",
        IMPORT_ROOT: resolve("./tests/fixtures/cli-home"),
      },
      stdout: "inherit",
      stderr: "inherit",
    })
  );
  await waitFor(`http://127.0.0.1:${PORT}/api/health`, "test server");

  const suite = Bun.spawn([process.execPath, "tests/e2e.ts"], {
    env: { ...process.env, BASE: `http://127.0.0.1:${PORT}`, DATA_DIR, INITIAL_PASSWORD: PASSWORD },
    stdout: "inherit",
    stderr: "inherit",
  });
  exitCode = await suite.exited;
} finally {
  for (const child of children) child.kill();
}

process.exit(exitCode);
