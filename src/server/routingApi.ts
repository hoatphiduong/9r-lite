// Combos, aliases, model catalog + per-model state, pricing overrides.

import { Hono } from "hono";
import { db } from "./db";
import { requireSession } from "./auth";
import { getProvider, isExecutable, PROVIDERS } from "./providers/registry";
import { prefixExists, previewRoute } from "./router";

type Any = Record<string, any>;

const invalid = (c: any, message: string) => c.json({ error: "invalid_body", message }, 400);

function validModelString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 120;
}

// Pins only make sense for OpenAI-compatible targets: the legacy
// `openai-compatible/model` form or an endpoint-prefixed `prefix/model`.
function compatibleRef(model: string): boolean {
  if (model.startsWith("openai-compatible/")) return true;
  const slash = model.indexOf("/");
  return slash > 0 && prefixExists(model.slice(0, slash));
}

function modelConnectionsFor(models: string[], value: unknown): (string | null)[] {
  return models.map((model, index) => {
    const connectionId = Array.isArray(value) ? value[index] : null;
    return compatibleRef(model) && typeof connectionId === "string" && connectionId.length <= 80
      ? connectionId
      : null;
  });
}

export const routingRoutes = new Hono();
routingRoutes.use("*", requireSession);

routingRoutes.get("/routing/preview", (c) => {
  const model = c.req.query("model")?.trim();
  if (!model || model.length > 120) return invalid(c, "A model name of at most 120 characters is required.");
  const { plan, candidates } = previewRoute(model);
  return c.json({
    requestedModel: plan.requestedModel,
    combo: plan.combo,
    strategy: plan.strategy,
    candidates,
  });
});

// ---------------------------------------------------------------- combos

routingRoutes.get("/combos", (c) => {
  const rows = db.query("SELECT * FROM combos ORDER BY created_at DESC").all() as Any[];
  return c.json({
    items: rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      strategy: r.strategy,
      models: JSON.parse(r.models ?? "[]"),
      modelConnections: JSON.parse(r.model_connections ?? "[]"),
      createdAt: r.created_at,
    })),
    adapters: {
      vision: { models: [], note: "Vision adapter pools arrive with media combos." },
      audio: { models: [], note: "Audio adapter pools arrive with media combos." },
    },
  });
});

routingRoutes.get("/combos/presets", (c) => {
  return c.json({
    items: [
      {
        name: "coding-fallback",
        kind: "chat",
        strategy: "fallback",
        models: ["claude/claude-sonnet-5-5", "openai/gpt-5.5", "gemini/gemini-2.5-pro"],
      },
      {
        name: "cheap-first",
        kind: "chat",
        strategy: "roundrobin",
        models: ["gemini/gemini-2.5-flash", "openai/gpt-5.4-mini", "claude/claude-haiku-4.5"],
      },
      {
        name: "auto/coding",
        kind: "chat",
        strategy: "fallback",
        models: ["claude/claude-sonnet-5-5", "openai/gpt-5.5", "gemini/gemini-2.5-pro"],
      },
      {
        name: "auto/cheap",
        kind: "chat",
        strategy: "smart",
        models: ["gemini/gemini-2.5-flash", "openai/gpt-5.4-mini", "claude/claude-haiku-4.5"],
      },
    ],
  });
});

