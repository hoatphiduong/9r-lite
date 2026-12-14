// OAuth engine: authorization-code + PKCE, GitHub device flow, single-flight
// refresh. Tokens live encrypted in provider_connections.data.

import { db } from "./db";
import { getProvider, type OAuthDef, type ProviderDef } from "./providers/registry";
import { decryptSecret, encryptSecret } from "./crypto";
import type { ConnRow } from "./router";

type Pending = { status: "pending" | "ok" | "error" | "expired"; message?: string; connectionId?: string };

// Code-flow state lives in SQLite (oauth_states, then oauth_outcomes once
// spent) so a restart between "Open sign-in page" and the callback does not
// turn a valid sign-in into an "expired link".
const STATE_TTL = 10 * 60_000;
const OUTCOME_TTL = 30 * 60_000;
const LISTENER_TTL = 15 * 60_000;

const refreshing = new Map<string, Promise<string>>();
const listeners = new Map<string, { port: number; stop: () => void; timer?: ReturnType<typeof setTimeout> }>();
const completing = new Map<string, Promise<string>>();

// PKCE verifier per pending device sign-in, keyed by the code the UI polls
// with (device_code, or user_code for providers that send none — MiniMax).
const devicePkce = new Map<string, { provider: string; verifier: string; byUser: boolean; updated: number }>();

const rand = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

function b64url(buf: ArrayBuffer) {
  return Buffer.from(buf).toString("base64url");
}

async function pkce() {
  const verifier = rand(48);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(digest) };
}

export type OAuthData = {
  kind: "oauth";
  accessEnc: string;
  refreshEnc?: string;
  expiresAt: number;
  account?: string;
  project?: string;
  copilotEnc?: string;
};

function readData(conn: ConnRow): Record<string, any> {
  try {
    return JSON.parse(conn.data);
  } catch {
    return {};
  }
}

function oauthOf(providerId: string): OAuthDef | null {
  return getProvider(providerId)?.oauth ?? null;
}

function tokenBody(def: OAuthDef, params: Record<string, string>) {
  const entries: Record<string, string> = { client_id: def.clientId, ...params };
  if (def.clientSecret) entries.client_secret = def.clientSecret;
  const encoding = def.tokenEncoding ?? "form";
  return encoding === "json"
    ? { headers: { "content-type": "application/json" }, body: JSON.stringify(entries) }
    : { headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(entries).toString() };
}

