// Model resolution and account selection.
// Model strings accepted everywhere: alias, combo name, provider/model,
// nodeprefix/model, or a bare model id (matched against provider catalogs,
// with the M0 openai-compatible connection as the final fallback).

import { db } from "./db";
import { getProvider, isExecutable, PROVIDERS } from "./providers/registry";
import { effectivePricing } from "./pricing";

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
  sequential: number;
  test_status: string;
  last_error: string | null;
  rate_limited_until: number | null;
  data: string;
  created_at: number;
};

export type Plan = {
  requestedModel: string;
  combo: string | null;
  strategy: "fallback" | "roundrobin" | "smart";
  targets: { provider: string; model: string; connectionId?: string; prefix?: string }[];
};

type Target = Plan["targets"][number];

export type RouteCandidate = {
  provider: string;
  model: string;
  connectionId: string | null;
  connectionLabel: string | null;
  reason: "eligible" | "paused" | "cooling_down" | "quota_exhausted" | "pinned" | "executor_unavailable";
};

const roundRobinCursor = new Map<string, number>();

function stablePriceSort<T extends { provider: string; model: string }>(targets: T[]): T[] {
  return targets
    .map((target, index) => ({ target, index, pricing: effectivePricing(target.provider, target.model) }))
    .sort((a, b) => {
      if (a.pricing.known !== b.pricing.known) return a.pricing.known ? -1 : 1;
      if (!a.pricing.known) return a.index - b.index;
      const costA = a.pricing.price.input + a.pricing.price.output;
      const costB = b.pricing.price.input + b.pricing.price.output;
      return costA - costB || a.index - b.index;
    })
    .map(({ target }) => target);
}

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

function connData(conn: ConnRow): Record<string, any> {
  try {
    return JSON.parse(conn.data);
  } catch {
    return {};
  }
}

/** The public endpoint prefix stored on an openai-compatible connection, if any. */
export function connPrefix(conn: ConnRow): string | null {
  if (conn.provider !== "openai-compatible") return null;
  const prefix = connData(conn).prefix;
  return typeof prefix === "string" && prefix ? prefix : null;
}

/** Active openai-compatible connections that belong to one endpoint prefix. */
export function connectionsForPrefix(prefix: string): ConnRow[] {
  return (
    db
      .query(
        "SELECT * FROM provider_connections WHERE provider = 'openai-compatible' AND is_active = 1 ORDER BY priority ASC, created_at ASC"
      )
      .all() as ConnRow[]
  ).filter((conn) => connPrefix(conn) === prefix);
}

