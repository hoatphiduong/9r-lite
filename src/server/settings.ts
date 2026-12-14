import { Hono } from "hono";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "./db";
import {
  clearPasswordFailures,
  getSettings,
  notePasswordFailure,
  passwordAttemptLimited,
  requireSession,
} from "./auth";
import { INITIAL_PASSWORD, TAILSCALE_URL } from "./config";
import { checkForUpdates, type UpdateCheck } from "./updateCheck";
import { applySelfUpdate, localHead } from "./selfUpdate";
import { VERSION } from "../version";

const GIT_COMMIT = localHead();
const UPDATE_CACHE_MS = 5 * 60_000;
let updateCache: { expiresAt: number; value: UpdateCheck } | null = null;
let updateFailureUntil = 0;
let updateRequest: Promise<UpdateCheck> | null = null;

type FullSettings = {
  require_login: number;
  password_hash: string | null;
  locale: string;
  theme: string;
  sticky_limit: number;
  even_usage: number;
  quota_headroom: number;
  rtk_enabled: number;
  caveman_enabled: number;
  ponytail_mode: string;
  custom_system_prompt: string | null;
  headroom_enabled: number;
  headroom_url: string | null;
  rea_allow_enabled: number;
  enable_translator: number;
};

function full(): FullSettings {
  return getSettings() as unknown as FullSettings;
}

function publicSettings() {
  const s = full();
  return {
    requireLogin: !!s.require_login,
    locale: s.locale,
    theme: s.theme,
    stickyLimit: s.sticky_limit,
    evenUsage: !!s.even_usage,
    quotaHeadroom: !!s.quota_headroom,
    passwordSet: !!s.password_hash,
    defaultPassword: !s.password_hash,
    version: VERSION,
    commit: GIT_COMMIT,
    tailscaleUrl: TAILSCALE_URL,
    tokenSaver: {
      rtk: !!s.rtk_enabled,
      caveman: !!s.caveman_enabled,
      ponytail: s.ponytail_mode,
      customPrompt: s.custom_system_prompt ?? "",
      headroom: { enabled: !!s.headroom_enabled, url: s.headroom_url ?? "" },
      reaAllow: !!s.rea_allow_enabled,
    },
  };
}

const TABLES_ORDER = [
  // parent → child; used for insert order (deletes run reversed).
  "settings",
  "provider_connections",
  "api_keys",
  "provider_nodes",
  "combos",
  "aliases",
  "model_states",
  "pricing_overrides",
  "usage_daily",
  "usage_history",
  "request_details",
  "sticky_state",
  "quota_state",
  "connection_models",
  "oauth_states",
];

export const settingsRoutes = new Hono();

settingsRoutes.use("*", requireSession);

settingsRoutes.get("/", (c) => c.json(publicSettings()));

settingsRoutes.get("/updates", async (c) => {
  const now = Date.now();
  if (updateCache && updateCache.expiresAt > now) return c.json(updateCache.value);
  if (updateFailureUntil > now) return c.json({ status: "check_failed" } satisfies UpdateCheck);

  try {
    updateRequest ??= checkForUpdates(GIT_COMMIT);
    const value = await updateRequest;
    updateCache = { expiresAt: Date.now() + UPDATE_CACHE_MS, value };
    updateFailureUntil = 0;
    return c.json(value);
  } catch {
    updateFailureUntil = Date.now() + 30_000;
    return c.json({ status: "check_failed" } satisfies UpdateCheck);
  } finally {
    updateRequest = null;
  }
});

settingsRoutes.post("/updates/apply", async (c) => {
  const result = await applySelfUpdate();
  if (!result.ok) return c.json({ error: result.code, message: result.message }, 409);
  return c.json({ ok: true, restarting: true, commit: result.commit }, 202);
});

settingsRoutes.patch("/", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  if (typeof body.requireLogin === "boolean") {
    db.run("UPDATE settings SET require_login = ?, updated_at = ? WHERE id = 1", [
      body.requireLogin ? 1 : 0,
      Date.now(),
    ]);
  }
  if (typeof body.locale === "string" && ["en", "vi"].includes(body.locale)) {
    db.run("UPDATE settings SET locale = ? WHERE id = 1", [body.locale]);
  }
  if (typeof body.theme === "string" && ["light", "dark", "system"].includes(body.theme)) {
    db.run("UPDATE settings SET theme = ? WHERE id = 1", [body.theme]);
  }
  if (typeof body.stickyLimit === "number" && body.stickyLimit >= 0 && body.stickyLimit <= 20) {
    db.run("UPDATE settings SET sticky_limit = ? WHERE id = 1", [Math.round(body.stickyLimit)]);
  }
  if (typeof body.evenUsage === "boolean") {
    db.run("UPDATE settings SET even_usage = ?, updated_at = ? WHERE id = 1", [body.evenUsage ? 1 : 0, Date.now()]);
  }
  if (typeof body.quotaHeadroom === "boolean") {
    db.run("UPDATE settings SET quota_headroom = ?, updated_at = ? WHERE id = 1", [body.quotaHeadroom ? 1 : 0, Date.now()]);
  }
  return c.json(publicSettings());
});

async function matchesOwnerPassword(password: string): Promise<boolean> {
  if (!password) return false;
  const s = full();
  if (s.password_hash) {
    try {
      return await Bun.password.verify(password, s.password_hash);
    } catch {
      return false;
    }
  }
  return password === INITIAL_PASSWORD;
}

