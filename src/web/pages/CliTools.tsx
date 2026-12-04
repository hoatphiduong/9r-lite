import React, { useCallback, useEffect, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { CheckCircle2, CircleSlash, ExternalLink, Terminal, Wand2 } from "lucide-react";
import { api, ApiError, CliToolDetail, CliToolItem } from "../lib/api";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  PasswordField,
  Skeleton,
  useToast,
  cx,
} from "../components/ui";

export default function CliTools() {
  const toast = useToast();
  const [items, setItems] = useState<CliToolItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<CliToolDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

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

  const openDetail = async (id: string) => {
    setDetailLoading(true);
    setApplyError(null);
    setApiKey("");
    try {
      setDetail(await api<CliToolDetail>(`/api/cli-tools/${id}`));
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not load the setup.", "error");
    } finally {
      setDetailLoading(false);
    }
  };

  const apply = async () => {
    if (!detail) return;
    setApplying(true);
    setApplyError(null);
    try {
      const res = await api<{ ok: boolean; configPath: string }>(`/api/cli-tools/${detail.id}/apply`, {
        method: "POST",
        json: { apiKey },
      });
      toast.push(`Wrote ${res.configPath}`);
      setDetail(null);
      void load();
    } catch (err) {
      setApplyError(err instanceof ApiError ? err.message : "Could not write the config.");
    } finally {
      setApplying(false);
    }
  };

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
        <div className="grid gap-3 md:grid-cols-2">
          {items.map((tool) => (
            <Card key={tool.id} className="flex flex-col p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold">{tool.label}</p>
                  <p className="mt-0.5 text-sm text-text-muted">{tool.description}</p>
                </div>
                <Badge tone="neutral">{tool.format.toUpperCase()}</Badge>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                {tool.binaryFound ? (
                  <span className="inline-flex items-center gap-1 text-success">
                    <CheckCircle2 className="size-3.5" aria-hidden="true" /> command found
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-text-faint">
                    <CircleSlash className="size-3.5" aria-hidden="true" />
                    {tool.binaryFound === false && tool.configPath ? "command not found" : "not installed"}
                  </span>
                )}
                {tool.configPath && (
                  <code className="max-w-full truncate rounded bg-surface-2 px-1.5 py-0.5 font-mono text-text-muted">
                    {tool.configPath}
                  </code>
                )}
                {tool.configExists && <Badge tone="info">config on disk</Badge>}
              </div>
              <div className="mt-auto flex items-center gap-2 pt-4">
                <Button variant="secondary" size="sm" onClick={() => void openDetail(tool.id)}>
                  View setup
                </Button>
                {tool.docsUrl && (
                  <a
                    href={tool.docsUrl}
                    target="_blank"
                    rel="noreferrer"
                    className={cx(
                      "inline-flex h-8 items-center gap-1 rounded-md px-2 text-sm font-semibold text-text-muted hover:text-text"
                    )}
                  >
                    Docs <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal
        open={!!detail}
        onClose={() => setDetail(null)}
        title={detail ? `Set up ${detail.label}` : "Set up"}
        width="max-w-xl"
        footer={
          detail?.supportsApply ? (
            <>
              <Button variant="secondary" size="sm" onClick={() => setDetail(null)} disabled={applying}>
                Cancel
              </Button>
              <Button size="sm" onClick={() => void apply()} loading={applying}>
                Write config
              </Button>
            </>
          ) : (
            <Button variant="secondary" size="sm" onClick={() => setDetail(null)}>
              Close
            </Button>
          )
        }
      >
        {detail && (
          <div className="space-y-4">
            {detail.configPath && (
              <p className="text-sm text-text-muted">
                Config file: <code className="font-mono text-text">{detail.configPath}</code>
                {detail.configExists ? " (exists; a timestamped backup is kept first)" : " (will be created)"}
              </p>
            )}
            <div>
              <p className="mb-1.5 text-sm font-semibold">Snippet</p>
              <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs text-text">
                {detail.snippet}
              </pre>
            </div>
            {detail.supportsApply ? (
              <>
                <Field
                  label="API key"
                  hint="Create one under Endpoint, then paste it here. The file is written with this key."
                  htmlFor="cli-api-key"
                >
                  <PasswordField
                    id="cli-api-key"
                    placeholder="sk-9r-…"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                </Field>
                {applyError && <Alert>{applyError}</Alert>}
                <p className="flex items-center gap-1.5 text-xs text-text-faint">
                  <Wand2 className="size-3.5" aria-hidden="true" />
                  Only the fields shown above are merged; everything else in the file is preserved.
                </p>
              </>
            ) : (
              <Alert tone="info">
                This agent is configured in its own settings screen, so there is nothing safe to
                write on disk. Copy the values above instead.
              </Alert>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
