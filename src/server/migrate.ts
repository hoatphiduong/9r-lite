import type { Database } from "bun:sqlite";
import { FREEPI_ORIGIN, PROVIDERS, basePricing, costMicro } from "./providers/registry";

type Migration = { key: string; sql: string; run?: (db: Database) => void };

const PREFIX_RE = /^[a-z0-9][a-z0-9-]*$/;

const parseJson = (raw: unknown): Record<string, any> => {
  try {
    return JSON.parse(String(raw ?? "{}"));
  } catch {
    return {};
  }
};

const normalizeBase = (raw: unknown) => String(raw ?? "").replace(/\/+$/, "");

// Legacy compatible endpoints had no prefix. Every endpoint (all key rows that
// share one base URL) gets a deterministic prefix once, from the first stored
// name plus the row id when that name is already taken. Combos and aliases are
// rewritten only when their old model id maps to exactly one endpoint.
function backfillCompatiblePrefixes(db: Database) {
  const rows = db
    .query("SELECT id, provider, name, data FROM provider_connections WHERE provider = 'openai-compatible'")
    .all() as { id: string; provider: string; name: string | null; data: string }[];
  if (!rows.length) return;

  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const base = normalizeBase(parseJson(row.data).baseUrl);
    const group = groups.get(base) ?? [];
    group.push(row);
    groups.set(base, group);
  }

  const taken = new Set<string>(["openai-compatible", ...PROVIDERS.map((p) => p.id)]);
  for (const node of db.query("SELECT prefix FROM provider_nodes").all() as { prefix: string }[]) taken.add(node.prefix);
  for (const alias of db.query("SELECT alias FROM aliases").all() as { alias: string }[]) taken.add(alias.alias);
  for (const combo of db.query("SELECT name FROM combos").all() as { name: string }[]) taken.add(combo.name);

  const prefixOfBase = new Map<string, string>();
  for (const [base, group] of groups) {
    for (const row of group) {
      const prefix = parseJson(row.data).prefix;
      if (typeof prefix === "string" && PREFIX_RE.test(prefix) && !taken.has(prefix)) {
        prefixOfBase.set(base, prefix);
        taken.add(prefix);
        break;
      }
    }
  }

  const slug = (name: string | null) => {
    const cleaned = String(name ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32)
      .replace(/-+$/, "");
    return PREFIX_RE.test(cleaned) ? cleaned : "endpoint";
  };

  for (const [base, group] of groups) {
    if (prefixOfBase.has(base)) continue;
    const named = group.find((row) => row.name && row.name.trim()) ?? group[0];
    const idPart = named.id.replace(/[^a-z0-9]/gi, "").toLowerCase();
    const baseSlug = slug(named.name);
    let candidate = baseSlug;
    if (taken.has(candidate)) {
      candidate = `${baseSlug}-${idPart.slice(0, 4) || "row"}`;
      for (let len = 6; taken.has(candidate) && len <= Math.max(6, idPart.length); len += 2) {
        candidate = `${baseSlug}-${idPart.slice(0, len)}`;
      }
      let n = 2;
      while (taken.has(candidate)) candidate = `${baseSlug}-${idPart.slice(0, 4) || "row"}-${n++}`;
    }
    prefixOfBase.set(base, candidate);
    taken.add(candidate);
  }

  for (const [base, group] of groups) {
    const prefix = prefixOfBase.get(base)!;
    for (const row of group) {
      const data = parseJson(row.data);
      if (data.prefix === prefix) continue;
      data.prefix = prefix;
      db.run("UPDATE provider_connections SET data = ? WHERE id = ?", [JSON.stringify(data), row.id]);
    }
  }

  // Model id -> endpoint index, built from each endpoint's last synced lists.
  const connBase = new Map<string, string>();
  for (const row of rows) connBase.set(row.id, normalizeBase(parseJson(row.data).baseUrl));
  const connIdsOfBase = new Map<string, string[]>();
  const modelsOfBase = new Map<string, Set<string>>();
  for (const row of rows) {
    const base = connBase.get(row.id)!;
    connIdsOfBase.set(base, [...(connIdsOfBase.get(base) ?? []), row.id]);
    if (!modelsOfBase.has(base)) modelsOfBase.set(base, new Set());
  }
  const synced = db
    .query("SELECT connection_id, data FROM connection_models WHERE error IS NULL")
    .all() as { connection_id: string; data: string }[];
  for (const sync of synced) {
    const base = connBase.get(sync.connection_id);
    if (!base) continue;
    let list: { id?: unknown }[] = [];
    try {
      list = JSON.parse(sync.data ?? "[]");
    } catch {
      list = [];
    }
    for (const model of list) {
      const id = String(model?.id ?? "");
      if (id) modelsOfBase.get(base)!.add(id);
    }
  }

  const registryModels = new Set(PROVIDERS.flatMap((p) => p.models.map((m) => m.id)));
  const aliasNames = new Set((db.query("SELECT alias FROM aliases").all() as { alias: string }[]).map((a) => a.alias));
  const comboNames = new Set((db.query("SELECT name FROM combos").all() as { name: string }[]).map((c) => c.name));

  const mapRef = (ref: string): { base: string; model: string } | null => {
    let model = "";
    if (ref.startsWith("openai-compatible/")) {
      model = ref.slice("openai-compatible/".length);
    } else if (!ref.includes("/") && !registryModels.has(ref) && !aliasNames.has(ref) && !comboNames.has(ref)) {
      model = ref;
    }
    if (!model) return null;
    const bases = [...modelsOfBase.entries()].filter(([, models]) => models.has(model)).map(([base]) => base);
    return bases.length === 1 ? { base: bases[0], model } : null;
  };

  const combos = db.query("SELECT id, models, model_connections FROM combos").all() as {
    id: string;
    models: string;
    model_connections: string | null;
  }[];
  for (const combo of combos) {
    let models: string[] = [];
    try {
      models = JSON.parse(combo.models ?? "[]");
    } catch {
      continue;
    }
    if (!Array.isArray(models) || !models.length) continue;
    let pins: (string | null)[] = [];
    try {
      const parsed = JSON.parse(combo.model_connections ?? "[]");
      if (Array.isArray(parsed)) pins = parsed;
    } catch {
      pins = [];
    }
    let changed = false;
    const nextModels = models.map((ref, index) => {
      if (typeof ref !== "string") return ref;
      const mapped = mapRef(ref);
      if (!mapped) return ref;
      const prefix = prefixOfBase.get(mapped.base)!;
      const pinned = pins[index];
      const connIds = connIdsOfBase.get(mapped.base) ?? [];
      let nextPin: string | null = pinned && connIds.includes(pinned) ? pinned : null;
      if (!nextPin && connIds.length === 1) nextPin = connIds[0];
      if (pins[index] !== nextPin) {
        pins[index] = nextPin;
        changed = true;
      }
      const nextRef = `${prefix}/${mapped.model}`;
      if (nextRef !== ref) changed = true;
      return nextRef;
    });
    if (!changed) continue;
    const padded = models.map((_, index) => pins[index] ?? null);
    db.run("UPDATE combos SET models = ?, model_connections = ?, updated_at = ? WHERE id = ?", [
      JSON.stringify(nextModels),
      JSON.stringify(padded),
      Date.now(),
      combo.id,
    ]);
  }

  for (const alias of db.query("SELECT alias, target FROM aliases").all() as { alias: string; target: string }[]) {
    const mapped = mapRef(alias.target);
    if (!mapped) continue;
    const nextTarget = `${prefixOfBase.get(mapped.base)!}/${mapped.model}`;
    db.run("UPDATE aliases SET target = ?, updated_at = ? WHERE alias = ?", [nextTarget, Date.now(), alias.alias]);
  }
}

