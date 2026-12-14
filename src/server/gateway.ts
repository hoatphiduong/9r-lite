// The /v1 gateway: OpenAI chat completions + Anthropic messages + models.
// Everything normalizes to the hub format (OpenAI chat), is routed through
// alias/combo/provider resolution with per-account fallback, and is translated
// back to whatever the client speaks.

import { Hono } from "hono";
import { db } from "./db";
import { getSettings, requireSession } from "./auth";
import { hmacHex } from "./crypto";
import {
  availableNow,
  clearCooldown,
  cooldownFor,
  connectionsFor,
  connPrefix,
  executableTargets,
  markCooldown,
  noteSticky,
  orderedConnections,
  planFor,
  quotaExhausted,
  shouldFallback,
  TRANSPORT_COOLDOWN_MS,
  type ConnRow,
} from "./router";
import { buildExec, callUpstream, redactUrl, UpstreamTimeoutError, type Exec } from "./executors";
import { applyTokenSavers } from "./token-saver";
import { compressionMode } from "./compression";
import { estimatedUsage, recordRequestDetail, recordUsage, type UsageStatus } from "./usage";
import { storeGroqRateLimits } from "./quota";
import { estimateMessagesTokens, sseStream, SSE_HEADERS, type Usage } from "./translate/sse";
import {
  claudeResponseToOpenAI,
  claudeToOpenAIRequest,
  openAIResponseToClaude,
  openAIToClaudeRequest,
} from "./translate/openai-claude";
import { geminiResponseToOpenAI, openAIToGeminiRequest } from "./translate/openai-gemini";
import { codexChunks, openAIToCodexRequest } from "./translate/openai-codex";
import { kiroChunks, openAIToKiroRequest } from "./translate/openai-kiro";
import { antigravityChunks, openAIToAntigravityRequest } from "./translate/openai-antigravity";
import { antigravityEntityErrorMessage } from "./antigravity";
import {
  aggregateChunks,
  claudeChunks,
  geminiChunks,
  openAIChunks,
  openAIChunksToClaudeEvents,
  type ChunkState,
} from "./translate/stream";
import { PROVIDERS } from "./providers/registry";

type Any = Record<string, any>;
type ClientFormat = "openai" | "claude";

const oaiError = (message: string, status: number, code = "api_error", type = "api_error") =>
  Response.json({ error: { message, type, code } }, { status });

function clientError(format: ClientFormat, status: number, message: string, code?: string) {
  if (format === "claude") {
    const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 429 ? "rate_limit_error" : "api_error";
    return Response.json({ type: "error", error: { type, message } }, { status });
  }
  const type = status === 401 || status === 403 || status === 404 || status === 400 ? "invalid_request_error" : "api_error";
  return oaiError(message, status, code, type);
}

type AuthResult = { ok: true; keyId: string | null; allow: string[] | null } | { ok: false; response: Response };
type KeyRow = { id: string; is_active: number; access_restricted: number; access_allow: string | null; last_used_at: number | null };

function authenticate(c: { req: { header: (n: string) => string | undefined } }, format: ClientFormat): AuthResult {
  const settings = getSettings();
  const auth = c.req.header("authorization") || "";
  const key =
    auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? (c.req.header("x-api-key") || "").trim();

  let row: KeyRow | null = null;
  if (key) {
    row = db
      .query("SELECT id, is_active, access_restricted, access_allow, last_used_at FROM api_keys WHERE key_lookup = ?")
      .get(hmacHex(key)) as KeyRow | null;
  }

  if (settings.require_login) {
    if (!key) return { ok: false, response: clientError(format, 401, "Missing API key. Send Authorization: Bearer <key> or x-api-key.", "missing_api_key") };
    if (!row || !row.is_active) return { ok: false, response: clientError(format, 401, "Invalid API key.", "invalid_api_key") };
  }
  if (!row || !row.is_active) return { ok: true, keyId: null, allow: null };

  const lastUsed = row.last_used_at ?? 0;
  const now = Date.now();
  if (now - lastUsed >= 60_000) {
    db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [now, row.id]);
  }
  let allow: string[] | null = null;
  if (row.access_restricted) {
    try {
      allow = JSON.parse(row.access_allow ?? "[]");
    } catch {
      allow = [];
    }
  }
  return { ok: true, keyId: row.id, allow };
}

