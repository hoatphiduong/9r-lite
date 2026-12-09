import { Hono } from "hono";
import { db } from "./db";
import { requireSession } from "./auth";
import { decryptSecret, encryptSecret, generateApiKey, hmacHex } from "./crypto";

type KeyRow = {
  id: string;
  name: string | null;
  last4: string | null;
  is_active: number;
  is_default: number;
  access_restricted: number;
  access_allow: string | null;
  created_at: number;
  last_used_at: number | null;
};

function toItem(row: KeyRow) {
  let allow: string[] = [];
  if (row.access_allow) {
    try {
      const parsed = JSON.parse(row.access_allow);
      if (Array.isArray(parsed)) allow = parsed.map(String);
    } catch {
      allow = [];
    }
  }
  return {
    id: row.id,
    name: row.name,
    last4: row.last4,
    isActive: !!row.is_active,
    isDefault: !!row.is_default,
    accessRestricted: !!row.access_restricted,
    accessAllow: allow,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

const KEY_COLUMNS =
  "id, name, last4, is_active, is_default, access_restricted, access_allow, created_at, last_used_at";

function normalizeAllow(value: unknown): string[] | "too_many" | null {
  if (!Array.isArray(value)) return null;
  const allow = value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().slice(0, 120))
    .filter(Boolean);
  if (allow.length > 50) return "too_many";
  return allow;
}

export const keysRoutes = new Hono();

keysRoutes.use("*", requireSession);

keysRoutes.get("/", (c) => {
  const rows = db
    .query(`SELECT ${KEY_COLUMNS} FROM api_keys ORDER BY created_at DESC`)
    .all() as KeyRow[];
  return c.json({ items: rows.map(toItem) });
});

// Default keys ship with the install, so their plaintext stays retrievable
// (encrypted at rest) for the owner instead of show-once.
keysRoutes.get("/defaults", (c) => {
  const rows = db
    .query(`SELECT ${KEY_COLUMNS}, key_enc FROM api_keys WHERE is_default = 1 ORDER BY created_at ASC`)
    .all() as (KeyRow & { key_enc: string })[];
  return c.json({
    items: rows.map((row) => {
      let key = "";
      try {
        key = decryptSecret(row.key_enc);
      } catch {
        key = "";
      }
      return { ...toItem(row), key };
    }),
  });
});

// Keys stay encrypted at rest, so exporting hands back the plaintext of exactly
// the ids the owner ticked. The session gate is the only guard on this route.
keysRoutes.post("/export", async (c) => {
  let body: { ids?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const ids = Array.isArray(body.ids)
    ? [...new Set(body.ids.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))]
    : [];
  if (!ids.length) {
    return c.json({ error: "no_keys_selected", message: "Select at least one key to export." }, 400);
  }
  if (ids.length > 200) {
    return c.json({ error: "too_many_keys", message: "Export at most 200 keys at once." }, 400);
  }
  const rows = db
    .query(`SELECT id, name, key_enc FROM api_keys WHERE id IN (${ids.map(() => "?").join(", ")})`)
    .all(...ids) as { id: string; name: string | null; key_enc: string }[];
  return c.json({
    items: rows.map((row) => {
      let key = "";
      try {
        key = decryptSecret(row.key_enc);
      } catch {
        key = "";
      }
      return { id: row.id, name: row.name, key };
    }),
  });
});

keysRoutes.post("/", async (c) => {
  let body: { name?: unknown; accessRestricted?: unknown; accessAllow?: unknown };
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  const name =
    typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : "Untitled key";
  const restricted = body.accessRestricted === true;
  const parsedAllow = normalizeAllow(body.accessAllow);
  if (parsedAllow === "too_many") {
    return c.json({ error: "too_many_models", message: "A key can allow at most 50 models." }, 400);
  }
  const allow = parsedAllow ?? [];

  const plaintext = generateApiKey();
  const id = crypto.randomUUID();
  const now = Date.now();
  db.run(
    "INSERT INTO api_keys (id, name, key_lookup, key_enc, last4, access_restricted, access_allow, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      name,
      hmacHex(plaintext),
      encryptSecret(plaintext),
      plaintext.slice(-4),
      restricted ? 1 : 0,
      allow.length ? JSON.stringify(allow) : null,
      now,
    ]
  );
  const row = db.query(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE id = ?`).get(id) as KeyRow;
  return c.json({ key: plaintext, item: toItem(row) }, 201);
});

keysRoutes.patch("/:id", async (c) => {
  const id = c.req.param("id");
  let body: { isActive?: unknown; name?: unknown; accessRestricted?: unknown; accessAllow?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const row = db.query(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE id = ?`).get(id) as KeyRow | null;
  if (!row) return c.json({ error: "not_found" }, 404);

  if (typeof body.isActive === "boolean") {
    db.run("UPDATE api_keys SET is_active = ? WHERE id = ?", [body.isActive ? 1 : 0, id]);
  }
  if (typeof body.name === "string" && body.name.trim()) {
    db.run("UPDATE api_keys SET name = ? WHERE id = ?", [body.name.trim().slice(0, 60), id]);
  }
  if (typeof body.accessRestricted === "boolean") {
    db.run("UPDATE api_keys SET access_restricted = ? WHERE id = ?", [body.accessRestricted ? 1 : 0, id]);
  }
  if ("accessAllow" in body) {
    const allow = normalizeAllow(body.accessAllow);
    if (allow === "too_many") {
      return c.json({ error: "too_many_models", message: "A key can allow at most 50 models." }, 400);
    }
    if (allow) {
      db.run("UPDATE api_keys SET access_allow = ? WHERE id = ?", [allow.length ? JSON.stringify(allow) : null, id]);
    }
  }
  const updated = db.query(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE id = ?`).get(id) as KeyRow;
  return c.json({ item: toItem(updated) });
});

keysRoutes.delete("/:id", (c) => {
  db.run("DELETE FROM api_keys WHERE id = ?", [c.req.param("id")]);
  return c.json({ ok: true });
});
