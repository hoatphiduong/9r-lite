// CLI tools: detect common coding CLIs on this machine and, where the config
// format is public and stable, write (or preview) the gateway settings.
// Every write keeps a timestamped backup next to the original file.

import { Hono } from "hono";
import { existsSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { requireSession } from "./auth";

type ModelSlot = { alias: string; label: string; envKey: string };

type CliTool = {
  id: string;
  label: string;
  description: string;
  short: string;
  color: string;
  install?: string;
  binary: string;
  configPath: () => string;
  format: "json" | "toml" | "env" | "manual";
  supportsApply: boolean;
  docsUrl?: string;
  modelSlots?: ModelSlot[];
  baseUrl: (origin: string) => string;
  snippet: (origin: string, key: string) => string;
  apply?: (configPath: string, origin: string, key: string, models?: Record<string, string>) => void;
};

const home = () => homedir();

function mergeJson(file: string, mutate: (json: Record<string, any>) => void) {
  let json: Record<string, any> = {};
  if (existsSync(file)) {
    try {
      json = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error("The existing config is not valid JSON; fix it first.");
    }
    copyFileSync(file, `${file}.9r-backup-${Date.now()}`);
  } else {
    mkdirSync(dirname(file), { recursive: true });
  }
  mutate(json);
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`, "utf8");
}

// Claude Code resolves its built-in aliases via these env keys, so each slot
// can point at any model ref this gateway routes.
const CLAUDE_MODEL_SLOTS: ModelSlot[] = [
  { alias: "sonnet", label: "Sonnet", envKey: "ANTHROPIC_DEFAULT_SONNET_MODEL" },
  { alias: "opus", label: "Opus", envKey: "ANTHROPIC_DEFAULT_OPUS_MODEL" },
  { alias: "haiku", label: "Haiku", envKey: "ANTHROPIC_DEFAULT_HAIKU_MODEL" },
];

const TOOLS: CliTool[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    description: "Anthropic's terminal coding agent. Uses ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN.",
    short: "CC",
    color: "#D97757",
    install: "npm install -g @anthropic-ai/claude-code",
    binary: "claude",
    configPath: () => join(home(), ".claude", "settings.json"),
    format: "json",
    supportsApply: true,
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/settings",
    modelSlots: CLAUDE_MODEL_SLOTS,
    baseUrl: (origin) => origin,
    snippet: (origin, key) =>
      `{
  "env": {
    "ANTHROPIC_BASE_URL": "${origin}",
    "ANTHROPIC_AUTH_TOKEN": "${key}"
  }
}`,
    apply: (file, origin, key, models) => {
      mergeJson(file, (json) => {
        json.env = { ...(json.env ?? {}), ANTHROPIC_BASE_URL: origin, ANTHROPIC_AUTH_TOKEN: key };
        for (const slot of CLAUDE_MODEL_SLOTS) {
          if (!models || !(slot.alias in models)) continue;
          const value = models[slot.alias];
          if (value) json.env[slot.envKey] = value;
          else delete json.env[slot.envKey];
        }
      });
    },
  },
  {
    id: "codex",
    label: "OpenAI Codex CLI",
    description: "OpenAI's terminal agent. Point a custom model provider at this gateway in config.toml.",
    short: "CX",
    color: "#10A37F",
    install: "npm install -g @openai/codex",
    binary: "codex",
    configPath: () => join(home(), ".codex", "config.toml"),
    format: "toml",
    supportsApply: false,
    docsUrl: "https://developers.openai.com/codex",
    baseUrl: (origin) => `${origin}/v1`,
    snippet: (origin, key) =>
      `model = "gpt-5.5"
model_provider = "9r"

[model_providers.9r]
name = "9deep-seek"
base_url = "${origin}/v1"
env_key = "NINE_R_API_KEY"

# then: setx NINE_R_API_KEY ${key}   (Windows)
#       export NINE_R_API_KEY=${key} (macOS/Linux)`,
  },
  {
    id: "opencode",
    label: "OpenCode",
    description: "Open-source terminal agent. Accepts any OpenAI-compatible provider in opencode.json.",
    short: "OC",
    color: "#E87040",
    install: "npm install -g opencode-ai",
    binary: "opencode",
    configPath: () => join(home(), ".config", "opencode", "opencode.json"),
    format: "json",
    supportsApply: true,
    docsUrl: "https://opencode.ai/docs/providers/",
    baseUrl: (origin) => `${origin}/v1`,
    snippet: (origin, key) =>
      `{
  "provider": {
    "9r": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "9deep-seek",
      "options": { "baseURL": "${origin}/v1", "apiKey": "${key}" },
      "models": { "gpt-5.5": {}, "claude-sonnet-5-5": {} }
    }
  }
}`,
    apply: (file, origin, key) => {
      mergeJson(file, (json) => {
        json.provider = json.provider ?? {};
        json.provider["9r"] = {
          npm: "@ai-sdk/openai-compatible",
          name: "9deep-seek",
          options: { baseURL: `${origin}/v1`, apiKey: key },
          models: { "gpt-5.5": {}, "claude-sonnet-5-5": {} },
        };
      });
    },
  },
  {
    id: "continue",
    label: "Continue",
    description: "VS Code / JetBrains assistant. Add the gateway as an OpenAI-compatible model.",
    short: "CN",
    color: "#7C3AED",
    install: "Install the Continue extension from the VS Code / JetBrains marketplace",
    binary: "continue",
    configPath: () => join(home(), ".continue", "config.json"),
    format: "json",
    supportsApply: true,
    docsUrl: "https://docs.continue.dev/reference",
    baseUrl: (origin) => `${origin}/v1`,
    snippet: (origin, key) =>
      `{
  "models": [
    {
      "title": "9deep-seek",
      "provider": "openai",
      "model": "gpt-5.5",
      "apiBase": "${origin}/v1",
      "apiKey": "${key}"
    }
  ]
}`,
    apply: (file, origin, key) => {
      mergeJson(file, (json) => {
        const models: any[] = Array.isArray(json.models) ? json.models : [];
        json.models = models.filter((m) => m?.title !== "9deep-seek" && m?.title !== "9r-lite");
        json.models.unshift({
          title: "9deep-seek",
          provider: "openai",
          model: "gpt-5.5",
          apiBase: `${origin}/v1`,
          apiKey: key,
        });
      });
    },
  },
  {
    id: "cursor",
    label: "Cursor",
    description: "Set OpenAI Base URL + API key under Settings → Models. Configured in the app, not on disk.",
    short: "CU",
    color: "#6B7280",
    install: "Download Cursor from cursor.com",
    binary: "cursor",
    configPath: () => "",
    format: "manual",
    supportsApply: false,
    baseUrl: (origin) => `${origin}/v1`,
    snippet: (origin, key) =>
      `Open Settings → Models → OpenAI API key:
  API key:    ${key}
  Base URL:   ${origin}/v1  (enable "Override OpenAI Base URL")`,
  },
  {
    id: "cline",
    label: "Cline / Roo Code",
    description: "VS Code extensions. Choose “OpenAI Compatible” and paste the values in their settings.",
    short: "CL",
    color: "#10B981",
    install: "Install the Cline extension from the VS Code marketplace",
    binary: "",
    configPath: () => "",
    format: "manual",
    supportsApply: false,
    baseUrl: (origin) => `${origin}/v1`,
    snippet: (origin, key) =>
      `Provider:   OpenAI Compatible
  Base URL:   ${origin}/v1
  API key:    ${key}
  Model:      gpt-5.5`,
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    description: "Google's terminal agent. Works with GEMINI_API_KEY for direct Gemini access.",
    short: "GM",
    color: "#4285F4",
    install: "npm install -g @google/gemini-cli",
    binary: "gemini",
    configPath: () => join(home(), ".gemini", "settings.json"),
    format: "manual",
    supportsApply: false,
    baseUrl: (origin) => origin,
    snippet: (origin, key) =>
      `Gemini CLI talks to Google directly; to route it through the gateway,
  keep a Gemini connection in Providers and use model refs like
  "gemini/gemini-2.5-pro" from other tools.

  Direct (no gateway):  GEMINI_API_KEY=${key}`,
  },
];

