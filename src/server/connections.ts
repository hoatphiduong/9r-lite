// Provider connections: OpenAI-compatible endpoints (M0), registry providers
// with API keys, plus probe/model-list helpers used by the dashboard.

import { Hono } from "hono";
import { db } from "./db";
import { requireSession } from "./auth";
import { decryptSecret, encryptSecret } from "./crypto";
import { FREEPI_ORIGIN, getProvider, isExecutable } from "./providers/registry";
import { ensureFreshToken } from "./oauth";
import { baseUrlError, originOf } from "./baseUrl";
import { clearCooldown, connPrefix, type ConnRow } from "./router";

type ConnBody = {
  provider?: unknown;
  name?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  apiKeys?: unknown;
  priority?: unknown;
  isActive?: unknown;
  sequential?: unknown;
  prefix?: unknown;
};

const PREFIX_MAX = 40;
const PREFIX_RE = /^[a-z0-9][a-z0-9-]*$/;

const normalizeBase = (value: string) => value.replace(/\/+$/, "");

function compatibleRows(): ConnRow[] {
  return db.query(`SELECT ${COLUMNS} FROM provider_connections WHERE provider = 'openai-compatible'`).all() as ConnRow[];
}

function nodePrefixTaken(prefix: string): boolean {
  return !!db.query("SELECT 1 FROM provider_nodes WHERE prefix = ?").get(prefix);
}

type PrefixCheck = { ok: true; prefix: string } | { ok: false; error: string; message: string };

// A prefix names one endpoint: required for new compatible connections, safe as
// a single path segment, unique across endpoints, and one base URL per prefix.
function checkPrefix(raw: unknown, baseUrl: string): PrefixCheck {
  const prefix = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!prefix) {
    return {
      ok: false,
      error: "prefix_required",
      message: "Choose a prefix. OpenAI-compatible models are called as prefix/model-id.",
    };
  }
  if (prefix.length > PREFIX_MAX || !PREFIX_RE.test(prefix)) {
    return {
      ok: false,
      error: "invalid_prefix",
      message: "Use one lowercase segment of letters, digits and dashes, starting with a letter or digit.",
    };
  }
  if (prefix === "openai-compatible" || getProvider(prefix) || nodePrefixTaken(prefix)) {
    return { ok: false, error: "prefix_reserved", message: `“${prefix}” is already used as a provider or node prefix.` };
  }
  // Aliases and combos resolve before endpoint prefixes, so a same-named prefix
  // would be unreachable.
  if (db.query("SELECT 1 FROM aliases WHERE alias = ?").get(prefix) || db.query("SELECT 1 FROM combos WHERE name = ?").get(prefix)) {
    return { ok: false, error: "prefix_reserved", message: `“${prefix}” is already used as an alias or combo name.` };
  }
  const rows = compatibleRows();
  for (const row of rows) {
    if (connPrefix(row) !== prefix) continue;
    if (normalizeBase(String(readData(row).baseUrl ?? "")) !== baseUrl) {
      return { ok: false, error: "prefix_in_use", message: `The prefix “${prefix}” already belongs to another endpoint.` };
    }
  }
  for (const row of rows) {
    const other = connPrefix(row);
    if (other && other !== prefix && normalizeBase(String(readData(row).baseUrl ?? "")) === baseUrl) {
      return { ok: false, error: "prefix_mismatch", message: `This base URL already uses the prefix “${other}”.` };
    }
  }
  return { ok: true, prefix };
}

function readData(row: ConnRow): Record<string, any> {
  try {
    return JSON.parse(row.data);
  } catch {
    return {};
  }
}

export function toConnItem(row: ConnRow) {
  const data = readData(row);
  const def = getProvider(row.provider);
  return {
    id: row.id,
    provider: row.provider,
    providerLabel: def?.label ?? (row.provider === "openai-compatible" ? "OpenAI-compatible" : row.provider),
    authType: row.auth_type,
    name: row.name,
    baseUrl: data.baseUrl ?? def?.baseUrl ?? "",
    prefix: typeof data.prefix === "string" && data.prefix ? data.prefix : null,
    account: data.account ?? row.email ?? null,
    priority: row.priority,
    isActive: !!row.is_active,
    sequential: !!row.sequential,
    testStatus: row.test_status,
    lastError: row.last_error,
    rateLimitedUntil: row.rate_limited_until,
    createdAt: row.created_at,
  };
}

