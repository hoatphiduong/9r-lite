import React, { useCallback, useEffect, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { Eye, Layers, ListPlus, Pencil, Plus, Trash2 } from "lucide-react";
import { AliasItem, api, ApiError, ComboItem, formatDate, ModelCatalog, RoutePreview } from "../lib/api";
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmModal,
  EmptyState,
  Field,
  IconButton,
  Input,
  Modal,
  PageHeader,
  Skeleton,
  useToast,
} from "../components/ui";

type Preset = { name: string; kind: string; strategy: ComboItem["strategy"]; models: string[] };

type PickerGroup = {
  key: string;
  provider: string;
  providerLabel: string;
  connectionId: string | null;
  models: string[];
};

type AvailableModelGroup = {
  provider: string;
  providerLabel: string;
  models: string[];
  connectionId: string;
  connectionName: string;
  prefix: string | null;
};

export default function Combos() {
  const toast = useToast();
  const [combos, setCombos] = useState<ComboItem[]>([]);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ComboItem | null>(null);
  const [form, setForm] = useState({
    name: "",
    strategy: "fallback" as ComboItem["strategy"],
    models: "",
    modelConnections: [] as (string | null)[],
  });
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [deleting, setDeleting] = useState<ComboItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [previews, setPreviews] = useState<Record<string, RoutePreview>>({});
  const [previewBusy, setPreviewBusy] = useState<string | null>(null);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerGroups, setPickerGroups] = useState<PickerGroup[] | null>(null);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [aliasForm, setAliasForm] = useState({ alias: "", target: "" });
  const [aliasBusy, setAliasBusy] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    if (!quiet) setError(null);
    try {
      const [combosRes, aliasesRes, presetsRes, catalogRes] = await Promise.all([
        api<{ items: ComboItem[] }>("/api/combos"),
        api<{ items: AliasItem[] }>("/api/aliases"),
        api<{ items: Preset[] }>("/api/combos/presets"),
        api<ModelCatalog>("/api/models"),
      ]);
      setCombos(combosRes.items);
      setAliases(aliasesRes.items);
      setPresets(presetsRes.items);
      setCatalog(catalogRes);
    } catch (err) {
      if (!quiet) setError(err instanceof ApiError ? err.message : "Could not load combos.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useAutoRefresh(() => load(true));

  const openCreate = (preset?: Preset) => {
    setEditing(null);
    setFormError(null);
    setForm(
      preset
        ? { name: preset.name, strategy: preset.strategy, models: preset.models.join("\n"), modelConnections: preset.models.map(() => null) }
        : { name: "", strategy: "fallback", models: "", modelConnections: [] }
    );
    setFormOpen(true);
  };

  const openEdit = (combo: ComboItem) => {
    setEditing(combo);
    setFormError(null);
    setForm({
      name: combo.name,
      strategy: combo.strategy,
      models: combo.models.join("\n"),
      modelConnections: combo.models.map((_, index) => combo.modelConnections?.[index] ?? null),
    });
    setFormOpen(true);
  };

  const previewCombo = async (combo: ComboItem) => {
    setPreviewBusy(combo.id);
    try {
      const result = await api<RoutePreview>(`/api/routing/preview?model=${encodeURIComponent(combo.name)}`);
      setPreviews((current) => ({ ...current, [combo.id]: result }));
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not preview this route.", "error");
    } finally {
      setPreviewBusy(null);
    }
  };

  const loadPicker = useCallback(async () => {
    setPickerLoading(true);
    setPickerError(null);
    try {
      const res = await api<{ items: AvailableModelGroup[] }>("/api/connections/available-models");
      const groups = new Map<string, PickerGroup & { connectionIds: string[] }>();
      for (const item of res.items) {
        const isCompatible = item.provider === "openai-compatible";
        // Keys added together are named "name #1..#n"; fold them into one group
        // per endpoint, mirroring the Providers page.
        const baseName = (item.connectionName ?? "").replace(/ #\d+$/, "").trim();
        const key = isCompatible ? `endpoint:${item.prefix ?? ""}|${baseName}` : item.provider;
        const group = groups.get(key) ?? {
          key,
          provider: item.provider,
          providerLabel: isCompatible ? baseName || "OpenAI-compatible" : item.providerLabel,
          connectionId: null,
          connectionIds: [],
          models: [],
        };
        group.models = [...group.models, ...item.models];
        if (!group.connectionIds.includes(item.connectionId)) group.connectionIds.push(item.connectionId);
        groups.set(key, group);
      }
      setPickerGroups(
        [...groups.values()].map((group) => ({
          key: group.key,
          provider: group.provider,
          providerLabel: group.providerLabel,
          // A lone key keeps its pin; a multi-key endpoint pools every key.
          connectionId:
            group.provider === "openai-compatible" && group.connectionIds.length === 1 ? group.connectionIds[0] : null,
          models: [...new Set(group.models)].sort((a, b) => a.localeCompare(b)),
        }))
      );
    } catch (err) {
      setPickerError(err instanceof ApiError ? err.message : "Could not load tested models.");
    } finally {
      setPickerLoading(false);
    }
  }, []);

  const openPicker = () => {
    setPickerOpen(true);
    void loadPicker();
  };

  const selectedModelRows = form.models
    .split("\n")
    .map((model, index) => ({ model: model.trim(), connectionId: form.modelConnections[index] ?? null }))
    .filter((entry) => Boolean(entry.model));
  const selectedModels = new Set(selectedModelRows.map((entry) => `${entry.model}|${entry.connectionId ?? ""}`));

  const modelTargets = catalog?.providers.flatMap((provider) =>
    provider.models.map((model) => ({
      value: `${provider.provider}/${model.id}`,
      label: `${provider.label} · ${model.label} (${provider.provider}/${model.id})`,
    }))
  ) ?? [];
  const comboTargets = combos.map((combo) => combo.name);
  const aliasTargets = aliases.map((item) => item.alias).filter((alias) => alias !== aliasForm.alias.trim());
  const knownTargets = new Set([
    ...modelTargets.map((target) => target.value),
    ...comboTargets,
    ...aliasTargets,
  ]);
  const unlistedTarget = aliasForm.target && !knownTargets.has(aliasForm.target) ? aliasForm.target : null;

  const toggleModel = (ref: string, connectionId: string | null) => {
    setForm((f) => {
      const rows = f.models
        .split("\n")
        .map((model, index) => ({ model: model.trim(), connectionId: f.modelConnections[index] ?? null }))
        .filter((entry) => Boolean(entry.model));
      let selected = rows.findIndex((entry) => entry.model === ref && entry.connectionId === connectionId);
      // An unpinned pick toggles every row that already routes this ref.
      if (selected < 0 && connectionId === null) selected = rows.findIndex((entry) => entry.model === ref);
      const next = selected >= 0 ? rows.filter((_, index) => index !== selected) : [...rows, { model: ref, connectionId }];
      return {
        ...f,
        models: next.map((entry) => entry.model).join("\n"),
        modelConnections: next.map((entry) => entry.connectionId),
      };
    });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const rows = form.models
      .split("\n")
      .map((model, index) => ({ model: model.trim(), connectionId: form.modelConnections[index] ?? null }))
      .filter((entry) => Boolean(entry.model));
    const models = rows.map((entry) => entry.model);
    const modelConnections = rows.map((entry) => entry.connectionId);
    if (!form.name.trim()) {
      setFormError("Name is required.");
      return;
    }
    if (/\s/.test(form.name.trim())) {
      setFormError("Combo names cannot contain spaces.");
      return;
    }
    if (models.length === 0) {
      setFormError("Add at least one model.");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        const res = await api<{ item: ComboItem }>(`/api/combos/${editing.id}`, {
          method: "PATCH",
          json: { name: form.name.trim(), strategy: form.strategy, models, modelConnections },
        });
        setCombos((list) => list.map((c) => (c.id === editing.id ? res.item : c)));
        toast.push("Combo updated.");
      } else {
        const res = await api<{ item: ComboItem }>("/api/combos", {
          method: "POST",
          json: { name: form.name.trim(), strategy: form.strategy, models, modelConnections },
        });
        setCombos((list) => [res.item, ...list]);
        toast.push("Combo created.");
      }
      setFormOpen(false);
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : "Could not save the combo.");
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api(`/api/combos/${deleting.id}`, { method: "DELETE" });
      setCombos((list) => list.filter((c) => c.id !== deleting.id));
      toast.push("Combo removed.");
      setDeleting(null);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not remove the combo.", "error");
    } finally {
      setDeleteBusy(false);
    }
  };

  const addAlias = async (e: React.FormEvent) => {
    e.preventDefault();
    if (aliasBusy) return;
    if (!aliasForm.alias.trim() || !aliasForm.target.trim()) {
      toast.push("Alias and target are both required.", "error");
      return;
    }
    setAliasBusy(true);
    try {
      const res = await api<{ item: AliasItem }>(`/api/aliases/${encodeURIComponent(aliasForm.alias.trim())}`, {
        method: "PUT",
        json: { target: aliasForm.target.trim() },
      });
      setAliases((list) => {
        const rest = list.filter((a) => a.alias !== res.item.alias);
        return [...rest, res.item].sort((a, b) => a.alias.localeCompare(b.alias));
      });
      setAliasForm({ alias: "", target: "" });
      toast.push("Alias saved.");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not save the alias.", "error");
    } finally {
      setAliasBusy(false);
    }
  };

  const removeAlias = async (alias: string) => {
    try {
      await api(`/api/aliases/${encodeURIComponent(alias)}`, { method: "DELETE" });
      setAliases((list) => list.filter((a) => a.alias !== alias));
      toast.push("Alias removed.");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not remove the alias.", "error");
    }
  };

  const strategyTone = (s: ComboItem["strategy"]) =>
    s === "fallback" ? "info" : s === "roundrobin" ? "accent" : "warning";

  const reasonTone = (reason: RoutePreview["candidates"][number]["reason"]) =>
    reason === "eligible"
      ? "success"
      : reason === "pinned"
        ? "info"
        : reason === "cooling_down"
          ? "warning"
          : reason === "quota_exhausted"
            ? "danger"
            : "neutral";

  return (
    <div>
      <PageHeader
        title="Combos"
        description="Chains of models with a strategy, called by one name."
        actions={
          <Button size="sm" onClick={() => openCreate()}>
            <Plus className="size-3.5" /> New combo
          </Button>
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

      <div className="mb-2 text-xs text-text-muted">
        Smart order uses known catalog or override prices; unknown prices stay last and equal prices keep their listed order.
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <span className="text-sm text-text-muted">Start from a preset:</span>
        {presets.map((p) => (
          <Button key={p.name} variant="secondary" size="sm" onClick={() => openCreate(p)}>
            {p.name}
          </Button>
        ))}
      </div>

      <Card>
        <div className="p-4">
          {loading ? (
            <div className="space-y-2">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : combos.length === 0 ? (
            <EmptyState
              icon={<Layers className="size-5" />}
              title="No combos yet"
              body="A combo is one model name that fans out over several providers — with fallback when one fails, or round-robin to spread load."
              action={
                <Button size="sm" onClick={() => openCreate()}>
                  <Plus className="size-3.5" /> New combo
                </Button>
              }
            />
          ) : (
            <ul className="divide-y divide-border">
              {combos.map((combo) => (
                <li key={combo.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold">{combo.name}</p>
                      <Badge tone={strategyTone(combo.strategy)}>{combo.strategy}</Badge>
                      <Badge tone="neutral">{combo.kind}</Badge>
                    </div>
                    <p className="mt-1 max-w-2xl truncate font-mono text-xs text-text-muted">
                      {combo.models.join(" → ")}
                    </p>
                    <p className="mt-1 text-xs text-text-faint">Created {formatDate(combo.createdAt)}</p>
                    {previews[combo.id] && (
                      <ol className="mt-3 space-y-1.5" aria-label={`Route preview for ${combo.name}`}>
                        {previews[combo.id].candidates.map((candidate, index) => (
                          <li key={`${candidate.provider}/${candidate.model}/${candidate.connectionId ?? index}`} className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-mono text-text-muted">{index + 1}. {candidate.provider}/{candidate.model}</span>
                            {candidate.connectionLabel && <span className="text-text-faint">{candidate.connectionLabel}</span>}
                            <Badge tone={reasonTone(candidate.reason)}>{candidate.reason.replaceAll("_", " ")}</Badge>
                          </li>
                        ))}
                        {previews[combo.id].candidates.length === 0 && (
                          <li className="text-xs text-text-faint">No route candidates resolved.</li>
                        )}
                      </ol>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    <IconButton label={`Preview route for ${combo.name}`} disabled={previewBusy === combo.id} onClick={() => void previewCombo(combo)}>
                      <Eye className="size-4" />
                    </IconButton>
                    <IconButton label={`Edit ${combo.name}`} onClick={() => openEdit(combo)}>
                      <Pencil className="size-4" />
                    </IconButton>
                    <IconButton label={`Remove ${combo.name}`} onClick={() => setDeleting(combo)}>
                      <Trash2 className="size-4" />
                    </IconButton>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      <Card className="mt-4">
        <div className="border-b border-border px-4 py-3">
          <h2 className="text-md font-semibold">Aliases</h2>
          <p className="text-sm text-text-muted">
            Short names that point at a model, combo or another alias.
          </p>
        </div>
        <div className="p-4">
          <form onSubmit={addAlias} className="grid gap-3 sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.4fr)_auto] sm:items-end">
            <Field label="Alias" htmlFor="alias-name">
              <Input
                id="alias-name"
                placeholder="fast"
                value={aliasForm.alias}
                onChange={(e) => setAliasForm((f) => ({ ...f, alias: e.target.value }))}
              />
            </Field>
            <Field label="Target" htmlFor="alias-target">
              <select
                id="alias-target"
                required
                value={aliasForm.target}
                onChange={(e) => setAliasForm((f) => ({ ...f, target: e.target.value }))}
                className="h-10 w-full rounded-md border border-border-input bg-surface px-3 text-base text-text transition-colors duration-100 ease-product focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
              >
                <option value="">Choose a model, combo, or alias</option>
                {unlistedTarget && <option value={unlistedTarget}>{unlistedTarget}</option>}
                {modelTargets.length > 0 && (
                  <optgroup label="Models">
                    {modelTargets.map((target) => (
                      <option key={target.value} value={target.value}>{target.label}</option>
                    ))}
                  </optgroup>
                )}
                {comboTargets.length > 0 && (
                  <optgroup label="Combos">
                    {comboTargets.map((target) => <option key={target} value={target}>{target}</option>)}
                  </optgroup>
                )}
                {aliasTargets.length > 0 && (
                  <optgroup label="Aliases">
                    {aliasTargets.map((target) => <option key={target} value={target}>{target}</option>)}
                  </optgroup>
                )}
              </select>
            </Field>
            <Button size="md" type="submit" loading={aliasBusy} className="sm:mb-0">
              Save alias
            </Button>
            <p className="text-xs text-text-muted sm:col-start-2">
              Select a provider model, combo, or another alias.
            </p>
          </form>

          {aliases.length === 0 ? (
            <p className="mt-2 text-sm text-text-muted">No aliases yet.</p>
          ) : (
            <ul className="mt-4 divide-y divide-border">
              {aliases.map((a) => (
                <li
                  key={a.alias}
                  className="grid grid-cols-[minmax(0,10rem)_1rem_minmax(0,1fr)_auto] items-center gap-2 py-2.5"
                >
                  <code className="truncate font-mono text-sm font-semibold" title={a.alias}>
                    {a.alias}
                  </code>
                  <span aria-hidden="true" className="text-center text-text-faint">
                    →
                  </span>
                  <code className="truncate font-mono text-sm text-text-muted" title={a.target}>
                    {a.target}
                  </code>
                  <IconButton label={`Remove alias ${a.alias}`} onClick={() => void removeAlias(a.alias)}>
                    <Trash2 className="size-4" />
                  </IconButton>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editing ? `Edit “${editing.name}”` : "New combo"}
        width="max-w-lg"
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setFormOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" loading={saving} type="submit" form="combo-form">
              {editing ? "Save combo" : "Create combo"}
            </Button>
          </>
        }
      >
        <form id="combo-form" onSubmit={submit} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="combo-name" hint="Used as the model name; no spaces.">
              <Input
                id="combo-name"
                autoFocus
                placeholder="coding-fallback"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              />
            </Field>
            <Field label="Strategy" htmlFor="combo-strategy">
              <select
                id="combo-strategy"
                value={form.strategy}
                onChange={(e) => setForm((f) => ({ ...f, strategy: e.target.value as ComboItem["strategy"] }))}
                className="h-10 w-full rounded-md border border-border-input bg-surface px-3 text-base text-text focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
              >
                <option value="fallback">Fallback — try each in order</option>
                <option value="roundrobin">Round-robin — rotate between targets</option>
                <option value="smart">Smart — lowest known catalog price first</option>
              </select>
            </Field>
          </div>
          <Field
            label="Models"
            htmlFor="combo-models"
            hint="One per line: provider/model, prefix/model-id, a bare model id, an alias, or another combo."
          >
            <div className="mb-2 flex justify-end">
              <Button type="button" variant="secondary" size="sm" onClick={openPicker}>
                <ListPlus className="size-3.5" /> Browse tested models
              </Button>
            </div>
            <textarea
              id="combo-models"
              rows={6}
              value={form.models}
              onChange={(e) =>
                setForm((f) => {
                  const previous = f.models.split("\n").map((model, index) => ({ model: model.trim(), connectionId: f.modelConnections[index] ?? null }));
                  const nextModels = e.target.value.split("\n").map((model) => model.trim());
                  const nextConnections = nextModels.map((model) => {
                    const index = previous.findIndex((entry) => entry.model === model);
                    if (index < 0) return null;
                    return previous.splice(index, 1)[0].connectionId;
                  });
                  return { ...f, models: e.target.value, modelConnections: nextConnections };
                })
              }
              placeholder={"claude/claude-sonnet-5-5\nopenai/gpt-5.5\ngemini/gemini-2.5-pro"}
              className="w-full rounded-md border border-border-input bg-surface px-3 py-2 font-mono text-sm text-text placeholder:text-text-faint focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
            />
          </Field>
          {formError && <Alert>{formError}</Alert>}
        </form>
      </Modal>

      <Modal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title="Tested models"
        width="max-w-lg"
        footer={
          <Button size="sm" onClick={() => setPickerOpen(false)}>
            Done
          </Button>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-text-muted">
            Only models from connections that passed a test appear here. Run Test in Providers to re-check a
            connection and refresh its list.
          </p>
          {pickerError && (
            <Alert>
              {pickerError}{" "}
              <button className="font-semibold underline" onClick={() => void loadPicker()}>
                Retry
              </button>
            </Alert>
          )}
          {pickerLoading && pickerGroups === null ? (
            <div className="space-y-2">
              <Skeleton className="h-6 w-2/3" />
              <Skeleton className="h-6 w-1/2" />
            </div>
          ) : pickerGroups && pickerGroups.length > 0 ? (
            <div className="max-h-72 space-y-4 overflow-y-auto">
              {pickerGroups.map((group) => (
                <section key={group.key}>
                  <h3 className="text-xs font-semibold text-text-muted">
                    {group.providerLabel}
                  </h3>
                  <ul className="mt-2 flex flex-wrap gap-1.5">
                    {group.models.map((model) => {
                      // Compatible endpoint models already carry their prefix.
                      const ref = group.provider === "openai-compatible" ? model : `${group.provider}/${model}`;
                      const active = group.connectionId
                        ? selectedModels.has(`${ref}|${group.connectionId}`)
                        : selectedModels.has(`${ref}|`) || selectedModelRows.some((entry) => entry.model === ref);
                      return (
                        <li key={model}>
                          <button
                            type="button"
                            aria-pressed={active}
                            onClick={() => toggleModel(ref, group.connectionId)}
                            className={
                              active
                                ? "rounded-full border border-accent bg-accent-soft px-2.5 py-1 font-mono text-xs text-accent"
                                : "rounded-full border border-border px-2.5 py-1 font-mono text-xs text-text-muted hover:bg-surface-2"
                            }
                          >
                            {model}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
          ) : pickerGroups ? (
            <p className="text-sm text-text-muted">
              No tested models yet. Add a connection in Providers and run Test — its live model list shows up here
              once the test passes.
            </p>
          ) : null}
          <p className="text-xs text-text-faint">
            Picked models are written to the Models field as provider/model (or prefix/model) lines, so the combo
            routes to that provider or endpoint.
          </p>
        </div>
      </Modal>

      <ConfirmModal
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
        title={`Remove “${deleting?.name}”?`}
        body="Requests that use this combo name will fail. Aliases pointing at it stay but stop resolving."
        confirmLabel="Remove combo"
        busy={deleteBusy}
      />
    </div>
  );
}
