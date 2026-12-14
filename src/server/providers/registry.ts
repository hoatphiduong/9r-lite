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
