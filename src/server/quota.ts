// Provider-side quota reading. Each supported provider has a public usage
// endpoint we can call with the connection's own credentials; the normalized
// snapshot (window label, percent used, reset time) lands in quota_state and
// the Quota page renders it next to the gateway counters.

import { db } from "./db";
import { decryptSecret } from "./crypto";
import { antigravityClientMetadata, ensureFreshToken } from "./oauth";
import { miniMaxUserID, readMiniMaxUsage, saveMiniMaxUserID } from "./minimaxCode";
import { FREEPI_ORIGIN, getProvider, QODER_HEADERS, QODER_ORIGIN } from "./providers/registry";
import type { ConnRow } from "./router";
import { rememberAntigravityGrants } from "./antigravity";

export type QuotaWindow = {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  used?: number;
  limit?: number;
  remaining?: number;
  unit?: string;
};
export type QuotaFetcherResult = {
  windows: QuotaWindow[];
  plan?: string | null;
  note?: string | null;
};
export function normalizeQuotaAccount(data: any, unit: string, windowPrefix = "account"): QuotaWindow[] {
  const used = Number(data?.usage ?? data?.used ?? data?.total_usage);
  const limit = Number(data?.limit ?? data?.hard_limit ?? data?.system_hard_limit_usd ?? data?.limit_total);
  const remaining = Number(data?.limit_remaining ?? data?.remaining ?? data?.balance ?? (limit - used));
  if (![used, limit, remaining].every(Number.isFinite) || limit < 0) return [];
  if (limit === 0 && remaining === 0) return [];
  return [{
    id: windowPrefix,
    label: unit === "USD" ? "Account credit" : "Account quota",
    usedPercent: limit > 0 ? pct((used / limit) * 100) : 0,
    resetsAt: null,
    used: Math.max(0, used),
    limit: Math.max(0, limit),
    remaining: Math.max(0, remaining),
    unit,
  }];
}
export type QuotaSnapshot = { windows: QuotaWindow[]; plan: string | null; note?: string | null; fetchedAt: number; error: string | null };

