import React, { useCallback, useEffect, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { BarChart3, ChevronDown, Coins } from "lucide-react";
import {
  api,
  ApiError,
  formatCost,
  formatDateTime,
  formatTokens,
  RequestDetail,
  UsageHistoryItem,
  UsageSummary,
} from "../lib/api";
import {
  Alert,
  Card,
  IconButton,
  PageHeader,
  Skeleton,
  StatusBadge,
  cx,
} from "../components/ui";

const RANGES = [
  { id: "today", label: "Today" },
  { id: "24h", label: "24 hours" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All time" },
] as const;

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <Card className="p-4">
      <p className="text-xs font-semibold uppercase tracking-wide text-text-faint">{label}</p>
      <p className="mt-1 text-xl font-semibold tracking-tight">{value}</p>
      <p className="mt-0.5 text-xs text-text-muted">{sub}</p>
    </Card>
  );
}

export default function Usage() {
  const [range, setRange] = useState<(typeof RANGES)[number]["id"]>("today");
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [recent, setRecent] = useState<UsageHistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openRow, setOpenRow] = useState<number | null>(null);
  const [rowDetails, setRowDetails] = useState<Record<number, RequestDetail[] | "loading">>({});

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    if (!quiet) setError(null);
    try {
      const query =
        range === "today" ? `range=today&tz=${new Date().getTimezoneOffset()}` : `range=${range}`;
      const [summaryRes, recentRes] = await Promise.all([
        api<UsageSummary>(`/api/usage/summary?${query}`),
        api<{ items: UsageHistoryItem[] }>("/api/logs/recent?limit=15"),
      ]);
      setSummary(summaryRes);
      setRecent(recentRes.items);
    } catch (err) {
      if (!quiet) setError(err instanceof ApiError ? err.message : "Could not load usage.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [range]);

  useEffect(() => {
    void load();
  }, [load]);
  useAutoRefresh(() => load(true));

  const statusTone = (status: UsageHistoryItem["status"]) =>
    status === "ok" ? "success" : status === "aborted" ? "warning" : "danger";

  const toggleDetails = async (id: number) => {
    if (openRow === id) {
      setOpenRow(null);
      return;
    }
    setOpenRow(id);
    if (rowDetails[id] && rowDetails[id] !== "loading") return;
    setRowDetails((m) => ({ ...m, [id]: "loading" }));
    try {
      const res = await api<{ item: { details: RequestDetail[] } }>(`/api/logs/requests/${id}`);
      setRowDetails((m) => ({ ...m, [id]: res.item.details }));
    } catch {
      setRowDetails((m) => ({ ...m, [id]: [] }));
    }
  };


  return (
    <div>
      <PageHeader
        title="Usage"
        description="Requests, tokens and cost across your providers."
        actions={
          <div className="flex gap-1 rounded-lg border border-border bg-surface-2 p-1" role="tablist" aria-label="Range">
            {RANGES.map((r) => (
              <button
                key={r.id}
                role="tab"
                aria-selected={range === r.id}
                onClick={() => setRange(r.id)}
                className={cx(
                  "h-7 rounded-md px-2.5 text-xs font-semibold transition-colors duration-100",
                  range === r.id ? "bg-surface text-text shadow-card" : "text-text-muted hover:text-text"
                )}
              >
                {r.label}
              </button>
            ))}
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

      {loading || !summary ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-24 w-full" />
          ))}
        </div>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Kpi
              label="Requests"
              value={String(summary.totals.requests)}
              sub={`${summary.totals.ok} ok · ${summary.totals.errors} failed · ${summary.totals.aborted} stopped`}
            />
            <Kpi
              label="Input tokens"
              value={formatTokens(summary.totals.prompt)}
              sub={`${formatTokens(summary.totals.cached)} served from cache`}
            />
            <Kpi
              label="Output tokens"
              value={formatTokens(summary.totals.completion)}
              sub="completion tokens"
            />
            <Kpi
              label="Estimated cost"
              value={formatCost(summary.totals.costMicro)}
              sub="from list prices and overrides"
            />
          </div>


          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            <Card className="p-4">
              <div className="flex items-center gap-2">
                <BarChart3 className="size-4 text-text-faint" aria-hidden="true" />
                <h2 className="text-sm font-semibold">By provider</h2>
              </div>
              {summary.byProvider.length === 0 ? (
                <p className="py-6 text-center text-sm text-text-muted">No requests in this range.</p>
              ) : (
                <table className="mt-3 w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wide text-text-faint">
                      <th className="pb-2 font-semibold">Provider</th>
                      <th className="pb-2 text-right font-semibold">Requests</th>
                      <th className="pb-2 text-right font-semibold">Tokens</th>
                      <th className="pb-2 text-right font-semibold">Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {summary.byProvider.map((row) => (
                      <tr key={row.provider}>
                        <td className="py-2 font-mono text-xs">{row.provider}</td>
                        <td className="py-2 text-right">{row.requests}</td>
                        <td className="py-2 text-right">{formatTokens(row.prompt + row.completion)}</td>
                        <td className="py-2 text-right">{formatCost(row.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>

            <Card className="p-4">
              <div className="flex items-center gap-2">
                <Coins className="size-4 text-text-faint" aria-hidden="true" />
                <h2 className="text-sm font-semibold">Top models</h2>
              </div>
              {summary.byModel.length === 0 ? (
                <p className="py-6 text-center text-sm text-text-muted">No requests in this range.</p>
              ) : (
                <table className="mt-3 w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wide text-text-faint">
                      <th className="pb-2 font-semibold">Model</th>
                      <th className="pb-2 text-right font-semibold">Requests</th>
                      <th className="pb-2 text-right font-semibold">Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {summary.byModel.map((row) => (
                      <tr key={`${row.provider}/${row.model}`}>
                        <td className="max-w-[220px] truncate py-2 font-mono text-xs" title={`${row.provider}/${row.model}`}>
                          {row.model}
                          <span className="ml-1 text-text-faint">· {row.provider}</span>
                        </td>
                        <td className="py-2 text-right">{row.requests}</td>
                        <td className="py-2 text-right">{formatCost(row.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          </div>


          <Card className="mt-4">
            <div className="border-b border-border px-4 py-3">
              <h2 className="text-sm font-semibold">Recent requests</h2>
            </div>
            <div className="p-4">
              {recent.length === 0 ? (
                <p className="py-6 text-center text-sm text-text-muted">
                  No requests yet. Send one through the gateway and it appears here.
                </p>
              ) : (
                <ul className="divide-y divide-border">
                  {recent.map((row) => {
                    const details = rowDetails[row.id];
                    return (
                      <li key={row.id} className="py-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-3">
                            <StatusBadge tone={statusTone(row.status)}>{row.status}</StatusBadge>
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium">
                                <span className="font-mono text-xs text-text-muted">{row.provider ?? "—"}</span>{" "}
                                {row.model ?? "—"}
                              </p>
                              <p className="text-xs text-text-faint">
                                {formatDateTime(row.ts)} · {row.endpoint}
                                {typeof row.meta?.ms === "number" ? ` · ${row.meta.ms} ms` : ""}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-center gap-4 text-xs text-text-muted">
                            <span>
                              {formatTokens(row.promptTokens)} in · {formatTokens(row.completionTokens)} out ·{" "}
                              {formatTokens(row.cachedTokens)} cache
                            </span>
                            <span className="font-semibold text-text">{formatCost(row.costMicro)}</span>
                            <IconButton
                              label={`Details for request ${row.id}`}
                              size="sm"
                              aria-expanded={openRow === row.id}
                              onClick={() => void toggleDetails(row.id)}
                            >
                              <ChevronDown
                                className={cx(
                                  "size-4 transition-transform duration-100",
                                  openRow === row.id && "rotate-180"
                                )}
                                aria-hidden="true"
                              />
                            </IconButton>
                          </div>
                        </div>
                        {openRow === row.id && (
                          <div className="mt-2 rounded-lg border border-border bg-surface-2 p-3 text-xs">
                            {details === "loading" || details === undefined ? (
                              <Skeleton className="h-12 w-full" />
                            ) : details.length === 0 ? (
                              <p className="text-text-muted">No attempt details stored for this request.</p>
                            ) : (
                              <ul className="space-y-2">
                                {details.map((d) => (
                                  <li key={d.id} className="grid gap-1 sm:grid-cols-2">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <StatusBadge tone={statusTone(d.status)}>{d.status}</StatusBadge>
                                      <span className="font-mono text-text-muted">{d.data.format ?? "unknown"}</span>
                                      {typeof d.data.upstreamStatus === "number" && (
                                        <span className="text-text-muted">HTTP {d.data.upstreamStatus}</span>
                                      )}
                                      {typeof d.data.ms === "number" && (
                                        <span className="text-text-muted">{d.data.ms} ms</span>
                                      )}
                                      {d.data.stream ? <span className="text-text-faint">stream</span> : null}
                                    </div>
                                    <div className="min-w-0">
                                      <p className="truncate font-mono text-text-muted" title={d.data.url ?? ""}>
                                        {d.data.url ?? "no upstream URL"}
                                      </p>
                                      {d.data.error && <p className="mt-0.5 break-words text-danger">{d.data.error}</p>}
                                    </div>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </Card>
        </>
      )}

    </div>
  );
}
