// Model resolution and account selection.
// Model strings accepted everywhere: alias, combo name, provider/model,
// nodeprefix/model, or a bare model id (matched against provider catalogs,
// with the M0 openai-compatible connection as the final fallback).

import { db } from "./db";
import { getProvider, isExecutable, PROVIDERS } from "./providers/registry";

export type NodeRow = {
  id: string;
  type: "openai" | "anthropic";
  name: string;
  prefix: string;
  base_url: string;
  data: string;
  is_active: number;
};

export type ConnRow = {
  id: string;
  provider: string;
  auth_type: string;
  name: string | null;
  email: string | null;
  priority: number;
  is_active: number;
  test_status: string;
  last_error: string | null;
  rate_limited_until: number | null;
  data: string;
  created_at: number;
};

export type Plan = {
  requestedModel: string;
  combo: string | null;
  strategy: "fallback" | "roundrobin";
  targets: { provider: string; model: string; connectionId?: string }[];
};

const roundRobinCursor = new Map<string, number>();

function getAlias(model: string): string | null {
  const row = db.query("SELECT target FROM aliases WHERE alias = ?").get(model) as { target: string } | null;
  return row?.target ?? null;
}

export function getCombo(name: string) {
  return db
    .query("SELECT id, name, kind, strategy, models, model_connections FROM combos WHERE name = ?")
    .get(name) as { id: string; name: string; kind: string; strategy: string; models: string; model_connections: string } | null;
}

function parseModelRef(model: string): { provider: string; model: string } | null {
  const idx = model.indexOf("/");
  if (idx <= 0) return null;
  return { provider: model.slice(0, idx), model: model.slice(idx + 1) };
}

function resourcesFor(providerId: string) {
  if (providerId === "openai-compatible") {
    return (db
      .query("SELECT * FROM provider_connections WHERE provider = 'openai-compatible' AND is_active = 1")
      .all() as ConnRow[]).length > 0;
  }
  if (providerId.startsWith("node:")) {
    const prefix = providerId.slice(5);
    return !!db.query("SELECT 1 FROM provider_nodes WHERE prefix = ? AND is_active = 1").get(prefix);
  }
  return (db
    .query("SELECT COUNT(*) AS n FROM provider_connections WHERE provider = ? AND is_active = 1")
    .get(providerId) as { n: number }).n > 0;
}

/** Resolve one model reference into ordered targets (a combo expands to its models). */
export function resolveModel(model: string, depth = 0): { combo: string | null; strategy: Plan["strategy"]; targets: { provider: string; model: string; connectionId?: string }[] } {
  if (depth > 3) return { combo: null, strategy: "fallback", targets: [] };

  const aliasTarget = getAlias(model);
  if (aliasTarget && aliasTarget !== model) {
    const inner = resolveModel(aliasTarget, depth + 1);
    return { ...inner, combo: inner.combo };
  }

  const combo = getCombo(model);
  if (combo) {
    let models: string[] = [];
    let modelConnections: (string | null)[] = [];
    try {
      models = JSON.parse(combo.models);
      modelConnections = JSON.parse(combo.model_connections ?? "[]");
    } catch {
      models = [];
      modelConnections = [];
    }
    const strategy = combo.strategy === "roundrobin" ? "roundrobin" : "fallback";
    const targets: { provider: string; model: string; connectionId?: string }[] = [];
    for (const [index, inner] of models.entries()) {
      const resolved = resolveModel(inner, depth + 1);
      for (const t of resolved.targets) {
        const connectionId = t.provider === "openai-compatible" && typeof modelConnections[index] === "string"
          ? modelConnections[index]!
          : t.connectionId;
        if (!targets.some((x) => x.provider === t.provider && x.model === t.model && x.connectionId === connectionId)) {
          targets.push({ ...t, ...(connectionId ? { connectionId } : {}) });
        }
      }
    }
    if (strategy === "roundrobin" && targets.length > 1) {
      const cursor = (roundRobinCursor.get(combo.name) ?? 0) % targets.length;
      roundRobinCursor.set(combo.name, cursor + 1);
      const rotated = [...targets.slice(cursor), ...targets.slice(0, cursor)];
      return { combo: combo.name, strategy, targets: rotated };
    }
    return { combo: combo.name, strategy, targets };
  }

  const parsed = parseModelRef(model);
  if (parsed) {
    if (parsed.provider === "connection" || parsed.provider.startsWith("connection:")) {
      return { combo: null, strategy: "fallback", targets: [] };
    }
    if (parsed.provider.startsWith("node:")) {
      return { combo: null, strategy: "fallback", targets: [parsed] };
    }
    const node = db.query("SELECT prefix FROM provider_nodes WHERE prefix = ?").get(parsed.provider);
    if (node) {
      return { combo: null, strategy: "fallback", targets: [{ provider: `node:${parsed.provider}`, model: parsed.model }] };
    }
    if (parsed.provider === "openai-compatible" || getProvider(parsed.provider)) {
      return { combo: null, strategy: "fallback", targets: [parsed] };
    }
  }

  // Bare model id: first registry provider whose catalog lists it and which has
  // an active connection; then any connected provider (upstream may know it);
  // then the M0 openai-compatible connection.
  const withResources = PROVIDERS.filter((p) => p.models.some((m) => m.id === model) && resourcesFor(p.id));
  if (withResources.length) {
    return {
      combo: null,
      strategy: "fallback",
      targets: withResources.map((p) => ({ provider: p.id, model })),
    };
  }
  const connected = PROVIDERS.filter((p) => resourcesFor(p.id));
  if (connected.length) {
    return { combo: null, strategy: "fallback", targets: connected.map((p) => ({ provider: p.id, model })) };
  }
  if (resourcesFor("openai-compatible")) {
    return { combo: null, strategy: "fallback", targets: [{ provider: "openai-compatible", model }] };
  }
  return { combo: null, strategy: "fallback", targets: [] };
}