function allowedByKey(allow: string[] | null, requested: string, plan: ReturnType<typeof planFor>): boolean {
  if (!allow) return true;
  if (allow.includes(requested)) return true;
  if (plan.targets.length === 0) return false;
  return plan.targets.every((t) => {
    // A prefix-scoped model is only covered by its own public id; the same
    // upstream model on another endpoint must not inherit the permission.
    if (t.prefix) return allow.includes(`${t.prefix}/${t.model}`);
    return allow.includes(`${t.provider}/${t.model}`) || allow.includes(t.model);
  });
}

// ---------------------------------------------------------------- guardrails
// A single-user gateway still needs bounds: an oversized body, a runaway client
// or a pile of parallel requests would otherwise exhaust memory and starve the
// accounts that still have quota. All three limits are env-tunable; 0 disables.

const MAX_BODY_BYTES = Math.max(1_024, Number(process.env.MAX_BODY_BYTES ?? 8 * 1024 * 1024));
const RATE_LIMIT_PER_MIN = Math.max(0, Number(process.env.GATEWAY_RATE_LIMIT ?? 300));
const MAX_CONCURRENCY = Math.max(0, Number(process.env.GATEWAY_MAX_CONCURRENCY ?? 32));

// Free-Pi (and similar gateways) answer transient 502/503s under bursts; one
// quick retry on the same account usually lands on a healthy backend.
const TRANSIENT_UPSTREAM = new Set([502, 503]);
const TRANSIENT_RETRY_DELAY_MS = Math.max(0, Number(process.env.UPSTREAM_RETRY_DELAY_MS ?? 400));
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const hits = new Map<string, number[]>();
let inFlight = 0;

function rateLimited(bucket: string): boolean {
  if (RATE_LIMIT_PER_MIN <= 0) return false;
  const now = Date.now();
  const list = (hits.get(bucket) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= RATE_LIMIT_PER_MIN) {
    hits.set(bucket, list);
    return true;
  }
  list.push(now);
  hits.set(bucket, list);
  if (hits.size > 2_000) {
    for (const [key, times] of hits) {
      if (!times.some((t) => now - t < 60_000)) hits.delete(key);
    }
  }
  return false;
}

function acquireSlot(): boolean {
  if (MAX_CONCURRENCY <= 0) return true;
  if (inFlight >= MAX_CONCURRENCY) return false;
  inFlight++;
  return true;
}

function releaseSlot() {
  inFlight = Math.max(0, inFlight - 1);
}

async function readJsonBody(
  c: any,
  format: ClientFormat
): Promise<{ ok: true; value: Any } | { ok: false; response: Response }> {
  const tooLarge = () =>
    clientError(format, 413, `Request body is larger than ${MAX_BODY_BYTES} bytes.`, "payload_too_large");
  const declared = Number(c.req.header("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { ok: false, response: tooLarge() };

  const stream = c.req.raw.body;
  if (!stream) return { ok: false, response: clientError(format, 400, "Request body must be JSON.", "invalid_json") };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, response: tooLarge() };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, response: clientError(format, 400, "Request body must be JSON.", "invalid_json") };
  }

  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Any };
  } catch {
    return { ok: false, response: clientError(format, 400, "Request body must be JSON.", "invalid_json") };
  }
}

function modelDisabled(provider: string, model: string): boolean {
  const row = db
    .query("SELECT disabled FROM model_states WHERE provider = ? AND model = ?")
    .get(provider, model) as { disabled: number } | null;
  return !!row?.disabled;
}

function modelOverrides(provider: string, model: string): Any {
  const row = db
    .query("SELECT overrides FROM model_states WHERE provider = ? AND model = ?")
    .get(provider, model) as { overrides: string } | null;
  if (!row) return {};
  try {
    return JSON.parse(row.overrides) ?? {};
  } catch {
    return {};
  }
}

