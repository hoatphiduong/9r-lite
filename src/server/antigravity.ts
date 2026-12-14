// Antigravity grants: fetchAvailableModels is the account's real entity list.
// Tier suffixes vary per plan (an account may be granted claude-opus-5-5-high
// but not -medium), so a base catalog id resolves to whichever granted entity
// shares its family. The list is cached per connection and reused both for
// chat-time model resolution and for explaining "Requested entity was not
// found." when nothing in the family is granted.

import { getProvider } from "./providers/registry";
import { splitEffort } from "./translate/openai-antigravity";

const GRANT_TTL_MS = Math.max(0, Number(process.env.ANTIGRAVITY_GRANTS_TTL_MS ?? 10 * 60_000));
const GRANT_TIMEOUT_MS = Math.max(500, Number(process.env.ANTIGRAVITY_GRANTS_TIMEOUT_MS ?? 4_000));

type Entry = { at: number; ids: string[] | null };

const cache = new Map<string, Entry>();

const TIERS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function splitTier(id: string): { family: string; tier: string | null } {
  for (const tier of TIERS) {
    if (id.endsWith(`-${tier}`)) return { family: id.slice(0, -(tier.length + 1)), tier };
  }
  return { family: id, tier: null };
}

// Google exposes some generations under a "-tiered" family name (the IDE sends
// "gemini-3.8-flash-tiered" where older plans see "gemini-3.8-flash-high"), so
// family comparison ignores that suffix.
function familyKey(id: string): string {
  return splitTier(id).family.replace(/-tiered$/, "");
}

export function rememberAntigravityGrants(connectionId: string, ids: string[]): void {
  cache.set(connectionId, { at: Date.now(), ids });
}

function grantedIds(json: any): string[] | null {
  const models = json?.models;
  if (!models || typeof models !== "object") return null;
  return Object.keys(models).filter(
    (id) => !models[id]?.isInternal && !id.includes("-disabled") && !id.startsWith("tab_")
  );
}

export async function fetchAntigravityGrants(
  connectionId: string,
  token: string,
  project: string,
  force = false
): Promise<string[] | null> {
  const hit = cache.get(connectionId);
  if (!force && hit && Date.now() - hit.at <= GRANT_TTL_MS) return hit.ids;
  const def = getProvider("antigravity");
  const base = (def?.baseUrl ?? "https://daily-cloudcode-pa.googleapis.com").replace(/\/+$/, "");
  const url = process.env.PROVIDER_ANTIGRAVITY_AVAILABLE_MODELS_URL || `${base}/v1internal:fetchAvailableModels`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": def?.headers?.["user-agent"] ?? "antigravity/hub/2.33.0 darwin/arm64",
    "x-request-source": "local",
    "x-client-name": "antigravity",
    "x-client-version": "2.33.0",
  };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(project ? { project } : {}),
      signal: AbortSignal.timeout(GRANT_TIMEOUT_MS),
    });
    const ids = res.ok ? grantedIds(await res.json()) : null;
    cache.set(connectionId, { at: Date.now(), ids });
    return ids;
  } catch {
    cache.set(connectionId, { at: Date.now(), ids: null });
    return null;
  }
}

/**
 * Rewrite "claude-opus-5-5-medium(medium)" to the granted entity of the same
 * family ("claude-opus-5-5-high(high)") when the configured one is missing.
 * Unknown grants keep the configured id: the upstream 404 is then explained
 * by antigravityEntityErrorMessage with the account's real list.
 */
export function grantAdjustedUpstream(upstream: string, grants: string[] | null): string {
  if (!grants || grants.length === 0) return upstream;
  const { wireModel, level } = splitEffort(upstream);
  if (grants.includes(wireModel)) return upstream;
  const family = familyKey(wireModel);
  const candidates = grants.filter((id) => id !== wireModel && familyKey(id) === family);
  if (candidates.length === 0) return upstream;
  const preference = [level, "high", "max", "xhigh", "medium", "low", "minimal"].filter(
    (tier): tier is string => !!tier
  );
  let pick = candidates[0];
  for (const tier of preference) {
    const match = candidates.find((id) => splitTier(id).tier === tier);
    if (match) {
      pick = match;
      break;
    }
  }
  // A tier-less entity ("gemini-3.8-flash-tiered") still takes the effort via
  // thinkingConfig, so keep the requested level when the id carries none.
  const finalLevel = splitTier(pick).tier ?? level;
  return finalLevel ? `${pick}(${finalLevel})` : pick;
}

export async function antigravityEntityErrorMessage(
  message: string,
  connectionId: string,
  token: string,
  project: string,
  model: string
): Promise<string> {
  const { wireModel } = splitEffort(model);
  const grants = await fetchAntigravityGrants(connectionId, token, project, true);
  if (!grants) return message;
  if (grants.length === 0) {
    return `${message} This Antigravity account lists no granted models; check that its Cloud Code project is provisioned.`;
  }
  const family = familyKey(wireModel);
  const sameFamily = grants.filter((id) => familyKey(id) === family);
  if (sameFamily.length === 0) {
    return `${message} Cloud Code did not resolve “${wireModel}” because this account is granted only: ${grants.join(", ")}. No “${family}” model is granted to it yet.`;
  }
  return `${message} Cloud Code did not resolve “${wireModel}”; this account's granted “${family}” models: ${sameFamily.join(", ")}.`;
}
