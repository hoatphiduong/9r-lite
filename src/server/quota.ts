// Provider-side quota reading. Each supported provider has a public usage
// endpoint we can call with the connection's own credentials; the normalized
// snapshot (window label, percent used, reset time) lands in quota_state and
// the Quota page renders it next to the gateway counters.

import { db } from "./db";
import { decryptSecret } from "./crypto";
import { ensureFreshToken } from "./oauth";
import { miniMaxUserID, readMiniMaxUsage, saveMiniMaxUserID } from "./minimaxCode";
import type { ConnRow } from "./router";

export type QuotaWindow = { id: string; label: string; usedPercent: number; resetsAt: number | null };
export type QuotaSnapshot = { windows: QuotaWindow[]; plan: string | null; fetchedAt: number; error: string | null };

type FetchCtx = { conn: ConnRow; data: Record<string, any>; token: string };
type QuotaFetcher = {
  authTypes: ("oauth" | "apikey")[];
  run: (ctx: FetchCtx) => Promise<{ windows: QuotaWindow[]; plan?: string | null }>;
};

const TIMEOUT = 8000;

// Test/self-host override, mirroring PROVIDER_<ID>_BASE_URL:
//   PROVIDER_<ID>_QUOTA_URL points a provider's usage endpoint at a mock.
const quotaUrl = (provider: string, fallback: string) =>
  process.env[`PROVIDER_${provider.toUpperCase()}_QUOTA_URL`] || fallback;

function parseData(row: ConnRow): Record<string, any> {
  try {
    return JSON.parse(row.data);
  } catch {
    return {};
  }
}

async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function failMessage(json: any, status: number): string {
  return String(json?.error?.message ?? json?.error ?? json?.message ?? `HTTP ${status}`).slice(0, 200);
}

const pct = (n: unknown): number => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0;
};

function toMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function windowLabel(seconds: number | null): string {
  if (!seconds || seconds <= 0) return "Window";
  if (seconds >= 6.5 * 86400) return "Weekly";
  if (seconds >= 20 * 3600) return "Daily";
  return `${Math.round(seconds / 3600)}-hour`;
}