// Free-Pi imports used to freeze the inference base URL into the connection.
// That host rejects the CLI token, so the stored value is dropped and the
// registry default (which follows the environment) applies again.
function clearLegacyFreePiBaseUrl(db: Database) {
  const rows = db
    .query("SELECT id, data FROM provider_connections WHERE provider = 'free-pi'")
    .all() as { id: string; data: string }[];
  for (const row of rows) {
    const data = parseJson(row.data);
    if (typeof data.baseUrl !== "string" || !/^https?:\/\/inference\.freepi\.ai\b/i.test(data.baseUrl.trim())) continue;
    delete data.baseUrl;
    db.run("UPDATE provider_connections SET data = ?, updated_at = ? WHERE id = ?", [
      JSON.stringify(data),
      Date.now(),
      row.id,
    ]);
  }
}

// Pasted Free-Pi keys are inference credentials. Rows created before the
// preset learned the inference host froze the account host into data; drop it
// so the inference default applies again. Proxies on other hosts stay put.
function moveFreePiApiKeysToInferenceHost(db: Database) {
  const account = FREEPI_ORIGIN.toLowerCase();
  const rows = db
    .query("SELECT id, data FROM provider_connections WHERE provider = 'free-pi'")
    .all() as { id: string; data: string }[];
  for (const row of rows) {
    const data = parseJson(row.data);
    if (data.importedFrom === "free-pi" || typeof data.baseUrl !== "string") continue;
    const base = normalizeBase(data.baseUrl.trim()).toLowerCase();
    if (base !== account && !base.startsWith(`${account}/`)) continue;
    delete data.baseUrl;
    db.run("UPDATE provider_connections SET data = ?, updated_at = ? WHERE id = ?", [
      JSON.stringify(data),
      Date.now(),
      row.id,
    ]);
  }
}

