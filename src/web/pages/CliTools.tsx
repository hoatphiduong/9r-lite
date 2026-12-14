import React, { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { Check, ChevronLeft, ChevronRight, Copy, ExternalLink, Terminal, Wand2 } from "lucide-react";
import { api, ApiError, CliToolDetail, CliToolItem, DefaultKeyItem, ModelCatalog } from "../lib/api";
import {
  Alert,
  Badge,
  Button,
  Card,
  CopyField,
  EmptyState,
  Field,
  IconButton,
  Input,
  PageHeader,
  PasswordField,
  Skeleton,
  StatusBadge,
  cx,
  useToast,
} from "../components/ui";

function statusOf(tool: CliToolItem): {
  label: string;
  tone: "neutral" | "success" | "warning" | "info";
} {
  if (tool.format === "manual") return { label: "Guide", tone: "info" };
  if (!tool.binaryFound) return { label: "Not installed", tone: "neutral" };
  if (tool.connected) return { label: "Connected", tone: "success" };
  return { label: "Not configured", tone: "warning" };
}

function ToolTile({ tool, size = "sm" }: { tool: CliToolItem; size?: "sm" | "lg" }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        "grid shrink-0 place-items-center rounded-lg font-bold",
        size === "lg" ? "size-12 text-base" : "size-9 text-xs"
      )}
      style={{ backgroundColor: `${tool.color}1f`, color: tool.color }}
    >
      {tool.short}
    </span>
  );
}

