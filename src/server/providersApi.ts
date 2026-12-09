// Provider catalog for the dashboard, and the OAuth handshake endpoints.

import { Hono } from "hono";
import { db } from "./db";
import { requireSession } from "./auth";
import { isExecutable, PROVIDERS } from "./providers/registry";
import {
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
  if (err) return fail(c.req.query("error_description") || err);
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
  if (!item) return c.json({ status: "unknown" });
  return c.json({ status: item.status, message: item.message ?? null, connectionId: item.connectionId ?? null });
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