// Synced model lists live in connection_models; the list endpoint joins the
// count so rows can show how many models the connection last pulled.
type SyncedInfo = { count: number; fetchedAt: number };

function syncedModelMap(): Map<string, SyncedInfo> {
  const rows = db
    .query("SELECT connection_id, data, fetched_at FROM connection_models")
    .all() as { connection_id: string; data: string; fetched_at: number }[];
  const map = new Map<string, SyncedInfo>();
  for (const row of rows) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(row.data);
    } catch {
      parsed = null;
    }
    map.set(row.connection_id, { count: Array.isArray(parsed) ? parsed.length : 0, fetchedAt: row.fetched_at });
  }
  return map;
}

function validHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

const PROBE_TIMEOUT = 8000;

type ProbeResult = { ok: boolean; status: number; message?: string; models?: string[] };

// Known model-list shapes: {data:[{id}]}, {models:[...]}, a bare array, and
// MiniMax Code's {providers:[{providerId, config:{models:{<id>:{…}}}}]}.
function parseModelList(json: any): string[] {
  const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
  const ids = list
    .map((m: any) => (typeof m === "string" ? m : String(m?.id ?? m?.name ?? m?.model ?? "")))
    .filter(Boolean);
  const fromProviders = (Array.isArray(json?.providers) ? json.providers : [])
    .filter((p: any) => p?.config?.models && typeof p.config.models === "object")
    .flatMap((p: any) => Object.keys(p.config.models));
  return [...new Set([...ids, ...fromProviders])];
}