function ListView() {
  const [items, setItems] = useState<CliToolItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (quiet = false) => {
    try {
      const res = await api<{ items: CliToolItem[] }>("/api/cli-tools");
      setItems(res.items);
      setError(null);
    } catch (err) {
      if (!quiet) setError(err instanceof ApiError ? err.message : "Could not detect CLI tools.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useAutoRefresh(() => load(true));

  return (
    <div>
      <PageHeader
        title="CLI Tools"
        description="Detect installed coding agents and point them at this gateway."
      />

      {error && (
        <div className="mb-4">
          <Alert>{error}</Alert>
        </div>
      )}

      {!items ? (
        <Skeleton className="h-64 w-full" />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Terminal className="size-5" />}
          title="No tools in the registry"
          body="This build knows a fixed set of agents; none were found."
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((tool) => {
            const status = statusOf(tool);
            return (
              <Link key={tool.id} to={`/dashboard/cli-tools/${tool.id}`} className="group block">
                <Card className="h-full p-4 transition-colors duration-100 ease-product hover:border-accent/50">
                  <div className="flex items-center gap-3">
                    <ToolTile tool={tool} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold group-hover:text-accent">
                        {tool.label}
                      </p>
                      <div className="mt-1.5">
                        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                      </div>
                    </div>
                    <ChevronRight className="size-4 shrink-0 text-text-faint" aria-hidden="true" />
                  </div>
                </Card>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SnippetBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre className="max-h-80 overflow-auto rounded-lg border border-border bg-surface-2 p-3 pr-10 font-mono text-xs text-text">
        {text}
      </pre>
      <div className="absolute right-1 top-1">
        <IconButton
          label={copied ? "Copied" : "Copy snippet"}
          size="sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            } catch {
              /* clipboard can be unavailable on http origins */
            }
          }}
        >
          {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
        </IconButton>
      </div>
    </div>
  );
}

function DetailView({ id }: { id: string }) {
  const toast = useToast();
  const [detail, setDetail] = useState<CliToolDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [defaults, setDefaults] = useState<DefaultKeyItem[]>([]);
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<Record<string, string>>({});
  const [modelRefs, setModelRefs] = useState<string[]>([]);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<CliToolDetail>(`/api/cli-tools/${id}`);
      setDetail(res);
      setError(null);
      setModels((prev) => (Object.keys(prev).length ? prev : res.modelValues));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load the setup.");
    }
  }, [id]);

  useEffect(() => {
    void load();
    api<{ items: DefaultKeyItem[] }>("/api/keys/defaults")
      .then((res) => setDefaults(res.items))
      .catch(() => setDefaults([]));
    api<ModelCatalog>("/api/models")
      .then((catalog) => {
        const refs = new Set<string>();
        for (const p of catalog.providers) {
          if (!p.connected) continue;
          for (const m of p.models) if (!m.disabled) refs.add(`${p.provider}/${m.id}`);
        }
        for (const a of catalog.aliases) refs.add(a.alias);
        for (const combo of catalog.combos) refs.add(combo.name);
        setModelRefs([...refs].sort());
      })
      .catch(() => setModelRefs([]));
  }, [load]);

  useEffect(() => {
    if (!apiKey && defaults.length) setApiKey(defaults[0].key);
  }, [defaults, apiKey]);

  const apply = async () => {
    if (!detail) return;
    setApplying(true);
    setApplyError(null);
    try {
      const res = await api<{ ok: boolean; configPath: string }>(`/api/cli-tools/${detail.id}/apply`, {
        method: "POST",
        json: { apiKey, models },
      });
      toast.push(`Wrote ${res.configPath}`);
      await load();
    } catch (err) {
      setApplyError(err instanceof ApiError ? err.message : "Could not write the config.");
    } finally {
      setApplying(false);
    }
  };

  if (error) {
    return (
      <div className="space-y-4">
        <BackLink />
        <Alert>{error}</Alert>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-4">
        <BackLink />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const status = statusOf(detail);
  const snippetText = detail.modelSlots?.length
    ? JSON.stringify(
        {
          env: {
            ANTHROPIC_BASE_URL: detail.baseUrl,
            ANTHROPIC_AUTH_TOKEN: apiKey || "sk-9r-…",
            ...Object.fromEntries(
              detail.modelSlots
                .filter((slot) => models[slot.alias]?.trim())
                .map((slot) => [slot.envKey, models[slot.alias].trim()])
            ),
          },
        },
        null,
        2
      )
    : apiKey
      ? detail.snippet.split("sk-9r-…").join(apiKey)
      : detail.snippet;

  return (
    <div className="space-y-4">
      <BackLink />

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <ToolTile tool={detail} size="lg" />
          <div>
            <h1 className="text-lg font-semibold text-text">{detail.label}</h1>
            <p className="mt-0.5 text-sm text-text-muted">{detail.description}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
          {detail.docsUrl && (
            <a
              href={detail.docsUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-sm font-semibold text-text-muted hover:text-text"
            >
              Docs <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          )}
        </div>
      </div>

      {!detail.binaryFound && detail.install && (
        <Card className="p-4">
          <p className="mb-1.5 text-sm font-semibold">Install</p>
          <p className="mb-2 text-xs text-text-muted">
            {detail.format === "manual"
              ? "Not installed yet? Set it up, then refresh this page."
              : "The command was not found on this machine. Install it, then refresh this page."}
          </p>
          <CopyField value={detail.install} label="Copy install command" />
        </Card>
      )}

      <div className="grid gap-3 lg:grid-cols-2">
        <Card className="space-y-4 p-4">
          <p className="text-sm font-semibold">Connection</p>
          <Field label="Endpoint" hint="What the agent talks to. Point it at this gateway.">
            <CopyField value={detail.baseUrl} label="Copy endpoint" />
          </Field>
          {detail.supportsApply ? (
            <>
              <Field
                label="API key"
                hint="Pick a saved key or paste one from Endpoint; the file is written with this key."
                htmlFor="cli-api-key"
              >
                <PasswordField
                  id="cli-api-key"
                  placeholder="sk-9r-…"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </Field>
              {defaults.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {defaults.map((k) => (
                    <button
                      key={k.id}
                      type="button"
                      onClick={() => setApiKey(k.key)}
                      className={cx(
                        "inline-flex h-7 items-center rounded-pill border px-2.5 text-xs font-semibold transition-colors duration-100 ease-product",
                        apiKey === k.key
                          ? "border-accent/50 bg-accent-soft text-accent"
                          : "border-border bg-surface text-text-muted hover:text-text"
                      )}
                    >
                      {k.name ?? "Default"} · …{k.last4}
                    </button>
                  ))}
                  <Link
                    to="/dashboard/endpoint"
                    className="text-xs font-semibold text-text-muted hover:text-text"
                  >
                    Manage keys
                  </Link>
                </div>
              )}
              {detail.modelSlots && detail.modelSlots.length > 0 && (
                <div className="space-y-3 rounded-lg border border-border bg-surface-2/50 p-3">
                  <div>
                    <p className="text-sm font-semibold">Model slots</p>
                    <p className="mt-0.5 text-xs text-text-muted">
                      Point Claude Code's built-in aliases at any model this gateway routes. Leave a
                      slot blank to skip it.
                    </p>
                  </div>
                  {detail.modelSlots.map((slot) => (
                    <Field key={slot.alias} label={slot.label} htmlFor={`slot-${slot.alias}`}>
                      <Input
                        id={`slot-${slot.alias}`}
                        list="cli-model-refs"
                        placeholder="provider/model"
                        value={models[slot.alias] ?? ""}
                        onChange={(e) =>
                          setModels((prev) => ({ ...prev, [slot.alias]: e.target.value }))
                        }
                      />
                    </Field>
                  ))}
                  <datalist id="cli-model-refs">
                    {modelRefs.map((ref) => (
                      <option key={ref} value={ref} />
                    ))}
                  </datalist>
                </div>
              )}
              {applyError && <Alert>{applyError}</Alert>}
              <div className="flex items-center gap-3">
                <Button size="sm" onClick={() => void apply()} loading={applying} disabled={!apiKey}>
                  Write config
                </Button>
                <p className="flex items-center gap-1.5 text-xs text-text-faint">
                  <Wand2 className="size-3.5" aria-hidden="true" />
                  Only the fields shown are merged; everything else is preserved.
                </p>
              </div>
            </>
          ) : (
            <Alert tone="info">
              {detail.configPath
                ? "This config format is not written automatically. Copy the snippet beside it."
                : "This agent is configured in its own settings screen. Copy the values above."}
            </Alert>
          )}
        </Card>

        <Card className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold">
              {detail.configPath ? "Config file" : "Setup steps"}
            </p>
            {detail.configExists && <Badge tone="info">config on disk</Badge>}
          </div>
          {detail.configPath ? (
            <p className="text-xs text-text-muted">
              <code className="break-all font-mono text-text">{detail.configPath}</code>
              {detail.configExists
                ? detail.connected
                  ? " — points at this gateway."
                  : " — exists, but not pointed at this gateway yet."
                : " — will be created on write."}
            </p>
          ) : (
            <p className="text-xs text-text-muted">In-app configuration; nothing is written on disk.</p>
          )}
          <SnippetBlock text={snippetText} />
        </Card>
      </div>
    </div>
  );
}

function BackLink() {
  return (
    <Link
      to="/dashboard/cli-tools"
      className="inline-flex items-center gap-1 text-sm font-semibold text-text-muted hover:text-text"
    >
      <ChevronLeft className="size-4" aria-hidden="true" /> Back to CLI Tools
    </Link>
  );
}

export default function CliTools() {
  const { id } = useParams<{ id: string }>();
  return id ? <DetailView id={id} /> : <ListView />;
}