function toolById(id: string): CliTool | undefined {
  return TOOLS.find((t) => t.id === id);
}

function detected(
  tool: CliTool,
  origin: string
): { binary: boolean; configPath: string; configExists: boolean; connected: boolean } {
  const configPath = tool.configPath();
  const configExists = !!configPath && existsSync(configPath);
  let connected = false;
  if (configExists) {
    try {
      // A config counts as connected when it carries this gateway's host, so a
      // tailscale/https switch keeps reading as connected.
      connected = readFileSync(configPath, "utf8").includes(new URL(origin).host);
    } catch {
      connected = false;
    }
  }
  return {
    binary: tool.binary ? !!Bun.which(tool.binary) : false,
    configPath,
    configExists,
    connected,
  };
}

function readModelValues(tool: CliTool): Record<string, string> {
  if (!tool.modelSlots?.length) return {};
  const file = tool.configPath();
  if (!file || !existsSync(file)) return {};
  try {
    const env = JSON.parse(readFileSync(file, "utf8"))?.env ?? {};
    const out: Record<string, string> = {};
    for (const slot of tool.modelSlots) {
      if (typeof env[slot.envKey] === "string") out[slot.alias] = env[slot.envKey];
    }
    return out;
  } catch {
    return {};
  }
}

export const cliToolsRoutes = new Hono();
cliToolsRoutes.use("*", requireSession);

