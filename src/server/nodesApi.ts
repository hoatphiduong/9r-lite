// Custom nodes: user-hosted OpenAI- or Anthropic-compatible servers addressed
// as `prefix/model`.

import { Hono } from "hono";
import { db } from "./db";
import { requireSession } from "./auth";
import { decryptSecret, encryptSecret } from "./crypto";
import { baseUrlError, originOf } from "./baseUrl";
import type { NodeRow } from "./router";

type NodeBody = {
  type?: unknown;
  name?: unknown;
  prefix?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  isActive?: unknown;
};

function readData(row: NodeRow): Record<string, any> {
  try {
    return JSON.parse(row.data);
  } catch {
    return {};
  }
}

function toNodeItem(row: NodeRow, reveal = false) {
  const data = readData(row);
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    prefix: row.prefix,
    baseUrl: row.base_url,
    isActive: !!row.is_active,
    hasKey: !!data.apiKeyEnc,
    apiKey: reveal && data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : undefined,
    createdAt: (row as any).created_at,
  };
}

const PREFIX_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

const COLUMNS = "id, type, name, prefix, base_url, data, is_active, created_at";

// A node prefix must not shadow an OpenAI-compatible endpoint prefix.
function compatiblePrefixTaken(prefix: string): boolean {
  const rows = db.query("SELECT data FROM provider_connections WHERE provider = 'openai-compatible'").all() as {
    data: string;
  }[];
  return rows.some((row) => {
    try {
      return JSON.parse(row.data ?? "{}").prefix === prefix;
    } catch {
      return false;
    }
  });
}

export const nodesRoutes = new Hono();
nodesRoutes.use("*", requireSession);

nodesRoutes.get("/", (c) => {
  const rows = db.query(`SELECT ${COLUMNS} FROM provider_nodes ORDER BY created_at ASC`).all() as NodeRow[];
  return c.json({ items: rows.map((r) => toNodeItem(r)) });
});

