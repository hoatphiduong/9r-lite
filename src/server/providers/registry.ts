// Provider registry — code-level definitions shipped with the binary.
// Model catalogs and OAuth endpoints are configuration values (public
// endpoints); every account belongs to the owner. OAuth client ids can be
// overridden per provider with OAUTH_<ID>_CLIENT_ID / OAUTH_<ID>_CLIENT_SECRET.

export type WireFormat = "openai" | "anthropic" | "gemini" | "codex" | "kiro" | "antigravity";

export type OAuthDef = {
  kind: "code" | "device";
  clientId: string;
  clientSecret?: string;
  authorizeUrl: string;
  tokenUrl: string;
  deviceCodeUrl?: string;
  revokeUrl?: string;
  scopes: string[];
  extraAuthParams?: Record<string, string>;
  tokenEncoding?: "form" | "json";
  // Providers that only accept a loopback redirect. A zero port asks the OS
  // for an available port, allowing the callback listener to coexist locally.
  loopbackCallback?: { port: number; path: string };
  // GitHub-style: exchange the OAuth token for a Copilot token before use.
  copilotTokenUrl?: string;
  // Profile of the signed-in account (Antigravity stores the email).
  userInfoUrl?: string;
  // Antigravity provisions a Cloud Code project during sign-in: loadCodeAssist
  // reads it, onboardUser creates one for accounts that never ran the IDE.
  loadCodeAssistUrl?: string;
  onboardUserUrl?: string;
  // Device-flow variants. "minimax": PKCE S256 on the device request, an
  // audience parameter, polls keyed by user_code when no device_code comes
  // back, and a {status} envelope instead of error codes.
  deviceVariant?: "minimax";
  deviceAudience?: string;
  // Extra fields the refresh_token grant needs again (MiniMax: scope+audience).
  refreshParams?: Record<string, string>;
};

export type ProviderDef = {
  id: string;
  label: string;
  auth: ("apikey" | "oauth")[];
  format: WireFormat;
  baseUrl: string;
  headers?: Record<string, string>;
  models: { id: string; label: string; upstreamModelId?: string }[];
  // Public model-list endpoint when it is not `${baseUrl}/models`.
  modelsUrl?: string;
  oauth?: OAuthDef;
  envVar?: string;
  website?: string;
  riskNote?: string;
};

const CLAUDE_BETA =
  "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14," +
  "context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20," +
  "effort-2025-11-24,structured-outputs-2025-12-15,fast-mode-2026-02-01,redact-thinking-2026-02-12," +
  "token-efficient-tools-2026-03-28";

const RISK =
  "Subscription OAuth may violate the provider's terms; connect only accounts you own and accept the risk.";

// Free-Pi has two credential types on two hosts. The CLI account token lives on
// the account origin (/me, public /client-version catalog, /v1 chat). Inference
// API keys pasted in the dashboard live on inference.freepi.ai instead; the
// account host rejects them with 401 "invalid or expired token".
export const FREEPI_ORIGIN = (process.env.FREEPI_BASE_URL || "https://api.freepi.ai")
  .replace(/\/+$/, "")
  .replace(/\/v1$/, "");
export const FREEPI_INFERENCE_BASE_URL = (
  process.env.FREEPI_INFERENCE_BASE_URL || "https://inference.freepi.ai/v1"
)
  .replace(/\/+$/, "")
  .replace(/\/v1$/, "") + "/v1";
const FREEPI_SESSION_ID = crypto.randomUUID();

// Qoder's CLI gateway requires a region header on every call.
export const QODER_ORIGIN = (process.env.QODER_BASE_URL || "https://api.qoder.sh")
  .replace(/\/+$/, "")
  .replace(/\/qsvr$/, "");
export const QODER_HEADERS: Record<string, string> = {
  "x-qoder-region": process.env.QODER_REGION || "2",
};