export function planFor(model: string): Plan {
  const resolved = resolveModel(model);
  return { requestedModel: model, combo: resolved.combo, strategy: resolved.strategy, targets: resolved.targets };
}

export function connectionsFor(providerId: string): ConnRow[] {
  if (providerId === "openai-compatible") {
    return db
      .query(
        "SELECT * FROM provider_connections WHERE provider = 'openai-compatible' AND is_active = 1 ORDER BY priority ASC, created_at ASC"
      )
      .all() as ConnRow[];
  }
  return db
    .query("SELECT * FROM provider_connections WHERE provider = ? AND is_active = 1 ORDER BY priority ASC, created_at ASC")
    .all(providerId) as ConnRow[];
}

export function nodeFor(prefix: string): NodeRow | null {
  return db
    .query("SELECT * FROM provider_nodes WHERE prefix = ? AND is_active = 1")
    .get(prefix) as NodeRow | null;
}

// ---------------------------------------------------------------- even key usage
// With even usage on, a model's connections are tried least-burned first
// (today's tokens, then today's requests, then the saved priority order) so
// no single key runs its quota dry while its siblings sit idle. Sticky
// rotation takes over when the setting is off.

function evenUsageEnabled(): boolean {
  const row = db.query("SELECT even_usage FROM settings WHERE id = 1").get() as { even_usage: number } | null;
  return !!row?.even_usage;
}

function todayUsage(): Map<string, { tokens: number; requests: number }> {
  const dayStart = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const rows = db
    .query(
      `SELECT connection_id AS id, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens
       FROM usage_history
       WHERE ts >= ? AND status = 'ok' AND connection_id IS NOT NULL
       GROUP BY connection_id`
    )
    .all(dayStart) as { id: string; requests: number; tokens: number }[];
  const map = new Map<string, { tokens: number; requests: number }>();
  for (const row of rows) map.set(row.id, { tokens: Number(row.tokens) || 0, requests: Number(row.requests) || 0 });
  return map;
}

/** True when the stored quota snapshot says a window is used up and has not reset yet. */
export function quotaExhausted(connId: string, now = Date.now()): boolean {
  const row = db.query("SELECT data FROM quota_state WHERE connection_id = ?").get(connId) as { data: string } | null;
  if (!row) return false;
  let windows: { usedPercent?: number; resetsAt?: number | null }[] = [];
  try {
    const parsed = JSON.parse(row.data ?? "{}");
    windows = Array.isArray(parsed.windows) ? parsed.windows : [];
  } catch {
    return false;
  }
  return windows.some((w) => Number(w.usedPercent) >= 100 && typeof w.resetsAt === "number" && w.resetsAt > now);
}

