// MiniMax Code account API: the usage card (credits ledger, membership, M
// Plan windows) and the daily check-in. Calls are signed the way the desktop
// client signs its minimax-cloud calls: mcode query params, `yy` md5 over
// path+query, body and time, and `x-signature` md5 over time, secret and (on
// POST) the body. Endpoint behaviour follows MiniMax Code's own client; the
// signing scheme is the one the original 9router service uses and the public
// @magpie-community/opencode-minimax-auth plugin (MIT) documents.

import { createHash } from "node:crypto";
import { db } from "./db";
import { ensureFreshToken, forceRefreshToken } from "./oauth";
import { getProvider } from "./providers/registry";
import type { ConnRow } from "./router";

const SIGN_SECRET = "I*7Cf%WZ#S&%1RlZJ&C2";
const md5 = (s: string) => createHash("md5").update(s).digest("hex");
const TIMEOUT = 8000;

export type MiniMaxWindow = { id: string; label: string; usedPercent: number; resetsAt: number | null };

type Site = { agent: string; agentFallback?: string; platform: string; lang: string };

const SITES: Record<string, Site> = {
  "minimax-code": {
    agent: "https://agent.minimaxi.com",
    agentFallback: "https://agent.minimax.cn",
    platform: "https://www.minimaxi.com",
    lang: "zh",
  },
  "minimax-code-global": {
    agent: "https://agent.minimax.io",
    platform: "https://platform.minimax.io",
    lang: "en",
  },
};

export function minimaxProvider(provider: string): boolean {
  return provider in SITES;
}

function siteFor(provider: string): Site | null {
  const base = SITES[provider];
  if (!base) return null;
  // Test/self-host overrides: the account API origin and the console origin.
  const agent = process.env[`PROVIDER_${provider.toUpperCase()}_QUOTA_URL`] || base.agent;
  const platform = process.env[`PROVIDER_${provider.toUpperCase()}_PLAN_URL`] || base.platform;
  return { ...base, agent, platform, agentFallback: agent === base.agent ? base.agentFallback : undefined };
}

const obj = (v: unknown): any => (v && typeof v === "object" && !Array.isArray(v) ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const pos = (o: any, k: string): number | undefined => (num(o?.[k]) !== undefined && num(o?.[k])! > 0 ? num(o?.[k]) : undefined);
const str = (o: any, k: string): string | undefined =>
  typeof o?.[k] === "string" && o[k].trim() ? o[k].trim() : undefined;

type SignOpts = {
  access: string;
  userID?: string;
  body?: unknown;
  query?: Record<string, string>;
  now?: number;
  tzOffsetSec?: number;
};

/** One signed account-API request, as MiniMax Code builds it. */
export function signedAccountRequest(site: Site, path: string, opts: SignOpts) {
  const now = opts.now ?? Date.now();
  const tz = opts.tzOffsetSec ?? new Date().getTimezoneOffset() * -60;
  const url = new URL(path, site.agent);
  url.search = new URLSearchParams({
    device_platform: "mcode",
    biz_id: "3",
    app_id: "3001",
    version_code: "22201",
    ...(opts.query ?? {}),
    unix: String(now),
    timezone_offset: String(tz),
    sys_language: site.lang,
    lang: site.lang,
    device_id: "0",
    os_name: process.platform,
    browser_name: "mcode",
    user_id: String(opts.userID ?? "").trim() || "0",
    client: "mcode",
  }).toString();
  const at = url.pathname + url.search;
  const ts = Math.floor(now / 1000);
  const json = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": "MiniMaxCode",
    authorization: `Bearer ${opts.access}`,
    yy: md5(`${encodeURIComponent(at)}_${json ?? "{}"}${md5(String(now))}ooui`),
    "x-timestamp": String(ts),
    "x-signature": json === undefined ? md5(`${ts}${SIGN_SECRET}`) : md5(`${ts}${SIGN_SECRET}${json}`),
  };
  return {
    url: url.toString(),
    init: { method: json === undefined ? "GET" : "POST", headers, ...(json === undefined ? {} : { body: json }) },
  };
}