export const PROVIDERS: ProviderDef[] = [
  {
    id: "claude",
    label: "Claude Code",
    auth: ["oauth"],
    format: "anthropic",
    baseUrl: "https://api.anthropic.com/v1/messages",
    headers: {
      "anthropic-version": "2023-06-01",
      "anthropic-beta": CLAUDE_BETA,
      "anthropic-dangerous-direct-browser-access": "true",
      "user-agent": "claude-cli/2.1.322 (external, sdk-cli)",
      "x-app": "cli",
    },
    models: [
      { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { id: "claude-opus-5", label: "Claude Opus 5" },
      { id: "claude-fable-5", label: "Claude Fable 5" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      { id: "claude-haiku-4-5-20251001", label: "Claude 4.5 Haiku" },
    ],
    oauth: {
      kind: "code",
      clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
      authorizeUrl: "https://claude.ai/oauth/authorize",
      tokenUrl: "https://api.anthropic.com/v1/oauth/token",
      tokenEncoding: "json",
      loopbackCallback: { port: 54545, path: "/callback" },
      scopes: ["org:create_api_key", "user:profile", "user:inference"],
    },
    website: "https://claude.ai",
    riskNote: RISK,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    auth: ["apikey"],
    format: "anthropic",
    baseUrl: "https://api.anthropic.com/v1/messages",
    headers: { "anthropic-version": "2023-06-01" },
    models: [
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
    ],
    envVar: "ANTHROPIC_API_KEY",
    website: "https://console.anthropic.com",
  },
  {
    id: "openai",
    label: "OpenAI",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: [
      { id: "gpt-5.5", label: "GPT-5.5" },
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
      { id: "gpt-5.2", label: "GPT-5.2" },
      { id: "gpt-5.1", label: "GPT-5.1" },
      { id: "gpt-5", label: "GPT-5" },
      { id: "gpt-4o", label: "GPT-4o" },
      { id: "gpt-4o-mini", label: "GPT-4o Mini" },
      { id: "o3", label: "O3" },
      { id: "o4-mini", label: "O4 Mini" },
    ],
    envVar: "OPENAI_API_KEY",
    website: "https://platform.openai.com",
  },
  {
    id: "gemini",
    label: "Gemini",
    auth: ["apikey", "oauth"],
    format: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/models",
    models: [
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon" },
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
      { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash" },
      { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
      { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite" },
    ],
    envVar: "GEMINI_API_KEY",
    website: "https://ai.google.dev",
    oauth: {
      kind: "code",
      clientId: "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com",
      clientSecret: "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",
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopes: ["https://www.googleapis.com/auth/generative-language.retriever"],
      extraAuthParams: { access_type: "offline", prompt: "consent" },
    },
    riskNote: RISK,
  },
  {
    id: "github",
    label: "GitHub Copilot",
    auth: ["oauth"],
    format: "openai",
    baseUrl: "https://api.githubcopilot.com",
    headers: {
      "copilot-integration-id": "vscode-chat",
      "editor-version": "vscode/1.110.0",
      "editor-plugin-version": "copilot-chat/0.38.0",
      "user-agent": "GitHubCopilotChat/0.38.0",
      "openai-intent": "conversation-panel",
      "x-github-api-version": "2025-04-01",
      "x-initiator": "user",
    },
    models: [
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "gpt-5.5", label: "GPT-5.5" },
      { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
      { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
      { id: "gpt-5-mini", label: "GPT-5 Mini" },
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
      { id: "claude-sonnet-4.6", label: "Claude Sonnet 4.6" },
      { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { id: "claude-haiku-4.5", label: "Claude Haiku 4.5" },
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
    ],
    oauth: {
      kind: "device",
      clientId: "Iv1.b507a08c87ecfe98",
      authorizeUrl: "https://github.com/login/oauth/authorize",
      deviceCodeUrl: "https://github.com/login/device/code",
      tokenUrl: "https://github.com/login/oauth/access_token",
      copilotTokenUrl: "https://api.github.com/copilot_internal/v2/token",
      scopes: ["read:user"],
    },
    website: "https://github.com/features/copilot",
    riskNote: RISK,
  },
  {
    id: "codex",
    label: "OpenAI Codex / ChatGPT",
    auth: ["oauth"],
    format: "codex",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    models: [
      { id: "gpt-6.2-sol", label: "GPT 6.2 Sol" },
      { id: "gpt-6.2-astra", label: "GPT 6.2 Astra" },
      { id: "gpt-6.1-sol", label: "GPT 6.1 Sol" },
      { id: "gpt-6-sol", label: "GPT 6.0 Sol" },
      { id: "gpt-5.6-sol", label: "GPT 5.6 Sol" },
    ],
    oauth: {
      kind: "code",
      clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
      authorizeUrl: "https://auth.openai.com/oauth/authorize",
      tokenUrl: "https://auth.openai.com/oauth/token",
      scopes: ["openid", "profile", "email", "offline_access"],
      extraAuthParams: {
        id_token_add_organizations: "true",
        codex_cli_simplified_flow: "true",
        originator: "codex_cli_rs",
      },
      // OpenAI rejects any redirect other than the Codex CLI's loopback URL.
      loopbackCallback: { port: 1455, path: "/auth/callback" },
    },
    website: "https://chatgpt.com/codex",
    riskNote: RISK,
  },
  {
    id: "kiro",
    label: "Kiro AI",
    auth: ["oauth"],
    format: "kiro",
    baseUrl: "https://runtime.us-east-1.kiro.dev",
    headers: { "user-agent": "kiro/0.9.0" },
    models: [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { id: "claude-opus-5", label: "Claude Opus 5" },
      { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { id: "claude-haiku-4.5", label: "Claude Haiku 4.5" },
      { id: "deepseek-3.2", label: "DeepSeek 3.2" },
      { id: "glm-5", label: "GLM 5" },
    ],
    oauth: {
      kind: "device",
      clientId: "kiro-oauth-client",
      authorizeUrl: "https://prod.us-east-1.auth.desktop.kiro.dev/login",
      deviceCodeUrl: "https://oidc.us-east-1.amazonaws.com/device_authorization",
      tokenUrl: "https://prod.us-east-1.auth.desktop.kiro.dev/oauth/token",
      scopes: ["codewhisperer:completions", "codewhisperer:analysis", "codewhisperer:conversations"],
    },
    website: "https://kiro.dev",
    riskNote: RISK,
  },
  {
    id: "antigravity",
    label: "Antigravity",
    auth: ["oauth"],
    format: "antigravity",
    // Chat runs on the Antigravity daily host; the project endpoints below live
    // on cloudcode-pa. The user agent matches the desktop Hub client: Google
    // sorts traffic by client identity and rejects the bare antigravity/<v> one.
    baseUrl: "https://daily-cloudcode-pa.googleapis.com",
    headers: { "user-agent": "antigravity/hub/2.33.0 darwin/arm64" },
    // The (level) suffix only encodes thinking effort: the chat wire strips it
    // ("claude-sonnet-5-5-medium") and sends the effort as thinkingConfig. A
    // bare id like "gemini-4-hydrogen" answers "Requested entity was not found."
    // Accounts are granted individual effort tiers, so each tier is its own
    // model; the base ids resolve to whichever tier the account actually has.
    models: [
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", upstreamModelId: "gemini-4-hydrogen-high(high)" },
      { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)", upstreamModelId: "gemini-4-hydrogen-xhigh(xhigh)" },
      { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)", upstreamModelId: "gemini-4-hydrogen-medium(medium)" },
      { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)", upstreamModelId: "gemini-4-hydrogen-low(low)" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", upstreamModelId: "gemini-4-carbon-high(high)" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon", upstreamModelId: "gemini-4-argon-high(high)" },
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", upstreamModelId: "gemini-3.8-flash-medium(medium)" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", upstreamModelId: "claude-sonnet-5-5-medium(medium)" },
      { id: "claude-sonnet-5-5-max", label: "Claude Sonnet 5.5 (Max)", upstreamModelId: "claude-sonnet-5-5-max(max)" },
      { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)", upstreamModelId: "claude-sonnet-5-5-high(high)" },
      { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)", upstreamModelId: "claude-sonnet-5-5-low(low)" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", upstreamModelId: "claude-opus-5-5-medium(medium)" },
      { id: "claude-opus-5-5-max", label: "Claude Opus 5.5 (Max)", upstreamModelId: "claude-opus-5-5-max(max)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", upstreamModelId: "claude-opus-5-5-high(high)" },
      { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)", upstreamModelId: "claude-opus-5-5-low(low)" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-opus-4-6-thinking", label: "Claude Opus 4.6 (Thinking)" },
      { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
    ],
    oauth: {
      kind: "code",
      clientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
      clientSecret: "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",
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      userInfoUrl: "https://www.googleapis.com/oauth2/v1/userinfo",
      loadCodeAssistUrl: "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      onboardUserUrl: "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
      scopes: [
        "https://www.googleapis.com/auth/cloud-platform",
        "https://www.googleapis.com/auth/userinfo.email",
        "https://www.googleapis.com/auth/userinfo.profile",
        "https://www.googleapis.com/auth/cclog",
        "https://www.googleapis.com/auth/experimentsandconfigs",
      ],
      extraAuthParams: { access_type: "offline", prompt: "consent" },
      // Google only accepts localhost callback URIs for this OAuth client. A
      // zero port binds a free one, so several sign-ins can run side by side.
      loopbackCallback: { port: 0, path: "/callback" },
    },
    website: "https://antigravity.google",
    riskNote: RISK,
  },
  {
    // Device-flow sign-in on the international site; the transport is Claude
    // format behind the MiniMax agent backend. Tokens live about an hour and
    // refresh tokens are single-use, so refresh always rotates.
    id: "minimax-code-global",
    label: "MiniMax Code (Global)",
    auth: ["oauth"],
    format: "anthropic",
    baseUrl: "https://agent.minimax.io/mavis/api/v1/llm/v1/messages",
    headers: {
      "anthropic-version": "2023-06-01",
      "user-agent": "MiniMaxAgent",
      "x-mavis-agent-id": "main",
    },
    modelsUrl: "https://agent.minimax.io/mavis/api/v1/models?region=en&buildEnv=prod",
    models: [
      { id: "MiniMax-M3.1-Flash-Preview", label: "MiniMax M3.1 Flash Preview" },
      { id: "MiniMax-M3", label: "MiniMax M3" },
      { id: "MiniMax-M2.7", label: "MiniMax M2.7" },
      { id: "MiniMax-M2.7-highspeed", label: "MiniMax M2.7 Highspeed" },
    ],
    oauth: {
      kind: "device",
      clientId: "mcode-public",
      authorizeUrl: "https://agent.minimax.io",
      deviceCodeUrl: "https://account.minimax.io/oauth2/device/code",
      tokenUrl: "https://account.minimax.io/oauth2/token",
      scopes: ["agent.default"],
      deviceVariant: "minimax",
      deviceAudience: "agent-backend",
      refreshParams: { scope: "agent.default", audience: "agent-backend" },
    },
    website: "https://agent.minimax.io",
    riskNote: RISK,
  },
  {
    // Free-Pi answers account, catalog and chat on one origin: /client-version
    // lists the models the token may use, /v1/chat/completions serves chat.
    id: "free-pi",
    label: "Free-Pi",
    auth: ["apikey"],
    format: "openai",
    baseUrl: FREEPI_INFERENCE_BASE_URL,
    modelsUrl: `${FREEPI_ORIGIN}/client-version`,
    headers: {
      "x-client-version": process.env.FREEPI_CLIENT_VERSION || "0.6.28",
      "x-session-id": FREEPI_SESSION_ID,
    },
    models: [],
    riskNote: "Use an inference API key here; import a Free-Pi CLI account token from CLI tools.",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    models: [],
    envVar: "OPENROUTER_API_KEY",
    website: "https://openrouter.ai",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    models: [
      { id: "deepseek-chat", label: "DeepSeek Chat" },
      { id: "deepseek-reasoner", label: "DeepSeek Reasoner" },
    ],
    envVar: "DEEPSEEK_API_KEY",
    website: "https://platform.deepseek.com",
  },
  // Coarena: public model arena with an OpenAI-compatible Model API.
  // Catalog mirrors the public model list (https://coarena.ai/developers);
  // /api/v1/models answers without a key, so probes work the same way.
  {
    id: "coarena",
    label: "Coarena",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://coarena.ai/api/v1",
    models: [
      { id: "claude-fable-5", label: "Claude Fable 5" },
      { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
      { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "deepseek-v4-1-flash-1017", label: "DeepSeek V4.1 Flash 1017" },
      { id: "ergo-1-0", label: "Ergo 1.0" },
      { id: "gemini-3-8-flash", label: "Gemini 3.8 Flash" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
      { id: "glm-5-3-flash", label: "GLM 5.3 Flash" },
      { id: "gpt-6-1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6-1-terra", label: "GPT-6.1 Terra" },
      { id: "gpt-6-2-astra", label: "GPT-6.2 Astra" },
      { id: "gpt-6-2-sol", label: "GPT-6.2 Sol" },
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
      { id: "grok-4-7", label: "Grok 4.7" },
      { id: "hy4", label: "Hy4" },
      { id: "kimi-k2-5", label: "Kimi K2.5" },
      { id: "kimi-k3", label: "Kimi K3" },
      { id: "kimi-k3-1-pro", label: "Kimi K3.1 Pro" },
      { id: "mimo-v2-6-pro", label: "MiMo V2.6 Pro" },
      { id: "minimax-m3-1-flash", label: "MiniMax M3.1 Flash" },
      { id: "ministral-3-14b", label: "Ministral 3 14B" },
      { id: "ministral-3-3b", label: "Ministral 3 3B" },
      { id: "ministral-3-8b", label: "Ministral 3 8B" },
      { id: "mistral-large-3", label: "Mistral Large 3" },
      { id: "nova-2-lite", label: "Nova 2 Lite" },
      { id: "nova-lite", label: "Nova Lite" },
      { id: "nova-pro", label: "Nova Pro" },
      { id: "qwen3-8-2-4t-a95b", label: "Qwen3.8-2.4T-A95B" },
    ],
    envVar: "COARENA_API_KEY",
    website: "https://coarena.ai",
  },
  // One AI API Key: prepaid-credit gateway with OpenAI- and Anthropic-format
  // endpoints. The router speaks the OpenAI base; /v1/models is the catalog.
  {
    id: "oneaiapikey",
    label: "One AI",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.oneaiapikey.com/v1",
    models: [],
    envVar: "ONEAIAPIKEY_API_KEY",
    website: "https://oneaiapikey.com",
  },
  // Preset gallery: OpenAI-compatible vendors reachable with an API key.
  // Model catalogs stay empty on purpose; the provider's /models is the source.
  {
    id: "mistral",
    label: "Mistral",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.mistral.ai/v1",
    models: [],
    envVar: "MISTRAL_API_KEY",
    website: "https://mistral.ai",
  },
  {
    id: "groq",
    label: "Groq",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    models: [],
    envVar: "GROQ_API_KEY",
    website: "https://groq.com",
  },
  {
    // Qoder CLI talks to its gateway at /qsvr with a personal access token
    // (QODER_PAT) and the region header; credits come from the account API.
    id: "qoder",
    label: "Qoder",
    auth: ["apikey"],
    format: "openai",
    baseUrl: `${QODER_ORIGIN}/qsvr/v1`,
    headers: QODER_HEADERS,
    models: [],
    envVar: "QODER_PAT",
    website: "https://qoder.com",
    riskNote: "Qoder's gateway takes a Qoder personal access token; use an account you own.",
  },
  {
    id: "xai",
    label: "xAI",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.x.ai/v1",
    models: [],
    envVar: "XAI_API_KEY",
    website: "https://x.ai",
  },
  {
    id: "together",
    label: "Together AI",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.together.xyz/v1",
    models: [],
    envVar: "TOGETHER_API_KEY",
    website: "https://together.ai",
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    models: [],
    envVar: "FIREWORKS_API_KEY",
    website: "https://fireworks.ai",
  },
  {
    id: "cerebras",
    label: "Cerebras",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.cerebras.ai/v1",
    models: [],
    envVar: "CEREBRAS_API_KEY",
    website: "https://cerebras.ai",
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    models: [],
    envVar: "NVIDIA_API_KEY",
    website: "https://build.nvidia.com",
  },
  {
    id: "perplexity",
    label: "Perplexity",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.perplexity.ai",
    models: [],
    envVar: "PERPLEXITY_API_KEY",
    website: "https://perplexity.ai",
  },
  {
    id: "moonshot",
    label: "Moonshot (Kimi)",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.moonshot.ai/v1",
    models: [],
    envVar: "MOONSHOT_API_KEY",
    website: "https://moonshot.ai",
  },
  {
    id: "zai",
    label: "Z.ai (GLM)",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.z.ai/api/paas/v4",
    models: [],
    envVar: "ZAI_API_KEY",
    website: "https://z.ai",
  },
  {
    id: "minimax",
    label: "MiniMax",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.minimax.io/v1",
    models: [],
    envVar: "MINIMAX_API_KEY",
    website: "https://minimax.io",
  },
  {
    id: "qwen",
    label: "Qwen (DashScope)",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: [],
    envVar: "DASHSCOPE_API_KEY",
    website: "https://www.alibabacloud.com/en/product/modelstudio",
  },
  {
    id: "sambanova",
    label: "SambaNova",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.sambanova.ai/v1",
    models: [],
    envVar: "SAMBANOVA_API_KEY",
    website: "https://sambanova.ai",
  },
  {
    id: "hyperbolic",
    label: "Hyperbolic",
    auth: ["apikey"],
    format: "openai",
    baseUrl: "https://api.hyperbolic.xyz/v1",
    models: [],
    envVar: "HYPERBOLIC_API_KEY",
    website: "https://hyperbolic.xyz",
  },
];

export function getProvider(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

// Deployment overrides, applied once at load:
//   PROVIDER_<ID>_BASE_URL          point a provider's API at a proxy
//   PROVIDER_<ID>_MODELS_URL        point its model-list fetch at a proxy
//   OAUTH_<ID>_CLIENT_ID|SECRET     your own OAuth app
//   OAUTH_<ID>_AUTHORIZE_URL        overrides for authorize/token/device endpoints
//   OAUTH_<ID>_TOKEN_URL
//   OAUTH_<ID>_DEVICE_URL
//   OAUTH_<ID>_LOOPBACK_PORT        move a loopback callback off its default port
//   OAUTH_<ID>_USERINFO_URL         profile endpoint (Antigravity)
//   OAUTH_<ID>_LOAD_CODE_ASSIST_URL project lookup endpoint (Antigravity)
//   OAUTH_<ID>_ONBOARD_USER_URL     project provisioning endpoint (Antigravity)
for (const p of PROVIDERS) {
  const key = p.id.toUpperCase();
  const base = process.env[`PROVIDER_${key}_BASE_URL`];
  if (base) p.baseUrl = base.replace(/\/+$/, "");
  const modelsUrl = process.env[`PROVIDER_${key}_MODELS_URL`];
  if (modelsUrl) p.modelsUrl = modelsUrl;
  const oauth = p.oauth;
  if (!oauth) continue;
  oauth.clientId = process.env[`OAUTH_${key}_CLIENT_ID`] || oauth.clientId;
  oauth.clientSecret = process.env[`OAUTH_${key}_CLIENT_SECRET`] || oauth.clientSecret;
  oauth.authorizeUrl = process.env[`OAUTH_${key}_AUTHORIZE_URL`] || oauth.authorizeUrl;
  oauth.tokenUrl = process.env[`OAUTH_${key}_TOKEN_URL`] || oauth.tokenUrl;
  const deviceUrl = process.env[`OAUTH_${key}_DEVICE_URL`];
  if (deviceUrl) oauth.deviceCodeUrl = deviceUrl;
  oauth.userInfoUrl = process.env[`OAUTH_${key}_USERINFO_URL`] || oauth.userInfoUrl;
  oauth.loadCodeAssistUrl = process.env[`OAUTH_${key}_LOAD_CODE_ASSIST_URL`] || oauth.loadCodeAssistUrl;
  oauth.onboardUserUrl = process.env[`OAUTH_${key}_ONBOARD_USER_URL`] || oauth.onboardUserUrl;
  const loopbackPort = Number(process.env[`OAUTH_${key}_LOOPBACK_PORT`]);
  if (oauth.loopbackCallback && Number.isInteger(loopbackPort) && loopbackPort >= 0) {
    oauth.loopbackCallback.port = loopbackPort;
  }
}

/** Providers we can execute end to end (format wired through the gateway). */
export const EXECUTABLE_FORMATS: WireFormat[] = ["openai", "anthropic", "gemini", "codex", "kiro", "antigravity"];

export function isExecutable(p: ProviderDef): boolean {
  return EXECUTABLE_FORMATS.includes(p.format);
}

// ------------------------------------------------------------------ pricing
// micro-USD per 1M tokens. Static defaults; pricing_overrides refines them.

type Price = { input: number; output: number; cached: number };

const M = (input: number, output: number, cached: number): Price => ({ input, output, cached });

export const MODEL_PRICING: Record<string, Price> = {
  "claude-fable-5-2": M(8_000_000, 40_000_000, 200_000),
  "claude-fable-5": M(10_000_000, 50_000_000, 1_000_000),
  "claude-opus-5-5": M(4_000_000, 20_000_000, 200_000),
  "claude-opus-5": M(4_000_000, 20_000_000, 200_000),
  "claude-sonnet-5-5": M(2_000_000, 10_000_000, 200_000),
  "claude-sonnet-5": M(2_000_000, 10_000_000, 200_000),
  "claude-haiku-5-5": M(100_000, 500_000, 10_000),
  "claude-haiku-4-5-20251001": M(1_000_000, 5_000_000, 100_000),
  "claude-haiku-4.5": M(500_000, 2_500_000, 50_000),
  "claude-sonnet-4.6": M(3_000_000, 15_000_000, 300_000),
  "claude-sonnet-4-20250514": M(3_000_000, 15_000_000, 1_500_000),
  "gpt-5.5": M(5_000_000, 30_000_000, 500_000),
  "gpt-5.4": M(2_500_000, 15_000_000, 250_000),
  "gpt-5.4-mini": M(250_000, 2_000_000, 25_000),
  "gpt-5.4-nano": M(100_000, 800_000, 10_000),
  "gpt-5.2": M(1_250_000, 10_000_000, 125_000),
  "gpt-5.1": M(1_250_000, 10_000_000, 125_000),
  "gpt-5": M(1_250_000, 10_000_000, 125_000),
  "gpt-5-mini": M(250_000, 2_000_000, 25_000),
  "gpt-5.3-codex": M(1_250_000, 10_000_000, 125_000),
  "gpt-5.6-sol": M(1_250_000, 10_000_000, 125_000),
  "gpt-5.6-terra": M(1_250_000, 10_000_000, 125_000),
  "gpt-4o": M(2_500_000, 10_000_000, 1_250_000),
  "gpt-4o-mini": M(150_000, 600_000, 75_000),
  "o3": M(2_000_000, 8_000_000, 500_000),
  "o4-mini": M(1_100_000, 4_400_000, 275_000),
  "gemini-2.5-pro": M(1_250_000, 10_000_000, 125_000),
  "gemini-2.5-flash": M(300_000, 2_500_000, 30_000),
  "gemini-2.5-flash-lite": M(100_000, 400_000, 10_000),
  "gemini-3.1-pro-preview": M(1_250_000, 10_000_000, 125_000),
  "gemini-3.7-flash": M(300_000, 2_500_000, 30_000),
  "gemini-3.8-flash": M(300_000, 2_500_000, 30_000),
  "gemini-4-hydrogen": M(1_500_000, 7_500_000, 75_000),
  "gemini-4-argon": M(1_500_000, 7_500_000, 75_000),
  "gemini-4-carbon": M(1_500_000, 7_500_000, 75_000),
  "deepseek-chat": M(270_000, 1_100_000, 70_000),
  "deepseek-v4.1-flash": M(270_000, 1_100_000, 70_000),
  "deepseek-v4-1-flash": M(270_000, 1_100_000, 70_000),
  "deepseek-reasoner": M(550_000, 2_190_000, 140_000),
  "MiniMax-M4": M(300_000, 1_200_000, 30_000),
  "minimax-m4": M(300_000, 1_200_000, 30_000),
};

const PATTERN_PRICING: { re: RegExp; price: Price }[] = [
  { re: /^claude-fable/, price: M(8_000_000, 40_000_000, 200_000) },
  { re: /^claude-opus-5/, price: M(4_000_000, 20_000_000, 200_000) },
  { re: /^claude-sonnet-5/, price: M(2_000_000, 10_000_000, 200_000) },
  { re: /^claude-haiku/, price: M(500_000, 2_500_000, 50_000) },
  { re: /^gpt-6/, price: M(1_250_000, 10_000_000, 125_000) },
  { re: /^gemini-4/, price: M(1_500_000, 7_500_000, 75_000) },
  { re: /^gemini-3/, price: M(300_000, 2_500_000, 30_000) },
];

export function basePricing(model: string): Price {
  const exact = MODEL_PRICING[model];
  if (exact) return exact;
  // Upstreams list the same model with route prefixes, date stamps and a
  // ":free" suffix (deepseek/deepseek-v4.1-flash-1017-free), so normalize to
  // the price-table id before lookup.
  const bare = (model.includes("/") ? model.slice(model.indexOf("/") + 1) : model)
    .replace(/:free$/i, "")
    .replace(/-free$/i, "")
    .replace(/-\d{4,6}$/, "");
  const bareExact = MODEL_PRICING[bare];
  if (bareExact) return bareExact;
  for (const p of PATTERN_PRICING) if (p.re.test(bare)) return p.price;
  return M(0, 0, 0);
}

/** cost in micro-USD for a request. */
export function costMicro(
  price: { input: number; output: number; cached: number },
  usage: { prompt: number; completion: number; cached?: number }
): number {
  const cached = usage.cached ?? 0;
  const freshInput = Math.max(0, usage.prompt - cached);
  return Math.round(
    (freshInput * price.input + cached * price.cached + usage.completion * price.output) / 1_000_000
  );
}
