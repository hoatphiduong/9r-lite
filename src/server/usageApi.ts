// Usage dashboards: totals, breakdowns, recent requests, per-connection quota.

import { Hono } from "hono";
import { db } from "./db";
import { requireSession } from "./auth";
import { providerQuotaNote, quotaSupported, storedQuota, syncQuotas } from "./quota";
import { checkinConnection, minimaxProvider, storedCheckin } from "./minimaxCode";
import { getProvider } from "./providers/registry";
import type { ConnRow } from "./router";

const RANGE_MS: Record<string, number | null> = {
  "24h": 24 * 3600_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
  all: null,
  today: null,
};

// getTimezoneOffset() is UTC − local in minutes (Vietnam: −420), so shift by it
// to find the dashboard viewer's local midnight instead of the server's UTC one.
function rangeStart(range: string, todayTz = 0): number {
  if (range === "today") {
    const offsetMs = Math.trunc(todayTz) * 60_000;
    const localStart = Math.floor((Date.now() - offsetMs) / 86_400_000) * 86_400_000;
    return localStart + offsetMs;
  }
  const span = RANGE_MS[range];
  if (span === null || span === undefined) return 0;
  return Date.now() - span;
}

type Totals = {
  requests: number;
  ok: number;
  errors: number;
  aborted: number;
  prompt: number;
  completion: number;
  cached: number;
  costMicro: number;
};

function totalsFor(start: number): Totals {
  const row = db
    .query(
      `SELECT COUNT(*) AS requests,
              SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
              SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS aborted,
              SUM(prompt_tokens) AS prompt, SUM(completion_tokens) AS completion,
              SUM(cached_tokens) AS cached, SUM(cost_micro) AS cost
         FROM usage_history WHERE ts >= ?`
    )
    .get(start) as Record<string, number | null>;
  return {
    requests: row.requests ?? 0,
    ok: row.ok ?? 0,
    errors: row.errors ?? 0,
    aborted: row.aborted ?? 0,
    prompt: row.prompt ?? 0,
    completion: row.completion ?? 0,
    cached: row.cached ?? 0,
    costMicro: row.cost ?? 0,
  };
}

export const usageRoutes = new Hono();
usageRoutes.use("*", requireSession);

const summaryCache = new Map<string, { at: number; body: Record<string, unknown> }>();
const SUMMARY_TTL_MS = 5000;

// Compatible endpoints log the bare upstream model, but the public name always
// carries the endpoint prefix (ui/mock-1). Join the connection to show the same
// identity the gateway exposes.
const COMPAT_MODEL_STATS = `SELECT h.provider, h.model, COUNT(*) AS requests,
        SUM(h.prompt_tokens) AS prompt, SUM(h.completion_tokens) AS completion, SUM(h.cost_micro) AS cost,
        MAX(pc.data) AS conn_data
   FROM usage_history h
   LEFT JOIN provider_connections pc ON pc.id = h.connection_id
  WHERE h.ts >= ? AND h.model IS NOT NULL
  GROUP BY h.provider, h.model, CASE WHEN h.provider = 'openai-compatible' THEN h.connection_id END
  ORDER BY requests DESC LIMIT 10`;

function prefixOfConnData(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const prefix = JSON.parse(raw).prefix;
    return typeof prefix === "string" && prefix ? prefix : null;
  } catch {
    return null;
  }
}

function displayModel(provider: string, model: string, connData: unknown): string {
  if (provider !== "openai-compatible" || model.includes("/")) return model;
  const prefix = prefixOfConnData(connData);
  return prefix ? `${prefix}/${model}` : model;
}