export class AccountRefused extends Error {
  status?: number;
}

function checked(env: any, what: string) {
  const si = obj(env?.statusInfo);
  if (typeof si?.code === "number" && si.code !== 0) {
    if (si.code === 1000048) throw new AccountRefused(`${what}: the sign-in was refused`);
    throw new Error(`${what}: ${str(si, "message") ?? str(si, "msg") ?? `status ${si.code}`}`);
  }
  const br = obj(env?.base_resp);
  if (typeof br?.status_code === "number" && br.status_code !== 0) {
    throw new Error(`${what}: ${str(br, "status_msg") ?? `status ${br.status_code}`}`);
  }
  return env;
}

async function accountCall(site: Site, path: string, opts: SignOpts, what: string): Promise<any> {
  const send = (origin: string) => {
    const { url, init } = signedAccountRequest({ ...site, agent: origin }, path, opts);
    return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
  };
  let res: Response;
  try {
    res = await send(site.agent);
  } catch (e: any) {
    // The China site answers the same account API on agent.minimax.cn when
    // agent.minimaxi.com cannot be reached at all (TLS/connection). Only a
    // request with no HTTP answer is resent; a timeout is the answer.
    const alt = site.agentFallback;
    const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
    if (!alt || timedOut) throw e;
    try {
      res = await send(alt);
    } catch (e2: any) {
      const why = (x: any) => x?.cause?.message ?? x?.message ?? String(x);
      throw new Error(
        `${what}: ${new URL(site.agent).host} unreachable (${why(e)}), ${new URL(alt).host} unreachable (${why(e2)})`
      );
    }
  }
  if (res.status === 401 || res.status === 403) {
    const refused = new AccountRefused(`${what}: the sign-in was refused (HTTP ${res.status})`);
    refused.status = res.status;
    throw refused;
  }
  if (!res.ok) throw Object.assign(new Error(`${what}: HTTP ${res.status}`), { status: res.status });
  let env: any;
  try {
    env = JSON.parse(await res.text());
  } catch {
    env = null;
  }
  if (!obj(env)) throw new Error(`${what}: not JSON`);
  return checked(env, what);
}

export type MiniMaxIdentity = { realUserID: string; email?: string; name?: string };

export async function getMiniMaxIdentity(site: Site, access: string): Promise<MiniMaxIdentity> {
  const env = await accountCall(site, "/v1/api/user/info", { access }, "account");
  const d = obj(env.data);
  const u = obj(d?.userInfo) ?? obj(d?.user_info) ?? obj(env.userInfo) ?? obj(env.user_info);
  const id = str(u, "realUserID") ?? str(u, "real_user_id");
  if (!id) throw new Error("account: no user id in the reply");
  const first = (...ks: string[]) => ks.map((k) => str(u, k)).find(Boolean);
  return { realUserID: id, email: first("userEmail", "email", "userMail", "user_email"), name: first("name", "userName", "user_name") };
}

type Membership = {
  hasTokenPlan?: boolean;
  unknown?: boolean;
  opGroupId?: string;
  tier?: string;
  expiresAt?: number;
  balance?: string;
};

function membershipOf(e: any): Membership {
  const d = obj(e?.data);
  const pick = (k: string) => e?.[k] ?? d?.[k];
  const s = (k: string) => (typeof pick(k) === "string" && pick(k).trim() ? pick(k).trim() : undefined);
  const has = typeof pick("has_token_plan") === "boolean" ? pick("has_token_plan") : undefined;
  const ends = num(pick("token_plan_expires_at"));
  const sum = obj(e?.op_credit_summary) ?? obj(d?.op_credit_summary);
  const bal = str(sum, "total_remaining_amount") ?? (() => {
    const v = pick("opcredit_balance");
    return typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;
  })();
  return {
    ...(has !== undefined ? { hasTokenPlan: has } : {}),
    ...(s("op_group_id") ? { opGroupId: s("op_group_id") } : {}),
    ...(s("token_plan_tier") ? { tier: s("token_plan_tier") } : {}),
    ...(ends !== undefined && ends > 0 ? { expiresAt: ends } : {}),
    ...(bal !== undefined ? { balance: bal } : {}),
  };
}