/** Any stored connection (active or paused) carrying the prefix. */
export function prefixExists(prefix: string): boolean {
  return (
    db.query("SELECT * FROM provider_connections WHERE provider = 'openai-compatible'").all() as ConnRow[]
  ).some((conn) => connPrefix(conn) === prefix);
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
export function resolveModel(
  model: string,
  depth = 0,
  advanceRoundRobin = true
): { combo: string | null; strategy: Plan["strategy"]; targets: Target[] } {
  if (depth > 3) return { combo: null, strategy: "fallback", targets: [] };

  const aliasTarget = getAlias(model);
  if (aliasTarget && aliasTarget !== model) {
    const inner = resolveModel(aliasTarget, depth + 1, advanceRoundRobin);
    return { ...inner, combo: inner.combo };
  }

  const combo = getCombo(model);
  if (combo) {
    let models: string[] = [];
    let modelConnections: (string | null)[] = [];
    try {
      models = JSON.parse(combo.models);
    } catch {
      models = [];
    }
    try {
      modelConnections = JSON.parse(combo.model_connections ?? "[]");
    } catch {
      modelConnections = [];
    }
    const strategy = combo.strategy === "roundrobin" || combo.strategy === "smart" ? combo.strategy : "fallback";
    const targets: Target[] = [];
    for (const [index, inner] of models.entries()) {
      const resolved = resolveModel(inner, depth + 1, advanceRoundRobin);
      const innerTargets = resolved.strategy === "smart" ? stablePriceSort(resolved.targets) : resolved.targets;
      for (const t of innerTargets) {
        const connectionId = t.provider === "openai-compatible" && typeof modelConnections[index] === "string"
          ? modelConnections[index]!
          : t.connectionId;
        if (
          !targets.some(
            (x) => x.provider === t.provider && x.model === t.model && x.connectionId === connectionId && x.prefix === t.prefix
          )
        ) {
          targets.push({ ...t, ...(connectionId ? { connectionId } : {}) });
        }
      }
    }
    if (strategy === "roundrobin" && targets.length > 1) {
      const cursor = (roundRobinCursor.get(combo.name) ?? 0) % targets.length;
      if (advanceRoundRobin) roundRobinCursor.set(combo.name, cursor + 1);
      const rotated = [...targets.slice(cursor), ...targets.slice(0, cursor)];
      return { combo: combo.name, strategy, targets: rotated };
    }
    if (strategy === "smart") {
      return { combo: combo.name, strategy, targets: stablePriceSort(targets) };
    }
    return { combo: combo.name, strategy, targets };
  }

  // An endpoint prefix wins over provider parsing: `vendor-a/model` names one
  // OpenAI-compatible endpoint, and only that endpoint's connections may serve it.
  const slash = model.indexOf("/");
  if (slash > 0) {
    const prefix = model.slice(0, slash);
    const upstream = model.slice(slash + 1);
    if (upstream && connectionsForPrefix(prefix).length) {
      return { combo: null, strategy: "fallback", targets: [{ provider: "openai-compatible", model: upstream, prefix }] };
    }
    if (prefixExists(prefix)) {
      return { combo: null, strategy: "fallback", targets: [] };
    }
  }

  const parsed = parseModelRef(model);
  if (parsed) {
    if (parsed.provider === "connection" || parsed.provider.startsWith("connection:")) {
      return { combo: null, strategy: "fallback", targets: [] };
    }
    if (parsed.provider.startsWith("node:")) {
      return { combo: null, strategy: "fallback", targets: [parsed] };
    }
    const node = db.query("SELECT prefix FROM provider_nodes WHERE prefix = ? AND is_active = 1").get(parsed.provider);
    if (node) {
      return { combo: null, strategy: "fallback", targets: [{ provider: `node:${parsed.provider}`, model: parsed.model }] };
    }
    if (parsed.provider === "openai-compatible" || getProvider(parsed.provider)) {
      return { combo: null, strategy: "fallback", targets: [parsed] };
    }
  }

  // Bare model id: first registry provider whose catalog lists it and which has
  // an active connection; then any connected provider (upstream may know it).
  // OpenAI-compatible models are only reachable through their endpoint prefix.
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
  return { combo: null, strategy: "fallback", targets: [] };
}

export function planFor(model: string): Plan {
  const resolved = resolveModel(model);
  return { requestedModel: model, combo: resolved.combo, strategy: resolved.strategy, targets: resolved.targets };
}

export function previewPlanFor(model: string): Plan {
  const resolved = resolveModel(model, 0, false);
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

let todayCache: { day: number; at: number; value: Map<string, { tokens: number; requests: number }> } | null = null;
const TODAY_CACHE_MS = 5000;

export function invalidateTodayUsage() {
  todayCache = null;
}

function todayUsage(): Map<string, { tokens: number; requests: number }> {
  const dayStart = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  if (todayCache && todayCache.day === dayStart && Date.now() - todayCache.at < TODAY_CACHE_MS) {
    return todayCache.value;
  }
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
  todayCache = { day: dayStart, at: Date.now(), value: map };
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
  // A window with no reset time is treated as used up until the next snapshot
  // shows it below 100%, rather than sending requests into a known-empty quota.
  return windows.some(
    (w) => Number(w.usedPercent) >= 100 && (w.resetsAt == null || (typeof w.resetsAt === "number" && w.resetsAt > now))
  );
}

function quotaHeadroomEnabled(): boolean {
  const row = db.query("SELECT quota_headroom FROM settings WHERE id = 1").get() as { quota_headroom: number } | null;
  return !!row?.quota_headroom;
}

const QUOTA_SNAPSHOT_TTL_MS = 2 * 60 * 60_000;

/** Remaining percent in the most-consumed unexpired window, or null when unknown/stale. */
function quotaHeadroom(connId: string, now: number): number | null {
  const row = db
    .query("SELECT data, fetched_at FROM quota_state WHERE connection_id = ?")
    .get(connId) as { data: string; fetched_at: number } | null;
  if (!row || !Number.isFinite(row.fetched_at) || now - row.fetched_at > QUOTA_SNAPSHOT_TTL_MS) return null;
  let windows: { usedPercent?: number; resetsAt?: number | null }[] = [];
  try {
    const parsed = JSON.parse(row.data ?? "{}");
    windows = Array.isArray(parsed.windows) ? parsed.windows : [];
  } catch {
    return null;
  }
  const unexpired = windows.filter(
    (w) => w.resetsAt == null || (typeof w.resetsAt === "number" && w.resetsAt > now)
  );
  const used = unexpired
    .map((w) => Number(w.usedPercent))
    .filter((value) => Number.isFinite(value) && value >= 0 && value <= 100);
  if (used.length === 0) return null;
  return 100 - Math.max(...used);
}

// Connections with a known score are ranked among the positions they already
// occupy; unknown or stale snapshots stay put instead of being treated as empty.
function quotaHeadroomOrder(conns: ConnRow[], now = Date.now()): ConnRow[] {
  const scored = conns
    .map((conn, index) => ({ conn, index, headroom: quotaHeadroom(conn.id, now) }))
    .filter((entry): entry is { conn: ConnRow; index: number; headroom: number } => entry.headroom !== null);
  if (scored.length < 2) return conns;
  const ranked = [...scored].sort((a, b) => b.headroom - a.headroom || a.index - b.index);
  const result = [...conns];
  [...scored]
    .sort((a, b) => a.index - b.index)
    .forEach((slot, index) => {
      result[slot.index] = ranked[index].conn;
    });
  return result;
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
  // Sequential groups ignore every rotation strategy: the saved priority
  // order wins, so the top key serves until it is exhausted and the next one
  // takes over (the gateway already falls through candidates within a request).
  if (conns.every((conn) => conn.sequential)) return conns;
  if (quotaHeadroomEnabled()) return quotaHeadroomOrder(conns);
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
  // A cooldown is not a probe failure: test_status stays untouched so the
  // account keeps appearing in model pickers while it rests.
  db.run("UPDATE provider_connections SET rate_limited_until = ?, last_error = ?, updated_at = ? WHERE id = ?", [
    Date.now() + ms,
    reason.slice(0, 300),
    Date.now(),
    connId,
  ]);
}

export function clearCooldown(connId: string) {
  // A completed request is proof the account works, so it also clears a stale
  // probe failure.
  db.run("UPDATE provider_connections SET rate_limited_until = NULL, last_error = NULL, test_status = 'ok', updated_at = ? WHERE id = ?", [
    Date.now(),
    connId,
  ]);
}

export function shouldFallback(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}

export const TRANSPORT_COOLDOWN_MS = 30_000;
export const QUOTA_EXHAUSTION_COOLDOWN_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

// Exhausted keys are effectively gone for the provider's day window, so
// retrying them every hour (or every request) only adds latency. Parking until
// the next UTC midnight keeps routing off them until the day rolls over.
function untilUtcMidnight(now: number): number {
  return (Math.floor(now / DAY_MS) + 1) * DAY_MS - now;
}

const QUOTA_EXHAUSTION_PATTERNS = [
  /insufficient[_\s-]?quota/i,
  /exceeded your current quota/i,
  /\bout of (?:credits?|quota)\b/i,
  /\b(?:quota|credits?) (?:is |are )?(?:exhausted|depleted)\b/i,
  /\b(?:no|without) (?:available )?(?:credits?|quota)\b/i,
  /\bno (?:available )?resource packages?\b/i,
  /\bresource packages?\b[\s\S]{0,80}\b(?:exhausted|depleted|insufficient|not available|used up)\b/i,
  /\b(?:daily|weekly|monthly) (?:limit|quota|cap)\b/i,
  // Free-Pi: "Per-user daily cap of $5.00 reached; resets at UTC midnight".
  /\bcap (?:of \$?[\d.,]+ )?(?:has been |was )?(?:reached|hit)\b/i,
  /\bresets? (?:at|around) (?:utc )?midnight\b/i,
  /\busage limit\b/i,
  /\binsufficient (?:credits?|funds|balance)\b/i,
  /credit balance is (?:too low|insufficient)/i,
  /余额不足/,
  /额度已用尽/,
  /免费额度已用完/,
  /无可用资源包/,
  /资源包[\s\S]{0,20}(?:用尽|耗尽|不足|已用完)/,
];

/** Only an explicit credit/quota signal; generic 429 text stays a rate limit. */
export function isExplicitQuotaExhaustion(status: number, text: unknown): boolean {
  if (status !== 402 && status !== 429) return false;
  const body = typeof text === "string" ? text : "";
  return QUOTA_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(body));
}

export function cooldownFor(status: number, retryAfterHeader?: string | null, body?: string | null, now = Date.now()): number {
  if (isExplicitQuotaExhaustion(status, body)) {
    // Skip a quota-dead key for the rest of the UTC day. The hour floor keeps a
    // key that dies just before midnight from bouncing straight back.
    return Math.max(QUOTA_EXHAUSTION_COOLDOWN_MS, untilUtcMidnight(now));
  }
  if (status === 429) {
    const retryAfter = retryAfterHeader?.trim();
    if (retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter)) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 10 * 60_000);
    } else if (retryAfter) {
      const retryAt = Date.parse(retryAfter);
      if (Number.isFinite(retryAt) && retryAt > Date.now()) return Math.min(retryAt - Date.now(), 10 * 60_000);
    }
    return 60_000;
  }
  if (status === 401 || status === 403) return 5 * 60_000;
  // Upstream gateways (Free-Pi included) 502 under short bursts and recover in
  // seconds, so a transient 5xx parks the key only briefly.
  if (status === 502 || status === 503 || status === 504) return 10_000;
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

