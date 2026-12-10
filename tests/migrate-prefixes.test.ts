import { Database } from "bun:sqlite";
import { runMigrations } from "../src/server/migrate";

const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) throw new Error(`${name}: ${JSON.stringify(detail)}`);
  console.log(`ok ${name}`);
};

const db = new Database(":memory:");
runMigrations(db);
// Rewind to the pre-prefix schema state: drop the applied marker and add
// legacy rows the migration has to backfill.
db.run("DELETE FROM schema_migrations WHERE key = '010-compatible-endpoint-prefixes'");

const now = Date.now();
const insertConn = (id: string, name: string, base: string, data: Record<string, unknown> = {}) =>
  db.run(
    `INSERT INTO provider_connections (id, provider, auth_type, name, priority, is_active, test_status, data, created_at, updated_at)
     VALUES (?, 'openai-compatible', 'apikey', ?, 100, 1, 'ok', ?, ?, ?)`,
    [id, name, JSON.stringify({ baseUrl: base, ...data }), now, now]
  );

insertConn("conn-a", "Vendor A", "https://a.example/v1");
insertConn("conn-b1", "Vendor B", "https://b.example/v1");
insertConn("conn-b2", "Vendor B #2", "https://b.example/v1");
insertConn("conn-c", "Kept", "https://c.example/v1", { prefix: "kept" });

const insertModels = (connId: string, ids: string[]) =>
  db.run(
    `INSERT INTO connection_models (connection_id, provider, data, fetched_at, error) VALUES (?, 'openai-compatible', ?, ?, NULL)`,
    [connId, JSON.stringify(ids.map((id) => ({ id }))), now]
  );
insertModels("conn-a", ["solo-model", "dual-model"]);
insertModels("conn-b1", ["shared-model", "dual-model"]);
insertModels("conn-b2", ["shared-model", "dual-model"]);
insertModels("conn-c", ["kept-model"]);

const insertCombo = (id: string, name: string, models: string[], pins: (string | null)[] = []) =>
  db.run(
    `INSERT INTO combos (id, name, kind, strategy, models, model_connections, created_at, updated_at)
     VALUES (?, ?, 'chat', 'fallback', ?, ?, ?, ?)`,
    [id, name, JSON.stringify(models), JSON.stringify(pins), now, now]
  );
insertCombo("combo-1", "legacy-combo", [
  "openai-compatible/solo-model",
  "shared-model",
  "openai-compatible/dual-model",
  "dual-model",
]);
insertCombo("combo-2", "vendor-b", ["shared-model"]); // reserves the name vendor-b

db.run("INSERT INTO aliases (alias, target, created_at, updated_at) VALUES ('legacy-alias', 'openai-compatible/solo-model', ?, ?)", [now, now]);
db.run("INSERT INTO aliases (alias, target, created_at, updated_at) VALUES ('dual-alias', 'openai-compatible/dual-model', ?, ?)", [now, now]);

runMigrations(db);

const dataOf = (id: string) => JSON.parse((db.query("SELECT data FROM provider_connections WHERE id = ?").get(id) as any).data);
check("legacy endpoint gets a name-derived prefix", dataOf("conn-a").prefix === "vendor-a", dataOf("conn-a"));
check("all key rows of one base URL share the prefix", dataOf("conn-b1").prefix === "vendor-b-conn" && dataOf("conn-b1").prefix === dataOf("conn-b2").prefix, {
  b1: dataOf("conn-b1"),
  b2: dataOf("conn-b2"),
});
check("existing valid prefixes are preserved", dataOf("conn-c").prefix === "kept", dataOf("conn-c"));
check("backfill keeps the encrypted key untouched", typeof dataOf("conn-a").apiKeyEnc === "undefined", dataOf("conn-a"));