routingRoutes.post("/combos", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Any;
  if (!body) return invalid(c, "Body must be JSON.");
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 64) : "";
  if (!name) return invalid(c, "Name is required.");
  if (/\s/.test(name)) return invalid(c, "Combo names cannot contain spaces.");
  const kind = ["chat", "vision", "audio"].includes(body.kind) ? body.kind : "chat";
  if (body.strategy !== undefined && !["fallback", "roundrobin", "smart"].includes(body.strategy)) {
    return invalid(c, "Only fallback, roundrobin, and smart strategies are supported.");
  }
  const strategy = ["roundrobin", "smart"].includes(body.strategy) ? body.strategy : "fallback";
  const inputModels: unknown[] = Array.isArray(body.models) ? body.models : [];
  const rows = inputModels
    .map((model, index) => ({
      model,
      connectionId: Array.isArray(body.modelConnections) ? body.modelConnections[index] : null,
    }))
    .filter((row) => validModelString(row.model));
  if (rows.length > 20) return invalid(c, "Combos support at most 20 models.");
  const models = rows.map((row) => row.model as string);
  const modelConnections = modelConnectionsFor(models, rows.map((row) => row.connectionId));
  if (models.length === 0) return invalid(c, "Add at least one model.");
  if (db.query("SELECT 1 FROM combos WHERE name = ?").get(name)) {
    return c.json({ error: "name_taken", message: `A combo named “${name}” already exists.` }, 409);
  }
  if (db.query("SELECT 1 FROM aliases WHERE alias = ?").get(name)) {
    return c.json({ error: "name_taken", message: `“${name}” is already used by an alias.` }, 409);
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  db.run(
    "INSERT INTO combos (id, name, kind, strategy, models, model_connections, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [id, name, kind, strategy, JSON.stringify(models), JSON.stringify(modelConnections), now, now]
  );
  return c.json(
    { item: { id, name, kind, strategy, models, modelConnections, createdAt: now } },
    201
  );
});

routingRoutes.get("/combos/:id", (c) => {
  const row = db.query("SELECT * FROM combos WHERE id = ?").get(c.req.param("id")) as Any | null;
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json({
    item: {
      id: row.id,
      name: row.name,
      kind: row.kind,
      strategy: row.strategy,
      models: JSON.parse(row.models),
      modelConnections: JSON.parse(row.model_connections ?? "[]"),
      createdAt: row.created_at,
    },
  });
});

routingRoutes.patch("/combos/:id", async (c) => {
  const id = c.req.param("id");
  const row = db.query("SELECT * FROM combos WHERE id = ?").get(id) as Any | null;
  if (!row) return c.json({ error: "not_found" }, 404);
  const body = (await c.req.json().catch(() => null)) as Any;
  if (!body) return invalid(c, "Body must be JSON.");
  let nextName: string | null = null;
  if (typeof body.name === "string" && body.name.trim()) {
    const name = body.name.trim().slice(0, 64);
    if (/\s/.test(name)) return invalid(c, "Combo names cannot contain spaces.");
    const clash = db.query("SELECT id FROM combos WHERE name = ? AND id != ?").get(name, id);
    if (clash) return c.json({ error: "name_taken", message: `A combo named “${name}” already exists.` }, 409);
    if (db.query("SELECT 1 FROM aliases WHERE alias = ?").get(name)) {
      return c.json({ error: "name_taken", message: `“${name}” is already used by an alias.` }, 409);
    }
    nextName = name;
  }

  if (body.strategy !== undefined && !["fallback", "roundrobin", "smart"].includes(body.strategy)) {
    return invalid(c, "Only fallback, roundrobin, and smart strategies are supported.");
  }

  let nextModels: string[] | null = null;
  let nextModelConnections: (string | null)[] | null = null;
  if (Array.isArray(body.models)) {
    const rows = (body.models as unknown[])
      .map((model, index) => ({
        model,
        connectionId: Array.isArray(body.modelConnections) ? body.modelConnections[index] : null,
      }))
      .filter((row) => validModelString(row.model));
    if (rows.length > 20) return invalid(c, "Combos support at most 20 models.");
    const models = rows.map((row) => row.model as string);
    if (models.length === 0) return invalid(c, "A combo needs at least one model.");
    nextModels = models;
    nextModelConnections = modelConnectionsFor(models, rows.map((row) => row.connectionId));
  } else if (Array.isArray(body.modelConnections)) {
    nextModelConnections = modelConnectionsFor(JSON.parse(row.models) as string[], body.modelConnections);
  }

  if (nextName) db.run("UPDATE combos SET name = ? WHERE id = ?", [nextName, id]);
  if (body.strategy) db.run("UPDATE combos SET strategy = ? WHERE id = ?", [body.strategy, id]);
  if (nextModels) {
    db.run("UPDATE combos SET models = ?, model_connections = ? WHERE id = ?", [
      JSON.stringify(nextModels),
      JSON.stringify(nextModelConnections),
      id,
    ]);
  } else if (nextModelConnections) {
    db.run("UPDATE combos SET model_connections = ? WHERE id = ?", [JSON.stringify(nextModelConnections), id]);
  }
  db.run("UPDATE combos SET updated_at = ? WHERE id = ?", [Date.now(), id]);
  const updated = db.query("SELECT * FROM combos WHERE id = ?").get(id) as Any;
  return c.json({
    item: {
      id: updated.id,
      name: updated.name,
      kind: updated.kind,
      strategy: updated.strategy,
      models: JSON.parse(updated.models),
      modelConnections: JSON.parse(updated.model_connections ?? "[]"),
      createdAt: updated.created_at,
    },
  });
});