function providerBody(exec: Exec, hub: Any, stream: boolean): Any {
  if (exec.format === "openai") return { ...hub, model: exec.model, stream };
  if (exec.format === "anthropic") {
    const out = openAIToClaudeRequest(hub, exec.model);
    if (stream) out.stream = true;
    return out;
  }
  if (exec.format === "codex") return openAIToCodexRequest(hub, exec.model);
  if (exec.format === "kiro") return openAIToKiroRequest(hub, exec.model);
  if (exec.format === "antigravity") return openAIToAntigravityRequest(hub, exec.model, exec.project);
  const out = openAIToGeminiRequest(hub, exec.model);
  if (stream) out.stream = true;
  return out;
}

function responseUsage(json: Any): Usage | null {
  const u = json?.usage;
  if (!u) return null;
  const prompt = Number(u.prompt_tokens ?? u.input_tokens) || 0;
  const completion = Number(u.completion_tokens ?? u.output_tokens) || 0;
  const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens) || 0;
  if (!prompt && !completion) return null;
  return { prompt, completion, cached };
}

function jsonToHub(format: Exec["format"], json: Any, requestedModel: string, promptChars: number): Any {
  if (format === "openai") return { ...json, model: requestedModel };
  const hub = format === "anthropic" ? claudeResponseToOpenAI(json, requestedModel) : geminiResponseToOpenAI(json, requestedModel);
  if (!hub.usage || (!hub.usage.prompt_tokens && !hub.usage.completion_tokens)) {
    const text = hub.choices?.[0]?.message?.content ?? "";
    const usage = estimatedUsage(promptChars, String(text).length + JSON.stringify(hub.choices?.[0]?.message?.tool_calls ?? "").length);
    (hub as Any).usage = { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion };
  }
  return hub;
}

function upstreamChunks(format: Exec["format"], stream: ReadableStream<Uint8Array>, model: string, state: ChunkState) {
  if (format === "openai") return openAIChunks(stream, model, state);
  if (format === "anthropic") return claudeChunks(stream, model, state);
  if (format === "codex") return codexChunks(stream, model, state);
  if (format === "kiro") return kiroChunks(stream, model, state);
  if (format === "antigravity") return antigravityChunks(stream, model, state);
  return geminiChunks(stream, model, state);
}

const BYPASS = (v: string | undefined) => (v ?? "").trim().toLowerCase() === "off";

async function handleChat(c: any, format: ClientFormat, sessionAuth = false) {
  const auth = sessionAuth ? { ok: true as const, keyId: null, allow: null } : authenticate(c, format);
  if (!auth.ok) return auth.response;
  if (rateLimited(auth.keyId ?? "anon")) {
    return clientError(format, 429, "Too many requests. Slow down and retry.", "rate_limited");
  }
  if (!acquireSlot()) {
    return clientError(format, 503, "The gateway is busy. Try again shortly.", "server_busy");
  }
  try {
    return await handleChatInner(c, format, auth);
  } finally {
    releaseSlot();
  }
}