async function getMiniMaxMembership(site: Site, access: string, userID: string): Promise<Membership> {
  let ws: { id: number | string; m: Membership } | undefined;
  try {
    const env = await accountCall(site, "/matrix/api/v1/user/get_user_extra_info", { access, userID, body: {} }, "workspace");
    const list = Array.isArray(env.workspaces) ? env.workspaces : Array.isArray(env.data?.workspaces) ? env.data.workspaces : [];
    for (const w of list) {
      if (num(w?.workspace_type) !== 0) continue;
      const id = typeof w.workspace_id === "number" && w.workspace_id >= 0 ? w.workspace_id : str(w, "workspace_id");
      if (id !== undefined) {
        ws = { id, m: membershipOf(w) };
        break;
      }
    }
  } catch (e: any) {
    if (e instanceof AccountRefused) throw e;
    try {
      return membershipOf(await accountCall(site, "/matrix/api/v1/commerce/get_membership_info", { access, userID, body: {} }, "membership"));
    } catch (e2: any) {
      if (e2 instanceof AccountRefused) throw e2;
      // The international site answers both membership calls with 404: the
      // plan is unknown, not Free, and the card goes on with the ledger.
      if (e?.status === 404 && e2?.status === 404) return { unknown: true };
      throw e2;
    }
  }
  if (!ws) return {};
  try {
    const m = membershipOf(await accountCall(site, "/matrix/api/v1/commerce/get_membership_info", { access, userID, body: { workspace_id: ws.id } }, "membership"));
    const has = ws.m.hasTokenPlan === true || m.hasTokenPlan === true ? true : ws.m.hasTokenPlan === false || m.hasTokenPlan === false ? false : undefined;
    return {
      ...ws.m,
      ...m,
      ...(has !== undefined ? { hasTokenPlan: has } : {}),
      ...(ws.m.opGroupId || m.opGroupId ? { opGroupId: ws.m.opGroupId ?? m.opGroupId } : {}),
    };
  } catch (e) {
    if (e instanceof AccountRefused) throw e;
    return ws.m;
  }
}

// ---- M Plan windows ---------------------------------------------------------

// One window of a plan reply: name, share used, and the times it spans.
// The console reply says what was granted ("24%" used of "150%"); the older
// coding_plan reply has only the whole remaining share.
type PlanWindow = { name: string; used: number; resetsAt: string | null; unlimited?: boolean };

