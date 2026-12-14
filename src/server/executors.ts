// Upstream executors: turn a (connection, target) into a signed HTTP request.

import { FREEPI_ORIGIN, getProvider, type WireFormat } from "./providers/registry";
import { decryptSecret } from "./crypto";
import { ensureFreshToken } from "./oauth";
import { nodeFor, type ConnRow } from "./router";
import { geminiUrl } from "./translate/openai-gemini";
import { fetchAntigravityGrants, grantAdjustedUpstream } from "./antigravity";

export type Exec = {
  provider: string; // registry id, 'openai-compatible' or 'node:<prefix>'
  format: WireFormat;
  model: string;
  url: string;
  headers: Record<string, string>;
  apiKey?: string; // gemini query key
  connectionId: string;
  label: string;
  project?: string; // antigravity loadCodeAssist project
  streamOnly?: boolean; // request SSE even for JSON clients, then aggregate
};

function dataOf(conn: ConnRow): Record<string, any> {
  try {
    return JSON.parse(conn.data);
  } catch {
    return {};
  }
}

export async function buildExec(
  conn: ConnRow,
  target: { provider: string; model: string },
  stream: boolean
): Promise<Exec> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: stream ? "text/event-stream" : "application/json",
  };

  if (target.provider.startsWith("node:")) {
    const prefix = target.provider.slice(5);
    const node = nodeFor(prefix);
    if (!node) throw new Error(`Node “${prefix}” is missing or inactive.`);
    const data = node.data ? (JSON.parse(node.data) as Record<string, any>) : {};
    const key = data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
    const base = node.base_url.replace(/\/+$/, "");
    if (node.type === "anthropic") {
      headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
      return { provider: target.provider, format: "anthropic", model: target.model, url: `${base}/v1/messages`, headers, connectionId: node.id, label: node.name };
    }
    headers.authorization = `Bearer ${key}`;
    return { provider: target.provider, format: "openai", model: target.model, url: `${base}/chat/completions`, headers, connectionId: node.id, label: node.name };
  }

  if (target.provider === "openai-compatible") {
    const data = dataOf(conn);
    const key = data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
    const base = String(data.baseUrl ?? "").replace(/\/+$/, "");
    if (!base) throw new Error("Connection is missing its base URL.");
    headers.authorization = `Bearer ${key}`;
    return { provider: "openai-compatible", format: "openai", model: target.model, url: `${base}/chat/completions`, headers, connectionId: conn.id, label: conn.name ?? "OpenAI-compatible" };
  }

  const def = getProvider(target.provider);
  if (!def) throw new Error(`Unknown provider “${target.provider}”.`);
  const data = dataOf(conn);
  const importedFreePi = def.id === "free-pi" && data.importedFrom === "free-pi";
  if (def.id === "free-pi" && !importedFreePi) {
    const key = data.apiKeyEnc ? decryptSecret(data.apiKeyEnc) : "";
    const base = String(data.baseUrl || def.baseUrl).replace(/\/+$/, "");
    headers.authorization = `Bearer ${key}`;
    return {
      provider: def.id,
      format: "openai",
      model: target.model,
      url: `${base}/chat/completions`,
      headers,
      connectionId: conn.id,
      label: conn.name ?? def.label,
      // Free-Pi answers non-stream requests only once the whole completion is
      // generated, which trips the header timeout on long answers. Ask for SSE
      // and aggregate for JSON clients instead.
      streamOnly: true,
    };
  }
  for (const [k, v] of Object.entries(def.headers ?? {})) headers[k] = v;

  let token: string;
  let customBase = "";
  if (conn.auth_type === "oauth") {
    token = await ensureFreshToken(conn);
  } else {
    if (!data.apiKeyEnc) throw new Error("Connection has no API key; re-create it.");
    token = decryptSecret(data.apiKeyEnc);
    customBase = String(data.baseUrl ?? "").replace(/\/+$/, "");
  }
  const base = importedFreePi ? `${FREEPI_ORIGIN}/v1` : customBase || def.baseUrl.replace(/\/+$/, "");

  if (def.format === "codex") {
    const data = dataOf(conn);
    headers.authorization = `Bearer ${token}`;
    if (data.account) headers["chatgpt-account-id"] = String(data.account);
    headers["originator"] = "codex_cli_rs";
    headers["openai-beta"] = "responses=experimental";
    return {
      provider: def.id,
      format: "codex",
      model: target.model,
      url: `${base}/responses`,
      headers,
      connectionId: conn.id,
      label: conn.name ?? def.label,
      streamOnly: true,
    };
  }
  if (def.format === "kiro") {
    headers.authorization = `Bearer ${token}`;
    return {
      provider: def.id,
      format: "kiro",
      model: target.model,
      url: `${base}/generateAssistantResponse`,
      headers,
      connectionId: conn.id,
      label: conn.name ?? def.label,
      streamOnly: true,
    };
  }
  if (def.format === "antigravity") {
    const data = dataOf(conn);
    // An empty project id would leave Google answering a delayed, detail-free
    // 429; fail fast with the reason instead.
    const project = typeof data.project === "string" ? data.project.trim() : "";
    if (!project) {
      throw new Error(
        "This Antigravity account has no Cloud Code project yet. Sign in to the Antigravity IDE once with it, then reconnect the account."
      );
    }
    headers.authorization = `Bearer ${token}`;
    // Cloud Code buckets requests by client; without the IDE UA even valid
    // entity ids answer "Requested entity was not found."
    headers["user-agent"] = def.headers?.["user-agent"] ?? "antigravity/hub/2.33.0 darwin/arm64";
    // Plans differ in which effort tier of an entity they grant (…-high but
    // not …-medium), so resolve the catalog id against the account's real list.
    const configured = def.models.find((m) => m.id === target.model)?.upstreamModelId ?? target.model;
    const grants = await fetchAntigravityGrants(conn.id, token, project);
    return {
      provider: def.id,
      format: "antigravity",
      model: grantAdjustedUpstream(configured, grants),
      url: `${base}/v1internal:streamGenerateContent?alt=sse`,
      headers,
      connectionId: conn.id,
      label: conn.name ?? def.label,
      project,
      streamOnly: true,
    };
  }
  if (def.format === "anthropic") {
    if (conn.auth_type === "oauth") headers.authorization = `Bearer ${token}`;
    else headers["x-api-key"] = token;
    return { provider: def.id, format: "anthropic", model: target.model, url: base, headers, connectionId: conn.id, label: conn.name ?? def.label };
  }
  if (def.format === "gemini") {
    if (conn.auth_type === "oauth") {
      headers.authorization = `Bearer ${token}`;
      return { provider: def.id, format: "gemini", model: target.model, url: geminiUrl(base, target.model, stream), headers, connectionId: conn.id, label: conn.name ?? def.label };
    }
    return {
      provider: def.id,
      format: "gemini",
      model: target.model,
      url: geminiUrl(base, target.model, stream, token),
      headers,
      connectionId: conn.id,
      label: conn.name ?? def.label,
    };
  }
  headers.authorization = `Bearer ${token}`;
  return {
    provider: def.id,
    format: "openai",
    model: target.model,
    url: `${base}/chat/completions`,
    headers,
    connectionId: conn.id,
    label: conn.name ?? def.label,
    ...(def.id === "free-pi" ? { streamOnly: true } : {}),
  };
}

/** Strip credential-bearing query parameters before a URL is logged or stored. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const name of [...parsed.searchParams.keys()]) {
      if (/^(key|api_key|apikey|access_token|token)$/i.test(name)) parsed.searchParams.set(name, "REDACTED");
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

export class UpstreamTimeoutError extends Error {}

const UPSTREAM_TIMEOUT_MS = Math.max(1_000, Number(process.env.UPSTREAM_TIMEOUT_MS ?? 120_000));

export async function callUpstream(exec: Exec, body: unknown, signal: AbortSignal): Promise<Response> {
  // The timeout only bounds the wait for response headers. Once they arrive the
  // body may stream for as long as the client stays connected.
  const controller = new AbortController();
  const abortFromClient = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener("abort", abortFromClient, { once: true });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, UPSTREAM_TIMEOUT_MS);

  try {
    return await fetch(exec.url, {
      method: "POST",
      headers: exec.headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut && !signal.aborted) {
      throw new UpstreamTimeoutError(`Upstream did not respond within ${UPSTREAM_TIMEOUT_MS}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