// ---------------------------------------------------------------- sticky rotation
// Multi-account providers keep serving from the same connection for
// sticky_limit requests, then advance to the next connection in priority
// order. sticky_limit 0 or a single connection means plain priority order.

function stickyLimit(): number {
  const row = db.query("SELECT sticky_limit FROM settings WHERE id = 1").get() as
    | { sticky_limit: number }
    | null;
  return Math.max(0, Number(row?.sticky_limit ?? 0));
}

/** Reorder connections so the least-burned account (even usage) or the sticky account is tried first. */
export function orderedConnections(provider: string, model: string, conns: ConnRow[]): ConnRow[] {
  if (conns.length < 2) return conns;
  if (evenUsageEnabled()) {
    const usage = todayUsage();
    const weight = (c: ConnRow) => usage.get(c.id) ?? { tokens: 0, requests: 0 };
    return [...conns].sort((a, b) => {
      const ua = weight(a);
      const ub = weight(b);
      if (ua.tokens !== ub.tokens) return ua.tokens - ub.tokens;
      return ua.requests - ub.requests;
    });
  }
  if (stickyLimit() <= 0) return conns;
  const row = db
    .query("SELECT connection_id FROM sticky_state WHERE provider = ? AND model = ?")
    .get(provider, model) as { connection_id: string } | null;
  if (!row) return conns;
  const idx = conns.findIndex((c) => c.id === row.connection_id);
  if (idx <= 0) return conns;
  return [conns[idx], ...conns.slice(0, idx), ...conns.slice(idx + 1)];
}

/** Count a successful request against the sticky account; rotate when it reaches the limit. */
export function noteSticky(provider: string, model: string, conns: ConnRow[], usedId: string) {
  const limit = stickyLimit();
  if (limit <= 0 || conns.length < 2) {
    db.run("DELETE FROM sticky_state WHERE provider = ? AND model = ?", [provider, model]);
    return;
  }
  const row = db
    .query("SELECT connection_id, hits FROM sticky_state WHERE provider = ? AND model = ?")
    .get(provider, model) as { connection_id: string; hits: number } | null;
  let hits = row && row.connection_id === usedId ? row.hits + 1 : 1;
  let nextId = usedId;
  if (hits >= limit) {
    const idx = conns.findIndex((c) => c.id === usedId);
    nextId = conns[(idx + 1) % conns.length].id;
    hits = 0;
  }
  db.run(
    `INSERT INTO sticky_state (provider, model, connection_id, hits, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider, model) DO UPDATE SET
       connection_id = excluded.connection_id, hits = excluded.hits, updated_at = excluded.updated_at`,
    [provider, model, nextId, hits, Date.now()]
  );
}

export function availableNow(conn: ConnRow, now = Date.now()): boolean {
  return !conn.rate_limited_until || conn.rate_limited_until <= now;
}

export function markCooldown(connId: string, ms: number, reason: string) {
  db.run("UPDATE provider_connections SET rate_limited_until = ?, last_error = ?, test_status = 'failed', updated_at = ? WHERE id = ?", [
    Date.now() + ms,
    reason.slice(0, 300),
    Date.now(),
    connId,
  ]);
}

export function clearCooldown(connId: string) {
  db.run("UPDATE provider_connections SET rate_limited_until = NULL, last_error = NULL, test_status = 'ok', updated_at = ? WHERE id = ?", [
    Date.now(),
    connId,
  ]);
}

export function shouldFallback(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}

export function cooldownFor(status: number, retryAfterHeader?: string | null): number {
  if (status === 429) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 10 * 60_000);
    return 60_000;
  }
  if (status === 401 || status === 403) return 5 * 60_000;
  return 30_000;
}

/** Executable targets only, in plan order. */
export function executableTargets(plan: Plan): Plan["targets"] {
  return plan.targets.filter((t) => {
    if (t.provider.startsWith("node:")) return true;
    if (t.provider === "openai-compatible") return true;
    const def = getProvider(t.provider);
    return !!def && isExecutable(def);
  });
}