async function probe(row: ConnRow): Promise<ProbeResult> {
  const data = readData(row);
  const baseUrl: string = (data.baseUrl ?? "").replace(/\/+$/, "");

  const fetchJson = async (url: string, headers: Record<string, string>) => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT) });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { res, json, text };
  };

  if (row.provider === "openai-compatible") {
    let key = "";
    try {
      key = data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
    } catch (e) {
      return { ok: false, status: 0, message: e instanceof Error ? e.message : "Could not read credentials." };
    }
    if (!validHttpUrl(baseUrl)) return { ok: false, status: 0, message: "Connection has no base URL." };
    try {
      const { res, json, text } = await fetchJson(`${baseUrl}/models`, { authorization: `Bearer ${key}` });
      if (!res.ok) return { ok: false, status: res.status, message: (json?.error?.message ?? text).slice(0, 200) || `HTTP ${res.status}` };
      const models = (json?.data ?? []).map((m: any) => String(m.id)).filter(Boolean);
      return { ok: true, status: res.status, models };
    } catch (e) {
      return { ok: false, status: 0, message: e instanceof Error ? e.message : "Network error." };
    }
  }

  const def = getProvider(row.provider);
  if (!def) return { ok: false, status: 0, message: "Unknown provider." };
  if (!isExecutable(def)) return { ok: false, status: 0, message: "This provider's request format is not wired yet (preview)." };
  const base = baseUrl || def.baseUrl.replace(/\/+$/, "");

  let authHeaders: Record<string, string> = {};
  try {
    if (row.auth_type === "oauth") {
      authHeaders = { authorization: `Bearer ${await ensureFreshToken(row)}` };
    } else {
      const key = data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
      authHeaders = def.format === "anthropic" ? { "x-api-key": key } : { authorization: `Bearer ${key}` };
    }
  } catch (e) {
    return { ok: false, status: 0, message: e instanceof Error ? e.message : "Could not read credentials." };
  }

  const headers: Record<string, string> = { accept: "application/json", ...(def.headers ?? {}), ...authHeaders };
  // OAuth takes the Authorization header; API keys on anthropic use x-api-key.
  if (row.auth_type === "oauth" && def.format === "anthropic") delete headers["x-api-key"];

  try {
    // Pasted Free-Pi keys are inference API keys: validate them OpenAI-style on
    // the inference host. /me and /client-version belong to imported CLI tokens.
    if (def.id === "free-pi" && data.importedFrom !== "free-pi") {
      const { res, json, text } = await fetchJson(`${base}/models`, { accept: "application/json", ...authHeaders });
      if (!res.ok) return { ok: false, status: res.status, message: (json?.error?.message ?? json?.error ?? text).toString().slice(0, 200) || `HTTP ${res.status}` };
      return { ok: true, status: res.status, models: (json?.data ?? []).map((model: any) => String(model.id ?? "")).filter(Boolean) };
    }
    // The Free-Pi catalog is public, so validate an imported CLI token against
    // the authenticated account endpoint before syncing its model list.
    if (def.id === "free-pi") {
      const { res, json, text } = await fetchJson(`${FREEPI_ORIGIN}/me`, headers);
      if (!res.ok) {
        return { ok: false, status: res.status, message: (json?.error?.message ?? json?.message ?? text).slice(0, 200) || `HTTP ${res.status}` };
      }
    }
    if (def.modelsUrl) {
      const { res, json, text } = await fetchJson(def.modelsUrl, headers);
      if (!res.ok) return { ok: false, status: res.status, message: (json?.error?.message ?? text).slice(0, 200) || `HTTP ${res.status}` };
      return { ok: true, status: res.status, models: parseModelList(json) };
    }
    if (def.format === "openai") {
      const modelUrl = def.modelsUrl ?? `${base}/models`;
      const { res, json, text } = await fetchJson(modelUrl, headers);
      if (!res.ok) return { ok: false, status: res.status, message: (json?.error?.message ?? text).slice(0, 200) || `HTTP ${res.status}` };
      const models = (json?.data ?? []).map((m: any) => String(m.id)).filter(Boolean);
      return { ok: true, status: res.status, models };
    }
    if (def.format === "anthropic") {
      const url = base.replace(/\/messages$/, "/models");
      const { res, json, text } = await fetchJson(url, headers);
      if (!res.ok) return { ok: false, status: res.status, message: (json?.error?.message ?? text).slice(0, 200) || `HTTP ${res.status}` };
      const models = (json?.data ?? []).map((m: any) => String(m.id)).filter(Boolean);
      return { ok: true, status: res.status, models };
    }
    // Codex, Kiro and Antigravity have no public model-list endpoint; their
    // catalogs ship in the registry. The token refresh above already ran, so a
    // dead refresh token still fails the probe.
    if (def.format !== "gemini") {
      return { ok: true, status: 200, models: (def.models ?? []).map((m) => m.id) };
    }
    // gemini: key goes in the query string for API keys, header for OAuth.
    let url = base;
    if (row.auth_type === "apikey") {
      const key = data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
      url += `?key=${encodeURIComponent(key)}`;
      delete headers.authorization;
    }
    const { res, json, text } = await fetchJson(url, headers);
    if (!res.ok) return { ok: false, status: res.status, message: (json?.error?.message ?? text).slice(0, 200) || `HTTP ${res.status}` };
    const models = (json?.models ?? [])
      .map((m: any) => String(m.name ?? "").replace(/^models\//, ""))
      .filter(Boolean);
    return { ok: true, status: res.status, models };
  } catch (e) {
    return { ok: false, status: 0, message: e instanceof Error ? e.message : "Network error." };
  }
}

const COLUMNS =
  "id, provider, auth_type, name, email, priority, is_active, sequential, test_status, last_error, rate_limited_until, data, created_at";

export const connectionsRoutes = new Hono();

connectionsRoutes.use("*", requireSession);

connectionsRoutes.get("/", (c) => {
  const rows = db
    .query(`SELECT ${COLUMNS} FROM provider_connections ORDER BY provider ASC, priority ASC, created_at ASC`)
    .all() as ConnRow[];
  const synced = syncedModelMap();
  return c.json({
    items: rows.map((row) => {
      const info = synced.get(row.id);
      return { ...toConnItem(row), syncedModels: info?.count ?? null, modelsSyncedAt: info?.fetchedAt ?? null };
    }),
  });
});

// Models combos may offer: only from active connections whose last test passed.
// A test stores the live list it just verified, so this reflects tested state.
connectionsRoutes.get("/available-models", (c) => {
  const rows = db
    .query(
      `SELECT pc.id, pc.provider, pc.name, pc.email, pc.data AS conn_data, cm.data
       FROM provider_connections pc
       JOIN connection_models cm ON cm.connection_id = pc.id
       WHERE pc.is_active = 1 AND pc.test_status = 'ok' AND cm.error IS NULL
       ORDER BY pc.provider ASC, pc.name ASC`
    )
    .all() as {
    id: string;
    provider: string;
    name: string | null;
    email: string | null;
    conn_data: string;
    data: string;
  }[];
  const items = rows
    .map((row) => {
      let models: string[] = [];
      try {
        models = (JSON.parse(row.data ?? "[]") as { id?: unknown }[]).map((m) => String(m?.id ?? "")).filter(Boolean);
      } catch {
        models = [];
      }
      let prefix: string | null = null;
      // Compatible endpoint models are only offered as prefix/model, never bare,
      // so two endpoints reporting the same upstream id stay distinguishable.
      if (row.provider === "openai-compatible") {
        try {
          const stored = JSON.parse(row.conn_data ?? "{}").prefix;
          prefix = typeof stored === "string" && stored ? stored : null;
        } catch {
          prefix = null;
        }
        models = prefix ? models.map((m) => `${prefix}/${m}`) : [];
      }
      return {
        connectionId: row.id,
        connectionName: row.name ?? row.email ?? row.id,
        provider: row.provider,
        providerLabel: getProvider(row.provider)?.label ?? row.provider,
        prefix,
        models,
      };
    })
    .filter((item) => item.models.length > 0);
  return c.json({ items });
});

// Provider keys stay encrypted at rest, so exporting hands back the plaintext of
// exactly the ids the owner ticked. Sign-in connections have no API key to give.
connectionsRoutes.post("/export", async (c) => {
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
    return c.json({ error: "no_connections_selected", message: "Select at least one connection to export." }, 400);
  }
  if (ids.length > 200) {
    return c.json({ error: "too_many_connections", message: "Export at most 200 connections at once." }, 400);
  }
  const rows = db
    .query(`SELECT ${COLUMNS} FROM provider_connections WHERE id IN (${ids.map(() => "?").join(", ")})`)
    .all(...ids) as ConnRow[];
  return c.json({
    items: rows.map((row) => {
      const data = readData(row);
      let key = "";
      if (row.auth_type === "apikey" && typeof data.apiKeyEnc === "string") {
        try {
          key = decryptSecret(data.apiKeyEnc);
        } catch {
          key = "";
        }
      }
      return { id: row.id, name: row.name, provider: row.provider, key };
    }),
  });
});

