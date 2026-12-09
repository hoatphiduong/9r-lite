// Importing OAuth logins and shared CLI tokens that CLI tools already stored
// on this machine. The files are read locally; tokens are encrypted into
// provider_connections and never sent back to the dashboard. One import per
// CLI store: deleting the connection makes the login importable again.

import { Hono } from "hono";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { db } from "./db";
import { requireSession } from "./auth";
import { decryptSecret, encryptSecret } from "./crypto";
import { FREEPI_ORIGIN } from "./providers/registry";

type ParsedLogin = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  account?: string;
};

type CliDef = {
  id: string;
  label: string;
  provider: string;
  authType?: "oauth" | "apikey";
  file: (root: string) => string;
  parse: (json: any) => ParsedLogin | null;
};

export type CliScanItem = {
  id: string;
  label: string;
  provider: string;
  path: string;
  status: "available" | "imported" | "missing" | "invalid";
  account: string | null;
  expiresAt: number | null;
  message: string | null;
};

function jwtClaims(token: string): Record<string, any> {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

const jwtExp = (token?: string): number | null => {
  if (!token) return null;
  const exp = Number(jwtClaims(token).exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
};

const CLI_DEFS: CliDef[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    provider: "claude",
    file: (root) => join(root, ".claude", ".credentials.json"),
    parse: (json) => {
      const oauth = json?.claudeAiOauth;
      if (typeof oauth?.accessToken !== "string" || !oauth.accessToken) return null;
      return {
        accessToken: oauth.accessToken,
        refreshToken: typeof oauth.refreshToken === "string" ? oauth.refreshToken : undefined,
        expiresAt: Number(oauth.expiresAt) || Date.now() + 3600_000,
      };
    },
  },
  {
    id: "codex-cli",
    label: "OpenAI Codex CLI",
    provider: "codex",
    file: (root) => join(root, ".codex", "auth.json"),
    parse: (json) => {
      const tokens = json?.tokens ?? json;
      const accessToken = tokens?.access_token ?? tokens?.accessToken;
      if (typeof accessToken !== "string" || !accessToken) return null;
      const idToken = typeof tokens?.id_token === "string" ? tokens.id_token : undefined;
      const accountId =
        typeof tokens?.account_id === "string"
          ? tokens.account_id
          : jwtClaims(idToken ?? "")["https://api.openai.com/auth"]?.chatgpt_account_id;
      return {
        accessToken,
        refreshToken:
          typeof tokens?.refresh_token === "string"
            ? tokens.refresh_token
            : typeof tokens?.refreshToken === "string"
              ? tokens.refreshToken
              : undefined,
        expiresAt: jwtExp(accessToken) ?? jwtExp(idToken) ?? Date.now() + 30 * 60_000,
        account: typeof accountId === "string" ? accountId : undefined,
      };
    },
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    provider: "gemini",
    file: (root) => join(root, ".gemini", "oauth_creds.json"),
    parse: (json) => {
      if (typeof json?.access_token !== "string" || !json.access_token) return null;
      return {
        accessToken: json.access_token,
        refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : undefined,
        expiresAt: Number(json.expiry_date) || Date.now() + 3600_000,
      };
    },
  },
  {
    // The Free-Pi CLI stores a single shared bearer token (not OAuth); it stays
    // a bearer credential end to end and is only ever sent back to Free-Pi.
    id: "free-pi",
    label: "Free-Pi",
    provider: "free-pi",
    authType: "apikey",
    file: (root) =>
      process.env.FREEPI_CREDENTIALS_PATH || join(root, ".free-pi", "agent", "credentials.json"),
    parse: (json) => {
      const token = typeof json?.token === "string" ? json.token.trim() : "";
      if (!token) return null;
      return { accessToken: token, expiresAt: jwtExp(token) ?? Date.now() + 90 * 86_400_000 };
    },
  },
];

const importRoot = () => process.env.IMPORT_ROOT || homedir();

function importedCliIds(): Set<string> {
  const rows = db.query("SELECT data FROM provider_connections").all() as { data: string }[];
  const ids = new Set<string>();
  for (const row of rows) {
    try {
      const data = JSON.parse(row.data ?? "{}");
      if (typeof data.importedFrom === "string") ids.add(data.importedFrom);
    } catch {
      /* unreadable rows cannot claim an import */
    }
  }
  return ids;
}

export function scanCliLogins(): CliScanItem[] {
  const root = importRoot();
  const imported = importedCliIds();
  return CLI_DEFS.map((def) => {
    const path = def.file(root);
    const base: CliScanItem = {
      id: def.id,
      label: def.label,
      provider: def.provider,
      path,
      status: "missing",
      account: null,
      expiresAt: null,
      message: null,
    };
    if (!existsSync(path)) return base;
    try {
      const parsed = def.parse(JSON.parse(readFileSync(path, "utf8")));
      if (!parsed) {
        return { ...base, status: "invalid", message: "The file is there but the token fields are not." };
      }
      return {
        ...base,
        status: imported.has(def.id) ? "imported" : "available",
        account: parsed.account ?? null,
        expiresAt: parsed.expiresAt,
      };
    } catch {
      return { ...base, status: "invalid", message: "The credential file could not be read as JSON." };
    }
  });
}

export type ImportOutcome =
  | {
      ok: true;
      alreadyImported: boolean;
      refreshed?: boolean;
      item: { id: string; provider: string; name: string; authType: "oauth" | "apikey" };
    }
  | { ok: false; status: number; code: string; message: string };

// Re-read the CLI store and replace the stored credential when it changed.
async function refreshImportedToken(
  def: CliDef,
  row: { id: string; auth_type: string; data: string }
): Promise<boolean> {
  const path = def.file(importRoot());
  if (!existsSync(path)) return false;
  let parsed: ParsedLogin | null = null;
  try {
    parsed = def.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return false;
  }
  if (!parsed) return false;
  let data: Record<string, any>;
  try {
    data = JSON.parse(row.data ?? "{}");
  } catch {
    return false;
  }
  const stored = data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : data.accessEnc ? decryptSecret(data.accessEnc) : "";
  if (stored === parsed.accessToken) return false;
  if (def.id === "free-pi") {
    const rejected = await validateFreePiToken(parsed.accessToken);
    if (rejected) return false;
  }
  const next =
    row.auth_type === "apikey"
      ? { ...data, apiKeyEnc: encryptSecret(parsed.accessToken) }
      : {
          ...data,
          accessEnc: encryptSecret(parsed.accessToken),
          refreshEnc: parsed.refreshToken ? encryptSecret(parsed.refreshToken) : data.refreshEnc,
          expiresAt: parsed.expiresAt,
        };
  // Free-Pi imports follow the registry default, so a base URL frozen by an
  // older import must not pin the connection to a host that rejects the token.
  if (def.id === "free-pi") delete (next as Record<string, any>).baseUrl;
  db.run("UPDATE provider_connections SET data = ?, last_error = NULL, updated_at = ? WHERE id = ?", [
    JSON.stringify(next),
    Date.now(),
    row.id,
  ]);
  // The next quota read must use the new token, not the cached error.
  db.run("DELETE FROM quota_state WHERE connection_id = ?", [row.id]);
  return true;
}

// One authenticated call to /me proves the token is live before we store it.
// The message is user-facing and never echoes the token.
async function validateFreePiToken(token: string): Promise<string | null> {
  try {
    const res = await fetch(new URL("/me", `${FREEPI_ORIGIN}/`), {
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status === 401 || res.status === 403) {
      return "Free-Pi did not accept this token. Sign in with the Free-Pi CLI, then import again.";
    }
    if (!res.ok) return `Free-Pi answered HTTP ${res.status} while checking the token.`;
    return null;
  } catch {
    return "Could not reach Free-Pi to check the token. Confirm this machine can reach the API.";
  }
}

export async function importCliLogin(id: string): Promise<ImportOutcome> {
  const def = CLI_DEFS.find((d) => d.id === id);
  if (!def) return { ok: false, status: 404, code: "unknown_cli", message: "Unknown CLI tool." };
  const authType = def.authType ?? "oauth";

  const existing = db
    .query("SELECT id, provider, name, auth_type, data FROM provider_connections")
    .all() as { id: string; provider: string; name: string | null; auth_type: string; data: string }[];
  for (const row of existing) {
    try {
      if (JSON.parse(row.data ?? "{}").importedFrom !== def.id) continue;
    } catch {
      continue;
    }
    // The CLI may have rotated its token since the import (Free-Pi replaces it on
    // every sign-in), so a second import stores the token that is on disk now.
    const refreshed = await refreshImportedToken(def, row);
    return {
      ok: true,
      alreadyImported: true,
      ...(refreshed ? { refreshed: true } : {}),
      item: {
        id: row.id,
        provider: row.provider,
        name: row.name ?? def.label,
        authType: row.auth_type === "apikey" ? "apikey" : "oauth",
      },
    };
  }

  const path = def.file(importRoot());
  if (!existsSync(path)) {
    return { ok: false, status: 400, code: "cli_not_found", message: `${def.label} has not stored a login on this machine.` };
  }
  let parsed: ParsedLogin | null = null;
  try {
    parsed = def.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { ok: false, status: 400, code: "unreadable", message: "The credential file could not be read as JSON." };
  }
  if (!parsed) {
    return { ok: false, status: 400, code: "invalid_credentials", message: "The credential file did not have the expected token fields." };
  }
  if (def.id === "free-pi") {
    const rejected = await validateFreePiToken(parsed.accessToken);
    if (rejected) return { ok: false, status: 400, code: "token_rejected", message: rejected };
  }

  const connectionId = crypto.randomUUID();
  const now = Date.now();
  const name = `${def.label} (imported)`;
  const data =
    authType === "apikey"
      ? {
          kind: "apikey",
          apiKeyEnc: encryptSecret(parsed.accessToken),
          importedFrom: def.id,
        }
      : {
          kind: "oauth",
          accessEnc: encryptSecret(parsed.accessToken),
          refreshEnc: parsed.refreshToken ? encryptSecret(parsed.refreshToken) : undefined,
          expiresAt: parsed.expiresAt,
          account: parsed.account,
          importedFrom: def.id,
        };
  db.run(
    `INSERT INTO provider_connections
       (id, provider, auth_type, name, priority, is_active, test_status, data, created_at, updated_at)
     VALUES (?, ?, ?, ?, 100, 1, 'untested', ?, ?, ?)`,
    [connectionId, def.provider, authType, name, JSON.stringify(data), now, now]
  );
  return { ok: true, alreadyImported: false, item: { id: connectionId, provider: def.provider, name, authType } };
}

export const importRoutes = new Hono();
importRoutes.use("*", requireSession);

importRoutes.get("/scan", (c) => c.json({ items: scanCliLogins() }));

importRoutes.post("/:id", async (c) => {
  const outcome = await importCliLogin(c.req.param("id"));
  if (!outcome.ok) {
    return c.json({ error: outcome.code, message: outcome.message }, outcome.status as any);
  }
  return c.json(
    { item: outcome.item, alreadyImported: outcome.alreadyImported, refreshed: outcome.refreshed === true },
    outcome.alreadyImported ? 200 : 201
  );
});