async function handleChatInner(c: any, format: ClientFormat, auth: { keyId: string | null; allow: string[] | null }) {
  const parsedBody = await readJsonBody(c, format);
  if (!parsedBody.ok) return parsedBody.response;
  const raw: Any = parsedBody.value;
  const requested = typeof raw.model === "string" ? raw.model : "";
  if (!requested) return clientError(format, 400, "Missing required field: model.", "missing_model");

  const wantStream = raw.stream === true;
  const hubBase: Any = format === "claude" ? claudeToOpenAIRequest(raw, requested) : raw;
  hubBase.model = requested;
  const plan = planFor(requested);
  if (!allowedByKey(auth.allow, requested, plan)) {
    return clientError(format, 403, `This API key is not allowed to use “${requested}”.`, "model_not_allowed");
  }
  const executable = executableTargets(plan);
  if (executable.length === 0) {
    if (plan.targets.length) {
      return clientError(format, 502, "The provider for this model is connected but its executor is not wired in this build (preview).", "executor_pending");
    }
    return clientError(format, 503, "No provider connection is configured for this model. Add one under Providers.", "no_provider");
  }
  const targets = executable.filter((t) => !modelDisabled(t.provider, t.model));
  if (targets.length === 0) {
    return clientError(format, 503, "This model is disabled in the model catalog settings.", "model_disabled");
  }

  const bypass = BYPASS(c.req.header("x-9r-token-saver"));
  const mode = compressionMode(c.req.header("x-9r-compression"));
  await applyTokenSavers(hubBase, bypass, mode);

  const endpoint = format === "claude" ? "/v1/messages" : "/v1/chat/completions";
  const promptChars = JSON.stringify(hubBase.messages ?? []).length;
  const estimatedPrompt = estimateMessagesTokens(hubBase.messages);
  const tried = new Set<string>();
  let lastFailure: AttemptFailure | null = null;
  let quotaBlocked = false;
  let cooldownBlocked = false;

  for (const target of targets) {
    if (target.provider.startsWith("node:")) {
      const key = `${target.provider}|${target.model}`;
      if (tried.has(key)) continue;
      tried.add(key);
      const attempt = await attemptOnce(c, target, null, hubBase, requested, format, wantStream, auth.keyId, endpoint, promptChars, estimatedPrompt);
      if (attempt.done) return attempt.response;
      lastFailure = attempt.failure ?? lastFailure;
      continue;
    }
    const providerConnections = connectionsFor(target.provider);
    const conns = target.connectionId
      ? target.provider === "openai-compatible"
        ? providerConnections.filter((conn) => conn.id === target.connectionId)
        : []
      : target.prefix
        ? providerConnections.filter((conn) => connPrefix(conn) === target.prefix)
        : providerConnections;
    if (conns.length === 0) {
      lastFailure = {
        status: 503,
        message: target.connectionId
          ? `Pinned connection “${target.connectionId}” is not active for provider “${target.provider}”.`
          : target.prefix
            ? `No active connection for endpoint “${target.prefix}”.`
            : `No active connection for provider “${target.provider}”.`,
      };
      continue;
    }
    const routeKey = target.prefix ? `${target.prefix}/${target.model}` : target.model;
    const candidates = target.connectionId ? conns : orderedConnections(target.provider, routeKey, conns);
    for (const conn of candidates) {
      // Dedupe per (target, connection): two combo members on the same provider
      // must each get their turn on the same account.
      const key = `${target.provider}|${target.model}|${conn.id}`;
      if (tried.has(key)) continue;
      tried.add(key);
      if (!availableNow(conn)) {
        cooldownBlocked = true;
        continue;
      }
      if (quotaExhausted(conn.id)) {
        quotaBlocked = true;
        continue;
      }
      const attempt = await attemptOnce(c, target, conn, hubBase, requested, format, wantStream, auth.keyId, endpoint, promptChars, estimatedPrompt);
      if (attempt.done) {
        if (attempt.ok) noteSticky(target.provider, routeKey, conns, conn.id);
        return attempt.response;
      }
      if (attempt.failure) {
        // One account failing local preparation must not mask another
        // account's real answer about the model (its grant list).
        const keepEntityMessage = attempt.failure.prepFailed && lastFailure?.entityMissing;
        if (!keepEntityMessage) lastFailure = attempt.failure;
      }
      if (attempt.failure?.requestScoped) break;
    }
  }

  if (lastFailure?.status === 429) {
    return clientError(format, 429, lastFailure.message || "All accounts are cooling down. Try again shortly.", "rate_limited");
  }
  if (!lastFailure && quotaBlocked) {
    return clientError(
      format,
      429,
      "Every account for this provider is out of quota until its window resets. Add another key or wait for the reset.",
      "quota_exhausted"
    );
  }
  if (!lastFailure && cooldownBlocked) {
    return clientError(format, 429, "All accounts are cooling down. Try again shortly.", "rate_limited");
  }
  if (!lastFailure) {
    return clientError(format, 502, "Could not reach any upstream provider.", "upstream_unreachable");
  }
  return clientError(
    format,
    lastFailure.status,
    lastFailure.message || "Could not reach any upstream provider.",
    lastFailure.status >= 500 ? "upstream_unreachable" : "upstream_error"
  );
}