async function exchangeCode(def: OAuthDef, code: string, verifier: string, redirectUri: string) {
  const req = tokenBody(def, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const res = await fetch(def.tokenUrl, {
    method: "POST",
    headers: { accept: "application/json", ...req.headers },
    body: req.body,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || !json.access_token) {
    throw new Error(json.error_description || json.error || `Token exchange failed (${res.status})`);
  }
  return json;
}

function insertConnection(
  providerId: string,
  tokens: Record<string, any>,
  extra: { account?: string; project?: string; copilotToken?: string; copilotExpiresAt?: number; error?: string }
) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const def = getProvider(providerId);
  const expiresAt = extra.copilotExpiresAt ?? (tokens.expires_in ? now + Number(tokens.expires_in) * 1000 : now + 3600_000);
  const data: OAuthData = {
    kind: "oauth",
    accessEnc: encryptSecret(extra.copilotToken ?? tokens.access_token),
    refreshEnc: tokens.refresh_token ? encryptSecret(tokens.refresh_token) : undefined,
    expiresAt,
    account: extra.account ?? tokens.account_id ?? undefined,
    project: extra.project,
  };
  if (extra.copilotToken && tokens.access_token) data.copilotEnc = encryptSecret(tokens.access_token);
  db.run(
    `INSERT INTO provider_connections
       (id, provider, auth_type, name, priority, is_active, test_status, data, last_error, created_at, updated_at)
     VALUES (?, ?, 'oauth', ?, 100, 1, ?, ?, ?, ?, ?)`,
    [
      id,
      providerId,
      def?.label ?? providerId,
      extra.error ? "failed" : "ok",
      JSON.stringify(data),
      extra.error ?? null,
      now,
      now,
    ]
  );
  return id;
}

async function fetchCopilotToken(githubToken: string) {
  const res = await fetch("https://api.github.com/copilot_internal/v2/token", {
    headers: {
      authorization: `Bearer ${githubToken}`,
      "user-agent": "GitHubCopilotChat/0.38.0",
      accept: "application/json",
    },
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || !json.token) throw new Error("GitHub account has no Copilot access.");
  return { token: json.token as string, expiresAt: Number(json.expires_at) * 1000 || Date.now() + 1800_000 };
}

async function completeTokens(providerId: string, tokens: Record<string, any>): Promise<string> {
  const def = getProvider(providerId)!;
  if (def.oauth?.copilotTokenUrl) {
    const copilot = await fetchCopilotToken(tokens.access_token);
    return insertConnection(providerId, tokens, { copilotToken: copilot.token, copilotExpiresAt: copilot.expiresAt });
  }
  if (def.format === "codex") {
    return insertConnection(providerId, tokens, { account: codexAccount(tokens) });
  }
  if (def.format === "antigravity") {
    const provisioned = await provisionAntigravity(def, tokens.access_token);
    return insertConnection(providerId, tokens, provisioned);
  }
  return insertConnection(providerId, tokens, {});
}

function jwtClaims(token: string): Record<string, any> {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

/** ChatGPT account id carried in the id_token of the codex flow. */
function codexAccount(tokens: Record<string, any>): string | undefined {
  const claims = tokens.id_token ? jwtClaims(tokens.id_token) : {};
  const account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  return typeof account === "string" ? account : undefined;
}

// Antigravity provisioning, same shape as the official sign-in: read the
// Cloud Code project with loadCodeAssist, and when the account never ran the
// Antigravity IDE, run onboardUser (what the IDE does on first launch) until
// Google hands out a project id.
const AG_ONBOARD_ATTEMPTS = 5;
const AG_ONBOARD_POLL_MS = 2000;
const AG_ONBOARD_TIMEOUT_MS = 15_000;

/** ClientMetadata.Platform enum of the Antigravity binary. */
function antigravityPlatform(): number {
  const os = process.platform;
  const arch = process.arch;
  if (os === "darwin") return arch === "arm64" ? 2 : 1;
  if (os === "linux") return arch === "arm64" ? 4 : 3;
  if (os === "win32") return 5;
  return 0;
}

/** Numeric client metadata the Antigravity backend expects on project calls. */
export function antigravityClientMetadata(): Record<string, number> {
  return { ideType: 9, platform: antigravityPlatform(), pluginType: 2 };
}

function antigravityProjectId(value: any): string {
  return String(typeof value === "string" ? value : value?.id ?? "").trim();
}

async function antigravityEmail(url: string | undefined, accessToken: string): Promise<string | undefined> {
  if (!url) return undefined;
  try {
    const res = await fetch(`${url}?alt=json`, {
      headers: { authorization: `Bearer ${accessToken}`, "x-request-source": "local" },
      signal: AbortSignal.timeout(AG_ONBOARD_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    return typeof json.email === "string" && json.email ? json.email : undefined;
  } catch {
    return undefined;
  }
}

async function provisionAntigravity(def: ProviderDef, accessToken: string): Promise<{ account?: string; project?: string; error?: string }> {
  const oauth = def.oauth;
  if (!oauth) return { error: "Provider has no OAuth definition." };
  const headers = {
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": def.headers?.["user-agent"] ?? "antigravity/hub/2.33.0 darwin/arm64",
    "x-request-source": "local",
  };
  const metadata = antigravityClientMetadata();
  const account = await antigravityEmail(oauth.userInfoUrl, accessToken);

  let project = "";
  let tier = "legacy-tier";
  let lastError = "";
  if (oauth.loadCodeAssistUrl) {
    try {
      const res = await fetch(oauth.loadCodeAssistUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ metadata }),
        signal: AbortSignal.timeout(AG_ONBOARD_TIMEOUT_MS),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (res.ok) {
        project = antigravityProjectId(json.cloudaicompanionProject);
        const tiers = Array.isArray(json.allowedTiers) ? json.allowedTiers : [];
        const preferred = tiers.find((t: any) => t?.isDefault && t?.id);
        if (preferred) tier = String(preferred.id).trim();
      } else {
        lastError = json?.error?.message || `Could not load the Cloud Code project (${res.status}).`;
      }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }

  if (!project && oauth.onboardUserUrl) {
    for (let attempt = 0; attempt < AG_ONBOARD_ATTEMPTS; attempt++) {
      try {
        const res = await fetch(oauth.onboardUserUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({ tier_id: tier, metadata }),
          signal: AbortSignal.timeout(AG_ONBOARD_TIMEOUT_MS),
        });
        if (res.ok) {
          const json = (await res.json().catch(() => ({}))) as Record<string, any>;
          if (json.done === true) {
            project = antigravityProjectId(json.response?.cloudaicompanionProject);
            if (project) break;
          }
        } else if (res.status !== 429 && res.status < 500) {
          // A refusal (for example Google wanting a user-supplied GCP project)
          // will not change on a retry.
          lastError = `Google did not provision a Cloud Code project (${res.status}).`;
          break;
        }
      } catch {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, AG_ONBOARD_POLL_MS));
    }
  }

  if (!project) {
    return {
      account,
      error:
        (lastError ? `${lastError} ` : "") +
        "Sign in to the Antigravity IDE once with this Google account, then try again here.",
    };
  }
  return { account, project };
}

// Chat-time healing for connections stored without a Cloud Code project (the
// sign-in could not provision one, or the account had never run the IDE). The
// project is resolved on first use and persisted, so the account starts
// serving without a reconnect; failures are remembered for a while so one
// broken account does not pay the onboarding round-trips on every request.
const AG_PROVISION_RETRY_MS = 10 * 60_000;
const agProvisioning = new Map<string, Promise<string>>();
const agProvisionFailures = new Map<string, { at: number; message: string }>();

export async function ensureAntigravityProject(conn: ConnRow, def: ProviderDef, token: string): Promise<string> {
  const failure = agProvisionFailures.get(conn.id);
  if (failure && Date.now() - failure.at < AG_PROVISION_RETRY_MS) throw new Error(failure.message);
  const inFlight = agProvisioning.get(conn.id);
  if (inFlight) return inFlight;
  const task = (async () => {
    const provisioned = await provisionAntigravity(def, token);
    if (!provisioned.project) {
      const message = `This Antigravity account has no Cloud Code project yet. ${provisioned.error ?? ""}`.trim();
      agProvisionFailures.set(conn.id, { at: Date.now(), message });
      throw new Error(message);
    }
    agProvisionFailures.delete(conn.id);
    const current = db.query("SELECT data FROM provider_connections WHERE id = ?").get(conn.id) as { data: string } | null;
    let data: Record<string, any> = {};
    try {
      data = JSON.parse(current?.data ?? conn.data);
    } catch {
      data = {};
    }
    data.project = provisioned.project;
    if (provisioned.account && !data.account) data.account = provisioned.account;
    db.run("UPDATE provider_connections SET data = ?, last_error = NULL, test_status = 'ok', updated_at = ? WHERE id = ?", [
      JSON.stringify(data),
      Date.now(),
      conn.id,
    ]);
    return provisioned.project;
  })().finally(() => agProvisioning.delete(conn.id));
  agProvisioning.set(conn.id, task);
  return task;
}

export function oauthCapability(providerId: string): { ok: boolean; reason?: string } {
  const def = getProvider(providerId);
  if (!def?.oauth) return { ok: false, reason: "This provider has no OAuth flow." };
  return { ok: true };
}

export async function startCodeFlow(providerId: string, publicOrigin: string) {
  const def = getProvider(providerId);
  if (!def?.oauth) throw new Error("Unknown OAuth provider.");
  const oauth = def.oauth;
  const state = rand(24);

  let redirectUri: string;
  let loopbackPort: number | undefined;
  if (oauth.loopbackCallback) {
    const listener = startLoopbackListener(def, oauth.loopbackCallback.port, oauth.loopbackCallback.path);
    loopbackPort = listener.port;
    redirectUri = `http://localhost:${listener.port}${oauth.loopbackCallback.path}`;
  } else {
    redirectUri = `${publicOrigin.replace(/\/+$/, "")}/api/oauth/${providerId}/callback`;
  }

  const { verifier, challenge } = await pkce();
  db.run(
    "INSERT INTO oauth_states (state, provider, code_verifier, redirect_to, expires_at) VALUES (?, ?, ?, ?, ?)",
    [state, providerId, verifier, redirectUri, Date.now() + STATE_TTL]
  );

  const params = new URLSearchParams({
    response_type: "code",
    client_id: oauth.clientId,
    redirect_uri: redirectUri,
    scope: oauth.scopes.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(oauth.extraAuthParams ?? {}),
  });
  return { flow: "code" as const, state, url: `${oauth.authorizeUrl}?${params.toString()}`, redirectUri, loopbackPort };
}

/** Device-code expiry arrives as a duration or an absolute ms timestamp (MiniMax). */
function deviceExpirySeconds(json: Record<string, any>): number {
  if (json.expires_in) return Number(json.expires_in) || 900;
  const at = Number(json.expired_in);
  if (Number.isFinite(at) && at > 0) {
    return at > 1e12 ? Math.max(1, Math.ceil((at - Date.now()) / 1000)) : at;
  }
  return 900;
}

export async function startDeviceFlow(providerId: string) {
  const oauth = getProvider(providerId)?.oauth;
  if (!oauth?.deviceCodeUrl) throw new Error("This provider has no device flow.");
  const minimax = oauth.deviceVariant === "minimax";

  const body = new URLSearchParams({ client_id: oauth.clientId, scope: oauth.scopes.join(" ") });
  let verifier = "";
  if (minimax) {
    const pair = await pkce();
    verifier = pair.verifier;
    if (oauth.deviceAudience) body.set("audience", oauth.deviceAudience);
    body.set("code_challenge", pair.challenge);
    body.set("code_challenge_method", "S256");
  }
  const res = await fetch(oauth.deviceCodeUrl, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  const deviceCode = typeof json.device_code === "string" ? json.device_code : "";
  const userCode = typeof json.user_code === "string" ? json.user_code : "";
  if (!res.ok || (minimax ? !userCode : !deviceCode)) {
    throw new Error(json.error_description || json.error || `Device flow failed (${res.status})`);
  }
  // MiniMax hands out no device_code: the user code doubles as the poll key.
  const pollKey = deviceCode || userCode;
  if (minimax) devicePkce.set(pollKey, { provider: providerId, verifier, byUser: !deviceCode, updated: Date.now() });
  // Its interval arrives in milliseconds when polling by user code.
  let interval = Number(json.interval) || 5;
  if (minimax && !deviceCode && interval >= 60) interval = Math.round(interval / 1000);
  return {
    flow: "device" as const,
    deviceCode: pollKey,
    userCode,
    verificationUri: (json.verification_uri_complete ?? json.verification_uri ?? oauth.deviceCodeUrl) as string,
    interval,
    expiresIn: deviceExpirySeconds(json),
  };
}

export async function pollDeviceFlow(providerId: string, deviceCode: string) {
  const def = getProvider(providerId);
  if (!def?.oauth) throw new Error("Unknown OAuth provider.");
  const oauth = def.oauth;
  const minimax = oauth.deviceVariant === "minimax";

  const params: Record<string, string> = { grant_type: "urn:ietf:params:oauth:grant-type:device_code" };
  if (minimax) {
    const entry = devicePkce.get(deviceCode);
    if (!entry || entry.provider !== providerId) {
      return { status: "error" as const, message: "This sign-in code expired. Start the sign-in again." };
    }
    if (entry.byUser) params.user_code = deviceCode;
    else params.device_code = deviceCode;
    params.code_verifier = entry.verifier;
  } else {
    params.device_code = deviceCode;
  }

  const req = tokenBody(oauth, params);
  const res = await fetch(oauth.tokenUrl, {
    method: "POST",
    headers: { accept: "application/json", ...req.headers },
    body: req.body,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (json.access_token) {
    devicePkce.delete(deviceCode);
    const connectionId = await completeTokens(providerId, json);
    return { status: "ok" as const, connectionId };
  }
  const error = typeof json.error === "string" ? json.error : "";
  const state = typeof json.status === "string" ? json.status : "";
  if (error === "authorization_pending" || error === "slow_down") return { status: "pending" as const };
  if (minimax && (state === "pending" || state === "slow_down")) return { status: "pending" as const };
  if (state === "denied" || error === "access_denied") {
    devicePkce.delete(deviceCode);
    return { status: "error" as const, message: json.error_description || "The sign-in was denied." };
  }
  if (state === "expired" || error === "expired_token") {
    devicePkce.delete(deviceCode);
    return { status: "error" as const, message: "This sign-in code expired. Start the sign-in again." };
  }
  return { status: "error" as const, message: json.error_description || error || `Poll failed (${res.status})` };
}

type StateRow = { provider: string; code_verifier: string | null; redirect_to: string | null; expires_at: number };
type OutcomeRow = { provider: string; connection_id: string | null; error: string | null };

const MSG_EXPIRED = "This sign-in link expired (links last 10 minutes). Click Start again and finish the new sign-in.";
const MSG_UNKNOWN =
  "This callback URL does not belong to the current sign-in. It comes from an older attempt, another sign-in " +
  "window, or a different 9r server (for example a local test instance). Click Start again on this dashboard " +
  "and paste the URL from the new sign-in.";
const MSG_INTERRUPTED = "The server restarted while finishing this sign-in. Click Start again.";

function stateRow(state: string): StateRow | null {
  return db
    .query("SELECT provider, code_verifier, redirect_to, expires_at FROM oauth_states WHERE state = ?")
    .get(state) as StateRow | null;
}

function outcomeRow(state: string): OutcomeRow | null {
  return db.query("SELECT provider, connection_id, error FROM oauth_outcomes WHERE state = ?").get(state) as OutcomeRow | null;
}

/** Spend a live state: move it to oauth_outcomes in one step. False if it was already spent. */
function claimState(state: string, providerId: string): boolean {
  return db.transaction(() => {
    const res = db.run("DELETE FROM oauth_states WHERE state = ? AND provider = ?", [state, providerId]);
    if (res.changes !== 1) return false;
    db.run("INSERT OR IGNORE INTO oauth_outcomes (state, provider, at) VALUES (?, ?, ?)", [state, providerId, Date.now()]);
    return true;
  })();
}

function recordOutcome(state: string, result: { connectionId?: string; error?: string }) {
  db.run("UPDATE oauth_outcomes SET connection_id = ?, error = ?, at = ? WHERE state = ?", [
    result.connectionId ?? null,
    result.error ?? null,
    Date.now(),
    state,
  ]);
}

/** Mark a live state failed before any code exchange (denied consent, bad redirect). */
export function failState(providerId: string, state: string, message: string) {
  if (claimState(state, providerId)) recordOutcome(state, { error: message });
}

export function oauthStatus(state: string): Pending {
  if (completing.has(state)) return { status: "pending" };
  const outcome = outcomeRow(state);
  if (outcome) {
    if (outcome.connection_id) return { status: "ok", connectionId: outcome.connection_id };
    return { status: "error", message: outcome.error ?? MSG_INTERRUPTED };
  }
  const row = stateRow(state);
  if (!row) return { status: "expired", message: MSG_UNKNOWN };
  if (row.expires_at < Date.now()) return { status: "expired", message: MSG_EXPIRED };
  return { status: "pending" };
}

export async function handleCallback(providerId: string, code: string, state: string) {
  // The loopback listener and a pasted URL can carry the same callback. Share
  // one exchange, and replay its stored result instead of reporting a spent
  // state as expired, also across a server restart.
  const inFlight = completing.get(state);
  if (inFlight) return inFlight;
  const replay = () => {
    const outcome = outcomeRow(state);
    if (!outcome) return null;
    if (outcome.provider !== providerId) throw new Error(MSG_UNKNOWN);
    if (outcome.connection_id) return outcome.connection_id;
    throw new Error(outcome.error ?? MSG_INTERRUPTED);
  };
  const replayed = replay();
  if (replayed) return replayed;

  const row = stateRow(state);
  if (!row || row.provider !== providerId) throw new Error(MSG_UNKNOWN);
  if (row.expires_at < Date.now()) throw new Error(MSG_EXPIRED);
  if (!claimState(state, providerId)) {
    const raced = completing.get(state);
    if (raced) return raced;
    const again = replay();
    if (again) return again;
    throw new Error(MSG_UNKNOWN);
  }
  const def = getProvider(providerId);
  if (!def?.oauth) throw new Error("Unknown OAuth provider.");
  const oauth = def.oauth;
  const task = (async () => {
    try {
      const tokens = await exchangeCode(oauth, code, row.code_verifier ?? "", row.redirect_to ?? "");
      const connectionId = await completeTokens(providerId, tokens);
      recordOutcome(state, { connectionId });
      return connectionId;
    } catch (e) {
      recordOutcome(state, { error: String(e instanceof Error ? e.message : e) });
      throw e;
    }
  })();
  completing.set(state, task);
  try {
    return await task;
  } finally {
    completing.delete(state);
  }
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** Keep a listener up for LISTENER_TTL after its latest sign-in started. */
function armListener(providerId: string, listener: { stop: () => void; timer?: ReturnType<typeof setTimeout> }) {
  if (listener.timer) clearTimeout(listener.timer);
  listener.timer = setTimeout(() => {
    listener.stop();
    if (listeners.get(providerId) === listener) listeners.delete(providerId);
  }, LISTENER_TTL);
}

function startLoopbackListener(def: ProviderDef, requestedPort: number, path: string) {
  const existing = listeners.get(def.id);
  if (existing) {
    armListener(def.id, existing);
    return existing;
  }
  try {
    const server = Bun.serve({
      port: requestedPort,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname !== path) return new Response("not found", { status: 404 });
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const err = url.searchParams.get("error");
        try {
          if (err) {
            const message = url.searchParams.get("error_description") || err;
            if (state) failState(def.id, state, message);
            throw new Error(message);
          }
          if (!code || !state) throw new Error("Missing code or state.");
          await handleCallback(def.id, code, state);
          return new Response("<h2>Signed in.</h2><p>You can close this window and return to the dashboard.</p>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        } catch (e) {
          // handleCallback already stored the outcome for a real attempt; a
          // stale or foreign URL must not overwrite another sign-in's result.
          const message = String(e instanceof Error ? e.message : e);
          return new Response(`<h2>Sign-in failed</h2><p>${escapeHtml(message)}</p>`, {
            status: 400,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      },
    });
    const listener: { port: number; stop: () => void; timer?: ReturnType<typeof setTimeout> } = {
      port: server.port ?? requestedPort,
      stop: () => server.stop(true),
    };
    listeners.set(def.id, listener);
    armListener(def.id, listener);
    return listener;
  } catch (e) {
    throw new Error(
      `Could not listen on port ${requestedPort} for the OAuth callback: ${e instanceof Error ? e.message : e}`
    );
  }
}

// ---------------------------------------------------------------- refresh

function isOAuthConn(conn: ConnRow): conn is ConnRow & { auth_type: "oauth" } {
  return conn.auth_type === "oauth";
}

async function refreshNow(conn: ConnRow): Promise<string> {
  const def = getProvider(conn.provider);
  if (!def?.oauth) throw new Error("Unknown OAuth provider.");
  // Read the stored tokens fresh: callers may hold a stale row, and providers
  // with single-use refresh tokens (MiniMax) reject a spent one.
  const current = db.query("SELECT data FROM provider_connections WHERE id = ?").get(conn.id) as { data: string } | null;
  let data: Partial<OAuthData>;
  try {
    data = JSON.parse(current?.data ?? conn.data);
  } catch {
    data = {};
  }
  if (!data.accessEnc) throw new Error("Connection has no tokens; reconnect it.");

  if (def.oauth.copilotTokenUrl && data.copilotEnc) {
    const githubToken = decryptSecret(data.copilotEnc);
    const copilot = await fetchCopilotToken(githubToken);
    db.run("UPDATE provider_connections SET data = ?, updated_at = ? WHERE id = ?", [
      JSON.stringify({ ...data, accessEnc: encryptSecret(copilot.token), expiresAt: copilot.expiresAt }),
      Date.now(),
      conn.id,
    ]);
    return copilot.token;
  }

  if (!data.refreshEnc) {
    // No refresh token: keep using the access token until it truly fails.
    if (data.expiresAt && data.expiresAt < Date.now()) throw new Error("Token expired; reconnect this account.");
    return decryptSecret(data.accessEnc);
  }

  const req = tokenBody(def.oauth, {
    grant_type: "refresh_token",
    refresh_token: decryptSecret(data.refreshEnc),
    ...(def.oauth.refreshParams ?? {}),
  });
  const res = await fetch(def.oauth.tokenUrl, {
    method: "POST",
    headers: { accept: "application/json", ...req.headers },
    body: req.body,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || !json.access_token) {
    throw new Error(json.error_description || json.error || `Token refresh failed (${res.status})`);
  }
  const next: Partial<OAuthData> = {
    ...data,
    accessEnc: encryptSecret(json.access_token),
    refreshEnc: json.refresh_token ? encryptSecret(json.refresh_token) : data.refreshEnc,
    expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
  };
  db.run("UPDATE provider_connections SET data = ?, last_error = NULL, updated_at = ? WHERE id = ?", [
    JSON.stringify(next),
    Date.now(),
    conn.id,
  ]);
  return json.access_token;
}

/** Refresh now regardless of expiry, single-flight per connection. */
export async function forceRefreshToken(conn: ConnRow): Promise<string> {
  if (!isOAuthConn(conn)) throw new Error("Not an OAuth connection.");
  const data = readData(conn) as Partial<OAuthData>;
  if (!data.accessEnc) throw new Error("Connection has no tokens; reconnect it.");
  const inFlight = refreshing.get(conn.id);
  if (inFlight) return inFlight;
  const task = refreshNow(conn).finally(() => refreshing.delete(conn.id));
  refreshing.set(conn.id, task);
  return task;
}

/** Return a valid access token, refreshing single-flight when it expires soon. */
export async function ensureFreshToken(conn: ConnRow): Promise<string> {
  if (!isOAuthConn(conn)) throw new Error("Not an OAuth connection.");
  const data = readData(conn) as Partial<OAuthData>;
  if (!data.accessEnc) throw new Error("Connection has no tokens; reconnect it.");
  const expires = data.expiresAt ?? 0;
  if (expires - Date.now() > 5 * 60_000) return decryptSecret(data.accessEnc);
  return forceRefreshToken(conn);
}

export async function refreshSweep(): Promise<void> {
  const rows = db
    .query("SELECT * FROM provider_connections WHERE auth_type = 'oauth' AND is_active = 1")
    .all() as ConnRow[];
  for (const conn of rows) {
    // Tokens of providers this build no longer ships cannot be refreshed.
    if (!getProvider(conn.provider)?.oauth) continue;
    try {
      const data = readData(conn) as Partial<OAuthData>;
      if (!data.expiresAt || data.expiresAt - Date.now() < 10 * 60_000) {
        await ensureFreshToken(conn);
      }
    } catch (e) {
      db.run("UPDATE provider_connections SET last_error = ?, test_status = 'failed', updated_at = ? WHERE id = ?", [
        String(e instanceof Error ? e.message : e).slice(0, 300),
        Date.now(),
        conn.id,
      ]);
    }
  }
}

export function cleanupOAuthStates() {
  db.run("DELETE FROM oauth_states WHERE expires_at < ?", [Date.now()]);
  db.run("DELETE FROM oauth_outcomes WHERE at < ?", [Date.now() - OUTCOME_TTL]);
  for (const [key, item] of devicePkce) {
    if (Date.now() - item.updated > 15 * 60_000) devicePkce.delete(key);
  }
}

/**
 * Reopen the loopback ports of sign-ins still in flight from before a restart,
 * so the provider's redirect to localhost still lands here.
 */
export function restoreLoopbackListeners() {
  const rows = db
    .query("SELECT provider, redirect_to FROM oauth_states WHERE expires_at > ?")
    .all(Date.now()) as { provider: string; redirect_to: string | null }[];
  for (const row of rows) {
    const def = getProvider(row.provider);
    const loopback = def?.oauth?.loopbackCallback;
    if (!def || !loopback || !row.redirect_to || listeners.has(def.id)) continue;
    try {
      const url = new URL(row.redirect_to);
      const port = Number(url.port);
      if (url.hostname !== "localhost" || !port || url.pathname !== loopback.path) continue;
      startLoopbackListener(def, port, loopback.path);
    } catch (e) {
      console.warn(`[9deep-seek] could not reopen the ${def.id} OAuth callback port: ${e instanceof Error ? e.message : e}`);
    }
  }
}