const combo = db.query("SELECT models, model_connections FROM combos WHERE id = 'combo-1'").get() as any;
const comboModels = JSON.parse(combo.models);
const comboPins = JSON.parse(combo.model_connections);
check(
  "explicit compatible refs are rewritten to the endpoint prefix",
  comboModels[0] === "vendor-a/solo-model",
  comboModels
);
check(
  "unambiguous bare refs are rewritten with the endpoint prefix",
  comboModels[1] === dataOf("conn-b1").prefix + "/shared-model",
  comboModels
);
check(
  "refs present on two endpoints stay untouched",
  comboModels[2] === "openai-compatible/dual-model" && comboModels[3] === "dual-model",
  comboModels
);
check("a single-key endpoint pins its only connection", comboPins[0] === "conn-a", comboPins);
check("multi-key endpoints leave the pin unset", comboPins[1] === null && comboPins[2] === null && comboPins[3] === null, comboPins);

const alias = db.query("SELECT target FROM aliases WHERE alias = 'legacy-alias'").get() as any;
const dualAlias = db.query("SELECT target FROM aliases WHERE alias = 'dual-alias'").get() as any;
check("alias targets are rewritten like combo refs", alias.target === "vendor-a/solo-model", alias);
check("ambiguous alias targets stay untouched", dualAlias.target === "openai-compatible/dual-model", dualAlias);

const rerun = db.query("SELECT key FROM schema_migrations WHERE key = '010-compatible-endpoint-prefixes'").get() as any;
check("migration is recorded once applied", !!rerun);
runMigrations(db);
check("re-running migrations is a no-op", dataOf("conn-a").prefix === "vendor-a");

// Free-Pi pasted inference keys froze the account host; migration 012 drops
// that base so the inference default applies, while imports and proxies stay.
db.run("DELETE FROM schema_migrations WHERE key = '012-freepi-apikey-base'");
const insertFreePi = (id: string, data: Record<string, unknown>) =>
  db.run(
    `INSERT INTO provider_connections (id, provider, auth_type, name, priority, is_active, test_status, data, created_at, updated_at)
     VALUES (?, 'free-pi', 'apikey', ?, 100, 1, 'ok', ?, ?, ?)`,
    [id, id, JSON.stringify(data), now, now]
  );
insertFreePi("fp-pasted", { baseUrl: "https://api.freepi.ai/v1", apiKeyEnc: "enc" });
insertFreePi("fp-proxy", { baseUrl: "https://proxy.example/v1", apiKeyEnc: "enc" });
insertFreePi("fp-imported", { baseUrl: "https://api.freepi.ai/v1", apiKeyEnc: "enc", importedFrom: "free-pi" });
runMigrations(db);
check("pasted free-pi rows drop the account host base", dataOf("fp-pasted").baseUrl === undefined, dataOf("fp-pasted"));
check("proxied free-pi rows keep their base", dataOf("fp-proxy").baseUrl === "https://proxy.example/v1", dataOf("fp-proxy"));
check("imported free-pi rows keep their stored base", dataOf("fp-imported").baseUrl === "https://api.freepi.ai/v1", dataOf("fp-imported"));

// Usage rows written before the price table knew decorated upstream ids carry
// cost 0; migration 013 reprices them from their stored tokens.
db.run("DELETE FROM schema_migrations WHERE key = '013-reprice-usage-history'");
db.run(
  `INSERT INTO usage_history (ts, provider, model, endpoint, prompt_tokens, completion_tokens, cached_tokens, cost_micro, status)
   VALUES (?, 'openai-compatible', 'deepseek/deepseek-v4.1-flash-1017-free', '/v1/chat/completions', 1000000, 1000000, 0, 0, 'ok')`,
  [now]
);
db.run(
  `INSERT INTO usage_history (ts, provider, model, endpoint, prompt_tokens, completion_tokens, cached_tokens, cost_micro, status)
   VALUES (?, 'openai-compatible', 'mystery-model-x', '/v1/chat/completions', 1000000, 1000000, 0, 0, 'ok')`,
  [now]
);
runMigrations(db);
const priced = db.query("SELECT cost_micro FROM usage_history WHERE model LIKE '%deepseek-v4.1-flash%'").get() as any;
const unpriced = db.query("SELECT cost_micro FROM usage_history WHERE model = 'mystery-model-x'").get() as any;
check("repricing fills cost for decorated known ids", priced?.cost_micro === 1_370_000, priced);
check("repricing leaves unknown models at zero", unpriced?.cost_micro === 0, unpriced);

db.close();
console.log("migrate-prefixes PASS");
