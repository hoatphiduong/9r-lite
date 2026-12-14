// Provider catalog for the dashboard, and the OAuth handshake endpoints.

import { Hono } from "hono";
import { db } from "./db";
import { requireSession } from "./auth";
import { isExecutable, PROVIDERS } from "./providers/registry";
import {
  failState,
  handleCallback,
  oauthCapability,
  oauthStatus,
  pollDeviceFlow,
  startCodeFlow,
  startDeviceFlow,
} from "./oauth";

export const providersRoutes = new Hono();
providersRoutes.use("*", requireSession);

providersRoutes.get("/", (c) => {
  const counts = db
    .query("SELECT provider, COUNT(*) AS n FROM provider_connections WHERE is_active = 1 GROUP BY provider")
    .all() as { provider: string; n: number }[];
  const byProvider = new Map(counts.map((r) => [r.provider, r.n]));
  return c.json({
    items: PROVIDERS.map((p) => {
      const capability = p.oauth ? oauthCapability(p.id) : null;
      return {
        id: p.id,
        label: p.label,
        auth: p.auth,
        format: p.format,
        website: p.website,
        envVar: p.envVar,
        riskNote: p.riskNote,
        executable: isExecutable(p),
        connected: byProvider.get(p.id) ?? 0,
        oauth: p.oauth
          ? {
              kind: p.oauth.kind,
              available: capability?.ok ?? false,
              reason: capability?.reason ?? null,
              loopback: !!p.oauth.loopbackCallback,
              loopbackPort: p.oauth.loopbackCallback?.port || null,
            }
          : null,
        models: p.models,
      };
    }),
  });
});

export const oauthRoutes = new Hono();

// The provider redirects the browser here; no dashboard session exists on that
// request, so this route stays outside requireSession.
oauthRoutes.get("/:provider/callback", async (c) => {
  const provider = c.req.param("provider");
  const origin = new URL(c.req.url).origin;
  const code = c.req.query("code");
  const state = c.req.query("state");
  const err = c.req.query("error");
  const fail = (message: string) =>
    c.redirect(`${origin}/callback?oauth=error&provider=${encodeURIComponent(provider)}&message=${encodeURIComponent(message)}`);
  if (err) {
    const message = c.req.query("error_description") || err;
    if (state) failState(provider, state, message);
    return fail(message);
  }
  if (!code || !state) return fail("Missing code or state.");
  try {
    await handleCallback(provider, code, state);
    return c.redirect(`${origin}/callback?oauth=ok&provider=${encodeURIComponent(provider)}&state=${encodeURIComponent(state)}`);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Sign-in failed.");
  }
});

oauthRoutes.use("/:provider/start", requireSession);
oauthRoutes.use("/:provider/status", requireSession);
oauthRoutes.use("/:provider/complete", requireSession);
oauthRoutes.use("/:provider/poll", requireSession);

oauthRoutes.post("/:provider/start", async (c) => {
  const provider = c.req.param("provider");
  const capability = oauthCapability(provider);
  if (!capability.ok) return c.json({ error: "oauth_unavailable", message: capability.reason }, 400);
  const def = PROVIDERS.find((p) => p.id === provider)!;
  try {
    if (def.oauth!.kind === "device") {
      const flow = await startDeviceFlow(provider);
      return c.json(flow);
    }
    const flow = await startCodeFlow(provider, new URL(c.req.url).origin);
    return c.json({ ...flow, ...(flow.loopbackPort ? { loopback: true } : {}) });
  } catch (e) {
    return c.json({ error: "oauth_start_failed", message: e instanceof Error ? e.message : "Could not start sign-in." }, 502);
  }
});

oauthRoutes.get("/:provider/status", (c) => {
  const state = c.req.query("state") ?? "";
  const item = oauthStatus(state);
  return c.json({ status: item.status, message: item.message ?? null, connectionId: item.connectionId ?? null });
});

// Loopback providers (Google only accepts a localhost redirect for the
// Antigravity client) send the browser to the machine running 9deep-seek. When
// the sign-in browser runs on another machine, the address-bar URL is pasted
// here instead: the server swaps the code for tokens itself.
oauthRoutes.post("/:provider/complete", async (c) => {
  const provider = c.req.param("provider");
  let body: { url?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  if (typeof body.url !== "string" || !body.url.trim()) {
    return c.json({ error: "missing_url", message: "Paste the full callback URL from the address bar." }, 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(body.url.trim());
  } catch {
    return c.json({ error: "invalid_url", message: "That is not a URL. Paste the full address bar contents." }, 400);
  }
  const err = parsed.searchParams.get("error");
  if (err) {
    return c.json(
      { error: "callback_error", message: parsed.searchParams.get("error_description") || err },
      400
    );
  }
  const code = parsed.searchParams.get("code");
  const state = parsed.searchParams.get("state");
  if (!code || !state) {
    return c.json(
      { error: "missing_code", message: "The URL has no code and state. Copy it from the page the sign-in redirected to." },
      400
    );
  }
  try {
    const connectionId = await handleCallback(provider, code, state);
    return c.json({ ok: true, connectionId });
  } catch (e) {
    return c.json({ error: "oauth_complete_failed", message: e instanceof Error ? e.message : "Sign-in failed." }, 400);
  }
});

oauthRoutes.post("/:provider/poll", async (c) => {
  const provider = c.req.param("provider");
  let body: { deviceCode?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const deviceCode = typeof body.deviceCode === "string" ? body.deviceCode : "";
  if (!deviceCode) return c.json({ error: "invalid_body", message: "deviceCode is required." }, 400);
  try {
    const result = await pollDeviceFlow(provider, deviceCode);
    return c.json(result);
  } catch (e) {
    return c.json({ status: "error", message: e instanceof Error ? e.message : "Poll failed." });
  }
});