export function parsePlanWindows(body: any): PlanWindow[] {
  const br = obj(body?.base_resp);
  if (br && typeof br.status_code === "number" && br.status_code !== 0) {
    throw new Error(str(br, "status_msg") ?? `MiniMax said ${br.status_code}`);
  }
  if (!br && !Array.isArray(body?.model_remains)) throw new Error("no plan in the reply");
  const ms = (n: number) => (n < 1e12 ? n * 1000 : n);
  const zero = (v: unknown) => num(v) === 0;
  const pct = (v: unknown) => {
    const n = Number.parseFloat(String(v ?? ""));
    return Number.isFinite(n) ? n : undefined;
  };
  const out: PlanWindow[] = [];
  for (const k of Array.isArray(body.model_remains) ? body.model_remains : []) {
    const name = String(k?.model_name ?? "").trim();
    if (!name || (num(k.current_interval_status) === 3 && num(k.current_weekly_status) === 3 && zero(k.current_interval_total_count) && zero(k.current_weekly_total_count))) continue;
    const general = name.toLowerCase() === "general";
    for (const x of [
      {
        left: num(k.current_interval_remaining_percent),
        status: num(k.current_interval_status) ?? 0,
        start: num(k.start_time) ?? 0,
        end: num(k.end_time) ?? 0,
        week: false,
        told: pct(k.current_interval_used_percent),
        total: pct(k.current_interval_total_percent),
        items: num(k.current_interval_used_count),
        of: num(k.current_interval_total_count),
      },
      {
        left: num(k.current_weekly_remaining_percent),
        status: num(k.current_weekly_status) ?? 0,
        start: num(k.weekly_start_time) ?? 0,
        end: num(k.weekly_end_time) ?? 0,
        week: true,
        told: pct(k.current_weekly_used_percent),
        total: pct(k.current_weekly_total_percent) ?? ((num(k.weekly_boost_permille) ?? 0) > 1000 ? num(k.weekly_boost_permille)! / 10 : undefined),
        items: num(k.current_weekly_used_count),
        of: num(k.current_weekly_total_count),
      },
    ]) {
      if (x.status !== 3 && x.status !== 2 && x.left === undefined && x.told === undefined) continue;
      let span = 0;
      if (x.start > 0 && x.end > x.start) span = ms(x.end) - ms(x.start);
      else if (x.week) span = 7 * 86_400_000;
      const own = x.week
        ? "7 days"
        : span > 86_400_000 && span % 86_400_000 === 0
          ? `${span / 86_400_000} days`
          : span >= 3_600_000 && span % 3_600_000 === 0
            ? `${span / 3_600_000} hours`
            : span > 0
              ? `${Math.floor(span / 60_000)} minutes`
              : "Allowance";
      const label = general ? own : `${name[0].toUpperCase()}${name.slice(1)} · ${own}`;
      if (x.status === 3) {
        if (general) out.push({ name: label, used: 0, resetsAt: null, unlimited: true });
        continue;
      }
      const total = x.total && x.total > 0 ? x.total : 100;
      const used =
        x.status === 2
          ? 100
          : x.told !== undefined
            ? Math.max(0, Math.min(100, (x.told / total) * 100))
            : Math.max(0, Math.min(100, 100 - (x.left ?? 0)));
      out.push({
        name: label,
        used: Math.round(used * 10) / 10,
        resetsAt: x.end > 0 ? new Date(ms(x.end)).toISOString() : null,
      });
    }
  }
  return out;
}