function firstNumber(...values: unknown[]): number | null {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** Qoder reports credits as available + used; the total is derived when absent. */
export function qoderCreditWindows(payload: any): QuotaWindow[] {
  const candidates = [payload?.credits, payload?.quota, payload?.usage, payload?.data?.credits, payload?.data, payload];
  for (const src of candidates) {
    if (!src || typeof src !== "object") continue;
    const remaining = firstNumber(src.credits_available, src.available_credits, src.creditsAvailable, src.available, src.remaining);
    const used = firstNumber(src.credits_used, src.used_credits, src.creditsUsed, src.used);
    if (remaining === null && used === null) continue;
    const limit =
      firstNumber(src.credits_limit, src.credit_limit, src.total_credits, src.totalCredits, src.limit) ??
      (remaining !== null && used !== null ? remaining + used : null);
    const left = remaining ?? (limit !== null && used !== null ? limit - used : 0);
    return [
      {
        id: "credits",
        label: "Credits",
        usedPercent: limit && limit > 0 ? pct(((limit - left) / limit) * 100) : 0,
        resetsAt: toMs(src.reset_at ?? src.resets_at ?? payload?.reset_at),
        used: Math.max(0, limit !== null ? limit - left : (used ?? 0)),
        limit: limit !== null ? Math.max(0, limit) : Math.max(0, left),
        remaining: Math.max(0, left),
        unit: "credits",
      },
    ];
  }
  return [];
}

type FetchCtx = { conn: ConnRow; data: Record<string, any>; token: string };
type QuotaFetcher = {
  authTypes: ("oauth" | "apikey")[];
  run: (ctx: FetchCtx) => Promise<QuotaFetcherResult>;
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

// Antigravity meters quota per model family: 5h session windows plus weekly
// buckets from retrieveUserQuotaSummary. Per-model remaining from
// fetchAvailableModels backs the same families up when the summary is absent.
const AG_FAMILIES: { pattern: RegExp; id: string; label: string }[] = [
  { pattern: /argon/i, id: "argon", label: "Gemini 4 Argon" },
  { pattern: /gemini/i, id: "gemini", label: "Gemini" },
  { pattern: /claude|gpt/i, id: "claude_gpt", label: "Claude & GPT" },
];

function agFamily(text: string) {
  return AG_FAMILIES.find((f) => f.pattern.test(text)) ?? null;
}

export function antigravitySummaryWindows(payload: any): QuotaWindow[] {
  const groups = Array.isArray(payload?.groups)
    ? payload.groups
    : Array.isArray(payload?.quotaSummary?.groups)
      ? payload.quotaSummary.groups
      : [];
  const windows: QuotaWindow[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const family = agFamily(String(group?.displayName ?? ""));
    if (!family) continue;
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const windowType = String(bucket?.window ?? "").toLowerCase();
      const text = `${bucket?.bucketId ?? ""} ${bucket?.displayName ?? ""}`.toLowerCase();
      const weekly = windowType === "weekly" || text.includes("weekly");
      const session =
        windowType === "5h" || windowType === "daily" || text.includes("five hour") || text.includes("5h") || text.includes("daily");
      if (!weekly && !session) continue;
      if (weekly && bucket?.disabled === true) continue;
      const fraction = bucket?.disabled === true ? 0 : Number(bucket?.remainingFraction);
      if (!Number.isFinite(fraction)) continue;
      const id = `${family.id}_${weekly ? "weekly" : "session"}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const left = Math.min(1, Math.max(0, fraction));
      windows.push({
        id,
        label: `${family.label} (${weekly ? "Weekly" : "5h"})`,
        usedPercent: pct(Math.round((1 - left) * 10_000) / 100),
        resetsAt: toMs(bucket?.resetTime),
      });
    }
  }
  return windows;
}

export function antigravityModelWindows(models: Record<string, any>): QuotaWindow[] {
  const byFamily = new Map<string, { left: number; resetAt: number | null; label: string }>();
  for (const [key, info] of Object.entries(models ?? {})) {
    if (info?.isInternal) continue;
    const fraction = Number(info?.quotaInfo?.remainingFraction);
    if (!Number.isFinite(fraction)) continue;
    const family = agFamily(key);
    if (!family) continue;
    const left = Math.min(1, Math.max(0, fraction));
    const resetAt = toMs(info?.quotaInfo?.resetTime);
    const cur = byFamily.get(family.id);
    if (!cur) byFamily.set(family.id, { left, resetAt, label: family.label });
    else {
      cur.left = Math.min(cur.left, left);
      if (resetAt && (!cur.resetAt || resetAt > cur.resetAt)) cur.resetAt = resetAt;
    }
  }
  return [...byFamily.entries()].map(([id, f]) => ({
    id: `${id}_session`,
    label: `${f.label} (5h)`,
    usedPercent: pct(Math.round((1 - f.left) * 10_000) / 100),
    resetsAt: f.resetAt,
  }));
}

// fetchAvailableModels lists only the families the account may actually use,
// so a summary bucket for a family with no usable model (a Pro account before
// the Claude family is granted) must not surface as a 0% window.
function availableFamilyWindows(windows: QuotaWindow[], models: Record<string, any>): QuotaWindow[] {
  const present = new Set<string>();
  for (const [key, info] of Object.entries(models)) {
    if (info?.isInternal) continue;
    if (!Number.isFinite(Number(info?.quotaInfo?.remainingFraction))) continue;
    const family = agFamily(key);
    if (family) present.add(family.id);
  }
  if (!present.size) return windows;
  return windows.filter((w) => present.has(w.id.replace(/_(weekly|session)$/, "")));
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

  "free-pi": {
    authTypes: ["apikey"],
    run: async ({ token }) => {
      const res = await fetch(quotaUrl("free-pi", `${FREEPI_ORIGIN}/me`), {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const json = await readJson(res);
      if (!res.ok) throw new Error(failMessage(json, res.status));
      const windows: QuotaWindow[] = [];
      const credits = normalizeQuotaAccount(
        { used: Number(json.allowance_credits) - Number(json.remaining_credits_today), limit: json.allowance_credits, remaining: json.remaining_credits_today },
        "credits",
        "daily_credits"
      );
      if (credits.length) windows.push({ ...credits[0], label: "Daily credits", resetsAt: toMs(json.refill_at) });
      const usd = normalizeQuotaAccount(
        { used: Number(json.cap_usd_today) - Number(json.remaining_usd_today), limit: json.cap_usd_today, remaining: json.remaining_usd_today },
        "USD",
        "daily_usd"
      );
      if (usd.length) windows.push({ ...usd[0], label: "Daily spend", resetsAt: toMs(json.refill_at) });
      const credit = Number(json.credit_usd);
      if (Number.isFinite(credit)) {
        windows.push({ id: "wallet", label: "Wallet balance", usedPercent: 0, resetsAt: null, used: 0, limit: credit, remaining: credit, unit: "USD" });
      }
      return { windows, plan: typeof json.tier === "string" ? `Free-Pi · ${json.tier}` : "Free-Pi" };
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
        windows.push({
          id: "credits",
          label: "Credits",
          usedPercent: pct((usage / limit) * 100),
          resetsAt: null,
          used: usage,
          limit,
          remaining: Math.max(0, data.limit_remaining !== undefined ? Number(data.limit_remaining) : limit - usage),
          unit: "USD",
        });
      }
      return {
        windows,
        plan: data.is_free_tier ? "Free tier" : null,
        note: windows.length ? null : "Balance and credit limit are not available for this API key.",
      };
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
          used: usdUsed,
          limit: usdLimit,
          remaining: Math.max(0, usdLimit - usdUsed),
          unit: "USD",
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
          used: reqUsed,
          limit: reqLimit,
          remaining: Math.max(0, reqLimit - reqUsed),
          unit: "requests",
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
  qoder: {
    authTypes: ["apikey"],
    run: async ({ token }) => {
      const res = await fetch(quotaUrl("qoder", `${QODER_ORIGIN}/api/v2/quota/usage`), {
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...QODER_HEADERS },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const json = await readJson(res);
      if (!res.ok) throw new Error(failMessage(json, res.status));
      const windows = qoderCreditWindows(json);
      const bundle = json?.data ?? json;
      const plan = [bundle?.plan, bundle?.plan_name, bundle?.tier, bundle?.planName].find((v) => typeof v === "string" && v);
      return {
        windows,
        plan: typeof plan === "string" ? plan : null,
        note: windows.length ? null : "Qoder returned no credit numbers for this token; open the Qoder dashboard to check the balance.",
      };
    },
  },
  groq: {
    authTypes: ["apikey"],
    run: async ({ conn }) => {
      const cached = storedQuota(conn.id);
      const windows = Array.isArray(cached?.windows) ? cached.windows : [];
      return {
        windows,
        plan: null,
        note: windows.length
          ? "Most recent Groq rate-limit headers from a request; these are request-scoped limits, not account billing balance."
          : "Send a request through this key to capture Groq rate-limit headers.",
      };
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

  // Antigravity reads quota with the same desktop-client fingerprints the
  // sign-in uses. retrieveUserQuotaSummary answers the family windows and
  // fetchAvailableModels both gates them by account access and backs them up
  // when the summary is unavailable.
  antigravity: {
    authTypes: ["oauth"],
    run: async ({ conn, data, token }) => {
      const def = getProvider("antigravity");
      const base = (def?.baseUrl ?? "https://daily-cloudcode-pa.googleapis.com").replace(/\/+$/, "");
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": def?.headers?.["user-agent"] ?? "antigravity/hub/2.33.0 darwin/arm64",
        "x-request-source": "local",
        "x-client-name": "antigravity",
        "x-client-version": "2.33.0",
      };
      let project = typeof data.project === "string" ? data.project.trim() : "";
      let plan: string | null = null;
      if (def?.oauth?.loadCodeAssistUrl) {
        const res = await fetch(def.oauth.loadCodeAssistUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({ metadata: antigravityClientMetadata(), mode: 1 }),
          signal: AbortSignal.timeout(TIMEOUT),
        });
        const json = await readJson(res);
        if (res.ok) {
          const raw = json.cloudaicompanionProject;
          const fromLoad = typeof raw === "string" ? raw : raw?.id;
          if (!project && typeof fromLoad === "string") project = fromLoad;
          if (typeof json.currentTier?.name === "string") plan = json.currentTier.name;
        }
      }
      const body = JSON.stringify(project ? { project } : {});
      // Which families the account can use at all gates the summary windows.
      const modelsUrl =
        process.env.PROVIDER_ANTIGRAVITY_AVAILABLE_MODELS_URL || `${base}/v1internal:fetchAvailableModels`;
      let models: Record<string, any> | null = null;
      const modelsRes = await fetch(modelsUrl, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const modelsJson = await readJson(modelsRes);
      if (modelsRes.ok && modelsJson?.models && typeof modelsJson.models === "object") {
        models = modelsJson.models as Record<string, any>;
      }
      const summaryUrl = quotaUrl("antigravity", `${base}/v1internal:retrieveUserQuotaSummary`);
      const summaryRes = await fetch(summaryUrl, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const summary = await readJson(summaryRes);
      let windows = summaryRes.ok ? antigravitySummaryWindows(summary) : [];
      if (windows.length && models) windows = availableFamilyWindows(windows, models);
      if (!windows.length && models) windows = antigravityModelWindows(models);
      // fetchAvailableModels is the account's actual grant list; surface it so
      // a pick the plan does not include reads as "not granted" upstream rather
      // than a mystery "Requested entity was not found."
      const granted = models
        ? Object.keys(models).filter((id) => !models![id]?.isInternal).sort()
        : [];
      // Chat resolves catalog ids against this same list, so a quota refresh
      // keeps the grants cache in step with the account's current entities.
      if (models) rememberAntigravityGrants(conn.id, granted);
      const grantedNote = granted.length
        ? `Granted models: ${granted.slice(0, 30).join(", ")}${granted.length > 30 ? ` (+${granted.length - 30} more)` : ""}`
        : null;
      const noQuotaNote = project
        ? "Antigravity returned no quota numbers for this account yet."
        : "No Cloud Code project is linked to this account, so there is no quota to read.";
      return {
        windows,
        plan,
        note: windows.length ? grantedNote : grantedNote ?? noQuotaNote,
      };
    },
  },
};

function hasImportedFreePiLogin(data?: string | Record<string, any>): boolean {
  let parsed: Record<string, any> | undefined;
  if (typeof data === "string") {
    try {
      parsed = JSON.parse(data);
    } catch {
      return false;
    }
  } else {
    parsed = data;
  }
  return parsed?.importedFrom === "free-pi";
}

export function isFreePiInferenceKey(provider: string, data?: string | Record<string, any>): boolean {
  return provider === "free-pi" && !hasImportedFreePiLogin(data);
}

export function quotaSupported(provider: string, authType?: string, data?: string | Record<string, any>): boolean {
  if (isFreePiInferenceKey(provider, data)) return false;
  const fetcher = QUOTA_FETCHERS[provider];
  if (!fetcher) return false;
  return !authType || fetcher.authTypes.includes(authType as "oauth" | "apikey");
}

export function providerQuotaNote(provider: string, data?: string | Record<string, any>): string | null {
  if (provider === "groq") {
    return "Shows the most recent Groq rate-limit headers seen on requests; check Groq Console for current limits before sending traffic.";
  }
  if (provider === "free-pi") {
    return isFreePiInferenceKey(provider, data)
      ? "Free-Pi does not provide quota details for inference API keys. Use free-pi-cli /usage, or import the CLI login to see account quota."
      : "Shows account allowance and wallet balance from the imported Free-Pi CLI login.";
  }
  if (provider === "qoder") {
    return "Add a Qoder personal access token as the key to read your remaining Credits.";
  }
  if (provider === "openrouter") {
    return "Unlimited keys do not have a numeric remaining balance; set a key limit in OpenRouter Settings for an exact remaining amount.";
  }
  return null;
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
    note: typeof data.note === "string" ? data.note : null,
    fetchedAt: row.fetched_at,
    error: row.error,
  };
}

async function readToken(conn: ConnRow, data: Record<string, any>): Promise<string> {
  if (conn.auth_type === "oauth") return ensureFreshToken(conn);
  return data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
}

export async function storeGroqRateLimits(conn: ConnRow, headers: Headers): Promise<void> {
  if (conn.provider !== "groq") return;
  const specs = [
    { id: "requests", label: "Daily requests", prefix: "requests", unit: "requests" },
    { id: "tokens", label: "Tokens per minute", prefix: "tokens", unit: "tokens" },
  ];
  const windows: QuotaWindow[] = [];
  for (const spec of specs) {
    const limit = Number(headers.get(`x-ratelimit-limit-${spec.prefix}`));
    const remaining = Number(headers.get(`x-ratelimit-remaining-${spec.prefix}`));
    if (!Number.isFinite(limit) || !Number.isFinite(remaining) || limit < 0 || remaining < 0) continue;
    const reset = headers.get(`x-ratelimit-reset-${spec.prefix}`);
    windows.push({
      id: spec.id,
      label: spec.label,
      usedPercent: limit > 0 ? pct(((limit - remaining) / limit) * 100) : 0,
      resetsAt: reset ? Date.now() + durationMs(reset) : null,
      used: Math.max(0, limit - remaining),
      limit,
      remaining: Math.min(limit, remaining),
      unit: spec.unit,
    });
  }
  if (!windows.length) return;
  const now = Date.now();
  const data = { windows, plan: null, note: "Most recent Groq rate-limit headers from a request; these are request-scoped limits, not account billing balance." };
  db.run(
    `INSERT INTO quota_state (connection_id, provider, data, fetched_at, error) VALUES (?, ?, ?, ?, NULL)
     ON CONFLICT(connection_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at, error = NULL`,
    [conn.id, conn.provider, JSON.stringify(data), now]
  );
}

function durationMs(value: string): number {
  const match = value.match(/([\d.]+)(ms|s|m|h|d)/g);
  if (!match) {
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  }
  return match.reduce((total, part) => {
    const parsed = part.match(/^([\d.]+)(ms|s|m|h|d)$/);
    if (!parsed) return total;
    const amount = Number(parsed[1]);
    const factor: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
    return total + amount * factor[parsed[2]];
  }, 0);
}

export async function syncConnectionQuota(conn: ConnRow): Promise<QuotaSnapshot> {
  const now = Date.now();
  const data = parseData(conn);
  if (isFreePiInferenceKey(conn.provider, data)) {
    return { windows: [], plan: null, note: providerQuotaNote(conn.provider, data), fetchedAt: now, error: null };
  }
  const fetcher = QUOTA_FETCHERS[conn.provider];
  let snapshot: QuotaSnapshot;
  if (!fetcher || !fetcher.authTypes.includes(conn.auth_type as "oauth" | "apikey")) {
    snapshot = {
      windows: [],
      plan: null,
      note: providerQuotaNote(conn.provider),
      fetchedAt: now,
      error: "No provider usage API for this connection.",
    };
    return snapshot;
  }
  try {
    const data = parseData(conn);
    const token = await readToken(conn, data);
    if (!token) throw new Error("Connection has no credentials.");
    const out = await fetcher.run({ conn, data, token });
    snapshot = {
      windows: out.windows,
      plan: out.plan ?? null,
      note: out.note ?? (out.windows.length ? null : providerQuotaNote(conn.provider)),
      fetchedAt: now,
      error: null,
    };
  } catch (e) {
    // A failed read must not make a used-up account look healthy again: keep the
    // last good windows and only record the error.
    const error = e instanceof Error ? e.message.slice(0, 300) : "Quota read failed.";
    const previous = storedQuota(conn.id);
    snapshot = {
      windows: previous?.windows ?? [],
      plan: previous?.plan ?? null,
      note: previous?.note ?? providerQuotaNote(conn.provider),
      fetchedAt: now,
      error,
    };
    if (previous) {
      db.run("UPDATE quota_state SET error = ? WHERE connection_id = ?", [error, conn.id]);
      return snapshot;
    }
  }
  db.run(
    `INSERT INTO quota_state (connection_id, provider, data, fetched_at, error) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(connection_id) DO UPDATE SET
       provider = excluded.provider, data = excluded.data, fetched_at = excluded.fetched_at, error = excluded.error`,
    [conn.id, conn.provider, JSON.stringify({ windows: snapshot.windows, plan: snapshot.plan, note: snapshot.note ?? null }), now, snapshot.error]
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
    if (isFreePiInferenceKey(conn.provider, conn.data)) {
      skipped++;
      continue;
    }
    // Rows left over from providers this build no longer ships would keep
    // polling their upstreams with stale tokens; treat them as unsupported.
    if (conn.provider !== "openai-compatible" && !conn.provider.startsWith("node:") && !getProvider(conn.provider)) {
      skipped++;
      continue;
    }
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