type AttemptFailure = { status: number; message: string; requestScoped?: boolean; entityMissing?: boolean; prepFailed?: boolean };
type Attempt =
  | { done: true; response: Response; ok?: boolean }
  | { done: false; failure?: AttemptFailure };

async function attemptOnce(
  c: any,
  target: { provider: string; model: string },
  conn: ConnRow | null,
  hubBase: Any,
  requested: string,
  format: ClientFormat,
  wantStream: boolean,
  keyId: string | null,
  endpoint: string,
  promptChars: number,
  estimatedPrompt: number
): Promise<Attempt> {
  const started = Date.now();
  const usageBase = {
    provider: target.provider,
    model: target.model,
    connectionId: conn?.id ?? null,
    apiKeyId: keyId,
    endpoint,
  };

  const fakeConn: ConnRow =
    conn ??
    ({
      id: `node:${target.provider}`,
      provider: target.provider,
      auth_type: "apikey",
      name: null,
      priority: 0,
      is_active: 1,
      test_status: "untested",
      last_error: null,
      rate_limited_until: null,
      data: "{}",
      created_at: 0,
    } as unknown as ConnRow);

  let exec: Exec | null = null;
  // One log line and one request_details row per attempt, next to the usage row.
  const attemptLog = (status: UsageStatus, usage: Usage | null, meta: Any, extra: Any = {}) => {
    const usageId = recordUsage({ ...usageBase, usage, status, meta });
    recordRequestDetail({
      usageId,
      provider: target.provider,
      model: target.model,
      connectionId: conn?.id ?? null,
      status,
      data: {
        requestedModel: requested,
        targetModel: target.model,
        format: exec?.format ?? null,
        url: exec ? redactUrl(exec.url) : null,
        stream: wantStream,
        promptChars,
        estimatedPrompt,
        ms: Date.now() - started,
        ...meta,
        ...extra,
      },
    });
    console.log(`[9deep-seek] ${target.provider}/${target.model} ${status} ${Date.now() - started}ms`);
  };

  try {
    exec = await buildExec(fakeConn, target, wantStream);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    attemptLog("error", null, { error: message, ms: Date.now() - started });
    return { done: false, failure: { status: 502, message: `Could not prepare provider “${target.provider}”: ${message}`, prepFailed: true } };
  }

  const hub = { ...hubBase, ...modelOverrides(target.provider, target.model) };
  const upstreamStream = wantStream || exec.streamOnly === true;
  const body = providerBody(exec, hub, upstreamStream);

  let upstream: Response;
  try {
    upstream = await callUpstream(exec, body, c.req.raw.signal);
    // A transient 5xx usually means the upstream gateway is congested, not that
    // the key is bad, so retry once before cooling the account down.
    if (TRANSIENT_UPSTREAM.has(upstream.status) && !c.req.raw.signal.aborted) {
      try {
        await upstream.body?.cancel();
      } catch {
        /* the body is already unusable */
      }
      await delay(TRANSIENT_RETRY_DELAY_MS);
      if (!c.req.raw.signal.aborted) upstream = await callUpstream(exec, body, c.req.raw.signal);
    }
  } catch (err) {
    const aborted = c.req.raw.signal.aborted;
    console.error(`[9deep-seek] upstream fetch failed for ${redactUrl(exec.url)}:`, err);
    attemptLog(aborted ? "aborted" : "error", null, { error: String(err), ms: Date.now() - started });
    if (aborted) return { done: true, response: new Response(null, { status: 499 }) };
    if (conn) {
      const reason = err instanceof UpstreamTimeoutError ? "Upstream timed out." : "Could not reach the upstream provider.";
      markCooldown(conn.id, TRANSPORT_COOLDOWN_MS, reason);
    }
    if (err instanceof UpstreamTimeoutError) {
      return { done: false, failure: { status: 504, message: "The upstream provider did not respond in time." } };
    }
    return { done: false, failure: { status: 502, message: "Could not reach the upstream provider." } };
  }

  if (conn?.provider === "groq") await storeGroqRateLimits(conn, upstream.headers);

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => "");
    let message = `Upstream returned ${upstream.status}.`;
    try {
      const parsed = JSON.parse(text);
      message = parsed?.error?.message || parsed?.message || message;
    } catch {
      if (text) message = text.slice(0, 300);
    }
    // "Requested entity was not found." says nothing about why; the account's
    // real grant list usually does (a family that was never granted, or a plan
    // that carries only some effort tiers).
    let entityMissing = false;
    if (exec.format === "antigravity" && conn && /requested entity was not found/i.test(message)) {
      entityMissing = true;
      const token = (exec.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      if (token) message = await antigravityEntityErrorMessage(message, conn.id, token, exec.project ?? "", exec.model);
    }
    attemptLog("error", null, {
      upstreamStatus: upstream.status,
      error: message.slice(0, 300),
      ms: Date.now() - started,
    });
    if (shouldFallback(upstream.status)) {
      const signal = text ? text.slice(0, 8000) : message;
      if (conn) markCooldown(conn.id, cooldownFor(upstream.status, upstream.headers.get("retry-after"), signal), message);
      return { done: false, failure: { status: upstream.status, message } };
    }
    // Antigravity grants are per account, so another connected account may
    // still serve this model; only the last account's message is reported.
    if (entityMissing) return { done: false, failure: { status: upstream.status, message, entityMissing: true } };
    // Request-scoped rejection (a 4xx that is not an account fault, e.g. a model
    // the provider has turned off): the key is healthy, so no cooldown, and the
    // same target's other accounts would answer the same. A combo may still have
    // a member that can serve the request, so the caller skips this target and
    // keeps the upstream message for the final response.
    return { done: false, failure: { status: upstream.status, message, requestScoped: true } };
  }

  // A 200 that is not an event stream (a JSON error body, an HTML error page)
  // would reach the client as an empty success, so fall back to another account.
  if (wantStream && upstream.body) {
    const ctype = (upstream.headers.get("content-type") ?? "").toLowerCase();
    if (ctype && !ctype.includes("text/event-stream")) {
      const text = await upstream.text().catch(() => "");
      let message = "The upstream provider did not return a stream.";
      try {
        const parsed = JSON.parse(text);
        message = parsed?.error?.message || parsed?.message || message;
      } catch {
        if (text) message = text.slice(0, 300);
      }
      attemptLog("error", null, {
        upstreamStatus: upstream.status,
        error: message.slice(0, 300),
        ms: Date.now() - started,
      });
      return { done: false, failure: { status: 502, message } };
    }
  }

  // A streaming response is only proven good once it ends, so its cooldown is
  // cleared from record() below rather than here.
  if (conn && !(wantStream && upstream.body)) clearCooldown(conn.id);

  if (wantStream && upstream.body) {
    const state: ChunkState = { usage: null, finishReason: null };
    const chunks = upstreamChunks(exec.format, upstream.body, requested, state);

    let completionChars = 0;
    async function* counted(source: AsyncGenerator<Any>) {
      for await (const chunk of source) {
        const delta = chunk.choices?.[0]?.delta;
        if (delta) {
          completionChars += String(delta.content ?? "").length;
          for (const call of delta.tool_calls ?? []) completionChars += String(call.function?.arguments ?? "").length;
        }
        yield chunk;
      }
    }

    const record = (status: "ok" | "error" | "aborted", err?: unknown) => {
      const usage = state.usage ?? estimatedUsage(promptChars, completionChars);
      if (status === "ok" && conn) clearCooldown(conn.id);
      attemptLog(status, usage, {
        stream: true,
        ms: Date.now() - started,
        ...(err !== undefined ? { error: String(err instanceof Error ? err.message : err).slice(0, 300) } : {}),
      });
    };

    const stream =
      format === "claude"
        ? sseStream(async (emit) => {
            try {
              const events = openAIChunksToClaudeEvents(counted(chunks), {
                model: requested,
                estimatedPromptTokens: estimatedPrompt,
                state,
              });
              for await (const event of events) emit(event, event.type as string);
              record(c.req.raw.signal.aborted ? "aborted" : "ok");
            } catch (e) {
              record(c.req.raw.signal.aborted ? "aborted" : "error", e);
              throw e;
            }
          })
        : sseStream(async (emit) => {
            try {
              for await (const chunk of counted(chunks)) emit(chunk);
              emit("[DONE]");
              record(c.req.raw.signal.aborted ? "aborted" : "ok");
            } catch (e) {
              record(c.req.raw.signal.aborted ? "aborted" : "error", e);
              throw e;
            }
          });

    return {
      done: true,
      ok: true,
      response: new Response(stream, { status: 200, headers: SSE_HEADERS }),
    };
  }

  if (!wantStream && exec.streamOnly && upstream.body) {
    const ctype = (upstream.headers.get("content-type") ?? "").toLowerCase();
    // An upstream that ignored stream=true and answered plain JSON skips the
    // fold below and goes through the regular JSON path instead.
    if (ctype.includes("text/event-stream")) {
      const state: ChunkState = { usage: null, finishReason: null };
      try {
        const result = await aggregateChunks(upstreamChunks(exec.format, upstream.body, requested, state));
        const completionChars = result.content.length + (result.toolCalls.length ? JSON.stringify(result.toolCalls).length : 0);
        const usage = state.usage ?? estimatedUsage(promptChars, completionChars);
        attemptLog("ok", usage, { aggregated: true, ms: Date.now() - started });

        const hubJson: Any = {
          id: `chatcmpl-${crypto.randomUUID()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: requested,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: result.content || (result.toolCalls.length ? null : ""),
                ...(result.toolCalls.length ? { tool_calls: result.toolCalls } : {}),
              },
              finish_reason: state.finishReason ?? (result.toolCalls.length ? "tool_calls" : "stop"),
            },
          ],
          usage: {
            prompt_tokens: usage.prompt,
            completion_tokens: usage.completion,
            total_tokens: usage.prompt + usage.completion,
            prompt_tokens_details: { cached_tokens: usage.cached },
          },
        };
        const clientJson = format === "claude" ? openAIResponseToClaude(hubJson, requested) : hubJson;
        return { done: true, ok: true, response: Response.json(clientJson) };
      } catch (err) {
        const aborted = c.req.raw.signal.aborted;
        attemptLog(aborted ? "aborted" : "error", null, {
          error: String(err),
          aggregated: true,
          ms: Date.now() - started,
        });
        if (aborted) return { done: true, response: new Response(null, { status: 499 }) };
        return { done: false, failure: { status: 502, message: "The upstream stream ended unexpectedly." } };
      }
    }
  }

  const text = await upstream.text();
  let json: Any;
  try {
    json = JSON.parse(text);
  } catch {
    attemptLog("error", null, { error: "unparseable upstream body", ms: Date.now() - started });
    return { done: false, failure: { status: 502, message: "The upstream provider returned a non-JSON body." } };
  }

  // Some providers answer 200 with an error object; let another account try.
  if (json && typeof json === "object" && json.error) {
    const message = String(json.error?.message ?? json.error ?? "The upstream provider returned an error.").slice(0, 300);
    attemptLog("error", null, { upstreamStatus: upstream.status, error: message, ms: Date.now() - started });
    return { done: false, failure: { status: 502, message } };
  }

  const hubJson = jsonToHub(exec.format, json, requested, promptChars);
  const usage = responseUsage(hubJson) ?? estimatedUsage(promptChars, JSON.stringify(hubJson.choices?.[0]?.message ?? {}).length);
  attemptLog("ok", usage, { ms: Date.now() - started });

  const clientJson = format === "claude" ? openAIResponseToClaude(hubJson, requested) : hubJson;
  return { done: true, ok: true, response: Response.json(clientJson) };
}

export const gatewayRoutes = new Hono();

export const playgroundRoutes = new Hono();
playgroundRoutes.use("*", requireSession);
playgroundRoutes.post("/chat", (c) => handleChat(c, "openai", true));

gatewayRoutes.post("/chat/completions", (c) => handleChat(c, "openai"));
gatewayRoutes.post("/messages", (c) => handleChat(c, "claude"));

gatewayRoutes.post("/messages/count_tokens", async (c) => {
  const auth = authenticate(c, "claude");
  if (!auth.ok) return auth.response;
  const parsed = await readJsonBody(c, "claude");
  if (!parsed.ok) return parsed.response;
  const body: Any = parsed.value;
  const tokens = estimateMessagesTokens(body.messages ?? body.system ?? []);
  return Response.json({ input_tokens: tokens });
});

gatewayRoutes.get("/models", (c) => {
  const settings = getSettings();
  let allow: string[] | null = null;
  if (settings.require_login) {
    const auth = authenticate(c, "openai");
    if (!auth.ok) return auth.response;
    allow = auth.allow;
  }

  const ids = new Map<string, string>();
  for (const p of PROVIDERS) {
    const hasConns =
      (db.query("SELECT COUNT(*) AS n FROM provider_connections WHERE provider = ? AND is_active = 1").get(p.id) as { n: number }).n > 0;
    if (!hasConns) continue;
    for (const m of p.models) {
      if (!modelDisabled(p.id, m.id)) {
        ids.set(`${p.id}/${m.id}`, m.label);
        ids.set(m.id, m.label);
      }
    }
  }
  // OpenAI-compatible models are upstream-defined, so they come from each active
  // endpoint's last synced list, exposed only as prefix/model. Bare compatible
  // ids are never listed: the endpoint has to be part of the public name.
  const compatible = db
    .query(
      `SELECT pc.data AS conn_data, cm.data AS models
       FROM provider_connections pc
       JOIN connection_models cm ON cm.connection_id = pc.id
       WHERE pc.provider = 'openai-compatible' AND pc.is_active = 1 AND cm.error IS NULL`
    )
    .all() as { conn_data: string; models: string }[];
  for (const row of compatible) {
    let prefix: unknown = null;
    try {
      prefix = JSON.parse(row.conn_data ?? "{}").prefix;
    } catch {
      prefix = null;
    }
    if (typeof prefix !== "string" || !prefix) continue;
    let synced: { id?: unknown }[] = [];
    try {
      synced = JSON.parse(row.models ?? "[]");
    } catch {
      synced = [];
    }
    for (const model of synced) {
      const id = String(model?.id ?? "");
      if (id) ids.set(`${prefix}/${id}`, id);
    }
  }
  // Free-Pi's catalog is server-defined, so it comes from the last passing
  // connection test and lists both the namespaced and bare model ids.
  const freepiRows = db
    .query(
      `SELECT cm.data AS models
       FROM provider_connections pc
       JOIN connection_models cm ON cm.connection_id = pc.id
       WHERE pc.provider = 'free-pi' AND pc.is_active = 1 AND cm.error IS NULL`
    )
    .all() as { models: string }[];
  for (const row of freepiRows) {
    let synced: { id?: unknown }[] = [];
    try {
      synced = JSON.parse(row.models ?? "[]");
    } catch {
      synced = [];
    }
    for (const model of synced) {
      const id = String(model?.id ?? "");
      if (id && !modelDisabled("free-pi", id)) {
        ids.set(`free-pi/${id}`, id);
        ids.set(id, id);
      }
    }
  }
  const aliases = db.query("SELECT alias, target FROM aliases").all() as { alias: string; target: string }[];
  const combos = db.query("SELECT name FROM combos").all() as { name: string }[];
  const list = new Set<string>(ids.keys());
  for (const a of aliases) list.add(a.alias);
  for (const combo of combos) list.add(combo.name);
  if (allow) {
    for (const id of [...list]) if (!allow.includes(id)) list.delete(id);
  }

  const created = Math.floor(Date.now() / 1000);
  return Response.json({
    object: "list",
    data: [...list].sort().map((id) => ({ id, object: "model", created, owned_by: "9deep-seek" })),
  });
});