cliToolsRoutes.get("/", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    items: TOOLS.map((t) => {
      const d = detected(t, origin);
      return {
        id: t.id,
        label: t.label,
        description: t.description,
        short: t.short,
        color: t.color,
        format: t.format,
        supportsApply: t.supportsApply,
        docsUrl: t.docsUrl ?? null,
        binaryFound: d.binary,
        configPath: d.configPath || null,
        configExists: d.configExists,
        connected: d.connected,
      };
    }),
  });
});

cliToolsRoutes.get("/:id", (c) => {
  const tool = toolById(c.req.param("id"));
  if (!tool) return c.json({ error: "not_found" }, 404);
  const origin = new URL(c.req.url).origin;
  const d = detected(tool, origin);
  return c.json({
    id: tool.id,
    label: tool.label,
    description: tool.description,
    short: tool.short,
    color: tool.color,
    install: tool.install ?? null,
    format: tool.format,
    supportsApply: tool.supportsApply,
    docsUrl: tool.docsUrl ?? null,
    baseUrl: tool.baseUrl(origin),
    modelSlots: tool.modelSlots ?? null,
    modelValues: readModelValues(tool),
    binaryFound: d.binary,
    configPath: d.configPath || null,
    configExists: d.configExists,
    connected: d.connected,
    snippet: tool.snippet(origin, "sk-9r-…"),
  });
});

cliToolsRoutes.post("/:id/apply", async (c) => {
  const tool = toolById(c.req.param("id"));
  if (!tool) return c.json({ error: "not_found" }, 404);
  if (!tool.supportsApply || !tool.apply) {
    return c.json({ error: "apply_not_supported", message: "This tool is configured in its own UI; use the snippet." }, 400);
  }
  let body: { apiKey?: unknown; models?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const key = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  if (!key.startsWith("sk-9r-")) {
    return c.json({ error: "api_key_required", message: "Create an API key under Endpoint and paste it here." }, 400);
  }
  let models: Record<string, string> | undefined;
  if (body.models && typeof body.models === "object" && !Array.isArray(body.models)) {
    const known = new Set((tool.modelSlots ?? []).map((s) => s.alias));
    models = {};
    for (const [alias, value] of Object.entries(body.models as Record<string, unknown>)) {
      if (!known.has(alias) || typeof value !== "string") continue;
      models[alias] = value.replace(/[\r\n]/g, "").trim().slice(0, 160);
    }
  }
  const origin = new URL(c.req.url).origin;
  const file = tool.configPath();
  try {
    tool.apply(file, origin, key, models);
    return c.json({ ok: true, configPath: file });
  } catch (e) {
    return c.json({ error: "apply_failed", message: e instanceof Error ? e.message : "Could not write the config." }, 500);
  }
});