routingRoutes.delete("/combos/:id", (c) => {
  db.run("DELETE FROM combos WHERE id = ?", [c.req.param("id")]);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- aliases

routingRoutes.get("/aliases", (c) => {
  const rows = db.query("SELECT * FROM aliases ORDER BY alias ASC").all() as Any[];
  return c.json({ items: rows.map((r) => ({ alias: r.alias, target: r.target, updatedAt: r.updated_at })) });
});

routingRoutes.put("/aliases/:alias", async (c) => {
  const alias = c.req.param("alias").trim().slice(0, 64);
  if (!alias || /\s/.test(alias)) return invalid(c, "Alias names cannot be empty or contain spaces.");
  const body = (await c.req.json().catch(() => null)) as Any;
  const target = typeof body?.target === "string" ? body.target.trim().slice(0, 120) : "";
  if (!target) return invalid(c, "Target is required.");
  if (alias === target) return invalid(c, "An alias cannot point at itself.");
  if (db.query("SELECT 1 FROM combos WHERE name = ?").get(alias)) {
    return c.json({ error: "name_taken", message: `“${alias}” is already used by a combo.` }, 409);
  }
  let cursor = target;
  const visited = new Set([alias]);
  while (true) {
    if (visited.has(cursor)) return invalid(c, "Aliases cannot form a cycle.");
    visited.add(cursor);
    const next = db.query("SELECT target FROM aliases WHERE alias = ?").get(cursor) as { target: string } | null;
    if (!next) break;
    cursor = next.target;
  }
  if (!getProvider(target.split("/")[0]) && !target.includes("/")) {
    // bare targets are fine (model ids); nothing to validate beyond length
  }
  const now = Date.now();
  db.run(
    "INSERT INTO aliases (alias, target, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(alias) DO UPDATE SET target = excluded.target, updated_at = excluded.updated_at",
    [alias, target, now, now]
  );
  return c.json({ item: { alias, target, updatedAt: now } });
});

routingRoutes.delete("/aliases/:alias", (c) => {
  db.run("DELETE FROM aliases WHERE alias = ?", [c.req.param("alias")]);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- catalog + states

routingRoutes.get("/models", (c) => {
  const states = new Map<string, { disabled: boolean; overrides: Any }>();
  for (const row of db.query("SELECT provider, model, disabled, overrides FROM model_states").all() as Any[]) {
    let overrides: Any = {};
    try {
      overrides = JSON.parse(row.overrides ?? "{}") ?? {};
    } catch {
      overrides = {};
    }
    states.set(`${row.provider}/${row.model}`, { disabled: !!row.disabled, overrides });
  }
  const conns = db.query("SELECT provider, COUNT(*) AS n FROM provider_connections WHERE is_active = 1 GROUP BY provider").all() as Any[];
  const counts = new Map(conns.map((r) => [r.provider as string, Number(r.n)]));
  const catalog = PROVIDERS.map((p) => ({
    provider: p.id,
    label: p.label,
    connected: counts.get(p.id) ?? 0,
    executable: isExecutable(p),
    models: p.models.map((m) => {
      const state = states.get(`${p.id}/${m.id}`);
      return {
        id: m.id,
        label: m.label,
        disabled: state?.disabled ?? false,
        overrides: state?.overrides ?? {},
      };
    }),
  }));
  const aliases = db.query("SELECT alias, target FROM aliases").all();
  const combos = db.query("SELECT name, kind, strategy, models FROM combos").all() as Any[];
  return c.json({
    providers: catalog,
    aliases,
    combos: combos.map((r) => ({ name: r.name, kind: r.kind, strategy: r.strategy, models: JSON.parse(r.models) })),
  });
});

routingRoutes.patch("/model-states", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Any;
  const provider = typeof body?.provider === "string" ? body.provider : "";
  const model = typeof body?.model === "string" ? body.model : "";
  if (!provider || !model) return invalid(c, "provider and model are required.");
  const now = Date.now();
  if (typeof body.disabled === "boolean") {
    db.run(
      "INSERT INTO model_states (provider, model, disabled, overrides, updated_at) VALUES (?, ?, ?, '{}', ?) ON CONFLICT(provider, model) DO UPDATE SET disabled = excluded.disabled, updated_at = excluded.updated_at",
      [provider, model, body.disabled ? 1 : 0, now]
    );
  }
  if (body.overrides && typeof body.overrides === "object") {
    db.run(
      "INSERT INTO model_states (provider, model, disabled, overrides, updated_at) VALUES (?, ?, 0, ?, ?) ON CONFLICT(provider, model) DO UPDATE SET overrides = excluded.overrides, updated_at = excluded.updated_at",
      [provider, model, JSON.stringify(body.overrides), now]
    );
  }
  const row = db.query("SELECT * FROM model_states WHERE provider = ? AND model = ?").get(provider, model) as Any | null;
  return c.json({
    item: row ? { provider, model, disabled: !!row.disabled, overrides: JSON.parse(row.overrides) } : null,
  });
});

// ---------------------------------------------------------------- pricing overrides

routingRoutes.get("/pricing", (c) => {
  const rows = db.query("SELECT * FROM pricing_overrides ORDER BY provider, model").all() as Any[];
  return c.json({
    items: rows.map((r) => ({
      provider: r.provider,
      model: r.model,
      inputMicroPerMtok: r.input_micro_per_mtok,
      outputMicroPerMtok: r.output_micro_per_mtok,
      cachedInputMicroPerMtok: r.cached_input_micro_per_mtok,
    })),
  });
});

routingRoutes.put("/pricing", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Any;
  const provider = typeof body?.provider === "string" ? body.provider : "";
  const model = typeof body?.model === "string" ? body.model : "";
  if (!provider || !model) return invalid(c, "provider and model are required.");
  const num = (v: unknown) => (typeof v === "number" && v >= 0 ? Math.round(v) : null);
  db.run(
    `INSERT INTO pricing_overrides (provider, model, input_micro_per_mtok, output_micro_per_mtok, cached_input_micro_per_mtok, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, model) DO UPDATE SET
       input_micro_per_mtok = excluded.input_micro_per_mtok,
       output_micro_per_mtok = excluded.output_micro_per_mtok,
       cached_input_micro_per_mtok = excluded.cached_input_micro_per_mtok,
       updated_at = excluded.updated_at`,
    [provider, model, num(body.inputMicroPerMtok), num(body.outputMicroPerMtok), num(body.cachedInputMicroPerMtok), Date.now()]
  );
  return c.json({ ok: true });
});

routingRoutes.delete("/pricing/:provider/:model", (c) => {
  db.run("DELETE FROM pricing_overrides WHERE provider = ? AND model = ?", [c.req.param("provider"), c.req.param("model")]);
  return c.json({ ok: true });
});
