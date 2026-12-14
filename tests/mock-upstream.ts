// OpenAI-, Anthropic-, Codex-, Kiro-, Antigravity-, and MiniMax-compatible mocks.
// OpenAI surface accepts Bearer test-key; Anthropic accepts x-api-key test-key.
import { createHash } from "node:crypto";

const PORT = Number(process.env.PORT || 20129);
const mockStats: {
  chatRequests: number;
  lastChatBody: unknown;
  lastChatPath: string | null;
  pathModels: Record<string, string | null>;
  freePiCatalogPath: string | null;
  freePiChatPath: string | null;
  freePiChatModel: string | null;
  quotaPaths: string[];
  flakyCalls: Map<string, number>;
  antigravityOnboardCalls: number;
  antigravityLoadCalls: number;
} = {
  chatRequests: 0,
  lastChatBody: null,
  lastChatPath: null,
  pathModels: {},
  freePiCatalogPath: null,
  freePiChatPath: null,
  freePiChatModel: null,
  quotaPaths: [],
  flakyCalls: new Map(),
  antigravityOnboardCalls: 0,
  antigravityLoadCalls: 0,
};

// "ready" answers loadCodeAssist with a project; "onboard" pretends the account
// never ran the Antigravity IDE, so the sign-in has to provision one via
// onboardUser like the desktop client does on first launch; "refuse" treats
// Google as unwilling to provision (the account stays project-less). The
// claudeModels flag simulates a Pro account the Claude family has not been
// granted to yet.
const antigravityFlow = { mode: "ready" as "ready" | "onboard" | "refuse", claudeModels: true };

const enc = new TextEncoder();

const sse = (chunks: string[], delayMs = 30) =>
  new Response(
    new ReadableStream({
      async start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(enc.encode(chunk));
          await Bun.sleep(delayMs);
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } }
  );

const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");

// id_token whose claims carry the ChatGPT account id, like the codex flow.
const codexIdToken = `${b64({ alg: "none", typ: "JWT" })}.${b64({
  "https://api.openai.com/auth": { chatgpt_account_id: "acct-mock-1" },
})}.mock-signature`;

const oauthCodes = new Map<string, { challenge: string; redirectUri: string; clientId: string }>();

const minimaxFlow = { challenge: "", polls: 0, spentRefresh: new Set<string>() };
const minimaxCheckin = { claimed: false, claims: 0 };

const md5 = (s: string) => createHash("md5").update(s).digest("hex");
const MM_SIGN_SECRET = "I*7Cf%WZ#S&%1RlZJ&C2";

// Every MiniMax Code account call must arrive with the desktop client's
// query (device_platform client=mcode, or the check-in's web/desktop pair)
// and both md5s: yy over path+query, body and time; x-signature over time,
// secret and body. A POST body is read here and must be "{}".
async function mmSignedOk(
  req: Request,
  url: URL,
  opts: { needUser?: boolean; checkinQuery?: boolean } = {}
): Promise<Response | null> {
  const auth = req.headers.get("authorization") ?? "";
  if (auth !== "Bearer access-mm-1" && auth !== "Bearer access-mm-refreshed") return unauthorized();
  const q = url.searchParams;
  if (q.get("client") !== "mcode" || q.get("app_id") !== "3001" || q.get("browser_name") !== "mcode") {
    return Response.json({ error: "missing mcode params" }, { status: 400 });
  }
  if (opts.checkinQuery) {
    if (q.get("device_platform") !== "web" || q.get("is_desktop") !== "1" || q.get("desktop_version") !== "0.6.12") {
      return Response.json({ error: "missing desktop params" }, { status: 400 });
    }
  } else if (q.get("device_platform") !== "mcode") {
    return Response.json({ error: "wrong device platform" }, { status: 400 });
  }
  if (opts.needUser && q.get("user_id") !== "u-mm-1") {
    return Response.json({ error: "missing user id" }, { status: 400 });
  }
  const now = Number(q.get("unix"));
  if (!Number.isFinite(now) || now <= 0) return Response.json({ error: "missing unix" }, { status: 400 });
  const body = req.method === "POST" ? await req.text() : undefined;
  const json = body !== undefined ? body : undefined;
  const expectedYy = md5(`${encodeURIComponent(url.pathname + url.search)}_${json ?? "{}"}${md5(String(now))}ooui`);
  if (req.headers.get("yy") !== expectedYy) return Response.json({ error: "bad yy" }, { status: 401 });
  const ts = Math.floor(now / 1000);
  const expectedSig = json === undefined ? md5(`${ts}${MM_SIGN_SECRET}`) : md5(`${ts}${MM_SIGN_SECRET}${json}`);
  if (req.headers.get("x-signature") !== expectedSig) return Response.json({ error: "bad signature" }, { status: 401 });
  if (req.method === "POST" && json !== "{}") return Response.json({ error: "unexpected body" }, { status: 400 });
  return null;
}

async function formOrJson(req: Request): Promise<Record<string, string>> {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    return (await req.json().catch(() => ({}))) as Record<string, string>;
  }
  const text = await req.text().catch(() => "");
  return Object.fromEntries(new URLSearchParams(text));
}