usageRoutes.get("/summary", (c) => {
  const range = c.req.query("range") ?? "24h";
  const tzRaw = Number(c.req.query("tz") ?? "0");
  const tz = Number.isFinite(tzRaw) && Math.abs(tzRaw) <= 14 * 60 ? Math.trunc(tzRaw) : 0;
  const cacheKey = range === "today" ? `today:${tz}` : range;
  const cached = summaryCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SUMMARY_TTL_MS) return c.json(cached.body);
  const start = rangeStart(range, tz);
  const totals = totalsFor(start);
  const byProvider = db
    .query(
      `SELECT provider, COUNT(*) AS requests, SUM(prompt_tokens) AS prompt,
              SUM(completion_tokens) AS completion, SUM(cost_micro) AS cost
         FROM usage_history WHERE ts >= ? AND provider IS NOT NULL
        GROUP BY provider ORDER BY requests DESC`
    )
    .all(start) as Record<string, unknown>[];
  const byModelRaw = db.query(COMPAT_MODEL_STATS).all(start) as Record<string, any>[];
  // Rows split per connection (one endpoint each); fold them back by the model
  // name the client used so the table stays one line per visible model id.
  const grouped = new Map<string, Record<string, unknown>>();
  for (const row of byModelRaw) {
    const model = displayModel(String(row.provider), String(row.model), row.conn_data);
    const key = `${row.provider}|${model}`;
    const target = grouped.get(key);
    if (target) {
      target.requests = Number(target.requests) + Number(row.requests);
      target.prompt = Number(target.prompt) + Number(row.prompt);
      target.completion = Number(target.completion) + Number(row.completion);
      target.cost = Number(target.cost) + Number(row.cost);
    } else {
      grouped.set(key, { provider: row.provider, model, requests: row.requests, prompt: row.prompt, completion: row.completion, cost: row.cost });
    }
  }
  const byModel = [...grouped.values()]
    .sort((a, b) => Number(b.requests) - Number(a.requests))
    .slice(0, 10);
  const byDay = db
    .query(
      `SELECT date(ts / 1000, 'unixepoch') AS day,
              COUNT(*) AS requests, SUM(cost_micro) AS cost,
              SUM(prompt_tokens + completion_tokens) AS tokens
         FROM usage_history WHERE ts >= ?
        GROUP BY day ORDER BY day ASC`
    )
    .all(Date.now() - 13 * 86_400_000) as Record<string, unknown>[];
  const routes = routesFor(start);
  const body = { range, totals, routes, byProvider, byModel, byDay };
  summaryCache.set(cacheKey, { at: Date.now(), body });
  return c.json(body);
});

function routesFor(start: number) {
  const conns = db
    .query(
      "SELECT id, provider, name, is_active, rate_limited_until FROM provider_connections ORDER BY provider ASC, priority ASC"
    )
    .all() as Record<string, any>[];
  const stats = db
    .query(
      `SELECT connection_id, COUNT(*) AS requests,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
              SUM(cost_micro) AS cost
         FROM usage_history WHERE ts >= ? AND connection_id IS NOT NULL
        GROUP BY connection_id`
    )
    .all(start) as Record<string, any>[];
  const byConn = new Map(stats.map((s) => [s.connection_id, s]));

  const connections = conns.map((row) => {
    const s = byConn.get(row.id);
    return {
      id: row.id as string,
      provider: row.provider as string,
      name: (row.name as string | null) ?? null,
      active: !!row.is_active,
      requests: Number(s?.requests ?? 0),
      errors: Number(s?.errors ?? 0),
      costMicro: Number(s?.cost ?? 0),
      cooldownUntil: (row.rate_limited_until as number | null) ?? null,
    };
  });

  // Rows without a stored connection come from custom nodes (or attempts that
  // failed before a connection was picked); group them as one virtual source.
  const custom = db
    .query(
      `SELECT COUNT(*) AS requests,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
              SUM(cost_micro) AS cost
         FROM usage_history WHERE ts >= ? AND connection_id IS NULL AND provider IS NOT NULL`
    )
    .get(start) as Record<string, any>;
  if (Number(custom.requests ?? 0) > 0) {
    connections.push({
      id: "custom",
      provider: "custom",
      name: "Custom nodes",
      active: true,
      requests: Number(custom.requests),
      errors: Number(custom.errors ?? 0),
      costMicro: Number(custom.cost ?? 0),
      cooldownUntil: null,
    });
  }

  connections.sort((a, b) => b.requests - a.requests);
  return {
    totalRequests: connections.reduce((sum, c) => sum + c.requests, 0),
    connections,
  };
}

