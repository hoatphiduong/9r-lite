import React, { useCallback, useEffect, useRef, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { writeClipboard } from "../lib/clipboard";
import { connectionKeysToCsv, connectionKeysToText, type ExportedConnectionKey } from "../lib/keyExport";
import { Boxes, ChevronDown, Cloud, Copy, Download, ExternalLink, KeyRound, ListOrdered, Loader2, Pencil, Plus, Power, RefreshCw, Search, Server, Trash2, Zap } from "lucide-react";
import {
  api,
  ApiError,
  ConnectionItem,
  formatDate,
  ImportScanItem,
  NodeItem,
  OAuthStart,
  ProviderItem,
} from "../lib/api";
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmModal,
  CopyField,
  cx,
  EmptyState,
  Field,
  FOCUS,
  IconButton,
  Input,
  Modal,
  PageHeader,
  PasswordField,
  Skeleton,
  StatusBadge,
  useToast,
} from "../components/ui";

function statusBadge(conn: ConnectionItem) {
  if (!conn.isActive) return <StatusBadge>Paused</StatusBadge>;
  if (conn.rateLimitedUntil && conn.rateLimitedUntil > Date.now())
    return <StatusBadge tone="warning">Cooling down</StatusBadge>;
  if (conn.testStatus === "ok") return <StatusBadge tone="success">Connected</StatusBadge>;
  if (conn.testStatus === "failed") return <StatusBadge tone="danger">Error</StatusBadge>;
  return <StatusBadge>Untested</StatusBadge>;
}

type KeyForm = { provider: string; label: string; name: string; baseUrl: string; prefix: string; apiKey: string };

const KEY_FORM_EMPTY: KeyForm = { provider: "openai-compatible", label: "OpenAI-compatible", name: "", baseUrl: "https://api.openai.com/v1", prefix: "", apiKey: "" };

function parseKeys(raw: string): string[] {
  return [...new Set(raw.split(/\r?\n/).map((k) => k.trim()).filter(Boolean))];
}

