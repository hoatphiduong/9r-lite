import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { authRoutes } from "./auth";
import { settingsRoutes } from "./settings";
import { keysRoutes } from "./keys";
import { connectionsRoutes } from "./connections";
import { providersRoutes, oauthRoutes } from "./providersApi";
import { nodesRoutes } from "./nodesApi";
import { routingRoutes } from "./routingApi";
import { usageRoutes, logsRoutes } from "./usageApi";
import { tokenSaverRoutes } from "./tokenSaverApi";
import { cliToolsRoutes } from "./cliTools";
import { importRoutes } from "./imports";
import { gatewayRoutes, playgroundRoutes } from "./gateway";
import { VERSION } from "../version";

export const app = new Hono();

app.get("/api/health", (c) =>
  c.json({ ok: true, name: "9deep-seek", version: VERSION, commit: process.env.GIT_COMMIT || null, ts: Date.now() })
);

app.route("/api/auth", authRoutes);
app.route("/api/settings", settingsRoutes);
app.route("/api/keys", keysRoutes);
app.route("/api/connections", connectionsRoutes);
app.route("/api/providers", providersRoutes);
app.route("/api/oauth", oauthRoutes);
app.route("/api/nodes", nodesRoutes);
app.route("/api/usage", usageRoutes);
app.route("/api/logs", logsRoutes);
app.route("/api/token-saver", tokenSaverRoutes);
app.route("/api/cli-tools", cliToolsRoutes);
app.route("/api/import", importRoutes);
app.route("/api/playground", playgroundRoutes);
app.route("/api", routingRoutes);
app.route("/v1", gatewayRoutes);

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
app.all("/v1/*", (c) =>
  c.json({ error: { message: "Not found.", type: "invalid_request_error", code: "not_found" } }, 404)
);

const dist = join(process.cwd(), "dist", "web");
if (existsSync(join(dist, "index.html"))) {
  app.use("*", serveStatic({ root: dist }));
  app.get("*", serveStatic({ root: dist, path: "index.html" }));
}

app.onError((err, c) => {
  console.error("[9deep-seek] unhandled error:", err);
  return c.json({ error: "internal_error" }, 500);
});
