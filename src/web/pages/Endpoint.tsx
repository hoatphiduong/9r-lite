import React, { useCallback, useEffect, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { writeClipboard } from "../lib/clipboard";
import { Copy, Download, Info, KeyRound, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { api, ApiError, DefaultKeyItem, ExportedKey, formatDate, KeyItem, Settings } from "../lib/api";
import { keysToCsv, keysToText } from "../lib/keyExport";
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmModal,
  CopyField,
  EmptyState,
  Field,
  IconButton,
  Input,
  Modal,
  PageHeader,
  Skeleton,
  StatusBadge,
  Toggle,
  useToast,
  cx,
} from "../components/ui";

const maskKey = (last4: string | null) => `sk-9r-${"•".repeat(24)}${last4 ?? "????"}`;

function parseAllow(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 50);
}

export default function Endpoint() {
  const toast = useToast();
  const [keys, setKeys] = useState<KeyItem[]>([]);
  const [defaultKeys, setDefaultKeys] = useState<DefaultKeyItem[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [requireBusy, setRequireBusy] = useState(false);
  const [snippet, setSnippet] = useState<"openai" | "claude">("openai");

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [restricted, setRestricted] = useState(false);
  const [allowText, setAllowText] = useState("");
  const [creating, setCreating] = useState(false);
  const [createdKey, setCreatedKey] = useState<string | null>(null);

  const [accessKey, setAccessKey] = useState<KeyItem | null>(null);
  const [accessRestricted, setAccessRestricted] = useState(false);
  const [accessText, setAccessText] = useState("");
  const [accessBusy, setAccessBusy] = useState(false);

  const [deleting, setDeleting] = useState<KeyItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [copyBusy, setCopyBusy] = useState(false);
  const [exported, setExported] = useState<ExportedKey[] | null>(null);
  // Ids that vanished from the list must not reach the export call.
  const selectedIds = keys.filter((k) => selected.has(k.id)).map((k) => k.id);
  const allSelected = keys.length > 0 && selectedIds.length === keys.length;

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    if (!quiet) setError(null);
    try {
      const [keysRes, settingsRes] = await Promise.all([
        api<{ items: KeyItem[] }>("/api/keys"),
        api<Settings>("/api/settings"),
      ]);
      setKeys(keysRes.items);
      setSettings(settingsRes);
    } catch (err) {
      if (!quiet) setError(err instanceof ApiError ? err.message : "Could not load this page.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    // The default key is returned in full, so it is fetched once instead of on
    // every refresh tick.
    void api<{ items: DefaultKeyItem[] }>("/api/keys/defaults")
      .then((res) => setDefaultKeys(res.items))
      .catch(() => {});
  }, [load]);
  useAutoRefresh(() => load(true));

  const currentBaseUrl = `${window.location.origin}/v1`;
  const tailscaleOrigin = window.location.hostname.endsWith(".ts.net")
    ? window.location.origin
    : settings?.tailscaleUrl;
  const tailscaleBaseUrl = tailscaleOrigin ? `${tailscaleOrigin}/v1` : null;
  const showTailscaleField = tailscaleBaseUrl !== null && tailscaleBaseUrl !== currentBaseUrl;

  const toggleRequire = async (next: boolean) => {
    setRequireBusy(true);
    try {
      const updated = await api<Settings>("/api/settings", {
        method: "PATCH",
        json: { requireLogin: next },
      });
      setSettings(updated);
      toast.push(next ? "API keys are now required." : "The gateway is open on this network.");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not save the setting.", "error");
    } finally {
      setRequireBusy(false);
    }
  };

  const createKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      const res = await api<{ key: string; item: KeyItem }>("/api/keys", {
        method: "POST",
        json: { name, accessRestricted: restricted, accessAllow: restricted ? parseAllow(allowText) : [] },
      });
      setCreatedKey(res.key);
      setKeys((list) => [res.item, ...list]);
      toast.push("Key created.");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not create the key.", "error");
    } finally {
      setCreating(false);
    }
  };

  const closeCreate = () => {
    setCreateOpen(false);
    setName("");
    setRestricted(false);
    setAllowText("");
    setCreatedKey(null);
  };

  const openAccess = (key: KeyItem) => {
    setAccessKey(key);
    setAccessRestricted(key.accessRestricted);
    setAccessText(key.accessAllow.join("\n"));
  };

  const saveAccess = async () => {
    if (!accessKey) return;
    setAccessBusy(true);
    try {
      const res = await api<{ item: KeyItem }>(`/api/keys/${accessKey.id}`, {
        method: "PATCH",
        json: { accessRestricted, accessAllow: accessRestricted ? parseAllow(accessText) : [] },
      });
      setKeys((list) => list.map((k) => (k.id === accessKey.id ? res.item : k)));
      setAccessKey(null);
      toast.push("Key access saved.");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not update the key.", "error");
    } finally {
      setAccessBusy(false);
    }
  };

  const toggleKey = async (key: KeyItem, next: boolean) => {
    try {
      const res = await api<{ item: KeyItem }>(`/api/keys/${key.id}`, {
        method: "PATCH",
        json: { isActive: next },
      });
      setKeys((list) => list.map((k) => (k.id === key.id ? res.item : k)));
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not update the key.", "error");
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api(`/api/keys/${deleting.id}`, { method: "DELETE" });
      setKeys((list) => list.filter((k) => k.id !== deleting.id));
      setDefaultKeys((list) => list.filter((k) => k.id !== deleting.id));
      toast.push("Key revoked.");
      setDeleting(null);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not revoke the key.", "error");
    } finally {
      setDeleteBusy(false);
    }
  };

  const toggleSelected = (id: string, next: boolean) => {
    setSelected((current) => {
      const updated = new Set(current);
      if (next) updated.add(id);
      else updated.delete(id);
      return updated;
    });
  };

  const loadSelected = async (): Promise<ExportedKey[] | null> => {
    if (!selectedIds.length || copyBusy) return null;
    setCopyBusy(true);
    try {
      const res = await api<{ items: ExportedKey[] }>("/api/keys/export", {
        method: "POST",
        json: { ids: selectedIds },
      });
      const usable = res.items.filter((item) => item.key);
      if (!usable.length) {
        toast.push("Those keys could not be decrypted on this install.", "error");
        return null;
      }
      return usable;
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not read the selected keys.", "error");
      return null;
    } finally {
      setCopyBusy(false);
    }
  };

  const copySelected = async () => {
    const items = await loadSelected();
    if (!items) return;
    await writeClipboard(items.map((item) => item.key).join("\n"));
    toast.push(`Copied ${items.length} key${items.length === 1 ? "" : "s"}.`);
  };

  const exportSelected = async () => {
    const items = await loadSelected();
    if (!items) return;
    setExported(items);
  };

  const downloadExport = (format: "txt" | "csv") => {
    if (!exported?.length) return;
    const text = format === "csv" ? keysToCsv(exported) : keysToText(exported);
    const blob = new Blob([text], { type: format === "csv" ? "text/csv;charset=utf-8" : "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `9deep-seek-keys-${new Date().toISOString().slice(0, 10)}.${format}`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const baseUrl = currentBaseUrl;
  const openaiSnippet = `curl ${baseUrl}/chat/completions \\
  -H "Authorization: Bearer YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-5.5","messages":[{"role":"user","content":"Hello"}]}'`;

  const claudeSnippet = `curl ${baseUrl}/messages \\
  -H "x-api-key: YOUR_KEY" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"claude-sonnet-5-5","max_tokens":256,"messages":[{"role":"user","content":"Hello"}]}'`;

  return (
    <div>
      <PageHeader
        title="Endpoint"
        description="Point your OpenAI- and Anthropic-compatible tools at this gateway."
      />

      {error && (
        <div className="mb-4">
          <Alert>
            {error}{" "}
            <button className="font-semibold underline" onClick={() => void load()}>
              Retry
            </button>
          </Alert>
        </div>
      )}

      <div className="space-y-4">
        <Card className="p-5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-md font-semibold">API endpoint</h2>
              <p className="text-sm text-text-muted">
                Set this as the base URL in any OpenAI SDK or CLI.
              </p>
            </div>
            <Badge>{tailscaleBaseUrl ? "Tailscale ready" : "Current access"}</Badge>
          </div>
          <div className="mt-4 space-y-3">
            <Field label="Current base URL" hint="Keys are created below and sent as a Bearer token.">
              <CopyField value={currentBaseUrl} label="Copy current base URL" />
            </Field>
            {showTailscaleField && (
              <Field label="Tailscale base URL" hint="Use this HTTPS URL from devices signed in to your tailnet.">
                <CopyField value={tailscaleBaseUrl} label="Copy Tailscale base URL" />
              </Field>
            )}
          </div>

          <div className="mt-4">
            <div className="flex gap-1 rounded-lg border border-border bg-surface-2 p-1" role="tablist" aria-label="Client format">
              {(["openai", "claude"] as const).map((kind) => (
                <button
                  key={kind}
                  role="tab"
                  aria-selected={snippet === kind}
                  onClick={() => setSnippet(kind)}
                  className={cx(
                    "h-8 flex-1 rounded-md text-sm font-semibold transition-colors duration-100",
                    snippet === kind ? "bg-surface text-text shadow-card" : "text-text-muted hover:text-text"
                  )}
                >
                  {kind === "openai" ? "OpenAI format" : "Claude format"}
                </button>
              ))}
            </div>
            <pre className="mt-3 overflow-x-auto rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs leading-relaxed text-text">
              {snippet === "openai" ? openaiSnippet : claudeSnippet}
            </pre>
            <p className="mt-2 text-xs text-text-faint">
              Both surfaces share the same routing, fallback and usage accounting. The Claude
              endpoint accepts <code className="font-mono">x-api-key</code> or a Bearer token.
            </p>
          </div>

          <div className="mt-4 flex items-center gap-2 text-xs text-text-faint">
            <Info className="size-3.5 shrink-0" aria-hidden="true" />
            {tailscaleBaseUrl
              ? "Tailscale Serve keeps remote access within your tailnet. Do not enable Funnel or expose the gateway port publicly."
              : "To show your Tailscale URL here, set TAILSCALE_URL to the HTTPS address from tailscale serve status and restart the gateway."}
          </div>
        </Card>

        <Card className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-md font-semibold">API keys</h2>
              <p className="text-sm text-text-muted">Client keys for the gateway.</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={selectedIds.length === 0}
                loading={copyBusy}
                onClick={() => void copySelected()}
              >
                <Copy className="size-3.5" /> Copy selected ({selectedIds.length})
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={selectedIds.length === 0}
                loading={copyBusy}
                onClick={() => void exportSelected()}
              >
                <Download className="size-3.5" /> Export selected ({selectedIds.length})
              </Button>
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                <Plus className="size-3.5" /> Create key
              </Button>
            </div>
          </div>

          {defaultKeys.length > 0 && (
            <div className="mt-4 rounded-lg border border-border bg-surface-2 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold">Default key</p>
                  <p className="text-xs text-text-muted">
                    Created on first run so the gateway works without setup. Revoke it and make your
                    own below whenever you like.
                  </p>
                </div>
                <Badge tone="success">ready to use</Badge>
              </div>
              <div className="mt-2 space-y-2">
                {defaultKeys.map((k) => (
                  <CopyField key={k.id} value={k.key} label={`Copy ${k.name ?? "default key"}`} />
                ))}
              </div>
            </div>
          )}

          <div className="mt-4 flex items-center justify-between gap-4 rounded-lg border border-border bg-surface-2 px-4 py-3">
            <div>
              <p className="text-sm font-semibold">Require API key</p>
              <p className="text-xs text-text-muted">
                Requests without a valid key are rejected with 401. The dashboard always requires
                signing in.
              </p>
            </div>
            <Toggle
              checked={!!settings?.requireLogin}
              disabled={!settings || requireBusy}
              label="Require API key"
              onChange={(next) => void toggleRequire(next)}
            />
          </div>

          <div className="mt-4">
            {loading ? (
              <div className="space-y-2">
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
              </div>
            ) : keys.length === 0 ? (
              <EmptyState
                icon={<KeyRound className="size-5" />}
                title="No keys yet"
                body="Create a key for your CLI or SDK. The full key is shown once."
                action={
                  <Button size="sm" onClick={() => setCreateOpen(true)}>
                    <Plus className="size-3.5" /> Create key
                  </Button>
                }
              />
            ) : (
              <>
                <label className="mb-2 flex w-fit items-center gap-2 text-xs text-text-muted">
                  <input
                    type="checkbox"
                    className="size-4 accent-accent"
                    checked={allSelected}
                    onChange={(e) => setSelected(e.target.checked ? new Set(keys.map((k) => k.id)) : new Set())}
                  />
                  Select all
                </label>
                <ul className="divide-y divide-border">
                  {keys.map((key) => (
                    <li key={key.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <input
                          type="checkbox"
                          className="size-4 shrink-0 accent-accent"
                          aria-label={`Select ${key.name ?? "key"}`}
                          checked={selected.has(key.id)}
                          onChange={(e) => toggleSelected(key.id, e.target.checked)}
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm font-semibold">{key.name}</p>
                            {key.isDefault && <Badge>default</Badge>}
                            {!key.isActive && <StatusBadge>Revoked</StatusBadge>}
                            {key.accessRestricted && (
                              <Badge tone="warning">
                                <ShieldCheck className="size-3" /> {key.accessAllow.length || 0} allowed
                              </Badge>
                            )}
                          </div>
                          <code className="mt-0.5 block truncate font-mono text-xs text-text-muted">
                            {maskKey(key.last4)}
                          </code>
                          <p className="mt-1 text-xs text-text-faint">
                            Created {formatDate(key.createdAt)}
                            {key.lastUsedAt ? ` · last used ${formatDate(key.lastUsedAt)}` : " · never used"}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <IconButton label={`Manage access for ${key.name}`} onClick={() => openAccess(key)}>
                          <ShieldCheck className="size-4" />
                        </IconButton>
                        <Toggle
                          checked={key.isActive}
                          label={`Enable ${key.name}`}
                          onChange={(next) => void toggleKey(key, next)}
                        />
                        <IconButton label={`Revoke ${key.name}`} onClick={() => setDeleting(key)}>
                          <Trash2 className="size-4" />
                        </IconButton>
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </Card>
      </div>

      <Modal
        open={!!exported}
        onClose={() => setExported(null)}
        title={`Exported ${exported?.length ?? 0} key${(exported?.length ?? 0) === 1 ? "" : "s"}`}
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setExported(null)}>
              Close
            </Button>
            <Button variant="secondary" size="sm" onClick={() => downloadExport("csv")}>
              <Download className="size-3.5" /> Download .csv
            </Button>
            <Button size="sm" onClick={() => downloadExport("txt")}>
              <Download className="size-3.5" /> Download .txt
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Alert tone="warning">
            Anyone with these keys can spend your provider quota. Store the file somewhere safe and revoke keys you no
            longer use.
          </Alert>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {(exported ?? []).map((item) => (
              <li key={item.id} className="space-y-1 px-3 py-2">
                <p className="text-xs font-semibold text-text-muted">{item.name || "Unnamed key"}</p>
                <CopyField value={item.key} label={`Copy ${item.name || "key"}`} />
              </li>
            ))}
          </ul>
        </div>
      </Modal>

      <Modal
        open={createOpen}
        onClose={closeCreate}
        title={createdKey ? "Key created" : "New API key"}
        footer={
          createdKey ? (
            <Button size="sm" onClick={closeCreate}>
              Done
            </Button>
          ) : (
            <>
              <Button variant="secondary" size="sm" onClick={closeCreate} disabled={creating}>
                Cancel
              </Button>
              <Button size="sm" loading={creating} onClick={createKey} type="submit" form="create-key">
                Create key
              </Button>
            </>
          )
        }
      >
        {createdKey ? (
          <div className="space-y-3">
            <Alert tone="info">Copy this key now. It will not be shown again.</Alert>
            <CopyField value={createdKey} label="Copy key" />
          </div>
        ) : (
          <form id="create-key" onSubmit={createKey} className="space-y-4">
            <Field label="Name" htmlFor="key-name" hint="Shown in logs so you can tell keys apart.">
              <Input
                id="key-name"
                autoFocus
                placeholder="laptop CLI"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
              <div>
                <p className="text-sm font-semibold">Restrict models</p>
                <p className="text-xs text-text-muted">Only listed models, combos or aliases are usable.</p>
              </div>
              <Toggle checked={restricted} label="Restrict models" onChange={setRestricted} />
            </div>
            {restricted && (
              <Field
                label="Allowed models"
                htmlFor="key-allow"
                hint="One per line: model ids, provider/model, combo or alias names."
              >
                <textarea
                  id="key-allow"
                  rows={4}
                  value={allowText}
                  onChange={(e) => setAllowText(e.target.value)}
                  placeholder={"gpt-5.5\ngemini/gemini-2.5-pro\ncoding-fallback"}
                  className="w-full rounded-md border border-border-input bg-surface px-3 py-2 font-mono text-sm text-text placeholder:text-text-faint focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
                />
              </Field>
            )}
          </form>
        )}
      </Modal>

      <Modal
        open={!!accessKey}
        onClose={() => setAccessKey(null)}
        title={`Model access · ${accessKey?.name ?? ""}`}
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setAccessKey(null)} disabled={accessBusy}>
              Cancel
            </Button>
            <Button size="sm" loading={accessBusy} onClick={() => void saveAccess()}>
              Save
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
            <div>
              <p className="text-sm font-semibold">Restrict models</p>
              <p className="text-xs text-text-muted">An unrestricted key can call everything the gateway routes.</p>
            </div>
            <Toggle checked={accessRestricted} label="Restrict models" onChange={setAccessRestricted} />
          </div>
          {accessRestricted && (
            <Field label="Allowed models" htmlFor="key-allow-edit" hint="One per line: model ids, provider/model, combo or alias names.">
              <textarea
                id="key-allow-edit"
                rows={5}
                value={accessText}
                onChange={(e) => setAccessText(e.target.value)}
                placeholder={"gpt-5.5\ngemini/gemini-2.5-pro\ncoding-fallback"}
                className="w-full rounded-md border border-border-input bg-surface px-3 py-2 font-mono text-sm text-text placeholder:text-text-faint focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
              />
            </Field>
          )}
        </div>
      </Modal>

      <ConfirmModal
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
        title={`Revoke “${deleting?.name}”?`}
        body="Requests that use this key will fail immediately. This cannot be undone."
        confirmLabel="Revoke key"
        busy={deleteBusy}
      />
    </div>
  );
}