export default function Providers() {
  const toast = useToast();
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [nodes, setNodes] = useState<NodeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [testing, setTesting] = useState<string | null>(null);
  const [testingAll, setTestingAll] = useState(false);
  const [modelsFor, setModelsFor] = useState<ConnectionItem | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [copyBusy, setCopyBusy] = useState(false);
  const [exported, setExported] = useState<ExportedConnectionKey[] | null>(null);

  const [form, setForm] = useState<KeyForm>(KEY_FORM_EMPTY);
  const [editingConnection, setEditingConnection] = useState<ConnectionItem | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [oauthProvider, setOauthProvider] = useState<ProviderItem | null>(null);

  const [nodeOpen, setNodeOpen] = useState(false);
  const [nodeForm, setNodeForm] = useState({ type: "openai", name: "", prefix: "", baseUrl: "", apiKey: "" });
  const [nodeSaving, setNodeSaving] = useState(false);
  const [nodeError, setNodeError] = useState<string | null>(null);
  const [validatingNode, setValidatingNode] = useState<string | null>(null);

  const [deleting, setDeleting] = useState<ConnectionItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deletingNode, setDeletingNode] = useState<NodeItem | null>(null);
  const [deleteNodeBusy, setDeleteNodeBusy] = useState(false);

  const [providerSearch, setProviderSearch] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importItems, setImportItems] = useState<ImportScanItem[] | null>(null);
  const [scanLoading, setScanLoading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importingId, setImportingId] = useState<string | null>(null);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    if (!quiet) setError(null);
    try {
      const [providersRes, connsRes, nodesRes] = await Promise.all([
        api<{ items: ProviderItem[] }>("/api/providers"),
        api<{ items: ConnectionItem[] }>("/api/connections"),
        api<{ items: NodeItem[] }>("/api/nodes"),
      ]);
      setProviders(providersRes.items);
      setConnections(connsRes.items);
      setNodes(nodesRes.items);
    } catch (err) {
      if (!quiet) setError(err instanceof ApiError ? err.message : "Could not load providers.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useAutoRefresh(() => load(true));

  const filtered = connections.filter((conn) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      (conn.name ?? "").toLowerCase().includes(q) ||
      conn.baseUrl.toLowerCase().includes(q) ||
      (conn.prefix ?? "").toLowerCase().includes(q) ||
      conn.provider.toLowerCase().includes(q)
    );
  });

  const groups: { key: string; label: string; items: ConnectionItem[] }[] = [];
  {
    const byKey = new Map<string, (typeof groups)[number]>();
    for (const conn of filtered) {
      // Keys added together are named "name #1..#n"; fold them into one group
      // per endpoint so a multi-key paste stays a single collapsible row.
      const baseName = (conn.name ?? "").replace(/ #\d+$/, "").trim();
      const key =
        conn.provider === "openai-compatible" ? `endpoint:${conn.baseUrl}|${conn.prefix ?? ""}|${baseName}` : conn.provider;
      const label = conn.provider === "openai-compatible" ? baseName || conn.providerLabel : conn.providerLabel;
      let group = byKey.get(key);
      if (!group) {
        group = { key, label, items: [] };
        byKey.set(key, group);
        groups.push(group);
      }
      group.items.push(conn);
    }
  }

  const toggleGroup = (key: string) =>
    setExpandedGroups((map) => ({ ...map, [key]: !map[key] }));

  const keyConnections = connections.filter((conn) => conn.authType === "apikey");
  const selectedIds = keyConnections.filter((conn) => selected.has(conn.id)).map((conn) => conn.id);
  const allSelected = keyConnections.length > 0 && selectedIds.length === keyConnections.length;

  const toggleSelected = (id: string, next: boolean) => {
    setSelected((prev) => {
      const updated = new Set(prev);
      if (next) updated.add(id);
      else updated.delete(id);
      return updated;
    });
  };

  const loadSelected = async (): Promise<{ usable: ExportedConnectionKey[]; failed: ExportedConnectionKey[] } | null> => {
    if (!selectedIds.length || copyBusy) return null;
    setCopyBusy(true);
    try {
      const res = await api<{ items: ExportedConnectionKey[] }>("/api/connections/export", {
        method: "POST",
        json: { ids: selectedIds },
      });
      return { usable: res.items.filter((item) => item.key), failed: res.items.filter((item) => !item.key) };
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not read the selected keys.", "error");
      return null;
    } finally {
      setCopyBusy(false);
    }
  };

  const warnUndecryptable = (failed: ExportedConnectionKey[]) => {
    const names = failed.slice(0, 3).map((item) => item.name || item.provider).join(", ");
    const subject =
      failed.length === 1
        ? `${names} can't be decrypted on this install`
        : `${failed.length} selected keys can't be decrypted on this install (${names}${failed.length > 3 ? ", …" : ""})`;
    toast.push(`${subject} — APP_SECRET changed since they were saved. Re-enter the API key with Edit to use it again.`, "error");
  };

  const copySelected = async () => {
    const result = await loadSelected();
    if (!result?.usable.length) {
      if (result) warnUndecryptable(result.failed);
      return;
    }
    await writeClipboard(result.usable.map((item) => item.key).join("\n"));
    toast.push(`Copied ${result.usable.length} key${result.usable.length === 1 ? "" : "s"}.`);
    if (result.failed.length) warnUndecryptable(result.failed);
  };

  const exportSelected = async () => {
    const result = await loadSelected();
    if (!result?.usable.length) {
      if (result) warnUndecryptable(result.failed);
      return;
    }
    setExported(result.usable);
    if (result.failed.length) warnUndecryptable(result.failed);
  };

  const downloadExport = (format: "txt" | "csv") => {
    if (!exported?.length) return;
    const text = format === "csv" ? connectionKeysToCsv(exported) : connectionKeysToText(exported);
    const blob = new Blob([text], { type: format === "csv" ? "text/csv;charset=utf-8" : "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `9r-lite-provider-keys-${new Date().toISOString().slice(0, 10)}.${format}`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const closeKeyForm = () => {
    setKeyOpen(false);
    setEditingConnection(null);
  };

  const openKeyForm = (provider?: ProviderItem) => {
    setEditingConnection(null);
    if (provider) {
      setForm({ provider: provider.id, label: provider.label, name: "", baseUrl: "", prefix: "", apiKey: "" });
    } else {
      setForm(KEY_FORM_EMPTY);
    }
    setFormError(null);
    setKeyOpen(true);
  };

  const openAddKeys = (group: { label: string; items: ConnectionItem[] }) => {
    const first = group.items[0];
    setEditingConnection(null);
    setForm({
      provider: "openai-compatible",
      label: first.providerLabel,
      name: group.label,
      baseUrl: first.baseUrl,
      prefix: first.prefix ?? "",
      apiKey: "",
    });
    setFormError(null);
    setKeyOpen(true);
  };

  const openEditForm = (conn: ConnectionItem) => {
    setEditingConnection(conn);
    setForm({
      provider: conn.provider,
      label: conn.providerLabel,
      name: conn.name ?? "",
      baseUrl: conn.baseUrl,
      prefix: conn.prefix ?? "",
      apiKey: "",
    });
    setFormError(null);
    setKeyOpen(true);
  };

  const submitKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (form.provider === "openai-compatible" && !form.baseUrl.trim()) {
      setFormError("Base URL is required.");
      return;
    }
    const keys = parseKeys(form.apiKey);
    if (editingConnection) {
      if (keys.length > 1) {
        setFormError("Edit one API key at a time.");
        return;
      }
      setSaving(true);
      setFormError(null);
      try {
        const res = await api<{ item: ConnectionItem }>(`/api/connections/${editingConnection.id}`, {
          method: "PATCH",
          json: {
            name: form.name.trim() || undefined,
            baseUrl: form.baseUrl.trim() || undefined,
            apiKey: keys[0],
          },
        });
        setConnections((list) => list.map((c) => (c.id === res.item.id ? { ...c, ...res.item } : c)));
        closeKeyForm();
        toast.push("Connection updated.");
      } catch (err) {
        setFormError(err instanceof ApiError ? err.message : "Could not update the connection.");
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!keys.length) {
      setFormError("At least one API key is required.");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const res = await api<{ item: ConnectionItem; items: ConnectionItem[] }>("/api/connections", {
        method: "POST",
        json: {
          provider: form.provider,
          name: form.name.trim() || undefined,
          baseUrl: form.baseUrl.trim() || undefined,
          prefix: form.provider === "openai-compatible" ? form.prefix.trim() : undefined,
          apiKeys: keys,
        },
      });
      setConnections((list) => [...list, ...res.items]);
      closeKeyForm();
      toast.push(keys.length > 1 ? `${res.items.length} connections added.` : "Connection added.");
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : "Could not add the connection.");
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async (conn: ConnectionItem) => {
    setTesting(conn.id);
    try {
      const res = await api<{ ok: boolean; message?: string }>(`/api/connections/${conn.id}/test`, { method: "POST" });
      setConnections((list) =>
        list.map((c) => (c.id === conn.id ? { ...c, testStatus: res.ok ? "ok" : "failed", lastError: res.ok ? null : res.message ?? null } : c))
      );
      toast.push(res.ok ? `“${conn.name}” answered.` : res.message || "The connection test failed.", res.ok ? "success" : "error");
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "The connection test failed.";
      setConnections((list) =>
        list.map((c) => (c.id === conn.id ? { ...c, testStatus: "failed", lastError: message } : c))
      );
      toast.push(message, "error");
    } finally {
      setTesting(null);
    }
  };

  const testAll = async () => {
    if (!connections.length || testingAll) return;
    setTestingAll(true);
    let ok = 0;
    let failed = 0;
    for (const conn of connections) {
      setTesting(conn.id);
      try {
        const res = await api<{ ok: boolean; message?: string }>(`/api/connections/${conn.id}/test`, { method: "POST" });
        if (res.ok) ok++;
        else failed++;
        setConnections((list) =>
          list.map((c) =>
            c.id === conn.id ? { ...c, testStatus: res.ok ? "ok" : "failed", lastError: res.ok ? null : res.message ?? null } : c
          )
        );
      } catch (err) {
        failed++;
        const message = err instanceof ApiError ? err.message : "The connection test failed.";
        setConnections((list) => list.map((c) => (c.id === conn.id ? { ...c, testStatus: "failed", lastError: message } : c)));
      }
    }
    setTesting(null);
    setTestingAll(false);
    toast.push(
      `Tested ${connections.length} connection${connections.length === 1 ? "" : "s"}: ${ok} answered, ${failed} failed.`,
      failed ? "error" : "success"
    );
  };

  const noteSynced = useCallback((id: string, count: number, syncedAt: number) => {
    setConnections((list) => list.map((c) => (c.id === id ? { ...c, syncedModels: count, modelsSyncedAt: syncedAt } : c)));
  }, []);

  const toggleConnection = async (conn: ConnectionItem) => {
    try {
      const res = await api<{ item: ConnectionItem }>(`/api/connections/${conn.id}`, {
        method: "PATCH",
        json: { isActive: !conn.isActive },
      });
      setConnections((list) => list.map((c) => (c.id === conn.id ? { ...c, ...res.item } : c)));
      toast.push(res.item.isActive ? "Connection resumed." : "Connection paused.");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not update the connection.", "error");
    }
  };

  const toggleSequential = async (group: { label: string; items: ConnectionItem[] }) => {
    const next = !group.items.every((conn) => conn.sequential);
    const ids = new Set(group.items.map((conn) => conn.id));
    try {
      await api("/api/connections/sequential", {
        method: "POST",
        json: { ids: [...ids], sequential: next },
      });
      setConnections((list) => list.map((conn) => (ids.has(conn.id) ? { ...conn, sequential: next } : conn)));
      toast.push(next ? `“${group.label}” now serves keys in order, one at a time.` : `“${group.label}” is back to normal rotation.`);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not change the rotation mode.", "error");
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api(`/api/connections/${deleting.id}`, { method: "DELETE" });
      setConnections((list) => list.filter((c) => c.id !== deleting.id));
      toast.push("Connection removed.");
      setDeleting(null);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not remove the connection.", "error");
    } finally {
      setDeleteBusy(false);
    }
  };

  const submitNode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (nodeSaving) return;
    if (!nodeForm.name.trim() || !nodeForm.prefix.trim() || !nodeForm.baseUrl.trim() || !nodeForm.apiKey.trim()) {
      setNodeError("Name, prefix, base URL and API key are all required.");
      return;
    }
    setNodeSaving(true);
    setNodeError(null);
    try {
      const res = await api<{ item: NodeItem }>("/api/nodes", { method: "POST", json: nodeForm });
      setNodes((list) => [...list, res.item]);
      setNodeOpen(false);
      setNodeForm({ type: "openai", name: "", prefix: "", baseUrl: "", apiKey: "" });
      toast.push("Node added. Call it as " + `${res.item.prefix}/model-id` + ".");
    } catch (err) {
      setNodeError(err instanceof ApiError ? err.message : "Could not add the node.");
    } finally {
      setNodeSaving(false);
    }
  };

  const validateNode = async (node: NodeItem) => {
    setValidatingNode(node.id);
    try {
      const res = await api<{ ok: boolean; message?: string; models?: string[] }>(`/api/nodes/${node.id}/validate`, { method: "POST" });
      toast.push(
        res.ok ? `Node answered${res.models?.length ? ` · ${res.models.length} models` : ""}.` : res.message || "Node probe failed.",
        res.ok ? "success" : "error"
      );
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Node probe failed.", "error");
    } finally {
      setValidatingNode(null);
    }
  };

  const deleteNode = async () => {
    if (!deletingNode) return;
    setDeleteNodeBusy(true);
    try {
      await api(`/api/nodes/${deletingNode.id}`, { method: "DELETE" });
      setNodes((list) => list.filter((n) => n.id !== deletingNode.id));
      toast.push("Node removed.");
      setDeletingNode(null);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not remove the node.", "error");
    } finally {
      setDeleteNodeBusy(false);
    }
  };

  const scanImports = async () => {
    setScanLoading(true);
    setImportError(null);
    try {
      const res = await api<{ items: ImportScanItem[] }>("/api/import/scan");
      setImportItems(res.items);
    } catch (err) {
      setImportError(err instanceof ApiError ? err.message : "Could not scan for local CLI logins.");
    } finally {
      setScanLoading(false);
    }
  };

  const openImport = () => {
    setImportOpen(true);
    setImportItems(null);
    void scanImports();
  };

  const importCli = async (item: ImportScanItem) => {
    setImportingId(item.id);
    setImportError(null);
    try {
      const res = await api<{ ok: boolean; alreadyImported?: boolean }>(`/api/import/${item.id}`, { method: "POST" });
      toast.push(res.alreadyImported ? "Already imported." : `${item.label} login imported.`);
      await load();
      await scanImports();
    } catch (err) {
      setImportError(err instanceof ApiError ? err.message : "Could not import that login.");
    } finally {
      setImportingId(null);
    }
  };

  const pendingKeys = parseKeys(form.apiKey);
  const providerQuery = providerSearch.trim().toLowerCase();
  // Without a search, only connected providers are worth a row; the search
  // box reveals the full catalog when you are adding a new one.
  const apiKeyProviders = providers
    .filter((p) => !p.oauth && p.auth.includes("apikey"))
    .filter((p) => {
      if (!providerQuery) return p.connected > 0;
      return p.id.toLowerCase().includes(providerQuery) || p.label.toLowerCase().includes(providerQuery);
    });
  const showCompatible = !providerQuery || "openai-compatible endpoint".includes(providerQuery);

  return (
    <div>
      <PageHeader
        title="Providers"
        description="Accounts and endpoints this gateway can call."
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={openImport}>
              <Download className="size-3.5" /> Import from CLI
            </Button>
            <Button size="sm" onClick={() => openKeyForm()}>
              <Plus className="size-3.5" /> Add connection
            </Button>
          </div>
        }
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

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-md font-semibold">Connections</h2>
            <p className="text-sm text-text-muted">Every account and endpoint, grouped by provider in routing order.</p>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <Input
              leading={<Search className="size-4" />}
              placeholder="Search connections"
              aria-label="Search connections"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              wrapClassName="w-full sm:w-64"
            />
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void testAll()}
              loading={testingAll}
              disabled={loading || connections.length === 0}
            >
              <Zap className="size-3.5" /> Test all
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void copySelected()}
              loading={copyBusy}
              disabled={selectedIds.length === 0}
            >
              <Copy className="size-3.5" /> Copy selected ({selectedIds.length})
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void exportSelected()}
              loading={copyBusy}
              disabled={selectedIds.length === 0}
            >
              <Download className="size-3.5" /> Export selected ({selectedIds.length})
            </Button>
          </div>
        </div>

        <div className="p-4">
          {loading ? (
            <div className="space-y-2">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : connections.length === 0 ? (
            <EmptyState
              icon={<Server className="size-5" />}
              title="No connections yet"
              body="Add an OpenAI-compatible endpoint with an API key, or sign in to a subscription below, then send your first request through the gateway."
              action={
                <Button size="sm" onClick={() => openKeyForm()}>
                  <Plus className="size-3.5" /> Add connection
                </Button>
              }
            />
          ) : filtered.length === 0 ? (
            <p className="py-8 text-center text-sm text-text-muted">
              Nothing matches “{search}”.
            </p>
          ) : (
            <div className="space-y-2">
              {keyConnections.length > 0 && (
                <label className="mb-2 flex w-fit items-center gap-2 text-xs text-text-muted">
                  <input
                    type="checkbox"
                    className="size-4 accent-accent"
                    checked={allSelected}
                    onChange={(e) =>
                      setSelected(e.target.checked ? new Set(keyConnections.map((conn) => conn.id)) : new Set())
                    }
                  />
                  Select all
                </label>
              )}
              {groups.map((group) => {
                const isExpanded = !!expandedGroups[group.key];
                const isEndpoint = group.items[0]?.provider === "openai-compatible";
                return (
                  <section key={group.key} aria-label={`${group.label} connections`}>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => toggleGroup(group.key)}
                        className={cx(
                          "flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left",
                          "transition-colors duration-100 ease-product hover:bg-surface-2",
                          FOCUS
                        )}
                      >
                        <ChevronDown
                          aria-hidden="true"
                          className={cx(
                            "size-4 shrink-0 text-text-muted transition-transform duration-100 ease-product",
                            !isExpanded && "-rotate-90"
                          )}
                        />
                        <span className="text-sm font-semibold text-text">{group.label}</span>
                        <Badge tone="neutral">{group.items.length}</Badge>
                      </button>
                      {group.items.length > 1 && (
                        <Button
                          variant={group.items.every((conn) => conn.sequential) ? "secondary" : "ghost"}
                          size="sm"
                          aria-pressed={group.items.every((conn) => conn.sequential)}
                          title="Serve with the first key until it runs out, then move to the next — no rotation while a key still works."
                          onClick={() => void toggleSequential(group)}
                        >
                          <ListOrdered className="size-3.5" /> Sequential
                        </Button>
                      )}
                      {isEndpoint && (
                        <IconButton label={`Add keys to ${group.label}`} onClick={() => openAddKeys(group)}>
                          <Plus className="size-4" />
                        </IconButton>
                      )}
                    </div>
                    {isExpanded && (
                      <ul className="motion-list divide-y divide-border border-t border-border">
                        {group.items.map((conn) => (
                          <li key={conn.id} className="flex flex-wrap items-center justify-between gap-3 py-3 pl-6">
                            <div className="flex min-w-0 items-center gap-3">
                              {conn.authType === "apikey" && (
                                <input
                                  type="checkbox"
                                  className="size-4 shrink-0 accent-accent"
                                  aria-label={`Select ${conn.name ?? conn.providerLabel}`}
                                  checked={selected.has(conn.id)}
                                  onChange={(e) => toggleSelected(conn.id, e.target.checked)}
                                />
                              )}
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <p className="text-sm font-semibold">{conn.name}</p>
                                  {conn.prefix && <Badge tone="info">{conn.prefix}/…</Badge>}
                                  {conn.authType === "oauth" && <Badge tone="neutral">Sign-in</Badge>}
                                </div>
                                <code className="mt-0.5 block max-w-full truncate font-mono text-xs text-text-muted">
                                  {conn.baseUrl || "—"}
                                </code>
                                <p className="mt-1 text-xs text-text-faint">
                                  {conn.account ? `${conn.account} · ` : ""}Added {formatDate(conn.createdAt)} · priority {conn.priority}
                                  {typeof conn.syncedModels === "number"
                                    ? ` · ${conn.syncedModels} model${conn.syncedModels === 1 ? "" : "s"} synced`
                                    : ""}
                                  {conn.rateLimitedUntil && conn.rateLimitedUntil > Date.now()
                                    ? ` · cooling until ${new Date(conn.rateLimitedUntil).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`
                                    : ""}
                                </p>
                                {conn.lastError && <p className="mt-1 max-w-xl truncate text-xs text-danger">{conn.lastError}</p>}
                              </div>
                            </div>
                            <div className="flex items-center gap-2">
                              {statusBadge(conn)}
                              <Button variant="ghost" size="sm" onClick={() => setModelsFor(conn)}>
                                <Boxes className="size-3.5" /> Models
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                loading={testing === conn.id}
                                onClick={() => void testConnection(conn)}
                              >
                                <Zap className="size-3.5" /> Test
                              </Button>
                              <IconButton
                                label={conn.isActive ? `Pause ${conn.name}` : `Resume ${conn.name}`}
                                onClick={() => void toggleConnection(conn)}
                              >
                                <Power className={cx("size-4", !conn.isActive && "text-text-faint")} />
                              </IconButton>
                              {conn.authType === "apikey" && (
                                <IconButton label={`Edit ${conn.name}`} onClick={() => openEditForm(conn)}>
                                  <Pencil className="size-4" />
                                </IconButton>
                              )}
                              <IconButton label={`Remove ${conn.name}`} onClick={() => setDeleting(conn)}>
                                <Trash2 className="size-4" />
                              </IconButton>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      <div className="mt-4 grid items-stretch gap-4 lg:grid-cols-2">
        <Card className="p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-md font-semibold">Subscription providers</h2>
              <p className="text-sm text-text-muted">Sign in with accounts you own. Tokens stay encrypted on this device.</p>
            </div>
            <Cloud className="size-5 text-text-faint" aria-hidden="true" />
          </div>
          <ul className="mt-3 divide-y divide-border">
            {providers
              .filter((p) => p.oauth)
              .map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold">{p.label}</p>
                      {!p.executable && <Badge tone="warning">Preview</Badge>}
                      {p.connected > 0 && <Badge tone="success">{p.connected} connected</Badge>}
                    </div>
                    <p className="text-xs text-text-muted">
                      {p.oauth!.kind === "device"
                        ? "Device code sign-in"
                        : "Browser sign-in with PKCE"}
                      {p.oauth!.kind === "code" && p.oauth!.loopback
                        ? p.oauth!.loopbackPort
                          ? ` · loopback port ${p.oauth!.loopbackPort}; sign in on the server PC`
                          : " · localhost callback; sign in on the server PC"
                        : ""}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!p.oauth!.available}
                    title={p.oauth!.reason ?? undefined}
                    onClick={() => setOauthProvider(p)}
                  >
                    Sign in
                  </Button>
                </li>
              ))}
          </ul>
          <p className="mt-3 text-xs text-text-faint">
            Subscription OAuth may go against a provider's terms; connect only accounts you own and accept the risk.
          </p>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-md font-semibold">API-key providers</h2>
              <p className="text-sm text-text-muted">
                Official API keys, billed per token. Connected providers are listed; search to add another.
              </p>
            </div>
            <KeyRound className="size-5 text-text-faint" aria-hidden="true" />
          </div>
          <div className="mt-3">
            <Input
              leading={<Search className="size-4" />}
              placeholder="Search providers"
              aria-label="Search providers"
              value={providerSearch}
              onChange={(e) => setProviderSearch(e.target.value)}
              wrapClassName="w-full"
            />
          </div>
          <ul className="mt-3 divide-y divide-border">
            {apiKeyProviders.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold">{p.label}</p>
                      {p.connected > 0 && <Badge tone="success">{p.connected} connected</Badge>}
                    </div>
                    <p className="text-xs text-text-muted">
                      {p.models.length ? `${p.models.length} known models` : "Model list comes from the provider"}
                      {p.envVar ? ` · ${p.envVar}` : ""}
                    </p>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => openKeyForm(p)}>
                    Use API key
                  </Button>
                </li>
              ))}
            {apiKeyProviders.length === 0 && providerSearch.trim() && !showCompatible && (
              <li className="py-6 text-center text-sm text-text-muted">No provider matches “{providerSearch}”.</li>
            )}
            {showCompatible && (
              <li className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div>
                  <p className="text-sm font-semibold">OpenAI-compatible endpoint</p>
                  <p className="text-xs text-text-muted">Any server that speaks /v1/chat/completions.</p>
                </div>
                <Button variant="secondary" size="sm" onClick={() => openKeyForm()}>
                  Use API key
                </Button>
              </li>
            )}
          </ul>
        </Card>
      </div>

      <Card className="mt-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-md font-semibold">Custom nodes</h2>
            <p className="text-sm text-text-muted">
              Self-hosted servers called by prefix: <code className="font-mono">prefix/model-id</code>.
            </p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => { setNodeError(null); setNodeOpen(true); }}>
            <Plus className="size-3.5" /> Add node
          </Button>
        </div>
        <div className="p-4">
          {nodes.length === 0 ? (
            <p className="py-4 text-center text-sm text-text-muted">
              No custom nodes. Add a self-hosted llama.cpp, vLLM or Ollama gateway here.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {nodes.map((node) => (
                <li key={node.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold">{node.name}</p>
                      <Badge tone="info">{node.type === "openai" ? "OpenAI format" : "Anthropic format"}</Badge>
                      <Badge tone="neutral">{node.prefix}/…</Badge>
                      {!node.isActive && <StatusBadge>Disabled</StatusBadge>}
                    </div>
                    <code className="mt-0.5 block truncate font-mono text-xs text-text-muted">{node.baseUrl}</code>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={validatingNode === node.id}
                      onClick={() => void validateNode(node)}
                    >
                      <Zap className="size-3.5" /> Probe
                    </Button>
                    <IconButton label={`Remove ${node.name}`} onClick={() => setDeletingNode(node)}>
                      <Trash2 className="size-4" />
                    </IconButton>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      <Modal
        open={keyOpen}
        onClose={closeKeyForm}
        title={
          editingConnection
            ? `Edit “${editingConnection.name}”`
            : form.provider === "openai-compatible"
              ? "Add OpenAI-compatible connection"
              : `Add ${form.label} API key`
        }
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={closeKeyForm} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" loading={saving} type="submit" form="add-connection">
              {editingConnection
                ? "Save changes"
                : pendingKeys.length > 1
                  ? `Add ${pendingKeys.length} connections`
                  : "Add connection"}
            </Button>
          </>
        }
      >
        <form id="add-connection" onSubmit={submitKey} className="space-y-4">
          <Field
            label="Name"
            htmlFor="conn-name"
            hint={form.provider === "openai-compatible" ? "Optional. Defaults to “OpenAI-compatible”." : "Optional. Defaults to the provider name."}
          >
            <Input
              id="conn-name"
              autoFocus
              placeholder={form.provider === "openai-compatible" ? "OpenAI workspace" : form.label}
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            />
          </Field>
          <Field
            label="Base URL"
            htmlFor="conn-url"
            hint={
              form.provider === "openai-compatible"
                ? "Must speak the OpenAI chat completions API. https://, or http:// for localhost."
                : "Leave blank for the provider default; override for proxies. https://, or http:// for localhost."
            }
          >
            <Input
              id="conn-url"
              inputMode="url"
              placeholder={form.provider === "openai-compatible" ? "https://api.openai.com/v1" : "Provider default"}
              value={form.baseUrl}
              onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))}
            />
          </Field>
          {form.provider === "openai-compatible" && (
            <Field
              label="Prefix"
              htmlFor="conn-prefix"
              hint={
                editingConnection
                  ? "Fixed once created — every model on this endpoint is called as prefix/model-id."
                  : "Models are called as prefix/model-id. Keys added for the same base URL share one prefix."
              }
            >
              <Input
                id="conn-prefix"
                placeholder="vendor"
                spellCheck={false}
                autoComplete="off"
                value={form.prefix}
                readOnly={!!editingConnection}
                onChange={(e) => setForm((f) => ({ ...f, prefix: e.target.value }))}
              />
            </Field>
          )}
          <Field
            label={editingConnection ? "Replace API key (optional)" : "API keys"}
            htmlFor="conn-keys"
            hint={
              editingConnection
                ? "Leave blank to keep the current key, unless you change the base URL host — then the key is required. Stored encrypted with APP_SECRET."
                : "One key per line — each key becomes its own connection. Stored encrypted with APP_SECRET."
            }
          >
            <textarea
              id="conn-keys"
              autoFocus
              rows={3}
              autoComplete="new-password"
              spellCheck={false}
              placeholder={editingConnection ? "Enter a new API key" : "sk-…\nsk-…"}
              value={form.apiKey}
              onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value }))}
              className="min-h-24 w-full resize-y rounded-md border border-border-input bg-surface px-3 py-2 font-mono text-sm text-text placeholder:text-text-faint transition-colors duration-100 ease-product focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
            />
          </Field>
          {formError && <Alert>{formError}</Alert>}
        </form>
      </Modal>

      <OAuthModal
        provider={oauthProvider}
        onClose={() => setOauthProvider(null)}
        onDone={() => {
          setOauthProvider(null);
          void load();
          toast.push("Account connected.");
        }}
      />

      <Modal
        open={nodeOpen}
        onClose={() => setNodeOpen(false)}
        title="Add custom node"
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setNodeOpen(false)} disabled={nodeSaving}>
              Cancel
            </Button>
            <Button size="sm" loading={nodeSaving} type="submit" form="add-node">
              Add node
            </Button>
          </>
        }
      >
        <form id="add-node" onSubmit={submitNode} className="space-y-4">
          <Field label="Format" htmlFor="node-type">
            <select
              id="node-type"
              value={nodeForm.type}
              onChange={(e) => setNodeForm((f) => ({ ...f, type: e.target.value }))}
              className="h-10 w-full rounded-md border border-border-input bg-surface px-3 text-base text-text focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
            >
              <option value="openai">OpenAI-compatible</option>
              <option value="anthropic">Anthropic-compatible</option>
            </select>
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="node-name">
              <Input
                id="node-name"
                autoFocus
                placeholder="Home GPU box"
                value={nodeForm.name}
                onChange={(e) => setNodeForm((f) => ({ ...f, name: e.target.value }))}
              />
            </Field>
            <Field label="Prefix" htmlFor="node-prefix" hint="Used as prefix/model.">
              <Input
                id="node-prefix"
                placeholder="home"
                value={nodeForm.prefix}
                onChange={(e) => setNodeForm((f) => ({ ...f, prefix: e.target.value }))}
              />
            </Field>
          </div>
          <Field label="Base URL" htmlFor="node-url" hint="https://, or http:// for localhost. A LAN address needs ALLOW_HTTP_UPSTREAM=1.">
            <Input
              id="node-url"
              inputMode="url"
              placeholder="https://node.example.com/v1"
              value={nodeForm.baseUrl}
              onChange={(e) => setNodeForm((f) => ({ ...f, baseUrl: e.target.value }))}
            />
          </Field>
          <Field label="API key" htmlFor="node-key" hint="Sent as a Bearer token (any value for local servers).">
            <PasswordField
              id="node-key"
              autoComplete="off"
              value={nodeForm.apiKey}
              onChange={(e) => setNodeForm((f) => ({ ...f, apiKey: e.target.value }))}
            />
          </Field>
          {nodeError && <Alert>{nodeError}</Alert>}
        </form>
      </Modal>

      <Modal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        title="Import CLI logins"
        footer={
          <Button variant="secondary" size="sm" onClick={() => setImportOpen(false)}>
            Done
          </Button>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-text-muted">
            Reuse sign-ins that coding CLIs already stored on this machine. Tokens never leave this device and are kept
            encrypted at rest.
          </p>
          {importError && <Alert>{importError}</Alert>}
          {scanLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : importItems ? (
            <ul className="divide-y divide-border">
              {importItems.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold">{item.label}</p>
                      <Badge tone="info">{item.provider}</Badge>
                      {item.status === "imported" && <StatusBadge tone="success">Imported</StatusBadge>}
                      {item.status === "invalid" && <StatusBadge tone="warning">Unreadable</StatusBadge>}
                      {item.status === "missing" && <StatusBadge>Not found</StatusBadge>}
                    </div>
                    <code className="mt-0.5 block max-w-full truncate font-mono text-xs text-text-muted">
                      {item.path}
                    </code>
                    <p className="mt-1 text-xs text-text-faint">
                      {item.account ? `${item.account} · ` : ""}
                      {item.status === "available" && item.expiresAt
                        ? `token valid until ${formatDate(item.expiresAt)}`
                        : item.status === "imported"
                          ? "Already in your connections — remove it there to import again."
                          : item.message ?? (item.status === "available" ? "Sign-in found." : "No sign-in on this machine.")}
                    </p>
                  </div>
                  {item.status === "available" && (
                    <Button
                      size="sm"
                      loading={importingId === item.id}
                      onClick={() => void importCli(item)}
                    >
                      <Download className="size-3.5" /> Import {item.label}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="text-xs text-text-faint">
            Scans Claude Code, Codex CLI, Gemini CLI and Free-Pi credential files for the current OS user. Free-Pi keeps
            its token in ~/.free-pi/agent/credentials.json; importing copies it into the encrypted connection store, and
            it is only ever sent back to Free-Pi.
          </p>
        </div>
      </Modal>

      <Modal
        open={!!exported}
        onClose={() => setExported(null)}
        title={`Exported ${exported?.length ?? 0} provider key${(exported?.length ?? 0) === 1 ? "" : "s"}`}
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
            Anyone with these keys can spend the provider's quota. Store the file somewhere safe and rotate keys you no
            longer use.
          </Alert>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {(exported ?? []).map((item) => (
              <li key={item.id} className="space-y-1 px-3 py-2">
                <p className="text-xs font-semibold text-text-muted">
                  {item.name || item.provider} · {item.provider}
                </p>
                <CopyField value={item.key} label={`Copy ${item.name || item.provider} key`} />
              </li>
            ))}
          </ul>
        </div>
      </Modal>

      <ModelsModal conn={modelsFor} onClose={() => setModelsFor(null)} onSynced={noteSynced} />

      <ConfirmModal
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
        title={`Remove “${deleting?.name}”?`}
        body="The gateway will stop using this connection. If a combo pins it, remove the pin from Combos before deleting. Usage history stays intact."
        confirmLabel="Remove connection"
        busy={deleteBusy}
      />

      <ConfirmModal
        open={!!deletingNode}
        onClose={() => setDeletingNode(null)}
        onConfirm={() => void deleteNode()}
        title={`Remove node “${deletingNode?.name}”?`}
        body="Models addressed through this prefix will stop resolving. Usage history stays intact."
        confirmLabel="Remove node"
        busy={deleteNodeBusy}
      />
    </div>
  );
}

// ---------------------------------------------------------------- Models modal

type ModelsResponse = { items: { id: string }[]; catalog: { id: string }[]; syncedAt: number };

function ModelsModal({
  conn,
  onClose,
  onSynced,
}: {
  conn: ConnectionItem | null;
  onClose: () => void;
  onSynced: (id: string, count: number, syncedAt: number) => void;
}) {
  const [models, setModels] = useState<string[] | null>(null);
  const [catalogCount, setCatalogCount] = useState(0);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const sync = useCallback(async () => {
    if (!conn) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api<ModelsResponse>(`/api/connections/${conn.id}/models`);
      const ids = res.items.map((m) => m.id);
      setModels(ids);
      setCatalogCount(res.catalog.length);
      setSyncedAt(res.syncedAt);
      onSynced(conn.id, ids.length, res.syncedAt);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not sync models from the provider.");
    } finally {
      setLoading(false);
    }
  }, [conn, onSynced]);

  useEffect(() => {
    if (!conn) return;
    setModels(null);
    setCatalogCount(0);
    setSyncedAt(null);
    setError(null);
    void sync();
  }, [conn, sync]);

  return (
    <Modal
      open={!!conn}
      onClose={onClose}
      title={conn ? `Models · ${conn.name}` : "Models"}
      width="max-w-lg"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={() => void sync()} loading={loading}>
            <RefreshCw className="size-3.5" /> Sync now
          </Button>
          <Button size="sm" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-text-muted">
          Pulled live from this connection's model list with its own credentials and saved on this device, so it is
          here again next visit.
        </p>
        {conn?.provider === "openai-compatible" && conn.prefix && (
          <p className="text-xs text-text-faint">
            Call these models as <code className="font-mono">{conn.prefix}/model-id</code>.
          </p>
        )}
        {error && <Alert>{error}</Alert>}
        {loading && models === null ? (
          <div className="space-y-2">
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-6 w-1/2" />
            <Skeleton className="h-6 w-3/4" />
          </div>
        ) : models && models.length > 0 ? (
          <div className="max-h-64 overflow-y-auto rounded-md border border-border">
            <ul className="divide-y divide-border">
              {models.map((m) => (
                <li key={m} className="px-3 py-1.5">
                  <code className="font-mono text-xs text-text">
                    {conn?.provider === "openai-compatible" && conn.prefix ? `${conn.prefix}/${m}` : m}
                  </code>
                </li>
              ))}
            </ul>
          </div>
        ) : models ? (
          <p className="text-sm text-text-muted">The provider answered but listed no models.</p>
        ) : null}
        <p className="text-xs text-text-faint">
          {models ? `${models.length} model${models.length === 1 ? "" : "s"} from the provider` : "Not synced yet"}
          {typeof syncedAt === "number" ? ` · ${formatDate(syncedAt)}` : ""}
          {catalogCount > 0 ? ` · ${catalogCount} in the built-in catalog` : ""}
        </p>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- OAuth modal

function OAuthModal({
  provider,
  onClose,
  onDone,
}: {
  provider: ProviderItem | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [start, setStart] = useState<OAuthStart | null>(null);
  const [status, setStatus] = useState<"starting" | "waiting" | "ok" | "error">("starting");
  const [message, setMessage] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [completing, setCompleting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = () => {
    if (timer.current) {
      clearInterval(timer.current);
      timer.current = null;
    }
  };

  useEffect(() => {
    if (!provider) return;
    let cancelled = false;
    setStart(null);
    setStatus("starting");
    setMessage(null);
    setCallbackUrl("");

    (async () => {
      try {
        const flow = await api<OAuthStart>(`/api/oauth/${provider.id}/start`, { method: "POST" });
        if (cancelled) return;
        setStart(flow);
        setStatus("waiting");
        if (flow.flow === "code") {
          timer.current = setInterval(async () => {
            try {
              const res = await api<{ status: string; message?: string }>(
                `/api/oauth/${provider.id}/status?state=${encodeURIComponent(flow.state)}`
              );
              if (res.status === "ok") {
                stopPolling();
                setStatus("ok");
                onDone();
              } else if (res.status === "error" || res.status === "expired") {
                stopPolling();
                setStatus("error");
                setMessage(res.message ?? "Sign-in failed.");
              }
            } catch {
              /* transient; keep polling */
            }
          }, 2500);
        }
      } catch (err) {
        if (cancelled) return;
        setStatus("error");
        setMessage(err instanceof ApiError ? err.message : "Could not start sign-in.");
      }
    })();

    return () => {
      cancelled = true;
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider?.id, attempt]);

  const completeWithCallback = async () => {
    if (!provider || !callbackUrl.trim() || completing) return;
    setCompleting(true);
    try {
      await api<{ ok: boolean; connectionId: string }>(`/api/oauth/${provider.id}/complete`, {
        method: "POST",
        json: { url: callbackUrl.trim() },
      });
      stopPolling();
      setStatus("ok");
      onDone();
      toast.push("Signed in.", "success");
    } catch (err) {
      setStatus("error");
      setMessage(err instanceof ApiError ? err.message : "Could not complete the sign-in.");
    } finally {
      setCompleting(false);
    }
  };

  const pollDevice = async () => {
    if (!provider || !start || start.flow !== "device") return;
    try {
      const res = await api<{ status: string; message?: string }>(`/api/oauth/${provider.id}/poll`, {
        method: "POST",
        json: { deviceCode: start.deviceCode },
      });
      if (res.status === "ok") {
        setStatus("ok");
        onDone();
      } else if (res.status === "error") {
        setStatus("error");
        setMessage(res.message ?? "Sign-in failed.");
      } else {
        toast.push("Not approved yet. Waiting…", "info");
      }
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Poll failed.", "error");
    }
  };

  return (
    <Modal open={!!provider} onClose={onClose} title={provider ? `Sign in to ${provider.label}` : "Sign in"}>
      {status === "starting" && (
        <div className="flex items-center gap-2 py-6 text-sm text-text-muted">
          <Loader2 className="size-4 animate-spin" /> Preparing the sign-in…
        </div>
      )}

      {status === "error" && (
        <div className="space-y-3">
          <Alert>{message ?? "Sign-in failed."}</Alert>
          <Button size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
            Start again
          </Button>
        </div>
      )}

      {status === "ok" && <Alert tone="info">Signed in. The account is now available under Connections.</Alert>}

      {status === "waiting" && start && start.flow === "code" && (
        <div className="space-y-3">
          <p className="text-sm text-text-muted">
            {start.loopback
              ? "Sign in using a browser on the server PC itself. The provider will redirect to localhost on that PC. A browser on another device will send the callback to that other device instead."
              : "Open the provider's sign-in page, approve access, and this window will update by itself."}
          </p>
          <a
            href={start.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-10 items-center gap-2 rounded-lg bg-accent px-4 text-base font-semibold text-on-accent hover:bg-accent-hover"
          >
            Open sign-in page <ExternalLink className="size-4" />
          </a>
          <p className="text-xs text-text-faint">
            Waiting for the callback… You can close this dialog; the account appears once approved.
          </p>
          {start.loopback && (
            <div className="space-y-2 border-t border-border pt-3">
              <p className="text-xs text-text-muted">
                Signed in on another machine? After approving, the browser lands on a
                <code className="mx-1 rounded bg-surface-2 px-1 font-mono">localhost</code>
                page that cannot reach this server. Copy its full URL and paste it here.
              </p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  aria-label="Callback URL"
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                  placeholder={`${start.redirectUri}?state=…&code=…`}
                  className="h-9 min-w-0 flex-1 rounded-md border border-border-input bg-surface px-3 font-mono text-xs text-text placeholder:text-text-faint focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
                />
                <Button size="sm" loading={completing} onClick={() => void completeWithCallback()}>
                  Complete sign-in
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {status === "waiting" && start && start.flow === "device" && (
        <div className="space-y-3">
          <p className="text-sm text-text-muted">Enter this code on the provider's device-login page:</p>
          <div className="flex items-center gap-3">
            <code className="rounded-lg border border-border-strong bg-surface-2 px-4 py-2 font-mono text-lg font-bold tracking-widest">
              {start.userCode}
            </code>
            <a
              href={start.verificationUri}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-sm font-semibold hover:bg-surface-2"
            >
              Open page <ExternalLink className="size-3.5" />
            </a>
          </div>
          <Button size="sm" variant="secondary" onClick={() => void pollDevice()}>
            Check approval
          </Button>
        </div>
      )}
    </Modal>
  );
}
