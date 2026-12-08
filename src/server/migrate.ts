import type { Database } from "bun:sqlite";

const MIGRATIONS: { key: string; sql: string }[] = [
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
];

export function runMigrations(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const applied = db.query("SELECT key FROM schema_migrations").all() as { key: string }[];
  const seen = new Set(applied.map((r) => r.key));
  for (const m of MIGRATIONS) {
    if (seen.has(m.key)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.run("INSERT INTO schema_migrations (key, value) VALUES (?, ?)", [m.key, String(Date.now())]);
    })();
    console.log(`[9r-lite] migration applied: ${m.key}`);
  }
}
