export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type ApiInit = Omit<RequestInit, "body"> & { json?: unknown; body?: BodyInit };

export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("content-type", "application/json");

  let res: Response;
  try {
    res = await fetch(path, {
      ...rest,
      headers,
      credentials: "same-origin",
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError("Network error. Is the gateway running?", 0);
  }

  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    // Only a missing/expired session logs the dashboard out; a wrong password on
    // a re-auth prompt is just an error message.
    if (res.status === 401 && data?.error === "unauthorized") {
      window.dispatchEvent(new Event("9r-unauthorized"));
    }
    const message =
      data?.error?.message ||
      data?.message ||
      (typeof data?.error === "string" ? data.error : null) ||
      `Request failed (${res.status})`;
    throw new ApiError(message, res.status, data?.error?.code);
  }
  return data as T;
}

export const formatDate = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export const formatDateTime = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export const formatTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

export const formatCost = (micro: number) => {
  const usd = micro / 1_000_000;
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
};

// ---------------------------------------------------------------- settings

export type AuthStatus = {
  requireLogin: boolean;
  authenticated: boolean;
  defaultPassword: boolean;
};

export type TokenSaverSettings = {
  rtk: boolean;
  caveman: boolean;
  ponytail: "off" | "lite" | "full" | "ultra";
  customPrompt: string;
  headroom: { enabled: boolean; url: string };
  reaAllow: boolean;
};

export type UpdateCheck =
  | { status: "check_failed" }
  | {
      status: "update_available" | "up_to_date" | "unknown_local_build" | "local_ahead" | "diverged";
      currentCommit: string | null;
      latestCommit: string;
      message: string;
      committedAt: string;
      commitUrl: string;
    };

export type Settings = {
  requireLogin: boolean;
  locale: string;
  theme: string;
  stickyLimit: number;
  evenUsage: boolean;
  quotaHeadroom: boolean;
  passwordSet: boolean;
  defaultPassword: boolean;
  version: string;
  commit: string | null;
  tailscaleUrl: string;
  tokenSaver: TokenSaverSettings;
};

// ---------------------------------------------------------------- keys

export type KeyItem = {
  id: string;
  name: string | null;
  last4: string | null;
  isActive: boolean;
  isDefault: boolean;
  accessRestricted: boolean;
  accessAllow: string[];
  createdAt: number;
  lastUsedAt: number | null;
};

export type DefaultKeyItem = KeyItem & { key: string };

export type ExportedKey = { id: string; name: string | null; key: string };

// ---------------------------------------------------------------- providers

export type ProviderItem = {
  id: string;
  label: string;
  auth: string[];
  format: string;
  website: string | null;
  envVar: string | null;
  riskNote: string | null;
  executable: boolean;
  connected: number;
  oauth:
    | {
        kind: "code" | "device";
        available: boolean;
        reason: string | null;
        loopback?: boolean;
        loopbackPort?: number | null;
      }
    | null;
  models: { id: string; label: string }[];
};

export type ConnectionItem = {
  id: string;
  provider: string;
  providerLabel: string;
  authType: "oauth" | "apikey" | "cookie";
  name: string | null;
  baseUrl: string;
  prefix: string | null;
  account: string | null;
  priority: number;
  isActive: boolean;
  sequential: boolean;
  testStatus: "untested" | "ok" | "failed";
  lastError: string | null;
  rateLimitedUntil: number | null;
  createdAt: number;
  syncedModels?: number | null;
  modelsSyncedAt?: number | null;
};

export type NodeItem = {
  id: string;
  type: "openai" | "anthropic";
  name: string;
  prefix: string;
  baseUrl: string;
  isActive: boolean;
  hasKey: boolean;
  createdAt: number;
};

export type OAuthStart =
  | { flow: "code"; state: string; url: string; redirectUri: string; loopback?: boolean; loopbackPort?: number }
  | { flow: "device"; deviceCode: string; userCode: string; verificationUri: string; interval: number; expiresIn: number };

// ---------------------------------------------------------------- routing

export type ComboItem = {
  id: string;
  name: string;
  kind: "chat" | "vision" | "audio";
  strategy: "fallback" | "roundrobin" | "smart" | "fusion";
  models: string[];
  modelConnections: (string | null)[];
  createdAt: number;
};

export type AliasItem = { alias: string; target: string; updatedAt: number };