const unauthorized = () => Response.json({ error: { message: "invalid token" } }, { status: 401 });

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (["/free-pi/me", "/openrouter/key", "/groq/limits"].includes(url.pathname)) {
      mockStats.quotaPaths.push(url.pathname);
    }
    if (url.pathname === "/groq/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "mock-groq" }] }), {
        headers: {
          "content-type": "application/json",
          "x-ratelimit-limit-requests": "14400",
          "x-ratelimit-remaining-requests": "14370",
          "x-ratelimit-reset-requests": "2m59.56s",
          "x-ratelimit-limit-tokens": "18000",
          "x-ratelimit-remaining-tokens": "17997",
          "x-ratelimit-reset-tokens": "7.66s",
        },
      });
    }
    const seqDeadKey = req.headers.get("authorization") === "Bearer seq-dead-key";
    const bearerOk = seqDeadKey || req.headers.get("authorization") === "Bearer test-key";
    const apiKeyOk = req.headers.get("x-api-key") === "test-key";

    if (req.method === "GET" && url.pathname === "/__stats") return Response.json(mockStats);
    if (req.method === "POST" && url.pathname === "/__ag-mode") {
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      antigravityFlow.mode = body.mode === "onboard" ? "onboard" : body.mode === "refuse" ? "refuse" : "ready";
      return Response.json({ ok: true, mode: antigravityFlow.mode });
    }
    if (req.method === "POST" && url.pathname === "/__ag-claude") {
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      antigravityFlow.claudeModels = body.enabled !== false;
      return Response.json({ ok: true, claudeModels: antigravityFlow.claudeModels });
    }
    if (req.method === "POST" && url.pathname.endsWith("/v1/chat/completions")) mockStats.chatRequests += 1;

    const vendorModelsPath = /^\/vendor-[a-z0-9-]+\/v1\/models$/.test(url.pathname);
    const scopedModelsPath = /^\/[a-z0-9-]+\/v1\/models$/.test(url.pathname);
    const freePiToken = req.headers.get("authorization");
    const freePiTokenOk = freePiToken === "Bearer fixture-frepi-token" || freePiToken === "Bearer fixture-frepi-token-v2";
    if (req.method === "GET" && (url.pathname === "/v1/models" || vendorModelsPath || scopedModelsPath)) {
      if (!bearerOk && !apiKeyOk) return Response.json({ error: "invalid key" }, { status: 401 });
      const data = [
        { id: "mock-1", object: "model" },
        { id: "mock-claude", object: "model" },
        ...(vendorModelsPath ? [{ id: "deepseek/deepseek-v4.1-flash", object: "model" }] : []),
      ];
      return Response.json({ object: "list", data });
    }

    if (url.pathname === "/hang/v1/chat/completions" && req.method === "POST") {
      await Bun.sleep(1500);
      return Response.json({ error: { message: "late response" } });
    }
    if (url.pathname === "/quota/v1/chat/completions" && req.method === "POST") {
      return Response.json({ error: { message: "insufficient_quota: exceeded your current quota" } }, { status: 429 });
    }
    if (url.pathname === "/cap/v1/chat/completions" && req.method === "POST") {
      return Response.json(
        { error: { message: "Per-user daily cap of $5.00 reached; resets at UTC midnight" } },
        { status: 429 }
      );
    }
    if (url.pathname === "/rate/v1/chat/completions" && req.method === "POST") {
      return Response.json(
        { error: { message: "Too many requests; please retry shortly." } },
        { status: 429, headers: { "retry-after": "2" } }
      );
    }
    // A key the upstream keeps failing: proves the gateway parks only that key
    // briefly and lets its siblings answer.
    if (req.headers.get("authorization") === "Bearer always-502-key") {
      return Response.json({ error: { message: "upstream gateway overloaded" } }, { status: 502 });
    }

    // ------------------------------------------------------------ free-pi
    // One origin serves everything: /me validates the shared CLI token,
    // /client-version is the catalog, and /v1/chat/completions serves chat.
    if (req.method === "GET" && url.pathname === "/me") {
      const token = req.headers.get("authorization");
      if (token !== "Bearer fixture-frepi-token" && token !== "Bearer fixture-frepi-token-v2") return unauthorized();
      return Response.json({ handle: "fixture-user", guest: false });
    }
    if (req.method === "GET" && url.pathname === "/client-version") {
      if (!freePiTokenOk) return unauthorized();
      mockStats.freePiCatalogPath = url.pathname;
      return Response.json({
        min: "0.1.0",
        latest: "0.6.33",
        models: [
          { id: "mock-frepi-1", name: "Mock FreePi 1" },
          { id: "mock-frepi-2", name: "Mock FreePi 2" },
        ],
      });
    }
    if (req.method === "POST" && url.pathname === "/groq/openai/v1/chat/completions" && req.headers.get("authorization") === "Bearer groq-quota-key") {
      return new Response(JSON.stringify({ id: "chatcmpl-groq", object: "chat.completion", model: "mock-groq", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), {
        headers: {
          "content-type": "application/json",
          "x-ratelimit-limit-requests": "14400",
          "x-ratelimit-remaining-requests": "14370",
          "x-ratelimit-reset-requests": "2m59.56s",
          "x-ratelimit-limit-tokens": "18000",
          "x-ratelimit-remaining-tokens": "17997",
          "x-ratelimit-reset-tokens": "7.66s",
        },
      });
    }
    // ------------------------------------------------------------ qoder (PAT)
    if (url.pathname.startsWith("/qoder/")) {
      if (req.headers.get("authorization") !== "Bearer qoder-pat-key") {
        return Response.json({ code: "TOKEN_INVALID", message: "invalid token" }, { status: 401 });
      }
      if (req.headers.get("x-qoder-region") !== "2") {
        return Response.json({ code: "REGION_MISSING", message: "missing region" }, { status: 400 });
      }
      if (req.method === "GET" && url.pathname === "/qoder/qsvr/v1/models") {
        return Response.json({ object: "list", data: [{ id: "qoder-max" }, { id: "qoder-auto" }] });
      }
      if (req.method === "POST" && url.pathname === "/qoder/qsvr/v1/chat/completions") {
        const body = (await req.json().catch(() => ({}))) as { model?: string; stream?: boolean };
        const model = body.model || "qoder-max";
        mockStats.pathModels[url.pathname] = model;
        return Response.json({
          id: "chatcmpl-qoder",
          object: "chat.completion",
          model,
          choices: [{ index: 0, message: { role: "assistant", content: "pong-qoder" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        });
      }
      if (req.method === "GET" && url.pathname === "/qoder/quota/usage") {
        return Response.json({ credits_available: 1200, credits_used: 300, plan: "Pro" });
      }
      return Response.json({ code: "NOT_FOUND", message: "not found" }, { status: 404 });
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions" && freePiTokenOk) {
      mockStats.freePiChatPath = url.pathname;
      if (!req.headers.get("x-session-id")) {
        return Response.json({ error: { message: "missing x-session-id" } }, { status: 400 });
      }
      if (!/^0\.6\.\d+$/.test(req.headers.get("x-client-version") ?? "")) {
        return Response.json({ error: { message: "bad x-client-version" } }, { status: 400 });
      }
      const body = (await req.json().catch(() => ({}))) as { model?: string; stream?: boolean };
      const model = body.model || "mock-frepi-1";
      mockStats.freePiChatModel = model;
      mockStats.lastChatBody = body;
      mockStats.lastChatPath = url.pathname;
      mockStats.pathModels[url.pathname] = model;
      if (body.stream) {
        const chunks = [
          `data: ${JSON.stringify({ id: "chatcmpl-frepi", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "chatcmpl-frepi", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "pong-frepi" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "chatcmpl-frepi", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`,
          "data: [DONE]\n\n",
        ];
        return sse(chunks, 10);
      }
      return Response.json({
        id: "chatcmpl-frepi",
        object: "chat.completion",
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "pong-frepi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      });
    }

    if (url.pathname.endsWith("/v1/chat/completions") && req.method === "POST") {
      if (!bearerOk) return Response.json({ error: "invalid key" }, { status: 401 });
      // An account whose quota is used up: the gateway should cool it down and
      // serve the same request from the next key in the group.
      if (seqDeadKey) {
        return Response.json({ error: { message: "insufficient_quota: exceeded your current quota" } }, { status: 429 });
      }
      const body = (await req.json().catch(() => ({}))) as { model?: string; stream?: boolean; messages?: unknown };
      mockStats.lastChatBody = body;
      mockStats.lastChatPath = url.pathname;
      mockStats.pathModels[url.pathname] = typeof body.model === "string" ? body.model : null;
      const model = body.model || "mock-1";

      // Transient upstream congestion: the first call per key gets a 502 and
      // the retry succeeds, like Free-Pi under bursts.
      if (model === "mock-flaky-502") {
        const token = req.headers.get("authorization") ?? "";
        const calls = (mockStats.flakyCalls.get(token) ?? 0) + 1;
        mockStats.flakyCalls.set(token, calls);
        if (calls === 1) return Response.json({ error: { message: "upstream gateway overloaded" } }, { status: 502 });
      }

      // Provider-side "model is off" rejection: 400 about the model, not the
      // key. The gateway must keep the connection healthy but let a combo try
      // its next member.
      if (model === "mock-off") {
        return Response.json(
          {
            error: {
              type: "invalid_request_error",
              message: "Mock Off is turned off on the Mock Model API right now. Pick another model, or try again later.",
            },
          },
          { status: 400 }
        );
      }

      if (body.stream) {
        const slow = JSON.stringify(body.messages ?? "").includes("slow");
        const chunks = [
          `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "pong" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9, prompt_tokens_details: { cached_tokens: 3 } } })}\n\n`,
          "data: [DONE]\n\n",
        ];
        return sse(chunks, slow ? 400 : 30);
      }

      return Response.json({
        id: "chatcmpl-mock",
        object: "chat.completion",
        model,
        choices: [
          { index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9, prompt_tokens_details: { cached_tokens: 3 } },
      });
    }

    if (url.pathname === "/v1/messages" && req.method === "POST") {
      if (!apiKeyOk && !bearerOk) return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid key" } }, { status: 401 });
      const body = (await req.json().catch(() => ({}))) as { model?: string; stream?: boolean };
      const model = body.model || "mock-claude";
      const usage = { input_tokens: 7, output_tokens: 2 };

      if (body.stream) {
        const chunks = [
          `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong-claude" } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ];
        return sse(chunks);
      }

      return Response.json({
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "pong-claude" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage,
      });
    }

    // ------------------------------------------------------------ mock OAuth
    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
      const q = url.searchParams;
      const clientId = q.get("client_id") ?? "";
      const redirectUri = q.get("redirect_uri") ?? "";
      const state = q.get("state") ?? "";
      const challenge = q.get("code_challenge") ?? "";
      if (!clientId.startsWith("mock-") || !redirectUri) {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      const code = `mock-code-${crypto.randomUUID().slice(0, 8)}`;
      oauthCodes.set(code, { challenge, redirectUri, clientId });
      return new Response(null, {
        status: 302,
        headers: { location: `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}` },
      });
    }

    if (req.method === "POST" && url.pathname === "/oauth/device") {
      const params = await formOrJson(req);
      if (params.client_id !== "mock-kiro-client") return Response.json({ error: "invalid_client" }, { status: 400 });
      return Response.json({
        device_code: "mock-device-1",
        user_code: "MOCK-1234",
        verification_uri: `http://127.0.0.1:${PORT}/oauth/verify`,
        interval: 1,
        expires_in: 900,
      });
    }

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const params = await formOrJson(req);
      if (params.grant_type === "authorization_code") {
        const record = oauthCodes.get(params.code ?? "");
        if (!record || record.redirectUri !== params.redirect_uri) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const digest = await crypto.subtle.digest("SHA-256", enc.encode(params.code_verifier ?? ""));
        if (Buffer.from(digest).toString("base64url") !== record.challenge) {
          return Response.json({ error: "invalid_grant", error_description: "PKCE verification failed" }, { status: 400 });
        }
        oauthCodes.delete(params.code ?? "");
        if (record.clientId === "mock-codex-client") {
          // 300s forces the gateway to refresh before the first request.
          return Response.json({
            access_token: "access-codex-1",
            refresh_token: "refresh-codex-1",
            expires_in: 300,
            token_type: "Bearer",
            id_token: codexIdToken,
          });
        }
        if (record.clientId === "mock-ag-client") {
          return Response.json({
            access_token: "access-ag-1",
            refresh_token: "refresh-ag-1",
            expires_in: 3600,
            token_type: "Bearer",
          });
        }
        return Response.json({ error: "invalid_client" }, { status: 400 });
      }
      if (params.grant_type === "refresh_token") {
        if (params.refresh_token === "refresh-codex-1") {
          return Response.json({ access_token: "access-codex-refreshed", expires_in: 3600, token_type: "Bearer" });
        }
        if (params.refresh_token === "refresh-ag-1") {
          return Response.json({ access_token: "access-ag-refreshed", expires_in: 3600, token_type: "Bearer" });
        }
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (params.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        if (params.device_code !== "mock-device-1") {
          return Response.json({ error: "authorization_pending" }, { status: 400 });
        }
        return Response.json({
          access_token: "access-kiro-1",
          refresh_token: "refresh-kiro-1",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }

    // ------------------------------------------------------------ codex
    if (req.method === "POST" && url.pathname === "/codex/responses") {
      if (req.headers.get("authorization") !== "Bearer access-codex-refreshed") return unauthorized();
      if (req.headers.get("chatgpt-account-id") !== "acct-mock-1") return unauthorized();
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      if (!String(body.instructions ?? "").includes("Be brief.")) {
        return Response.json({ error: { message: "missing instructions" } }, { status: 400 });
      }
      if (!JSON.stringify(body.input ?? "").includes("ping")) {
        return Response.json({ error: { message: "missing user input" } }, { status: 400 });
      }
      const chunks = [
        `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_mock", status: "in_progress" } })}\n\n`,
        `data: ${JSON.stringify({
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "msg_mock", type: "message", role: "assistant" },
        })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_mock", output_index: 0, delta: "pong-" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_mock", output_index: 0, delta: "codex" })}\n\n`,
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_mock",
            status: "completed",
            usage: { input_tokens: 7, output_tokens: 2, input_tokens_details: { cached_tokens: 1 } },
          },
        })}\n\n`,
      ];
      return sse(chunks, 10);
    }

    // ------------------------------------------------------------ kiro
    if (req.method === "POST" && url.pathname === "/kiro/generateAssistantResponse") {
      if (req.headers.get("authorization") !== "Bearer access-kiro-1") return unauthorized();
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const conv = body.conversationState ?? {};
      if (conv.chatTriggerType !== "MANUAL") {
        return Response.json({ error: { message: "bad conversation" } }, { status: 400 });
      }
      const current = JSON.stringify(conv.currentMessage ?? {});
      if (!current.includes("Be brief.") || !current.includes("ping")) {
        return Response.json({ error: { message: "missing prompt text" } }, { status: 400 });
      }
      const chunks = [
        `data: ${JSON.stringify({ assistantResponseEvent: { content: "pong-" } })}\n\n`,
        `data: ${JSON.stringify({ assistantResponseEvent: { content: "kiro" } })}\n\n`,
        `data: ${JSON.stringify({
          messageMetadataEvent: { tokenUsage: { uncachedInputTokens: 5, cachedReadInputTokens: 0, outputTokens: 2 } },
        })}\n\n`,
      ];
      return sse(chunks, 10);
    }

    // ------------------------------------------------------------ antigravity
    // The chat envelope must look like the desktop Hub client: request id,
    // numeric session id, agent labels and the Antigravity identity prompt.
    const agIdentityOk = (body: Record<string, any>) => {
      if (body.userAgent !== "antigravity") return false;
      const requestId = String(body.requestId ?? "");
      if (!/^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/\d+$/.test(requestId)) return false;
      const request = body.request ?? {};
      if (!/^-?\d+$/.test(String(request.sessionId ?? ""))) return false;
      const labels = request.labels ?? {};
      if (labels.trajectory_id !== requestId.split("/")[3]) return false;
      if (typeof labels.last_step_index !== "string") return false;
      if (!JSON.stringify(request.systemInstruction ?? {}).includes("You are Antigravity")) return false;
      return true;
    };
    // Grants are per Cloud Code project: the onboarding account holds the
    // Claude family while the first account stays Gemini-only until the flag
    // turns Claude on. One generation ships as "-tiered" on newer projects.
    const agGrants = (project: string): Record<string, boolean> => {
      const claude = project === "onboard-project" || antigravityFlow.claudeModels;
      return {
        "gemini-4-argon-high": true,
        "gemini-4-hydrogen-high": true,
        "gemini-3.8-flash-tiered": true,
        ...(claude ? { "claude-sonnet-5-5-medium": true, "claude-opus-5-5-high": true } : {}),
      };
    };
    const agProjectOk = (project: unknown) => project === "mock-project" || project === "onboard-project";
    // The sign-in mirrors the Antigravity desktop client: userinfo, then
    // loadCodeAssist (IDE user agent + x-request-source: local), then
    // onboardUser when the account has no Cloud Code project yet.
    if (req.method === "GET" && url.pathname === "/oauth/userinfo") {
      if (req.headers.get("authorization") !== "Bearer access-ag-1") return unauthorized();
      return Response.json({ email: "ag-user@example.com" });
    }

    if (req.method === "POST" && url.pathname === "/antigravity/v1internal:loadCodeAssist") {
      const auth = req.headers.get("authorization");
      if (auth !== "Bearer access-ag-1" && auth !== "Bearer access-ag-refreshed") return unauthorized();
      if (req.headers.get("x-request-source") !== "local" || !String(req.headers.get("user-agent") ?? "").startsWith("antigravity/hub/")) {
        return Response.json({ error: { message: "not the IDE client" } }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const metadata = body.metadata ?? {};
      if (metadata.ideType !== 9 || typeof metadata.platform !== "number" || metadata.pluginType !== 2) {
        return Response.json({ error: { message: "bad client metadata" } }, { status: 400 });
      }
      mockStats.antigravityLoadCalls += 1;
      if (antigravityFlow.mode === "onboard" || antigravityFlow.mode === "refuse") {
        return Response.json({ allowedTiers: [{ id: "free-tier", isDefault: true }] });
      }
      return Response.json({
        cloudaicompanionProject: "mock-project",
        allowedTiers: [{ id: "legacy-tier", isDefault: true }],
        currentTier: { id: "g1-pro-tier", name: "Pro" },
        paidTier: { id: "g1-pro-tier", name: "Pro" },
      });
    }

    if (req.method === "POST" && url.pathname === "/antigravity/v1internal:retrieveUserQuotaSummary") {
      const auth = req.headers.get("authorization");
      if (auth !== "Bearer access-ag-1" && auth !== "Bearer access-ag-refreshed") return unauthorized();
      if (req.headers.get("x-client-name") !== "antigravity") {
        return Response.json({ error: { message: "missing client identity" } }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      if (body.project !== "mock-project") {
        return Response.json({ error: { message: "missing project" } }, { status: 400 });
      }
      return Response.json({
        groups: [
          {
            displayName: "Gemini 4 Argon",
            buckets: [
              { window: "5h", remainingFraction: 0.5, resetTime: "2030-01-01T03:00:00Z" },
              { window: "weekly", remainingFraction: 0.9, resetTime: "2030-01-05T00:00:00Z" },
            ],
          },
          {
            displayName: "Claude & GPT",
            buckets: [{ window: "5h", remainingFraction: 0, resetTime: "2030-01-01T04:00:00Z" }],
          },
        ],
      });
    }

    if (req.method === "POST" && url.pathname === "/antigravity/v1internal:fetchAvailableModels") {
      const auth = req.headers.get("authorization");
      if (auth !== "Bearer access-ag-1" && auth !== "Bearer access-ag-refreshed") return unauthorized();
      if (req.headers.get("x-client-name") !== "antigravity") {
        return Response.json({ error: { message: "missing client identity" } }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      if (!agProjectOk(body.project)) {
        return Response.json({ error: { message: "missing project" } }, { status: 400 });
      }
      const models: Record<string, any> = { chat_20706: { isInternal: true } };
      for (const id of Object.keys(agGrants(String(body.project)))) {
        models[id] = { quotaInfo: { remainingFraction: 0.5, resetTime: "2030-01-01T03:00:00Z" } };
      }
      if (models["claude-sonnet-5-5-medium"]) {
        models["claude-sonnet-5-5-medium"] = { quotaInfo: { remainingFraction: 0, resetTime: "2030-01-01T04:00:00Z" } };
        // Opus is granted only at its high tier: the base catalog id must be
        // routed to the granted entity instead of the medium default.
        models["claude-opus-5-5-high"] = { quotaInfo: { remainingFraction: 0.3, resetTime: "2030-01-01T04:00:00Z" } };
      }
      return Response.json({ models });
    }

    if (req.method === "POST" && url.pathname === "/antigravity/v1internal:onboardUser") {
      if (req.headers.get("authorization") !== "Bearer access-ag-1") return unauthorized();
      if (req.headers.get("x-request-source") !== "local" || !String(req.headers.get("user-agent") ?? "").startsWith("antigravity/hub/")) {
        return Response.json({ error: { message: "not the IDE client" } }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      if (antigravityFlow.mode === "refuse") {
        return Response.json({ error: { message: "a GCP project must be chosen" } }, { status: 403 });
      }
      if (antigravityFlow.mode !== "onboard" || body.tier_id !== "free-tier") {
        return Response.json({ error: { message: "unexpected onboarding" } }, { status: 400 });
      }
      mockStats.antigravityOnboardCalls += 1;
      return Response.json({ done: true, response: { cloudaicompanionProject: "onboard-project" } });
    }

    if (req.method === "POST" && url.pathname === "/antigravity/v1internal:streamGenerateContent") {
      if (req.headers.get("authorization") !== "Bearer access-ag-1") return unauthorized();
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      if (!agProjectOk(body.project)) {
        return Response.json({ error: { message: "missing project" } }, { status: 400 });
      }
      // Cloud Code entities are the stripped ids; the (effort) suffix never
      // reaches the wire, the level rides in generationConfig.thinkingConfig.
      // An account without the Claude family cannot resolve its entities at
      // all, so the grants gate them too, not just the dashboard list.
      const entityEffort: Record<string, string> = {
        "gemini-4-hydrogen-high": "high",
        "gemini-3.8-flash-tiered": "medium",
        "claude-sonnet-5-5-medium": "medium",
        "claude-opus-5-5-high": "high",
      };
      const granted = agGrants(String(body.project));
      if (!(body.model in entityEffort) || !granted[body.model]) {
        return Response.json({ error: { message: "Requested entity was not found." } }, { status: 404 });
      }
      // Cloud Code's Schema proto rejects JSON-Schema keywords it does not
      // define; mirror that so a client schema leaking through is caught here.
      for (const decl of body.request?.tools?.[0]?.functionDeclarations ?? []) {
        const parameters = JSON.stringify(decl?.parameters ?? {});
        if (parameters.includes('"$schema"') || parameters.includes('"additionalProperties"')) {
          return Response.json(
            { error: { message: "Invalid JSON payload received. Unknown name \"$schema\" at 'request.tools[0].function_declarations[0].parameters': Cannot find field." } },
            { status: 400 }
          );
        }
      }
      if (body.request?.generationConfig?.thinkingConfig?.thinkingLevel !== entityEffort[body.model]) {
        return Response.json({ error: { message: "missing thinking effort" } }, { status: 400 });
      }
      if (!agIdentityOk(body)) {
        return Response.json({ error: { message: "not the IDE client" } }, { status: 403 });
      }
      // Cloud Code buckets request by client UA; without the IDE UA entity
      // resolution fails even for known ids.
      if (!(req.headers.get("user-agent") ?? "").startsWith("antigravity/hub/")) {
        return Response.json({ error: { message: "Requested entity was not found." } }, { status: 404 });
      }
      if (!JSON.stringify(body.request ?? {}).includes("ping")) {
        return Response.json({ error: { message: "missing user input" } }, { status: 400 });
      }
      const chunks = [
        `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "pong-" }] } }] } })}\n\n`,
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { parts: [{ text: "antigravity" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2, cachedContentTokenCount: 1 },
          },
        })}\n\n`,
      ];
      return sse(chunks, 10);
    }

    // ------------------------------------------------------------ minimax code
    // Device flow polls by user_code (no device_code in the response), PKCE is
    // mandatory, pending arrives as {status} with HTTP 200, and refresh tokens
    // are single-use with rotation.
    if (req.method === "POST" && url.pathname === "/oauth/minimax/device") {
      const params = await formOrJson(req);
      if (params.client_id !== "mcode-public" || params.scope !== "agent.default" || params.audience !== "agent-backend") {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      if (!params.code_challenge || params.code_challenge_method !== "S256") {
        return Response.json({ error: "invalid_request", error_description: "PKCE required" }, { status: 400 });
      }
      minimaxFlow.challenge = params.code_challenge;
      minimaxFlow.polls = 0;
      return Response.json({
        user_code: "MM-CODE-1",
        verification_uri: `http://127.0.0.1:${PORT}/oauth/verify`,
        interval: 4000,
        expired_in: Date.now() + 10 * 60_000,
      });
    }

    if (req.method === "POST" && url.pathname === "/oauth/minimax/token") {
      const params = await formOrJson(req);
      if (params.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        if (params.client_id !== "mcode-public") return Response.json({ error: "invalid_client" }, { status: 400 });
        if (!params.user_code) {
          return Response.json({ error: "invalid_request", error_description: "user_code required" }, { status: 400 });
        }
        if (params.user_code !== "MM-CODE-1") return Response.json({ error: "invalid_grant" }, { status: 400 });
        const digest = await crypto.subtle.digest("SHA-256", enc.encode(params.code_verifier ?? ""));
        if (Buffer.from(digest).toString("base64url") !== minimaxFlow.challenge) {
          return Response.json({ error: "invalid_grant", error_description: "PKCE verification failed" }, { status: 400 });
        }
        minimaxFlow.polls += 1;
        if (minimaxFlow.polls === 1) return Response.json({ status: "pending" });
        // 300s forces a refresh before the first request, like the codex mock.
        return Response.json({
          access_token: "access-mm-1",
          refresh_token: "refresh-mm-1",
          expires_in: 300,
          token_type: "Bearer",
        });
      }
      if (params.grant_type === "refresh_token") {
        if (params.client_id !== "mcode-public" || params.scope !== "agent.default" || params.audience !== "agent-backend") {
          return Response.json({ error: "invalid_request" }, { status: 400 });
        }
        if (params.refresh_token === "refresh-mm-1" && !minimaxFlow.spentRefresh.has("refresh-mm-1")) {
          minimaxFlow.spentRefresh.add("refresh-mm-1");
          return Response.json({
            access_token: "access-mm-refreshed",
            refresh_token: "refresh-mm-2",
            expires_in: 3600,
            token_type: "Bearer",
          });
        }
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }

    if (req.method === "GET" && url.pathname === "/minimax/mavis/api/v1/models") {
      return Response.json({
        providers: [
          {
            providerId: "minimax",
            config: {
              models: {
                "MiniMax-M3": { name: "MiniMax M3" },
                "MiniMax-M2.7": { name: "MiniMax M2.7" },
              },
            },
          },
        ],
      });
    }

    if (req.method === "POST" && url.pathname === "/minimax/mavis/api/v1/llm/v1/messages") {
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== "Bearer access-mm-1" && auth !== "Bearer access-mm-refreshed") return unauthorized();
      if (req.headers.get("x-mavis-agent-id") !== "main") {
        return Response.json({ type: "error", error: { message: "missing agent id" } }, { status: 400 });
      }
      if (!req.headers.get("anthropic-version")) {
        return Response.json({ type: "error", error: { message: "missing anthropic version" } }, { status: 400 });
      }
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      if (!String(body.system ?? "").includes("Be brief.")) {
        return Response.json({ type: "error", error: { message: "missing system" } }, { status: 400 });
      }
      if (!JSON.stringify(body.messages ?? "").includes("ping")) {
        return Response.json({ type: "error", error: { message: "missing user input" } }, { status: 400 });
      }
      const model = String(body.model ?? "MiniMax-M3");
      if (body.stream) {
        const chunks = [
          `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_mm", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong-minimax" } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ];
        return sse(chunks);
      }
      return Response.json({
        id: "msg_mm",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "pong-minimax" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 7, output_tokens: 2 },
      });
    }

    // ------------------------------------------------------------ provider quota
    // MiniMax Code account API: signed identity, membership, credits ledger,
    // M Plan windows and the daily check-in panel/claim.
    if (req.method === "GET" && url.pathname === "/v1/api/user/info") {
      const err = await mmSignedOk(req, url);
      if (err) return err;
      return Response.json({ data: { userInfo: { realUserID: "u-mm-1", userEmail: "owner-mm@example.com" } } });
    }

    if (req.method === "POST" && url.pathname === "/matrix/api/v1/user/get_user_extra_info") {
      const err = await mmSignedOk(req, url, { needUser: true });
      if (err) return err;
      return Response.json({
        workspaces: [
          {
            workspace_id: 42,
            workspace_type: 0,
            has_token_plan: true,
            token_plan_tier: "max",
            op_group_id: "grp-mm-1",
            token_plan_expires_at: Date.now() + 20 * 86_400_000,
            op_credit_summary: { total_remaining_amount: "12.5" },
          },
        ],
      });
    }

    if (req.method === "POST" && url.pathname === "/matrix/api/v1/commerce/get_membership_info") {
      const err = await mmSignedOk(req, url, { needUser: true });
      if (err) return err;
      return Response.json({
        has_token_plan: true,
        token_plan_tier: "max",
        op_group_id: "grp-mm-1",
        token_plan_expires_at: Date.now() + 20 * 86_400_000,
        op_credit_summary: { total_remaining_amount: "12.5" },
      });
    }

    if (req.method === "GET" && url.pathname === "/backend/account/token_plan/remains_percent") {
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== "Bearer access-mm-1" && auth !== "Bearer access-mm-refreshed") return unauthorized();
      if (req.headers.get("x-group-id") !== "grp-mm-1") return Response.json({ error: "missing group" }, { status: 400 });
      const now = Math.floor(Date.now() / 1000);
      return Response.json({
        model_remains: [
          {
            model_name: "general",
            current_interval_status: 1,
            current_interval_remaining_percent: 60,
            start_time: now - 3600,
            end_time: now + 4 * 3600,
            current_weekly_status: 1,
            current_weekly_remaining_percent: 90,
            weekly_start_time: now,
            weekly_end_time: now + 7 * 86_400,
          },
        ],
      });
    }

    if (req.method === "GET" && url.pathname === "/minimax-cloud/api/v1/credit/details") {
      const err = await mmSignedOk(req, url, { needUser: true, checkinQuery: true });
      if (err) return err;
      if (url.searchParams.get("page_number") !== "1" || url.searchParams.get("include_expired") !== "true") {
        return Response.json({ error: "missing ledger params" }, { status: 400 });
      }
      return Response.json({
        details: [
          {
            credit_type: 2,
            granted_amount: "100",
            consumed_amount: "25",
            remaining_amount: "75",
            granted_at_ms: Date.now() - 86_400_000,
            expire_at_ms: Date.now() + 30 * 86_400_000,
          },
        ],
        total_count: 1,
      });
    }

    if (req.method === "GET" && url.pathname === "/minimax-cloud/api/v1/signin/status") {
      const err = await mmSignedOk(req, url, { needUser: true, checkinQuery: true });
      if (err) return err;
      const days: { day_no: number; status: number; is_today: boolean; points?: number }[] = [1, 2, 3, 4, 5, 6, 7].map(
        (n) => ({ day_no: n, status: n <= 3 ? 3 : 1, is_today: n === 4 })
      );
      if (minimaxCheckin.claimed) {
        days[3].status = 3;
        days[3].points = 5;
      } else {
        days[3].status = 2;
      }
      return Response.json({ data: { days } });
    }

    if (req.method === "POST" && url.pathname === "/minimax-cloud/api/v1/signin/claim") {
      const err = await mmSignedOk(req, url, { needUser: true, checkinQuery: true });
      if (err) return err;
      const already = minimaxCheckin.claimed;
      minimaxCheckin.claims += 1;
      minimaxCheckin.claimed = true;
      return Response.json({ data: { claim_result: already ? 2 : 1, points: 5 } });
    }

    if (req.method === "GET" && url.pathname === "/kiro/usage") {
      if (req.headers.get("authorization") !== "Bearer access-kiro-1") return unauthorized();
      return Response.json({
        usageBreakdownList: [{ resourceType: "AGENTIC_REQUEST", currentUsage: 42, usageLimit: 100 }],
        resetDate: Date.now() + 86_400_000,
        subscriptionInfo: { subscriptionTitle: "Pro" },
      });
    }

    if (req.method === "GET" && url.pathname === "/quota/claude") {
      if (req.headers.get("authorization") !== "Bearer fixture-claude-access") return unauthorized();
      const nowSeconds = Math.floor(Date.now() / 1000);
      return Response.json({
        five_hour: { utilization: 42, resets_at: nowSeconds + 3600 },
        seven_day: { utilization: 12, resets_at: nowSeconds + 86_400 },
      });
    }

    if (req.method === "GET" && url.pathname === "/coarena/limits") {
      if (req.headers.get("authorization") !== "Bearer coarena-key-one") return unauthorized();
      const nextUtcMidnight = Math.ceil(Date.now() / 86_400_000) * 86_400_000;
      return Response.json({
        data: {
          free: true,
          usd_per_day: 5,
          requests_per_day: 300,
          today: { used_usd: 1.25, requests: 45, resets_at: nextUtcMidnight },
        },
      });
    }
    if (req.method === "GET" && url.pathname === "/free-pi/me") {
      const token = req.headers.get("authorization");
      if (token !== "Bearer fixture-frepi-token" && token !== "Bearer fixture-frepi-token-v2") return unauthorized();
      return Response.json({
        handle: "fixture-user",
        tier: "standard",
        remaining_credits_today: 3500,
        allowance_credits: 4000,
        remaining_usd_today: 0.21,
        cap_usd_today: 0.3,
        refill_at: Date.now() + 86_400_000,
        credit_usd: 5,
      });
    }
    if (req.method === "GET" && url.pathname === "/openrouter/key") {
      if (req.headers.get("authorization") !== "Bearer openrouter-quota-key") return unauthorized();
      return Response.json({
        data: {
          limit: 20,
          usage: 5.5,
          limit_remaining: 14.5,
          is_free_tier: false,
        },
      });
    }
    if (req.method === "GET" && url.pathname === "/groq/limits") {
      return Response.json({ error: { message: "Quota is available in the Groq Console." } }, { status: 501 });
    }

    if (req.method === "GET" && url.pathname === "/oneaiapikey/subscription") {
      if (req.headers.get("authorization") !== "Bearer oneai-key") return unauthorized();
      return Response.json({
        object: "billing_subscription",
        has_payment_method: true,
        soft_limit_usd: 10,
        hard_limit_usd: 20,
        system_hard_limit_usd: 20,
        access_until: 0,
      });
    }
    if (req.method === "GET" && url.pathname === "/oneaiapikey/subscription/usage") {
      if (req.headers.get("authorization") !== "Bearer oneai-key") return unauthorized();
      return Response.json({ object: "list", total_usage: 500 });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  },
});

console.log(`[mock-upstream] listening on http://localhost:${PORT}/v1`);