connectionsRoutes.post("/", async (c) => {
  let body: ConnBody;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }

  const providerId =
    typeof body.provider === "string" && body.provider.trim() ? body.provider.trim() : "openai-compatible";

  const single = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const listed = Array.isArray(body.apiKeys)
    ? [
        ...new Set(
          body.apiKeys
            .filter((k): k is string => typeof k === "string")
            .map((k) => k.trim())
            .filter(Boolean)
        ),
      ]
    : [];
  const apiKeys = listed.length ? listed : single ? [single] : [];
  if (!apiKeys.length) {
    return c.json({ error: "api_key_required", message: "At least one API key is required." }, 400);
  }
  if (apiKeys.length > 100) {
    return c.json({ error: "too_many_keys", message: "Add at most 100 keys at a time." }, 400);
  }

  let defaultBase = "https://api.openai.com/v1";
  let defaultName = "OpenAI-compatible";
  if (providerId !== "openai-compatible") {
    const def = getProvider(providerId);
    if (!def) return c.json({ error: "invalid_provider", message: "Unknown provider." }, 400);
    if (!def.auth.includes("apikey")) {
      return c.json({ error: "oauth_required", message: `${def.label} connects with sign-in, not an API key.` }, 400);
    }
    defaultBase = def.baseUrl;
    defaultName = def.label;
  }

  const rawBase = typeof body.baseUrl === "string" && body.baseUrl.trim() ? body.baseUrl.trim() : defaultBase;
  const baseError = baseUrlError(rawBase);
  if (baseError) {
    return c.json({ error: "invalid_base_url", message: baseError }, 400);
  }
  const baseName =
    typeof body.name === "string" && body.name.trim()
      ? body.name.trim().slice(0, 80)
      : defaultName;

  const now = Date.now();
  const baseUrl = rawBase.replace(/\/+$/, "");
  let endpointPrefix: string | null = null;
  if (providerId === "openai-compatible") {
    const checked = checkPrefix(body.prefix, baseUrl);
    if (!checked.ok) return c.json({ error: checked.error, message: checked.message }, 400);
    endpointPrefix = checked.prefix;
  }
  const items = apiKeys.map((key, i) => {
    const id = crypto.randomUUID();
    const name = apiKeys.length > 1 ? `${baseName} #${i + 1}` : baseName;
    const data = JSON.stringify({
      baseUrl,
      ...(endpointPrefix ? { prefix: endpointPrefix } : {}),
      apiKeyEnc: encryptSecret(key),
    });
    db.run(
      `INSERT INTO provider_connections
         (id, provider, auth_type, name, priority, is_active, test_status, data, created_at, updated_at)
       VALUES (?, ?, 'apikey', ?, 100, 1, 'untested', ?, ?, ?)`,
      [id, providerId, name, data, now, now]
    );
    return toConnItem(db.query(`SELECT ${COLUMNS} FROM provider_connections WHERE id = ?`).get(id) as ConnRow);
  });

  return c.json({ item: items[0], items }, 201);
});