nodesRoutes.post("/", async (c) => {
  let body: NodeBody;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const type = body.type === "anthropic" ? "anthropic" : body.type === "openai" ? "openai" : null;
  if (!type) return c.json({ error: "invalid_type", message: "Type must be openai or anthropic." }, 400);
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
  if (!name) return c.json({ error: "name_required", message: "Name is required." }, 400);
  const prefix = typeof body.prefix === "string" ? body.prefix.trim() : "";
  if (!PREFIX_RE.test(prefix)) {
    return c.json({ error: "invalid_prefix", message: "Prefix must start with a letter or digit and use letters, digits, - or _." }, 400);
  }
  const rawBase = typeof body.baseUrl === "string" ? body.baseUrl.trim().replace(/\/+$/, "") : "";
  const baseError = baseUrlError(rawBase);
  if (baseError) {
    return c.json({ error: "invalid_base_url", message: baseError }, 400);
  }
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  if (!apiKey) return c.json({ error: "api_key_required", message: "API key is required." }, 400);
  if (db.query("SELECT 1 FROM provider_nodes WHERE prefix = ?").get(prefix) || compatiblePrefixTaken(prefix)) {
    return c.json({ error: "prefix_taken", message: `“${prefix}” is already in use.` }, 409);
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  db.run(
    "INSERT INTO provider_nodes (id, type, name, prefix, base_url, data, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)",
    [id, type, name, prefix, rawBase, JSON.stringify({ apiKeyEnc: encryptSecret(apiKey) }), now, now]
  );
  const row = db.query(`SELECT ${COLUMNS} FROM provider_nodes WHERE id = ?`).get(id) as NodeRow;
  return c.json({ item: toNodeItem(row) }, 201);
});

nodesRoutes.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const row = db.query(`SELECT ${COLUMNS} FROM provider_nodes WHERE id = ?`).get(id) as NodeRow | null;
  if (!row) return c.json({ error: "not_found" }, 404);
  let body: NodeBody;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const nextName = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : null;
  let nextPrefix: string | null = null;
  if (typeof body.prefix === "string" && body.prefix.trim() !== row.prefix) {
    const prefix = body.prefix.trim();
    if (!PREFIX_RE.test(prefix)) {
      return c.json({ error: "invalid_prefix", message: "Prefix must start with a letter or digit and use letters, digits, - or _." }, 400);
    }
    if (
      db.query("SELECT 1 FROM provider_nodes WHERE prefix = ? AND id != ?").get(prefix, id) ||
      compatiblePrefixTaken(prefix)
    ) {
      return c.json({ error: "prefix_taken", message: `“${prefix}” is already in use.` }, 409);
    }
    nextPrefix = prefix;
  }
  let nextBase: string | null = null;
  if (typeof body.baseUrl === "string") {
    const rawBase = body.baseUrl.trim().replace(/\/+$/, "");
    const baseError = baseUrlError(rawBase);
    if (baseError) {
      return c.json({ error: "invalid_base_url", message: baseError }, 400);
    }
    // A new host would receive the stored key, so it has to be supplied again.
    const hasNewKey = typeof body.apiKey === "string" && body.apiKey.trim() !== "";
    if (originOf(rawBase) !== originOf(row.base_url) && !hasNewKey) {
      return c.json(
        { error: "api_key_required", message: "Enter the API key again when you change the base URL host." },
        400
      );
    }
    nextBase = rawBase;
  }
  if (nextName) db.run("UPDATE provider_nodes SET name = ? WHERE id = ?", [nextName, id]);
  if (nextPrefix) db.run("UPDATE provider_nodes SET prefix = ? WHERE id = ?", [nextPrefix, id]);
  if (nextBase) db.run("UPDATE provider_nodes SET base_url = ? WHERE id = ?", [nextBase, id]);
  if (typeof body.isActive === "boolean") {
    db.run("UPDATE provider_nodes SET is_active = ? WHERE id = ?", [body.isActive ? 1 : 0, id]);
  }
  if (typeof body.apiKey === "string" && body.apiKey.trim()) {
    const data = readData(row);
    data.apiKeyEnc = encryptSecret(body.apiKey.trim());
    db.run("UPDATE provider_nodes SET data = ? WHERE id = ?", [JSON.stringify(data), id]);
  }
  db.run("UPDATE provider_nodes SET updated_at = ? WHERE id = ?", [Date.now(), id]);
  const updated = db.query(`SELECT ${COLUMNS} FROM provider_nodes WHERE id = ?`).get(id) as NodeRow;
  return c.json({ item: toNodeItem(updated) });
});

nodesRoutes.post("/:id/validate", async (c) => {
  const row = db.query(`SELECT ${COLUMNS} FROM provider_nodes WHERE id = ?`).get(c.req.param("id")) as NodeRow | null;
  if (!row) return c.json({ error: "not_found" }, 404);
  const data = readData(row);
  const key = data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
  try {
    const isAnthropic = row.type === "anthropic";
    const url = isAnthropic ? `${row.base_url.replace(/\/v1$/, "")}/v1/models` : `${row.base_url}/models`;
    const headers: Record<string, string> = isAnthropic
      ? { "x-api-key": key, "anthropic-version": "2023-06-01", accept: "application/json" }
      : { authorization: `Bearer ${key}`, accept: "application/json" };
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      return c.json({ ok: false, status: res.status, message: (json?.error?.message ?? text).slice(0, 200) || `HTTP ${res.status}` }, 502);
    }
    const models = (json?.data ?? json?.models ?? [])
      .map((m: any) => String(m.id ?? m.name ?? "").replace(/^models\//, ""))
      .filter(Boolean);
    return c.json({ ok: true, status: res.status, models });
  } catch (e) {
    return c.json({ ok: false, status: 0, message: e instanceof Error ? e.message : "Network error." }, 502);
  }
});

nodesRoutes.delete("/:id", (c) => {
  db.run("DELETE FROM provider_nodes WHERE id = ?", [c.req.param("id")]);
  return c.json({ ok: true });
});
