import { Hono } from "hono";
import type { Context } from "hono";
import { getConnInfo } from "hono/bun";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "./db";
import { getSettings, requireSession } from "./auth";
import { INITIAL_PASSWORD, TAILSCALE_URL } from "./config";

const VERSION = "0.2.0-m1";

type FullSettings = {
  require_login: number;
  password_hash: string | null;
  locale: string;
  theme: string;
  sticky_limit: number;
  even_usage: number;
  rtk_enabled: number;
  caveman_enabled: number;
  ponytail_mode: string;
  custom_system_prompt: string | null;
  headroom_enabled: number;
  headroom_url: string | null;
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
    passwordSet: !!s.password_hash,
    defaultPassword: !s.password_hash,
    version: VERSION,
    tailscaleUrl: TAILSCALE_URL,
    tokenSaver: {
      rtk: !!s.rtk_enabled,
      caveman: !!s.caveman_enabled,
      ponytail: s.ponytail_mode,
      customPrompt: s.custom_system_prompt ?? "",
      headroom: { enabled: !!s.headroom_enabled, url: s.headroom_url ?? "" },
    },
  };
}

function isLoopback(c: Context): boolean {
  try {
    const info = getConnInfo(c);
    const addr = info.remote.address;
    if (!addr) return true;
    return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  } catch {
    return true;
  }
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
  return c.json(publicSettings());
});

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

  const s = full();
  let ok = false;
  if (s.password_hash) {
    try {
      ok = await Bun.password.verify(current, s.password_hash);
    } catch {
      ok = false;
    }
  } else {
    ok = current === INITIAL_PASSWORD;
  }
  if (!ok) return c.json({ error: "wrong_password", message: "The current password is not correct." }, 401);

  const hash = await Bun.password.hash(next);
  db.run("UPDATE settings SET password_hash = ?, updated_at = ? WHERE id = 1", [hash, Date.now()]);
  return c.json({ ok: true });
});

settingsRoutes.get("/db/backup", async (c) => {
  if (!isLoopback(c)) {
    return c.json({ error: "loopback_only", message: "Backups can only be downloaded from this machine." }, 403);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(tmpdir(), `9r-lite-backup-${stamp}.sqlite`);
  try {
    db.run("VACUUM INTO ?", [file]);
    const buf = readFileSync(file);
    return new Response(buf, {
      headers: {
        "content-type": "application/vnd.sqlite3",
        "content-disposition": `attachment; filename="9r-lite-${stamp}.sqlite"`,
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
  if (!isLoopback(c)) {
    return c.json({ error: "loopback_only", message: "Imports can only run from this machine." }, 403);
  }
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "invalid_body", message: "Send the backup as multipart/form-data." }, 400);
  }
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
        return c.json({ error: "not_a_backup", message: "The file has no 9r-lite schema." }, 400);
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