// The dashboard toggles one provider group at a time; all member rows move
// together so routing treats them as a sequential pool.
connectionsRoutes.post("/sequential", async (c) => {
  let body: { ids?: unknown; sequential?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const ids = Array.isArray(body.ids)
    ? [...new Set(body.ids.filter((id): id is string => typeof id === "string"))]
    : [];
  if (!ids.length || ids.length > 500 || typeof body.sequential !== "boolean") {
    return c.json({ error: "invalid_body" }, 400);
  }
  const placeholders = ids.map(() => "?").join(",");
  db.run(
    `UPDATE provider_connections SET sequential = ?, updated_at = ? WHERE id IN (${placeholders})`,
    [body.sequential ? 1 : 0, Date.now(), ...ids]
  );
  return c.json({ ok: true, sequential: body.sequential, updated: ids.length });
});

connectionsRoutes.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const row = db.query(`SELECT ${COLUMNS} FROM provider_connections WHERE id = ?`).get(id) as ConnRow | null;
  if (!row) return c.json({ error: "not_found" }, 404);

  let body: ConnBody;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }

  const data = readData(row);
  const storedPrefix = connPrefix(row);
  if (body.prefix !== undefined && body.prefix !== null && storedPrefix) {
    const requested = typeof body.prefix === "string" ? body.prefix.trim().toLowerCase() : "";
    if (requested !== storedPrefix) {
      return c.json(
        {
          error: "prefix_immutable",
          message: `The endpoint prefix “${storedPrefix}” is fixed once created. Add a new connection for another prefix.`,
        },
        400
      );
    }
  }
  const newKey = typeof body.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : "";
  const hasBase = typeof body.baseUrl === "string" && row.auth_type === "apikey";
  if (hasBase) {
    const raw = (body.baseUrl as string).trim();
    const baseError = baseUrlError(raw);
    if (baseError) {
      return c.json({ error: "invalid_base_url", message: baseError }, 400);
    }
    // Pointing a connection at a different host would ship the stored key there,
    // so the operator has to supply the key that belongs to the new host.
    const current = data.baseUrl ?? getProvider(row.provider)?.baseUrl ?? "";
    if (originOf(raw) !== originOf(current) && !newKey) {
      return c.json(
        { error: "api_key_required", message: "Enter the API key again when you change the base URL host." },
        400
      );
    }
    const nextBase = normalizeBase(raw);
    if (storedPrefix) {
      const clash = compatibleRows().find((other) => {
        const otherPrefix = connPrefix(other);
        return (
          other.id !== row.id &&
          otherPrefix !== null &&
          otherPrefix !== storedPrefix &&
          normalizeBase(String(readData(other).baseUrl ?? "")) === nextBase
        );
      });
      if (clash) {
        return c.json(
          { error: "prefix_mismatch", message: `This base URL already uses the prefix “${connPrefix(clash)}”.` },
          400
        );
      }
    }
    data.baseUrl = nextBase;
    // All key rows of one endpoint share its prefix, so its base URL moves with it.
    if (storedPrefix) {
      for (const other of compatibleRows()) {
        if (other.id === row.id || connPrefix(other) !== storedPrefix) continue;
        const otherData = readData(other);
        if (normalizeBase(String(otherData.baseUrl ?? "")) === nextBase) continue;
        otherData.baseUrl = nextBase;
        db.run("UPDATE provider_connections SET data = ?, updated_at = ? WHERE id = ?", [
          JSON.stringify(otherData),
          Date.now(),
          other.id,
        ]);
      }
    }
  }
  if (newKey && row.auth_type === "apikey") {
    data.apiKeyEnc = encryptSecret(newKey);
  }

  if (typeof body.name === "string" && body.name.trim()) {
    db.run("UPDATE provider_connections SET name = ? WHERE id = ?", [body.name.trim().slice(0, 80), id]);
  }
  if (typeof body.priority === "number" && body.priority >= 1 && body.priority <= 9999) {
    db.run("UPDATE provider_connections SET priority = ? WHERE id = ?", [Math.round(body.priority), id]);
  }
  if (typeof body.isActive === "boolean") {
    db.run("UPDATE provider_connections SET is_active = ? WHERE id = ?", [body.isActive ? 1 : 0, id]);
  }
  if (typeof body.sequential === "boolean") {
    db.run("UPDATE provider_connections SET sequential = ? WHERE id = ?", [body.sequential ? 1 : 0, id]);
  }
  if (hasBase || (newKey && row.auth_type === "apikey")) {
    db.run("UPDATE provider_connections SET data = ? WHERE id = ?", [JSON.stringify(data), id]);
  }
  db.run("UPDATE provider_connections SET updated_at = ? WHERE id = ?", [Date.now(), id]);

  const updated = db.query(`SELECT ${COLUMNS} FROM provider_connections WHERE id = ?`).get(id) as ConnRow;
  return c.json({ item: toConnItem(updated) });
});

