// OAuth engine: authorization-code + PKCE, GitHub device flow, single-flight
// refresh. Tokens live encrypted in provider_connections.data.

import { db } from "./db";
import { getProvider, type OAuthDef, type ProviderDef } from "./providers/registry";
import { decryptSecret, encryptSecret } from "./crypto";
import type { ConnRow } from "./router";

type Pending = { status: "pending" | "ok" | "error"; provider?: string; message?: string; connectionId?: string; updated: number };

const pending = new Map<string, Pending>();
const refreshing = new Map<string, Promise<string>>();
const listeners = new Map<string, { port: number; stop: () => void }>();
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
  extra: { account?: string; project?: string; copilotToken?: string; copilotExpiresAt?: number }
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
       (id, provider, auth_type, name, priority, is_active, test_status, data, created_at, updated_at)
     VALUES (?, ?, 'oauth', ?, 100, 1, 'ok', ?, ?, ?)`,
    [id, providerId, def?.label ?? providerId, JSON.stringify(data), now, now]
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
    const project = await fetchAntigravityProject(def, tokens.access_token);
    return insertConnection(providerId, tokens, { project });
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

/** Antigravity needs a Cloud Code Assist project id before it can route. */
async function fetchAntigravityProject(def: ProviderDef, accessToken: string): Promise<string> {
  const base = def.baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/v1internal:loadCodeAssist`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new Error(json?.error?.message || `Could not load the Cloud Code project (${res.status}).`);
  }
  const project = json.cloudaicompanionProject;
  if (!project) throw new Error("This Google account has no Cloud Code Assist project enabled.");
  return String(project);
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
    [state, providerId, verifier, redirectUri, Date.now() + 10 * 60_000]
  );
  pending.set(state, { status: "pending", provider: providerId, updated: Date.now() });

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

export function oauthStatus(state: string): Pending | null {
  return pending.get(state) ?? null;
}

export async function handleCallback(providerId: string, code: string, state: string) {
  // The loopback listener and a pasted URL can carry the same callback. Share
  // one exchange, and replay its result instead of reporting a spent state as
  // expired.
  const done = pending.get(state);
  if (done?.provider === providerId && done.status === "ok" && done.connectionId) return done.connectionId;
  if (done?.provider === providerId && done.status === "error") throw new Error(done.message ?? "Sign-in failed.");
  const inFlight = completing.get(state);
  if (inFlight) return inFlight;

  const row = db
    .query("SELECT provider, code_verifier, redirect_to, expires_at FROM oauth_states WHERE state = ?")
    .get(state) as { provider: string; code_verifier: string | null; redirect_to: string | null; expires_at: number } | null;
  if (!row || row.provider !== providerId || row.expires_at < Date.now()) {
    throw new Error("This sign-in link expired. Start again from Providers.");
  }
  db.run("DELETE FROM oauth_states WHERE state = ?", [state]);
  const def = getProvider(providerId);
  if (!def?.oauth) throw new Error("Unknown OAuth provider.");
  const oauth = def.oauth;
  const task = (async () => {
    try {
      const tokens = await exchangeCode(oauth, code, row.code_verifier ?? "", row.redirect_to ?? "");
      const connectionId = await completeTokens(providerId, tokens);
      pending.set(state, { status: "ok", provider: providerId, connectionId, updated: Date.now() });
      return connectionId;
    } catch (e) {
      const message = String(e instanceof Error ? e.message : e);
      pending.set(state, { status: "error", provider: providerId, message, updated: Date.now() });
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

function startLoopbackListener(def: ProviderDef, requestedPort: number, path: string) {
  const existing = listeners.get(def.id);
  if (existing) return existing;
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
          if (err) throw new Error(url.searchParams.get("error_description") || err);
          if (!code || !state) throw new Error("Missing code or state.");
          await handleCallback(def.id, code, state);
          return new Response("<h2>Signed in.</h2><p>You can close this window and return to the dashboard.</p>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        } catch (e) {
          if (state) pending.set(state, { status: "error", provider: def.id, message: String(e instanceof Error ? e.message : e), updated: Date.now() });
          return new Response(`<h2>Sign-in failed</h2><p>${e instanceof Error ? e.message : e}</p>`, {
            status: 400,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      },
    });
    const listener = { port: server.port ?? requestedPort, stop: () => server.stop(true) };
    listeners.set(def.id, listener);
    setTimeout(() => {
      listeners.get(def.id)?.stop();
      listeners.delete(def.id);
    }, 15 * 60_000);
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
  for (const [state, item] of pending) {
    if (Date.now() - item.updated > 15 * 60_000) pending.delete(state);
  }
  for (const [key, item] of devicePkce) {
    if (Date.now() - item.updated > 15 * 60_000) devicePkce.delete(key);
  }
}