usageRoutes.get("/history", (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 50, 1), 200);
  const before = Number(c.req.query("before")) || Date.now() + 1;
  const status = c.req.query("status");
  const provider = c.req.query("provider");
  const model = c.req.query("model");

  const clauses = ["ts < ?"];
  const params: unknown[] = [before];
  if (status === "ok" || status === "error" || status === "aborted") {
    clauses.push("status = ?");
    params.push(status);
  }
  if (provider) {
    clauses.push("provider = ?");
    params.push(provider);
  }
  if (model) {
    // Compatible rows store the bare upstream id; accept the visible
    // prefix/model name too so filtering from the Top models table works.
    const slash = model.indexOf("/");
    const bare = slash > 0 ? model.slice(slash + 1) : model;
    clauses.push("model = ?");
    params.push(bare);
  }
  params.push(limit);
  const rows = db
    .query(
      `SELECT id, ts, provider, model, connection_id, endpoint, prompt_tokens, completion_tokens,
              cached_tokens, cost_micro, status, meta,
              (SELECT data FROM provider_connections pc WHERE pc.id = usage_history.connection_id) AS conn_data
         FROM usage_history WHERE ${clauses.join(" AND ")} ORDER BY ts DESC, id DESC LIMIT ?`
    )
    .all(...(params as any[])) as Record<string, any>[];
  return c.json({
    items: rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      provider: r.provider,
      model: displayModel(String(r.provider), String(r.model ?? ""), r.conn_data),
      rawModel: r.model,
      connectionId: r.connection_id,
      endpoint: r.endpoint,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      cachedTokens: r.cached_tokens,
      costMicro: r.cost_micro,
      status: r.status,
      meta: JSON.parse(r.meta ?? "{}"),
    })),
    nextBefore: rows.length === limit ? rows[rows.length - 1].ts : null,
  });
});

usageRoutes.get("/daily", (c) => {
  const days = Math.min(Math.max(Number(c.req.query("days")) || 30, 1), 120);
  const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const rows = db
    .query("SELECT date, data FROM usage_daily WHERE date >= ? ORDER BY date ASC")
    .all(since) as { date: string; data: string }[];
  const today = new Date().toISOString().slice(0, 10);
  const live = totalsFor(rangeStart("today"));
  return c.json({
    items: rows.map((r) => ({ date: r.date, ...JSON.parse(r.data) })),
    today: { date: today, totals: live },
  });
});

usageRoutes.get("/quota", (c) => {
  const start = rangeStart("today");
  const conns = db
    .query(
      `SELECT id, provider, auth_type, name, priority, is_active, rate_limited_until, test_status, last_error, data
         FROM provider_connections ORDER BY provider ASC, priority ASC`
    )
    .all() as Record<string, any>[];
  const stats = db
    .query(
      `SELECT connection_id, COUNT(*) AS requests,
              SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors,
              SUM(prompt_tokens) AS prompt, SUM(completion_tokens) AS completion,
              SUM(cost_micro) AS cost
         FROM usage_history WHERE ts >= ? AND connection_id IS NOT NULL
        GROUP BY connection_id`
    )
    .all(start) as Record<string, any>[];
  const byConn = new Map(stats.map((s) => [s.connection_id, s]));
  return c.json({
    note: "Provider windows come from each provider's own usage endpoint; gateway counters cover every request this process routed.",
    items: conns.map((row) => {
      const s = byConn.get(row.id);
      return {
        id: row.id,
        provider: row.provider,
        providerLabel:
          getProvider(row.provider)?.label ?? (row.provider === "openai-compatible" ? "OpenAI-compatible" : row.provider),
        authType: row.auth_type,
        name: row.name,
        priority: row.priority,
        isActive: !!row.is_active,
        testStatus: row.test_status,
        lastError: row.last_error,
        cooldownUntil: row.rate_limited_until,
        quotaSupported: quotaSupported(row.provider, row.auth_type, row.data),
        quotaNote: providerQuotaNote(row.provider, row.data),
        providerQuota: quotaSupported(row.provider, row.auth_type, row.data) ? storedQuota(row.id) : null,
        checkin: minimaxProvider(row.provider) ? storedCheckin(row.id) : null,
        requestsToday: s?.requests ?? 0,
        errorsToday: s?.errors ?? 0,
        tokensToday: (s?.prompt ?? 0) + (s?.completion ?? 0),
        costMicroToday: s?.cost ?? 0,
      };
    }),
  });
});