const QUOTA_FETCHERS: Record<string, QuotaFetcher> = {
  claude: {
    authTypes: ["oauth"],
    run: async ({ token }) => {
      const res = await fetch(quotaUrl("claude", "https://api.anthropic.com/api/oauth/usage"), {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "anthropic-beta": "oauth-2025-04-20",
        },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const json = await readJson(res);
      if (!res.ok) throw new Error(failMessage(json, res.status));
      const windows: QuotaWindow[] = [];
      const add = (id: string, label: string, node: any) => {
        if (node && typeof node.utilization === "number") {
          windows.push({ id, label, usedPercent: pct(node.utilization), resetsAt: toMs(node.resets_at) });
        }
      };
      add("five_hour", "5-hour", json.five_hour);
      add("seven_day", "Weekly", json.seven_day);
      add("seven_day_opus", "Weekly · Opus", json.seven_day_opus);
      add("seven_day_sonnet", "Weekly · Sonnet", json.seven_day_sonnet);
      return { windows };
    },
  },

  codex: {
    authTypes: ["oauth"],
    run: async ({ token, data }) => {
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": "codex-cli/0.1",
      };
      if (data.account) headers["chatgpt-account-id"] = String(data.account);
      const res = await fetch(quotaUrl("codex", "https://chatgpt.com/backend-api/wham/usage"), {
        headers,
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const json = await readJson(res);
      if (!res.ok) throw new Error(failMessage(json, res.status));
      const windows: QuotaWindow[] = [];
      const add = (id: string, node: any) => {
        if (!node || typeof node.used_percent !== "number") return;
        const span = Number(node.limit_window_seconds) || null;
        const resetAfter = Number(node.reset_after_seconds);
        windows.push({
          id,
          label: windowLabel(span),
          usedPercent: pct(node.used_percent),
          resetsAt: Number.isFinite(resetAfter) && resetAfter > 0 ? Date.now() + resetAfter * 1000 : toMs(node.reset_at),
        });
      };
      add("primary", json.rate_limit?.primary_window);
      add("secondary", json.rate_limit?.secondary_window);
      return { windows, plan: typeof json.plan_type === "string" ? json.plan_type : null };
    },
  },

  github: {
    authTypes: ["oauth"],
    run: async ({ token }) => {
      const res = await fetch(quotaUrl("github", "https://api.github.com/copilot_internal/user"), {
        headers: {
          authorization: `token ${token}`,
          accept: "application/json",
          "user-agent": "GitHubCopilotChat/0.38.0",
        },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const json = await readJson(res);
      if (!res.ok) throw new Error(failMessage(json, res.status));
      const resetsAt = toMs(json.quota_reset_date);
      const labels: Record<string, string> = {
        chat: "Chat",
        completions: "Completions",
        premium_interactions: "Premium requests",
      };
      const windows: QuotaWindow[] = [];
      for (const [key, node] of Object.entries(json.quota_snapshots ?? {})) {
        const snap = node as any;
        if (!snap || typeof snap.percent_remaining !== "number") continue;
        windows.push({
          id: key,
          label: labels[key] ?? key.replace(/_/g, " "),
          usedPercent: snap.unlimited ? 0 : pct(100 - snap.percent_remaining),
          resetsAt,
        });
      }
      return { windows, plan: typeof json.copilot_plan === "string" ? json.copilot_plan : null };
    },
  },

  kiro: {
    authTypes: ["oauth"],
    run: async ({ token }) => {
      const res = await fetch(
        quotaUrl(
          "kiro",
          "https://codewhisperer.us-east-1.amazonaws.com/getUsageLimits?isEmailRequired=true&origin=AI_EDITOR&resourceType=AGENTIC_REQUEST"
        ),
        {
          headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": "kiro/0.9.0" },
          signal: AbortSignal.timeout(TIMEOUT),
        }
      );
      const json = await readJson(res);
      if (!res.ok) throw new Error(failMessage(json, res.status));
      const labels: Record<string, string> = {
        AGENTIC_REQUEST: "Agentic requests",
        CODE_COMPLETIONS: "Completions",
      };
      const windows: QuotaWindow[] = [];
      for (const entry of json.usageBreakdownList ?? []) {
        const limit = Number(entry?.usageLimit);
        const used = Number(entry?.currentUsage);
        if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used)) continue;
        const type = String(entry?.resourceType ?? "usage");
        windows.push({
          id: type.toLowerCase(),
          label: labels[type] ?? type.replace(/_/g, " ").toLowerCase(),
          usedPercent: pct((used / limit) * 100),
          resetsAt: toMs(json.resetDate) ?? toMs(entry?.nextDateReset),
        });
      }
      return { windows, plan: json.subscriptionInfo?.subscriptionTitle ?? null };
    },
  },

  openrouter: {
    authTypes: ["apikey"],
    run: async ({ token }) => {
      const res = await fetch(quotaUrl("openrouter", "https://openrouter.ai/api/v1/key"), {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const json = await readJson(res);
      if (!res.ok) throw new Error(failMessage(json, res.status));
      const data = json.data ?? {};
      const windows: QuotaWindow[] = [];
      const limit = Number(data.limit);
      const usage = Number(data.usage);
      if (Number.isFinite(limit) && limit > 0 && Number.isFinite(usage)) {
        windows.push({ id: "credits", label: "Credits", usedPercent: pct((usage / limit) * 100), resetsAt: null });
      }
      return { windows, plan: data.is_free_tier ? "Free tier" : null };
    },
  },

  // Coarena meters usage per UTC day: a dollar allowance plus an optional
  // request cap. Both come back from the key's own /limits call.
  coarena: {
    authTypes: ["apikey"],
    run: async ({ token }) => {
      const res = await fetch(quotaUrl("coarena", "https://coarena.ai/api/v1/limits"), {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const json = await readJson(res);
      if (!res.ok) throw new Error(failMessage(json, res.status));
      const data = json.data ?? {};
      const today = data.today ?? {};
      const resetsAt = toMs(today.resets_at);
      const windows: QuotaWindow[] = [];
      const usdLimit = Number(data.usd_per_day);
      const usdUsed = Number(today.used_usd);
      if (Number.isFinite(usdLimit) && usdLimit > 0 && Number.isFinite(usdUsed)) {
        windows.push({
          id: "daily_spend",
          label: "Daily spend",
          usedPercent: pct((usdUsed / usdLimit) * 100),
          resetsAt,
        });
      }
      const reqLimit = Number(data.requests_per_day);
      const reqUsed = Number(today.requests);
      if (Number.isFinite(reqLimit) && reqLimit > 0 && Number.isFinite(reqUsed)) {
        windows.push({
          id: "daily_requests",
          label: "Daily requests",
          usedPercent: pct((reqUsed / reqLimit) * 100),
          resetsAt,
        });
      }
      return { windows, plan: data.free ? "Free plan" : "Credits" };
    },
  },
  // One AI API Key runs a new-api gateway, which implements the OpenAI
  // billing shape: subscription gives the credit cap, usage gives cents
  // spent. The free daily lane is not exposed, so a 403 from the gateway
  // (balance or cap used up) is what the router reacts to.
  oneaiapikey: {
    authTypes: ["apikey"],
    run: async ({ token }) => {
      const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
      const subOverride = process.env.PROVIDER_ONEAIAPIKEY_QUOTA_URL;
      const subUrl = subOverride || "https://api.oneaiapikey.com/v1/dashboard/billing/subscription";
      const subRes = await fetch(quotaUrl("oneaiapikey", subUrl), {
        headers,
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const sub = await readJson(subRes);
      if (!subRes.ok) throw new Error(failMessage(sub, subRes.status));
      const iso = (d: Date) => d.toISOString().slice(0, 10);
      const end = new Date();
      const start = new Date(end.getTime() - 30 * 86_400_000);
      const usageUrl =
        process.env.PROVIDER_ONEAIAPIKEY_USAGE_URL ||
        (subOverride
          ? `${subOverride}/usage`
          : `https://api.oneaiapikey.com/v1/dashboard/billing/usage?start_date=${iso(start)}&end_date=${iso(end)}`);
      const usageRes = await fetch(usageUrl, { headers, signal: AbortSignal.timeout(TIMEOUT) });
      const usage = await readJson(usageRes);
      if (!usageRes.ok) throw new Error(failMessage(usage, usageRes.status));

      const limitUsd = Number(sub.system_hard_limit_usd ?? sub.hard_limit_usd);
      const usedUsd = Number(usage.total_usage) / 100;
      const windows: QuotaWindow[] = [];
      if (Number.isFinite(limitUsd) && limitUsd > 0 && Number.isFinite(usedUsd)) {
        windows.push({ id: "credit", label: "Credit used", usedPercent: pct((usedUsd / limitUsd) * 100), resetsAt: null });
      }
      const plan =
        Number.isFinite(limitUsd) && limitUsd > 0 && Number.isFinite(usedUsd)
          ? `$${(limitUsd - usedUsd).toFixed(2)} left of $${limitUsd.toFixed(2)}`
          : null;
      return { windows, plan };
    },
  },
  // MiniMax Code's account API is signed per call (see minimaxCode.ts), and
  // its origin can be overridden with PROVIDER_<ID>_QUOTA_URL /
  // PROVIDER_<ID>_PLAN_URL for tests.
  "minimax-code": {
    authTypes: ["oauth"],
    run: async ({ conn, token }) => {
      const out = await readMiniMaxUsage(conn.provider, token, miniMaxUserID(conn));
      saveMiniMaxUserID(conn, out.userID);
      return { windows: out.windows, plan: out.plan };
    },
  },
  "minimax-code-global": {
    authTypes: ["oauth"],
    run: async ({ conn, token }) => {
      const out = await readMiniMaxUsage(conn.provider, token, miniMaxUserID(conn));
      saveMiniMaxUserID(conn, out.userID);
      return { windows: out.windows, plan: out.plan };
    },
  },
};

export function quotaSupported(provider: string, authType?: string): boolean {
  const fetcher = QUOTA_FETCHERS[provider];
  if (!fetcher) return false;
  return !authType || fetcher.authTypes.includes(authType as "oauth" | "apikey");
}

export function storedQuota(connectionId: string): QuotaSnapshot | null {
  const row = db
    .query("SELECT data, fetched_at, error FROM quota_state WHERE connection_id = ?")
    .get(connectionId) as { data: string; fetched_at: number; error: string | null } | null;
  if (!row) return null;
  let data: any = {};
  try {
    data = JSON.parse(row.data ?? "{}");
  } catch {
    data = {};
  }
  return {
    windows: Array.isArray(data.windows) ? data.windows : [],
    plan: typeof data.plan === "string" ? data.plan : null,
    fetchedAt: row.fetched_at,
    error: row.error,
  };
}

async function readToken(conn: ConnRow, data: Record<string, any>): Promise<string> {
  if (conn.auth_type === "oauth") return ensureFreshToken(conn);
  return data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
}

export async function syncConnectionQuota(conn: ConnRow): Promise<QuotaSnapshot> {
  const now = Date.now();
  const fetcher = QUOTA_FETCHERS[conn.provider];
  let snapshot: QuotaSnapshot;
  if (!fetcher || !fetcher.authTypes.includes(conn.auth_type as "oauth" | "apikey")) {
    snapshot = { windows: [], plan: null, fetchedAt: now, error: "No provider usage API for this connection." };
    return snapshot;
  }
  try {
    const data = parseData(conn);
    const token = await readToken(conn, data);
    if (!token) throw new Error("Connection has no credentials.");
    const out = await fetcher.run({ conn, data, token });
    snapshot = { windows: out.windows, plan: out.plan ?? null, fetchedAt: now, error: null };
  } catch (e) {
    // A failed read must not make a used-up account look healthy again: keep the
    // last good windows and only record the error.
    const error = e instanceof Error ? e.message.slice(0, 300) : "Quota read failed.";
    const previous = storedQuota(conn.id);
    snapshot = { windows: previous?.windows ?? [], plan: previous?.plan ?? null, fetchedAt: now, error };
    if (previous) {
      db.run("UPDATE quota_state SET error = ? WHERE connection_id = ?", [error, conn.id]);
      return snapshot;
    }
  }
  db.run(
    `INSERT INTO quota_state (connection_id, provider, data, fetched_at, error) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(connection_id) DO UPDATE SET
       provider = excluded.provider, data = excluded.data, fetched_at = excluded.fetched_at, error = excluded.error`,
    [conn.id, conn.provider, JSON.stringify({ windows: snapshot.windows, plan: snapshot.plan }), now, snapshot.error]
  );
  return snapshot;
}

export async function syncQuotas(ids?: string[]): Promise<{ synced: number; failed: number; skipped: number }> {
  let conns: ConnRow[];
  if (ids && ids.length) {
    const marks = ids.map(() => "?").join(",");
    conns = db
      .query(`SELECT * FROM provider_connections WHERE id IN (${marks}) AND is_active = 1`)
      .all(...(ids as any[])) as ConnRow[];
  } else {
    conns = db.query("SELECT * FROM provider_connections WHERE is_active = 1").all() as ConnRow[];
  }
  let synced = 0;
  let failed = 0;
  let skipped = 0;
  for (const conn of conns) {
    const fetcher = QUOTA_FETCHERS[conn.provider];
    if (!fetcher || !fetcher.authTypes.includes(conn.auth_type as "oauth" | "apikey")) {
      skipped++;
      continue;
    }
    const snapshot = await syncConnectionQuota(conn);
    if (snapshot.error) failed++;
    else synced++;
  }
  return { synced, failed, skipped };
}