function modelDisabled(provider: string, model: string): boolean {
  const row = db
    .query("SELECT disabled FROM model_states WHERE provider = ? AND model = ?")
    .get(provider, model) as { disabled: number } | null;
  return !!row?.disabled;
}

/**
 * The same targets and connection order dispatch would use, with a bounded
 * reason per candidate. Read-only: no upstream call and no round-robin advance.
 */
export function previewRoute(model: string): { plan: Plan; candidates: RouteCandidate[] } {
  const plan = previewPlanFor(model);
  const executable = new Set(executableTargets(plan));
  const candidates: RouteCandidate[] = [];
  const seen = new Set<string>();

  const push = (target: Plan["targets"][number], conn: ConnRow | null, reason: RouteCandidate["reason"]) => {
    const connectionId = conn?.id ?? target.connectionId ?? null;
    const key = `${target.provider}|${target.model}|${target.prefix ?? ""}|${connectionId ?? ""}`;
    if (conn && seen.has(key)) return;
    if (conn) seen.add(key);
    candidates.push({
      provider: target.provider,
      model: target.model,
      connectionId,
      connectionLabel: conn?.name?.trim() || null,
      reason,
    });
  };

  for (const target of plan.targets) {
    const disabled = modelDisabled(target.provider, target.model);
    if (target.provider.startsWith("node:")) {
      const prefix = target.provider.slice(5);
      push(target, null, nodeFor(prefix) ? (disabled ? "paused" : "eligible") : "executor_unavailable");
      continue;
    }
    if (!executable.has(target)) {
      push(target, null, "executor_unavailable");
      continue;
    }
    const providerConnections = connectionsFor(target.provider);
    const conns = target.connectionId
      ? target.provider === "openai-compatible"
        ? providerConnections.filter((conn) => conn.id === target.connectionId)
        : []
      : target.prefix
        ? providerConnections.filter((conn) => connPrefix(conn) === target.prefix)
        : providerConnections;
    if (conns.length === 0) {
      push(target, null, "paused");
      continue;
    }
    const routeKey = target.prefix ? `${target.prefix}/${target.model}` : target.model;
    const ordered = target.connectionId ? conns : orderedConnections(target.provider, routeKey, conns);
    for (const conn of ordered) {
      const reason: RouteCandidate["reason"] = disabled
        ? "paused"
        : !availableNow(conn)
          ? "cooling_down"
          : quotaExhausted(conn.id)
            ? "quota_exhausted"
            : target.connectionId
              ? "pinned"
              : "eligible";
      push(target, conn, reason);
    }
  }

  return { plan, candidates };
}