// Usage rows written before the price table knew upstream-decorated ids
// (deepseek-v4.1-flash-1017-free) carry cost_micro = 0. Recompute those from
// the stored tokens so historical totals match the current list prices.
function repricingUsageHistory(db: Database) {
  const rows = db
    .query(
      `SELECT id, provider, model, prompt_tokens, completion_tokens, cached_tokens
         FROM usage_history WHERE cost_micro = 0 AND model IS NOT NULL
           AND (prompt_tokens > 0 OR completion_tokens > 0)`
    )
    .all() as {
    id: number;
    provider: string | null;
    model: string;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
  }[];
  const update = db.prepare("UPDATE usage_history SET cost_micro = ? WHERE id = ?");
  for (const row of rows) {
    const price = basePricing(row.model);
    if (price.input === 0 && price.output === 0 && price.cached === 0) continue;
    const cost = costMicro(price, {
      prompt: row.prompt_tokens,
      completion: row.completion_tokens,
      cached: row.cached_tokens,
    });
    if (cost > 0) update.run(cost, row.id);
  }
}

const MIGRATIONS: Migration[] = [
  {
    key: "001-m0",
    sql: `
      CREATE TABLE settings (
        id                    INTEGER PRIMARY KEY CHECK (id = 1),
        require_login         INTEGER NOT NULL DEFAULT 1,
        password_hash         TEXT,
        locale                TEXT    NOT NULL DEFAULT 'en',
        theme                 TEXT    NOT NULL DEFAULT 'system' CHECK (theme IN ('light','dark','system')),
        sticky_limit          INTEGER NOT NULL DEFAULT 3,
        rtk_enabled           INTEGER NOT NULL DEFAULT 1,
        caveman_enabled       INTEGER NOT NULL DEFAULT 0,
        ponytail_mode         TEXT    NOT NULL DEFAULT 'off' CHECK (ponytail_mode IN ('off','lite','full','ultra')),
        custom_system_prompt  TEXT,
        headroom_enabled      INTEGER NOT NULL DEFAULT 0,
        headroom_url          TEXT,
        enable_translator     INTEGER NOT NULL DEFAULT 0,
        updated_at            INTEGER NOT NULL
      );
      INSERT INTO settings (id, updated_at)
        VALUES (1, CAST(strftime('%s','now') AS INTEGER) * 1000);

      CREATE TABLE provider_connections (
        id                  TEXT PRIMARY KEY,
        provider            TEXT NOT NULL,
        auth_type           TEXT NOT NULL CHECK (auth_type IN ('oauth','apikey','cookie')),
        name                TEXT,
        email               TEXT,
        priority            INTEGER NOT NULL DEFAULT 100,
        is_active           INTEGER NOT NULL DEFAULT 1,
        test_status         TEXT NOT NULL DEFAULT 'untested' CHECK (test_status IN ('untested','ok','failed')),
        last_error          TEXT,
        rate_limited_until  INTEGER,
        data                TEXT NOT NULL DEFAULT '{}',
        created_at          INTEGER NOT NULL,
        updated_at          INTEGER NOT NULL
      );
      CREATE INDEX idx_pc_provider_active ON provider_connections (provider, is_active);
      CREATE INDEX idx_pc_provider_priority ON provider_connections (provider, priority);

      CREATE TABLE api_keys (
        id               TEXT PRIMARY KEY,
        name             TEXT,
        key_lookup       TEXT NOT NULL UNIQUE,
        key_enc          TEXT NOT NULL,
        last4            TEXT,
        is_active        INTEGER NOT NULL DEFAULT 1,
        access_restricted INTEGER NOT NULL DEFAULT 0,
        access_allow     TEXT,
        last_used_at     INTEGER,
        created_at       INTEGER NOT NULL
      );
      CREATE INDEX idx_ak_lookup ON api_keys (key_lookup);

      CREATE TABLE usage_history (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        ts                INTEGER NOT NULL,
        provider          TEXT,
        model             TEXT,
        connection_id     TEXT REFERENCES provider_connections (id) ON DELETE SET NULL,
        api_key_id        TEXT REFERENCES api_keys (id) ON DELETE SET NULL,
        endpoint          TEXT,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens     INTEGER NOT NULL DEFAULT 0,
        cost_micro        INTEGER NOT NULL DEFAULT 0,
        status            TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','error','aborted')),
        meta              TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX idx_uh_ts ON usage_history (ts DESC);
      CREATE INDEX idx_uh_provider ON usage_history (provider);
      CREATE INDEX idx_uh_model ON usage_history (model);
      CREATE INDEX idx_uh_conn ON usage_history (connection_id);
    `,
  },
  {
    key: "002-m1",
    sql: `
      CREATE TABLE provider_nodes (
        id          TEXT PRIMARY KEY,
        type        TEXT NOT NULL CHECK (type IN ('openai','anthropic')),
        name        TEXT NOT NULL,
        prefix      TEXT NOT NULL UNIQUE,
        base_url    TEXT NOT NULL,
        data        TEXT NOT NULL DEFAULT '{}',
        is_active   INTEGER NOT NULL DEFAULT 1,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );

      CREATE TABLE combos (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL UNIQUE,
        kind        TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat','vision','audio')),
        strategy    TEXT NOT NULL DEFAULT 'fallback' CHECK (strategy IN ('fallback','roundrobin','smart','fusion')),
        models      TEXT NOT NULL DEFAULT '[]',
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX idx_combos_name ON combos (name);

      CREATE TABLE aliases (
        alias       TEXT PRIMARY KEY,
        target      TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );

      CREATE TABLE model_states (
        provider    TEXT NOT NULL,
        model       TEXT NOT NULL,
        disabled    INTEGER NOT NULL DEFAULT 0,
        overrides   TEXT NOT NULL DEFAULT '{}',
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (provider, model)
      );

      CREATE TABLE pricing_overrides (
        provider                     TEXT NOT NULL,
        model                        TEXT NOT NULL,
        input_micro_per_mtok         INTEGER,
        output_micro_per_mtok        INTEGER,
        cached_input_micro_per_mtok  INTEGER,
        updated_at                   INTEGER NOT NULL,
        PRIMARY KEY (provider, model)
      );

      CREATE TABLE usage_daily (
        date  TEXT PRIMARY KEY,
        data  TEXT NOT NULL
      );

      CREATE TABLE request_details (
        id            TEXT PRIMARY KEY,
        ts            INTEGER NOT NULL,
        provider      TEXT,
        model         TEXT,
        connection_id TEXT REFERENCES provider_connections (id) ON DELETE SET NULL,
        status        TEXT NOT NULL CHECK (status IN ('ok','error','aborted')),
        data          TEXT NOT NULL
      );
      CREATE INDEX idx_rd_ts ON request_details (ts DESC);
      CREATE INDEX idx_rd_conn ON request_details (connection_id);

      CREATE TABLE oauth_states (
        state         TEXT PRIMARY KEY,
        provider      TEXT NOT NULL,
        code_verifier TEXT,
        redirect_to   TEXT,
        expires_at    INTEGER NOT NULL
      );
      CREATE INDEX idx_os_expiry ON oauth_states (expires_at);

      CREATE INDEX idx_pc_provider ON provider_connections (provider);
    `,
  },
  {
    key: "003-m3",
    sql: `
      ALTER TABLE api_keys ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE settings ADD COLUMN default_keys_seeded INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE request_details ADD COLUMN usage_id INTEGER;
      CREATE INDEX idx_rd_usage ON request_details (usage_id);

      CREATE TABLE sticky_state (
        provider      TEXT NOT NULL,
        model         TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        hits          INTEGER NOT NULL DEFAULT 0,
        updated_at    INTEGER NOT NULL,
        PRIMARY KEY (provider, model)
      );
    `,
  },
  {
    key: "004-m4",
    sql: `
      CREATE TABLE quota_state (
        connection_id TEXT PRIMARY KEY REFERENCES provider_connections (id) ON DELETE CASCADE,
        provider      TEXT NOT NULL,
        data          TEXT NOT NULL DEFAULT '{}',
        fetched_at    INTEGER NOT NULL,
        error         TEXT
      );
    `,
  },
  {
    key: "005-m4-models",
    sql: `
      CREATE TABLE connection_models (
        connection_id TEXT PRIMARY KEY REFERENCES provider_connections (id) ON DELETE CASCADE,
        provider      TEXT NOT NULL,
        data          TEXT NOT NULL DEFAULT '[]',
        fetched_at    INTEGER NOT NULL,
        error         TEXT
      );
    `,
  },
  {
    key: "006-even-usage",
    sql: `ALTER TABLE settings ADD COLUMN even_usage INTEGER NOT NULL DEFAULT 1;`,
  },
  {
    key: "007-minimax-checkin",
    sql: `
      CREATE TABLE minimax_checkin_state (
        connection_id TEXT PRIMARY KEY REFERENCES provider_connections (id) ON DELETE CASCADE,
        provider      TEXT NOT NULL,
        outcome       TEXT NOT NULL,
        credit        REAL,
        streak        INTEGER,
        at            INTEGER NOT NULL,
        next_at       INTEGER NOT NULL,
        error         TEXT
      );
    `,
  },
  {
    key: "008-combo-model-connections",
    sql: `ALTER TABLE combos ADD COLUMN model_connections TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    key: "009-quota-headroom-routing",
    sql: `ALTER TABLE settings ADD COLUMN quota_headroom INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    key: "010-compatible-endpoint-prefixes",
    sql: "",
    run: backfillCompatiblePrefixes,
  },
  {
    key: "011-freepi-base-url",
    sql: "",
    run: clearLegacyFreePiBaseUrl,
  },
  {
    key: "012-freepi-apikey-base",
    sql: "",
    run: moveFreePiApiKeysToInferenceHost,
  },
  {
    key: "013-reprice-usage-history",
    sql: "",
    run: repricingUsageHistory,
  },
  {
    // Result of a spent OAuth state, so a pasted callback URL or a status poll
    // still gets the real outcome after the server restarts. Ephemeral: not
    // part of backups.
    key: "014-oauth-outcomes",
    sql: `
      CREATE TABLE oauth_outcomes (
        state         TEXT PRIMARY KEY,
        provider      TEXT NOT NULL,
        connection_id TEXT,
        error         TEXT,
        at            INTEGER NOT NULL
      );
    `,
  },
  {
    // Sequential key groups: the top-priority connection serves until it is
    // exhausted, then the next one takes over instead of round-robin rotation.
    key: "015-sequential-keys",
    sql: `ALTER TABLE provider_connections ADD COLUMN sequential INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    key: "016-settings-rea-allow",
    sql: `ALTER TABLE settings ADD COLUMN rea_allow_enabled INTEGER NOT NULL DEFAULT 0;`,
  },
];

export function runMigrations(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const applied = db.query("SELECT key FROM schema_migrations").all() as { key: string }[];
  const seen = new Set(applied.map((r) => r.key));
  for (const m of MIGRATIONS) {
    if (seen.has(m.key)) continue;
    db.transaction(() => {
      if (m.sql) db.exec(m.sql);
      if (m.run) m.run(db);
      db.run("INSERT INTO schema_migrations (key, value) VALUES (?, ?)", [m.key, String(Date.now())]);
    })();
    console.log(`[9deep-seek] migration applied: ${m.key}`);
  }
}
