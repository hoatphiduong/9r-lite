// In-place self-update for source checkouts: pull, install, build, then hand
// the process over to a detached relauncher script. Docker images have no
// .git and must be rebuilt from the host (scripts/update-docker.sh).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { checkForUpdates } from "./updateCheck";

export type ApplyUpdateResult =
  | { ok: true; commit: string }
  | { ok: false; code: string; message: string };

let applying = false;

function headOf(): string | null {
  try {
    const out = spawnSync("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), timeout: 2_000, encoding: "utf8" });
    const sha = String(out.stdout ?? "").trim();
    return /^[a-f0-9]{40}$/i.test(sha) ? sha.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** HEAD of the checkout, or the GIT_COMMIT the image was built with. */
export function localHead(): string | null {
  const fromEnv = process.env.GIT_COMMIT?.trim() ?? "";
  if (/^[a-f0-9]{40}$/i.test(fromEnv)) return fromEnv.toLowerCase();
  return headOf();
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: process.cwd(), env: process.env });
    let output = "";
    const grab = (chunk: Buffer) => {
      if (output.length < 8_000) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", grab);
    child.stderr?.on("data", grab);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, output: String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output });
    });
  });
}

const tail = (output: string) =>
  output.trim().split("\n").slice(-4).join("\n").slice(-600) || "no output";

const DOCKER_HINT =
  "This instance runs from a container image. Update on the Docker host with scripts/update-docker.sh (git pull, then GIT_COMMIT=$(git rev-parse HEAD) docker compose up -d --build).";

export async function applySelfUpdate(): Promise<ApplyUpdateResult> {
  if (process.env.SELF_UPDATE_DISABLED === "1") {
    return { ok: false, code: "disabled", message: "Self-update is disabled on this instance." };
  }
  if (process.platform === "win32" || existsSync("/.dockerenv")) {
    return { ok: false, code: "unsupported_environment", message: DOCKER_HINT };
  }
  if (!existsSync(join(process.cwd(), ".git"))) {
    return {
      ok: false,
      code: "unsupported_environment",
      message: "This installation is not a git checkout; update it the way it was installed.",
    };
  }
  if (applying) {
    return { ok: false, code: "busy", message: "An update is already running." };
  }
  applying = true;
  try {
    let check;
    try {
      check = await checkForUpdates(localHead());
    } catch {
      return { ok: false, code: "check_failed", message: "Could not reach GitHub to confirm an update is available." };
    }
    if (check.status !== "update_available") {
      return { ok: false, code: "not_available", message: "There is no newer commit to apply." };
    }

    const status = await run("git", ["status", "--porcelain", "--untracked-files=no"], 10_000);
    if (status.code !== 0) {
      return { ok: false, code: "git_failed", message: `git status failed:\n${tail(status.output)}` };
    }
    if (status.output.trim()) {
      return {
        ok: false,
        code: "dirty_tree",
        message: "The checkout has uncommitted changes. Commit or stash them, then try again.",
      };
    }

    const pull = await run("git", ["pull", "--ff-only"], 120_000);
    if (pull.code !== 0) {
      return { ok: false, code: "pull_failed", message: `git pull failed:\n${tail(pull.output)}` };
    }
    const install = await run(process.execPath, ["install"], 240_000);
    if (install.code !== 0) {
      return { ok: false, code: "install_failed", message: `bun install failed:\n${tail(install.output)}` };
    }
    const build = await run(process.execPath, ["run", "build:web"], 240_000);
    if (build.code !== 0) {
      return { ok: false, code: "build_failed", message: `Web build failed:\n${tail(build.output)}` };
    }

    const commit = headOf() ?? check.latestCommit;
    const dataDir = process.env.DATA_DIR || "./data";
    const logPath = join(isAbsolute(dataDir) ? dataDir : join(process.cwd(), dataDir), "update.log");
    mkdirSync(dirname(logPath), { recursive: true });
    // The old process still holds the port; wait it out, then retry the start
    // a few times so a slow release or crash does not leave the gateway down.
    const script =
      `sleep 2; i=0; while [ $i -lt 10 ]; do ` +
      `"${process.execPath}" src/server/index.ts >> "${logPath}" 2>&1 && exit 0; ` +
      `i=$((i+1)); sleep 2; done; exit 1`;
    const child = spawn("/bin/sh", ["-c", script], {
      cwd: process.cwd(),
      env: { ...process.env, GIT_COMMIT: commit },
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    setTimeout(() => process.exit(0), 1_000);
    return { ok: true, commit };
  } finally {
    // A successful call exits the process first; failures unlock for retry.
    applying = false;
  }
}