connectionsRoutes.post("/:id/test", async (c) => {
  const id = c.req.param("id");
  const row = db.query(`SELECT ${COLUMNS} FROM provider_connections WHERE id = ?`).get(id) as ConnRow | null;
  if (!row) return c.json({ error: "not_found" }, 404);
  const result = await probe(row);
  // A passing probe is proof the key works again (quota topped up, window
  // reset), so it also lifts a long skip-today park.
  if (result.ok) clearCooldown(id);
  db.run(
    "UPDATE provider_connections SET test_status = ?, last_error = ?, updated_at = ? WHERE id = ?",
    [result.ok ? "ok" : "failed", result.ok ? null : result.message?.slice(0, 300) ?? "Probe failed.", Date.now(), id]
  );
  // A passing probe already fetched the live model list; store it so combos
  // can offer exactly the models this test just vouched for.
  if (result.ok && Array.isArray(result.models)) {
    const items = result.models.map((m) => ({ id: m }));
    db.run(
      `INSERT INTO connection_models (connection_id, provider, data, fetched_at, error) VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(connection_id) DO UPDATE SET provider = excluded.provider, data = excluded.data, fetched_at = excluded.fetched_at, error = NULL`,
      [row.id, row.provider, JSON.stringify(items), Date.now()]
    );
  }
  return c.json(result, result.ok ? 200 : 502);
});

connectionsRoutes.get("/:id/models", async (c) => {
  const id = c.req.param("id");
  const row = db.query(`SELECT ${COLUMNS} FROM provider_connections WHERE id = ?`).get(id) as ConnRow | null;
  if (!row) return c.json({ error: "not_found" }, 404);
  const result = await probe(row);
  const def = getProvider(row.provider);
  if (!result.ok) {
    db.run(
      `INSERT INTO connection_models (connection_id, provider, data, fetched_at, error) VALUES (?, ?, '[]', ?, ?)
       ON CONFLICT(connection_id) DO UPDATE SET provider = excluded.provider, fetched_at = excluded.fetched_at, error = excluded.error`,
      [row.id, row.provider, Date.now(), result.message?.slice(0, 300) ?? "Model sync failed."]
    );
    return c.json({ error: "probe_failed", message: result.message }, 502);
  }
  const now = Date.now();
  const items = (result.models ?? []).map((m) => ({ id: m }));
  db.run(
    `INSERT INTO connection_models (connection_id, provider, data, fetched_at, error) VALUES (?, ?, ?, ?, NULL)
     ON CONFLICT(connection_id) DO UPDATE SET provider = excluded.provider, data = excluded.data, fetched_at = excluded.fetched_at, error = NULL`,
    [row.id, row.provider, JSON.stringify(items), now]
  );
  return c.json({ items, catalog: def?.models ?? [], syncedAt: now });
});

connectionsRoutes.delete("/:id", (c) => {
  const id = c.req.param("id");
  const pinnedIn: string[] = [];
  const combos = db.query("SELECT name, model_connections FROM combos").all() as {
    name: string;
    model_connections: string | null;
  }[];
  for (const combo of combos) {
    let ids: unknown = [];
    try {
      ids = JSON.parse(combo.model_connections ?? "[]");
    } catch {
      ids = [];
    }
    if (Array.isArray(ids) && ids.includes(id)) pinnedIn.push(combo.name);
  }
  if (pinnedIn.length) {
    return c.json(
      {
        error: "in_use",
        message: `This connection is pinned in combo${pinnedIn.length === 1 ? "" : "s"} ${pinnedIn
          .map((name) => `“${name}”`)
          .join(", ")}. Remove the pin in Combos first.`,
      },
      409
    );
  }
  db.run("DELETE FROM provider_connections WHERE id = ?", [id]);
  return c.json({ ok: true });
});