usageRoutes.post("/quota/refresh", async (c) => {
  let body: { id?: unknown } = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  let ids: string[] | undefined;
  if (body.id !== undefined) {
    if (typeof body.id !== "string" || !body.id) {
      return c.json({ error: "invalid_body", message: "id must be a connection id." }, 400);
    }
    const row = db.query("SELECT id FROM provider_connections WHERE id = ?").get(body.id) as { id: string } | null;
    if (!row) return c.json({ error: "not_found" }, 404);
    ids = [row.id];
  }
  return c.json(await syncQuotas(ids));
});

// MiniMax Code's daily check-in (its 每日签到 credits). The scheduler asks
// each connection when its own next-try time comes; this endpoint runs it
// now, for one connection or every active one.
usageRoutes.post("/checkin", async (c) => {
  let body: { id?: unknown } = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  if (body.id !== undefined) {
    if (typeof body.id !== "string" || !body.id) {
      return c.json({ error: "invalid_body", message: "id must be a connection id." }, 400);
    }
    const conn = db.query("SELECT * FROM provider_connections WHERE id = ?").get(body.id) as ConnRow | null;
    if (!conn) return c.json({ error: "not_found" }, 404);
    if (!minimaxProvider(conn.provider) || conn.auth_type !== "oauth") {
      return c.json({ error: "unsupported", message: "Daily check-in is only for MiniMax Code connections." }, 400);
    }
    return c.json({ id: conn.id, provider: conn.provider, ...(await checkinConnection(conn)) });
  }
  const conns = db
    .query(
      `SELECT * FROM provider_connections
        WHERE is_active = 1 AND auth_type = 'oauth' AND provider IN ('minimax-code', 'minimax-code-global')`
    )
    .all() as ConnRow[];
  const items = [];
  for (const conn of conns) {
    items.push({ id: conn.id, provider: conn.provider, ...(await checkinConnection(conn)) });
  }
  return c.json({ items });
});

export const logsRoutes = new Hono();
logsRoutes.use("*", requireSession);

logsRoutes.get("/requests/:id", (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "invalid_id" }, 400);
  const usage = db
    .query(
      `SELECT id, ts, provider, model, connection_id, endpoint, prompt_tokens, completion_tokens,
              cached_tokens, cost_micro, status, meta
         FROM usage_history WHERE id = ?`
    )
    .get(id) as Record<string, any> | null;
  if (!usage) return c.json({ error: "not_found" }, 404);
  const details = db
    .query("SELECT id, ts, status, data FROM request_details WHERE usage_id = ? ORDER BY ts ASC")
    .all(id) as Record<string, any>[];
  return c.json({
    item: {
      usage: {
        id: usage.id,
        ts: usage.ts,
        provider: usage.provider,
        model: usage.model,
        connectionId: usage.connection_id,
        endpoint: usage.endpoint,
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        cachedTokens: usage.cached_tokens,
        costMicro: usage.cost_micro,
        status: usage.status,
        meta: JSON.parse(usage.meta ?? "{}"),
      },
      details: details.map((d) => ({
        id: d.id,
        ts: d.ts,
        status: d.status,
        data: JSON.parse(d.data ?? "{}"),
      })),
    },
  });
});

logsRoutes.get("/recent", (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 25, 1), 100);
  const status = c.req.query("status");
  const rows = db
    .query(
      `SELECT id, ts, provider, model, endpoint, status, prompt_tokens, completion_tokens,
              cached_tokens, cost_micro, meta
         FROM usage_history ${status ? "WHERE status = ?" : ""} ORDER BY ts DESC, id DESC LIMIT ?`
    )
    .all(...((status ? [status, limit] : [limit]) as any[])) as Record<string, any>[];
  return c.json({
    items: rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      provider: r.provider,
      model: r.model,
      endpoint: r.endpoint,
      status: r.status,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      cachedTokens: r.cached_tokens,
      costMicro: r.cost_micro,
      meta: JSON.parse(r.meta ?? "{}"),
    })),
  });
});