async function readPlanWindows(site: Site, access: string, group: string): Promise<MiniMaxWindow[]> {
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${access}`,
    "x-group-id": group,
  };
  const toWindows = (items: PlanWindow[]): MiniMaxWindow[] =>
    items.map((w, i) => ({
      id: `plan-${i}`,
      label: w.unlimited ? `${w.name} · Unlimited` : w.name,
      usedPercent: w.used,
      resetsAt: w.resetsAt ? Date.parse(w.resetsAt) : null,
    }));
  try {
    const res = await fetch(`${site.platform}/backend/account/token_plan/remains_percent`, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const body = await res.json().catch(() => null);
      if (Array.isArray(body?.model_remains) && body.model_remains.length && !body.base_resp?.status_code) {
        return toWindows(parsePlanWindows(body));
      }
    }
  } catch {
    /* fall through to the older endpoint */
  }
  const res = await fetch(`${site.platform}/v1/api/openplatform/coding_plan/remains`, {
    headers,
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`M Plan: HTTP ${res.status}`);
  return toWindows(parsePlanWindows(await res.json().catch(() => null)));
}

// ---- credits ledger ---------------------------------------------------------

// The client lists credits batch by batch (purchased type 1, check-in type
// 2). Each batch gives granted and remaining amounts as decimal strings,
// and when it expires. The window is every live batch together, with the
// soonest expiry as the reset.
const CHECKIN_QUERY = { device_platform: "web", is_desktop: "1", desktop_version: "0.6.12" };
const LEDGER_PAGE = 20;
const LEDGER_PAGES = 10;

function amountOf(v: unknown, clampNegative = false): number | null {
  if (v === null || v === undefined || v === "") return null;
  const t = String(v).replace(/,/g, "").trim();
  if (clampNegative && t.startsWith("-")) return /^\d+(\.\d+)?$/.test(t.slice(1)) ? 0 : null;
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

function creditsWindow(batches: any[], now: number): MiniMaxWindow | null {
  let total = 0;
  let left = 0;
  let soonest: number | null = null;
  for (const b of batches) {
    if (b?.credit_type !== 1 && b?.credit_type !== 2) continue;
    const granted = amountOf(b?.granted_amount);
    const rest = amountOf(b?.remaining_amount, true);
    const exp = Number(b?.expire_at_ms);
    if (granted === null || rest === null || !Number.isFinite(exp)) return null;
    if (exp <= now) continue;
    total += granted;
    left += Math.min(rest, granted);
    if (rest > 0 && (soonest === null || exp < soonest)) soonest = exp;
  }
  if (!(total > 0)) return null;
  const used = Math.max(0, total - left);
  return {
    id: "credits",
    label: "Credits",
    usedPercent: Math.round((100 * used) / total * 10) / 10,
    resetsAt: soonest,
  };
}

async function readCreditDetails(site: Site, access: string, userID: string): Promise<MiniMaxWindow | null> {
  const batches: any[] = [];
  for (let page = 1; page <= LEDGER_PAGES; page++) {
    const env = await accountCall(
      site,
      "/minimax-cloud/api/v1/credit/details",
      {
        access,
        userID,
        query: {
          ...CHECKIN_QUERY,
          page_number: String(page),
          page_size: String(LEDGER_PAGE),
          include_expired: "true",
        },
      },
      "credits"
    );
    const d = Array.isArray(env.details) ? env : obj(env.data);
    if (!Array.isArray(d?.details) || typeof d.total_count !== "number") return null;
    batches.push(...d.details);
    if (batches.length >= d.total_count) break;
    if (!d.details.length || page === LEDGER_PAGES) return null;
  }
  return creditsWindow(batches, Date.now());
}

// ---- the usage card ---------------------------------------------------------

export type MiniMaxUsage = { windows: MiniMaxWindow[]; plan: string | null; userID: string };

function formatCredits(b: string): string {
  const n = Number(b);
  if (!Number.isFinite(n)) return b;
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function planText(m: Membership): string | null {
  const parts: string[] = [];
  if (m.hasTokenPlan) {
    const line = /^(plus|max|ultra)$/i.test(m.tier ?? "") ? "Token Plan " : "M Plan ";
    const tier = m.tier ? `${m.tier[0].toUpperCase()}${m.tier.slice(1)}` : "";
    parts.push(tier ? `${line}${tier}` : line.trim());
  } else if (!m.unknown) {
    parts.push("Free");
  }
  if (m.balance !== undefined) parts.push(`${formatCredits(m.balance)} credits`);
  if (m.expiresAt !== undefined) {
    const end = new Date(m.expiresAt < 1e12 ? m.expiresAt * 1000 : m.expiresAt);
    parts.push(`until ${end.toISOString().slice(0, 10)}`);
  }
  return parts.length ? parts.join(" · ") : null;
}

export async function readMiniMaxUsage(provider: string, access: string, userIDHint?: string): Promise<MiniMaxUsage> {
  const site = siteFor(provider);
  if (!site) throw new Error("Not a MiniMax Code provider.");
  let userID = userIDHint?.trim() || "";
  if (!userID) userID = (await getMiniMaxIdentity(site, access)).realUserID;

  let membership: Membership = {};
  let membershipError: unknown = null;
  try {
    membership = await getMiniMaxMembership(site, access, userID);
  } catch (e) {
    if (e instanceof AccountRefused) throw e;
    membershipError = e;
  }

  const windows: MiniMaxWindow[] = [];
  let planError: unknown = null;
  if (membership.hasTokenPlan && membership.opGroupId) {
    try {
      windows.push(...(await readPlanWindows(site, access, membership.opGroupId)));
    } catch (e) {
      if (e instanceof AccountRefused) throw e;
      planError = e;
    }
  }

  let credits: MiniMaxWindow | null = null;
  let creditsError: unknown = null;
  try {
    credits = await readCreditDetails(site, access, userID);
  } catch (e) {
    if (e instanceof AccountRefused) throw e;
    creditsError = e;
  }
  if (credits) windows.push(credits);

  if (membershipError && !credits) {
    throw membershipError instanceof Error ? membershipError : new Error(String(membershipError));
  }
  const plan = planText(membership);
  const notes = [planError, creditsError].filter(Boolean).map((e: any) => e?.message ?? String(e));
  return {
    windows,
    plan: notes.length ? [plan, ...notes].filter(Boolean).join(" · ") : plan,
    userID,
  };
}

// ---- the daily check-in -----------------------------------------------------

export type CheckinOutcome = "claimed" | "done" | "inactive" | "ineligible" | "failed";
export type CheckinResult = { outcome: CheckinOutcome; credit?: number; streak?: number; error?: string };

function checkinCall(site: Site, access: string, userID: string, path: string, body?: unknown): Promise<any> {
  return accountCall(site, path, { access, userID, query: { ...CHECKIN_QUERY }, ...(body !== undefined ? { body } : {}) }, "check-in");
}

/**
 * Read the check-in panel and claim today when it can be. The panel has the
 * week's seven days: status 1 not started, 2 claimable, 3 claimed, 4 not
 * available; `is_today` marks the current one. The claim answers 1 claimed
 * now or 2 already today.
 */
export async function runMiniMaxCheckin(provider: string, access: string, userIDHint?: string): Promise<CheckinResult> {
  const site = siteFor(provider);
  if (!site) throw new Error("Not a MiniMax Code provider.");
  let userID = userIDHint?.trim() || "";
  if (!userID) userID = (await getMiniMaxIdentity(site, access)).realUserID;

  const panel = await checkinCall(site, access, userID, "/minimax-cloud/api/v1/signin/status");
  const days = Array.isArray(panel?.data?.days) ? panel.data.days : null;
  if (!days?.length) throw new Error("check-in: no panel in the reply");
  const sorted = [...days].sort((a: any, b: any) => (a?.day_no ?? 0) - (b?.day_no ?? 0));
  if (sorted.length !== 7 || sorted.some((d: any, i: number) => d?.day_no !== i + 1)) throw new Error("check-in: malformed panel");
  const todays = sorted.filter((d: any) => d?.is_today);
  const claimable = sorted.filter((d: any) => d?.status === 2);
  if (todays.length > 1 || claimable.length > 1) throw new Error("check-in: malformed panel");
  const today = todays[0];
  if (!today) return { outcome: "inactive" };
  const streakFrom = (i: number) => {
    let n = 0;
    for (let j = i; j >= 0 && sorted[j]?.status === 3; j--) n++;
    return n;
  };
  if (today.status === 3) {
    const credit = pos(today, "points");
    return { outcome: "done", ...(credit ? { credit } : {}), streak: streakFrom(sorted.indexOf(today)) };
  }
  if (today.status === 2) {
    const claim = await checkinCall(site, access, userID, "/minimax-cloud/api/v1/signin/claim", {});
    const r = pos(claim?.data, "claim_result");
    const credit = pos(claim?.data, "points");
    const got = { ...(credit ? { credit } : {}), streak: streakFrom(sorted.indexOf(today) - 1) + 1 };
    if (r === 1) return { outcome: "claimed", ...got };
    if (r === 2) return { outcome: "done", ...got };
    throw new Error(`check-in: unknown claim_result ${JSON.stringify(claim?.data?.claim_result)}`);
  }
  if (today.status === 4) return { outcome: "ineligible" };
  return { outcome: "inactive" };
}

// ---- connection-level: state, retry, sweep ----------------------------------

export type StoredCheckin = {
  outcome: CheckinOutcome;
  credit: number | null;
  streak: number | null;
  at: number;
  nextAt: number;
  error: string | null;
};

const NEXT_MS: Record<CheckinOutcome, number> = {
  claimed: 6 * 3_600_000,
  done: 6 * 3_600_000,
  ineligible: 6 * 3_600_000,
  inactive: 3_600_000,
  failed: 30 * 60_000,
};

export function miniMaxUserID(conn: ConnRow): string {
  try {
    const d = JSON.parse(conn.data);
    return typeof d?.realUserID === "string" ? d.realUserID : "";
  } catch {
    return "";
  }
}

export function saveMiniMaxUserID(conn: ConnRow, userID: string) {
  if (!userID || miniMaxUserID(conn)) return;
  try {
    const d = JSON.parse(conn.data);
    db.run("UPDATE provider_connections SET data = ?, updated_at = ? WHERE id = ?", [
      JSON.stringify({ ...d, realUserID: userID }),
      Date.now(),
      conn.id,
    ]);
    conn.data = JSON.stringify({ ...d, realUserID: userID });
  } catch {
    /* a malformed row is left alone */
  }
}

export function storedCheckin(connectionId: string): StoredCheckin | null {
  const row = db
    .query("SELECT outcome, credit, streak, at, next_at, error FROM minimax_checkin_state WHERE connection_id = ?")
    .get(connectionId) as any;
  if (!row) return null;
  return {
    outcome: row.outcome,
    credit: row.credit,
    streak: row.streak,
    at: row.at,
    nextAt: row.next_at,
    error: row.error,
  };
}

export async function checkinConnection(conn: ConnRow): Promise<StoredCheckin> {
  let result: CheckinResult;
  try {
    if (!minimaxProvider(conn.provider)) throw new Error("Not a MiniMax Code connection.");
    let access = await ensureFreshToken(conn);
    const hint = miniMaxUserID(conn);
    try {
      result = await runMiniMaxCheckin(conn.provider, access, hint);
    } catch (e) {
      if (!(e instanceof AccountRefused)) throw e;
      // MiniMax Code renews a check-in turned away with 401 and asks once more.
      access = await forceRefreshToken(conn);
      result = await runMiniMaxCheckin(conn.provider, access, hint);
    }
  } catch (e) {
    result = {
      outcome: "failed",
      error: e instanceof Error ? e.message.slice(0, 300) : String(e),
    };
  }
  const at = Date.now();
  const state: StoredCheckin = {
    outcome: result.outcome,
    credit: result.credit ?? null,
    streak: result.streak ?? null,
    at,
    nextAt: at + NEXT_MS[result.outcome],
    error: result.error ?? null,
  };
  db.run(
    `INSERT INTO minimax_checkin_state (connection_id, provider, outcome, credit, streak, at, next_at, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(connection_id) DO UPDATE SET
       provider = excluded.provider, outcome = excluded.outcome, credit = excluded.credit,
       streak = excluded.streak, at = excluded.at, next_at = excluded.next_at, error = excluded.error`,
    [conn.id, conn.provider, state.outcome, state.credit, state.streak, state.at, state.nextAt, state.error]
  );
  return state;
}

export async function checkinSweep(): Promise<{ checked: number; claimed: number }> {
  const rows = db
    .query(
      `SELECT c.* FROM provider_connections c
         LEFT JOIN minimax_checkin_state s ON s.connection_id = c.id
        WHERE c.is_active = 1 AND c.auth_type = 'oauth'
          AND c.provider IN ('minimax-code', 'minimax-code-global')
          AND (s.next_at IS NULL OR s.next_at <= ?)`
    )
    .all(Date.now()) as ConnRow[];
  let claimed = 0;
  for (const conn of rows) {
    if (!getProvider(conn.provider)) continue;
    try {
      const state = await checkinConnection(conn);
      if (state.outcome === "claimed") claimed++;
    } catch (e) {
      console.error(`[9deep-seek] check-in failed for ${conn.id}:`, e);
    }
  }
  return { checked: rows.length, claimed };
}
