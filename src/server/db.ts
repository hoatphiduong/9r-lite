import { Database } from "bun:sqlite";
import { join } from "node:path";
import { ALLOW_INSECURE_DEFAULTS, DATA_DIR, DEV_INITIAL_PASSWORD, INITIAL_PASSWORD } from "./config";
import { runMigrations } from "./migrate";
import { encryptSecret, generateApiKey, hmacHex } from "./crypto";

export const db = new Database(join(DATA_DIR, "9r-lite.sqlite"), { create: true });

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`);

runMigrations(db);

// The first login stores INITIAL_PASSWORD as the owner password, so a known
// default would become the permanent one.
{
  const row = db.query("SELECT password_hash FROM settings WHERE id = 1").get() as
    | { password_hash: string | null }
    | null;
  if (row && !row.password_hash && INITIAL_PASSWORD === DEV_INITIAL_PASSWORD && !ALLOW_INSECURE_DEFAULTS) {
    console.error(
      "[9deep-seek] refusing to start: INITIAL_PASSWORD is the built-in default and no owner password is set yet. " +
        "Set INITIAL_PASSWORD in .env, or ALLOW_INSECURE_DEFAULTS=1 for throwaway local runs."
    );
    process.exit(1);
  }
}

// First boot only: one ready-to-use key so the gateway works before any setup.
// If the owner deletes it, it is not recreated (default_keys_seeded stays 1).
{
  const row = db.query("SELECT default_keys_seeded FROM settings WHERE id = 1").get() as
    | { default_keys_seeded: number }
    | null;
  if (row && !row.default_keys_seeded) {
    const plaintext = generateApiKey();
    db.run(
      "INSERT INTO api_keys (id, name, key_lookup, key_enc, last4, is_default, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      [crypto.randomUUID(), "Default", hmacHex(plaintext), encryptSecret(plaintext), plaintext.slice(-4), Date.now()]
    );
    db.run("UPDATE settings SET default_keys_seeded = 1, updated_at = ? WHERE id = 1", [Date.now()]);
    console.log("[9deep-seek] seeded the default API key");
  }
}
