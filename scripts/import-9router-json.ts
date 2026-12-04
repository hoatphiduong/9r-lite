// One-shot import of OAuth connections from an original 9Router JSON backup.
// Run from 9r-lite so Bun loads .env (APP_SECRET must match the server):
//   bun scripts/import-9router-json.ts <backup.json> --provider <id> [--active-only] [--dry-run]

import { readFileSync } from "node:fs";
import { db } from "../src/server/db";
import { encryptSecret, decryptSecret } from "../src/server/crypto";
import { getProvider } from "../src/server/providers/registry";

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx > 0 ? process.argv[idx + 1] : undefined;
}

const file = process.argv[2];
const providerId = argValue("--provider") ?? "";
const activeOnly = process.argv.includes("--active-only");
const dryRun = process.argv.includes("--dry-run");

if (!file || !providerId) {
  console.error("usage: bun scripts/import-9router-json.ts <backup.json> --provider <id> [--active-only] [--dry-run]");
  process.exit(1);
}
const def = getProvider(providerId);
if (!def?.oauth) {
  console.error(`"${providerId}" is not an OAuth provider in this build.`);
  process.exit(1);
}

const maskEmail = (email: string) => email.replace(/^(.).*(@.*)$/, "$1***$2");

const backup = JSON.parse(readFileSync(file, "utf8")) as { providerConnections?: Record<string, any>[] };
const rows = (backup.providerConnections ?? []).filter((c) => c?.provider === providerId);
if (!rows.length) {
  console.error(`No "${providerId}" connections in ${file}.`);
  process.exit(1);
}

let imported = 0;
let inactive = 0;
let skipped = 0;
const now = Date.now();

for (const row of rows) {
  const access = typeof row.accessToken === "string" ? row.accessToken : "";
  if (!access) {
    skipped++;
    continue;
  }
  const active = row.isActive !== false;
  if (!active) inactive++;
  if (activeOnly && !active) continue;

  const email = typeof row.email === "string" ? row.email : "";
  if (email && db.query("SELECT 1 FROM provider_connections WHERE provider = ? AND email = ?").get(providerId, email)) {
    skipped++;
    continue;
  }

  const expiresAt =
    typeof row.expiresAt === "number" ? row.expiresAt : Date.parse(String(row.expiresAt ?? "")) || 0;
  const data = {
    kind: "oauth",
    accessEnc: encryptSecret(access),
    refreshEnc: typeof row.refreshToken === "string" && row.refreshToken ? encryptSecret(row.refreshToken) : undefined,
    expiresAt,
    account: email || (typeof row.name === "string" && row.name ? row.name : undefined),
  };
  const name =
    typeof row.name === "string" && row.name.trim()
      ? row.name.trim().slice(0, 80)
      : `${def.label}${imported ? ` #${imported + 1}` : ""}`;
  const priority = typeof row.priority === "number" && row.priority >= 1 ? Math.round(row.priority) : 100;

  console.log(
    `  ${active ? "active  " : "inactive"} ${maskEmail(email) || "(no email)"}  expires ${expiresAt ? new Date(expiresAt).toISOString() : "unknown"}`
  );
  if (dryRun) continue;

  db.run(
    `INSERT INTO provider_connections
       (id, provider, auth_type, name, email, priority, is_active, test_status, data, created_at, updated_at)
     VALUES (?, ?, 'oauth', ?, ?, ?, ?, 'untested', ?, ?, ?)`,
    [crypto.randomUUID(), providerId, name, email || null, priority, active ? 1 : 0, JSON.stringify(data), now, now]
  );
  imported++;
}

if (!dryRun) {
  const check = db
    .query("SELECT data FROM provider_connections WHERE provider = ? ORDER BY created_at DESC LIMIT 1")
    .get(providerId) as { data: string } | null;
  const keyOk = !!check && decryptSecret(JSON.parse(check.data).accessEnc).length > 0;
  if (!keyOk) {
    console.error("Encryption self-check failed; was the script run with the server's .env?");
    process.exit(1);
  }
}

console.log(
  `${dryRun ? "would import" : "imported"} ${dryRun ? rows.filter((r) => !activeOnly || r.isActive !== false).length : imported} ` +
    `connection(s) for ${providerId} (${inactive} inactive were in the backup; ${skipped} skipped as duplicate/unreadable).`
);