export type RoutePreviewCandidate = {
  provider: string;
  model: string;
  connectionId: string | null;
  connectionLabel: string | null;
  reason: "eligible" | "paused" | "cooling_down" | "quota_exhausted" | "pinned" | "executor_unavailable";
};

export type RoutePreview = {
  requestedModel: string;
  combo: string | null;
  strategy: ComboItem["strategy"];
  candidates: RoutePreviewCandidate[];
};

export type CatalogModel = { id: string; label: string; disabled: boolean; overrides: Record<string, number> };
export type CatalogProvider = {
  provider: string;
  label: string;
  connected: number;
  executable: boolean;
  models: CatalogModel[];
};
export type ModelCatalog = {
  providers: CatalogProvider[];
  aliases: AliasItem[];
  combos: { name: string; kind: string; strategy: string; models: string[] }[];
};

// ---------------------------------------------------------------- usage

export type UsageTotals = {
  requests: number;
  ok: number;
  errors: number;
  aborted: number;
  prompt: number;
  completion: number;
  cached: number;
  costMicro: number;
};

export type UsageRouteConnection = {
  id: string;
  provider: string;
  name: string | null;
  active: boolean;
  requests: number;
  errors: number;
  costMicro: number;
  cooldownUntil: number | null;
};

export type UsageRoutes = {
  totalRequests: number;
  connections: UsageRouteConnection[];
};

export type UsageSummary = {
  range: string;
  totals: UsageTotals;
  routes: UsageRoutes;
  byProvider: { provider: string; requests: number; prompt: number; completion: number; cost: number }[];
  byModel: { provider: string; model: string; requests: number; prompt: number; completion: number; cost: number }[];
  byDay: { day: string; requests: number; cost: number; tokens: number }[];
};

export type UsageHistoryItem = {
  id: number;
  ts: number;
  provider: string | null;
  model: string | null;
  connectionId: string | null;
  endpoint: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costMicro: number;
  status: "ok" | "error" | "aborted";
  meta: Record<string, unknown>;
};

export type RequestDetail = {
  id: string;
  ts: number;
  status: "ok" | "error" | "aborted";
  data: {
    requestedModel?: string;
    targetModel?: string;
    format?: string | null;
    url?: string | null;
    stream?: boolean;
    promptChars?: number;
    upstreamStatus?: number;
    error?: string;
    ms?: number;
    [key: string]: unknown;
  };
};

export type QuotaWindow = {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  used?: number;
  limit?: number;
  remaining?: number;
  unit?: string;
};

export type ProviderQuota = {
  windows: QuotaWindow[];
  plan: string | null;
  note?: string | null;
  fetchedAt: number;
  error: string | null;
};

export type QuotaItem = {
  id: string;
  provider: string;
  providerLabel: string;
  authType: "oauth" | "apikey" | "cookie";
  name: string | null;
  priority: number;
  isActive: boolean;
  testStatus: string;
  lastError: string | null;
  cooldownUntil: number | null;
  quotaSupported: boolean;
  quotaNote?: string | null;
  providerQuota: ProviderQuota | null;
  checkin: CheckinState | null;
  requestsToday: number;
  errorsToday: number;
  tokensToday: number;
  costMicroToday: number;
};

export type CheckinState = {
  outcome: "claimed" | "done" | "inactive" | "ineligible" | "failed";
  credit: number | null;
  streak: number | null;
  at: number;
  nextAt: number;
  error: string | null;
};

// ---------------------------------------------------------------- import

export type ImportScanItem = {
  id: string;
  label: string;
  provider: string;
  path: string;
  status: "available" | "imported" | "missing" | "invalid";
  account: string | null;
  expiresAt: number | null;
  message: string | null;
};

// ---------------------------------------------------------------- cli tools

export type CliToolItem = {
  id: string;
  label: string;
  description: string;
  short: string;
  color: string;
  format: "json" | "toml" | "env" | "manual";
  supportsApply: boolean;
  docsUrl: string | null;
  binaryFound: boolean;
  configPath: string | null;
  configExists: boolean;
  connected: boolean;
};

export type CliModelSlot = { alias: string; label: string; envKey: string };

export type CliToolDetail = CliToolItem & {
  install: string | null;
  baseUrl: string;
  modelSlots: CliModelSlot[] | null;
  modelValues: Record<string, string>;
  snippet: string;
};