settingsRoutes.post("/password", async (c) => {
  let body: { currentPassword?: unknown; newPassword?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const current = typeof body.currentPassword === "string" ? body.currentPassword : "";
  const next = typeof body.newPassword === "string" ? body.newPassword : "";
  if (!current) return c.json({ error: "current_password_required", message: "Enter the current password." }, 400);
  if (next.length < 8) return c.json({ error: "weak_password", message: "Use at least 8 characters." }, 400);
  if (passwordAttemptLimited(c)) {
    return c.json({ error: "rate_limited", message: "Too many attempts. Wait a minute." }, 429);
  }

  if (!(await matchesOwnerPassword(current))) {
    notePasswordFailure(c);
    return c.json({ error: "wrong_password", message: "The current password is not correct." }, 401);
  }
  clearPasswordFailures(c);

  const hash = await Bun.password.hash(next);
  db.run("UPDATE settings SET password_hash = ?, updated_at = ? WHERE id = 1", [hash, Date.now()]);
  return c.json({ ok: true });
});

settingsRoutes.post("/db/backup", async (c) => {
  let body: { password?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  if (passwordAttemptLimited(c)) {
    return c.json({ error: "rate_limited", message: "Too many attempts. Wait a minute." }, 429);
  }
  const password = typeof body.password === "string" ? body.password : "";
  if (!(await matchesOwnerPassword(password))) {
    notePasswordFailure(c);
    return c.json({ error: "wrong_password", message: "The dashboard password is not correct." }, 401);
  }
  clearPasswordFailures(c);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(tmpdir(), `9r-lite-backup-${stamp}.sqlite`);
  try {
    db.run("VACUUM INTO ?", [file]);
    const buf = readFileSync(file);
    return new Response(buf, {
      headers: {
        "content-type": "application/vnd.sqlite3",
        "content-disposition": `attachment; filename="9deep-seek-${stamp}.sqlite"`,
      },
    });
  } catch (e) {
    return c.json({ error: "backup_failed", message: e instanceof Error ? e.message : "Could not write the backup." }, 500);
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
});

settingsRoutes.post("/db/import", async (c) => {
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "invalid_body", message: "Send the backup as multipart/form-data." }, 400);
  }
  if (passwordAttemptLimited(c)) {
    return c.json({ error: "rate_limited", message: "Too many attempts. Wait a minute." }, 429);
  }
  const password = typeof form.get("password") === "string" ? (form.get("password") as string) : "";
  if (!(await matchesOwnerPassword(password))) {
    notePasswordFailure(c);
    return c.json({ error: "wrong_password", message: "The dashboard password is not correct." }, 401);
  }
  clearPasswordFailures(c);
  if (form.get("confirm") !== "replace") {
    return c.json({ error: "confirm_required", message: "Send confirm=replace to overwrite the current database." }, 400);
  }
  const file = form.get("file");
  if (!(file instanceof Blob)) {
    return c.json({ error: "file_required", message: "Attach the .sqlite backup file." }, 400);
  }
  if (file.size > 200 * 1024 * 1024) {
    return c.json({ error: "file_too_large", message: "Backups over 200 MB are not supported." }, 400);
  }

  const tmp = join(tmpdir(), `9r-lite-import-${Date.now()}.sqlite`);
  try {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    if (Buffer.from(head).toString("latin1") !== "SQLite format 3\u0000") {
      return c.json({ error: "not_sqlite", message: "That file is not a SQLite database." }, 400);
    }
    writeFileSync(tmp, Buffer.from(await file.arrayBuffer()));

    db.run("ATTACH DATABASE ? AS imp", [tmp]);
    try {
      const hasMigrations = db
        .query("SELECT 1 FROM imp.sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
        .get();
      if (!hasMigrations) {
        return c.json({ error: "not_a_backup", message: "The file has no 9deep-seek schema." }, 400);
      }
      const impTables = new Set(
        (db.query("SELECT name FROM imp.sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
      );
      const copyable = TABLES_ORDER.filter((t) => impTables.has(t));
      for (const t of copyable) {
        const mainCols = (db.query(`PRAGMA main.table_info(${t})`).all() as unknown[]).length;
        const impCols = (db.query(`PRAGMA imp.table_info(${t})`).all() as unknown[]).length;
        if (mainCols !== impCols) {
          return c.json(
            { error: "schema_mismatch", message: `Table ${t} has ${impCols} columns in the backup, expected ${mainCols}.` },
            400
          );
        }
      }

      db.exec("PRAGMA foreign_keys = OFF");
      try {
        db.transaction(() => {
          for (const t of [...TABLES_ORDER].reverse()) {
            if (impTables.has(t)) db.run(`DELETE FROM main.${t}`);
          }
          for (const t of TABLES_ORDER) {
            if (impTables.has(t)) db.run(`INSERT INTO main.${t} SELECT * FROM imp.${t}`);
          }
        })();
      } finally {
        db.exec("PRAGMA foreign_keys = ON");
      }
      return c.json({ ok: true, importedTables: copyable });
    } finally {
      try {
        db.run("DETACH DATABASE imp");
      } catch {
        /* detached with the transaction */
      }
    }
  } catch (e) {
    return c.json({ error: "import_failed", message: e instanceof Error ? e.message : "Import failed." }, 500);
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
  }
});
