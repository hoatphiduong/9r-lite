import React, { useCallback, useEffect, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { Activity, ChevronDown, RefreshCw } from "lucide-react";
import { api, ApiError, CheckinState, formatCost, formatDateTime, formatTokens, QuotaItem, QuotaWindow } from "../lib/api";
import {
  Alert,
  Badge,
  Button,
  Card,
  cx,
  EmptyState,
  FOCUS,
  IconButton,
  PageHeader,
  Skeleton,
  StatusBadge,
  Toggle,
  useToast,
} from "../components/ui";

const AUTO_KEY = "9r.quotaAuto";
const AUTO_MS = 30_000;

function resetIn(ms: number | null): string | null {
  if (!ms) return null;
  const diff = ms - Date.now();
  if (diff <= 0) return "resets now";
  const minutes = Math.ceil(diff / 60_000);
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return `resets in ${hours}h${rest ? ` ${rest}m` : ""}`;
  return `resets in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function quotaValue(value: number, unit?: string): string {
  const formatted = unit === "USD" ? `$${value.toFixed(2)}` : new Intl.NumberFormat().format(value);
  return unit && unit !== "USD" && unit !== "credits" ? `${formatted} ${unit}` : formatted;
}

function WindowBar({ item, win }: { item: QuotaItem; win: QuotaWindow }) {
  const used = Math.min(100, Math.max(0, Math.round(win.usedPercent)));
  const left = 100 - used;
  const tone = left > 70 ? "text-success" : left >= 30 ? "text-warning" : "text-danger";
  const bar = left > 70 ? "bg-success" : left >= 30 ? "bg-warning" : "bg-danger";
  const hasExact = typeof win.remaining === "number" && typeof win.limit === "number";
  const reset = resetIn(win.resetsAt);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="text-text-muted">{win.label}</span>
        <span className={cx("font-medium tabular-nums", tone)}>{left}% left</span>
      </div>
      <div
        className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
        role="progressbar"
        aria-label={`${item.name || item.provider} ${win.label} remaining`}
        aria-valuenow={left}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={cx("h-full rounded-full transition-[width] duration-300 ease-product", bar)}
          style={{ width: `${left}%` }}
        />
      </div>
      <div className="mt-0.5 flex items-baseline justify-between gap-3 text-xs text-text-faint">
        <span className="tabular-nums">
          {hasExact ? `${quotaValue(win.remaining!, win.unit)} left / ${quotaValue(win.limit!, win.unit)}` : ""}
        </span>
        {reset && <span>{reset}</span>}
      </div>
    </div>
  );
}

function CheckinLine({ item }: { item: QuotaItem }) {
  const c = item.checkin;
  if (!c) return <span className="text-xs text-text-faint">Not run yet</span>;
  const label =
    c.outcome === "claimed"
      ? `Claimed${c.credit !== null && c.credit > 0 ? ` +${c.credit}` : ""}`
      : c.outcome === "done"
        ? "Done today"
        : c.outcome === "inactive"
          ? "Not open yet"
          : c.outcome === "ineligible"
            ? "Not available today"
            : "Failed";
  const tone = c.outcome === "claimed" ? "success" : c.outcome === "failed" ? "danger" : c.outcome === "ineligible" ? "warning" : "neutral";
  return (
    <>
      <StatusBadge tone={tone}>{label}</StatusBadge>
      {c.streak !== null && c.streak > 0 && <span className="text-xs text-text-muted">{c.streak}-day streak</span>}
      {c.error && (
        <p className="w-full truncate text-xs text-danger" title={c.error}>
          {c.error}
        </p>
      )}
    </>
  );
}

export default function Quota() {
  const toast = useToast();
  const [items, setItems] = useState<QuotaItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [claiming, setClaiming] = useState<string | null>(null);
  const [lastLoaded, setLastLoaded] = useState<number | null>(null);
  const [auto, setAuto] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    if (!quiet) setError(null);
    try {
      const res = await api<{ items: QuotaItem[] }>("/api/usage/quota");
      setItems(res.items);
      setLastLoaded(Date.now());
    } catch (err) {
      if (!quiet) setError(err instanceof ApiError ? err.message : "Could not load quota data.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useAutoRefresh(() => load(true), AUTO_MS, auto);

  const setAutoPersist = (next: boolean) => {
    setAuto(next);
    try {
      localStorage.setItem(AUTO_KEY, next ? "1" : "0");
    } catch {
      /* storage can be unavailable in private modes */
    }
  };

  const refresh = async () => {
    setSyncing(true);
    try {
      const res = await api<{ synced: number; failed: number; skipped: number }>("/api/usage/quota/refresh", {
        method: "POST",
        json: {},
      });
      if (res.synced + res.failed === 0) {
        toast.push("No provider usage APIs to read for these connections.", "info");
      } else {
        toast.push(`Quota synced: ${res.synced} ok, ${res.failed} failed.`, res.failed ? "error" : "success");
      }
      await load(true);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Quota sync failed.", "error");
    } finally {
      setSyncing(false);
    }
  };

  const refreshOne = async (id: string) => {
    setRefreshingId(id);
    try {
      const res = await api<{ synced: number; failed: number; skipped: number }>("/api/usage/quota/refresh", {
        method: "POST",
        json: { id },
      });
      if (res.failed) toast.push("Quota sync failed.", "error");
      else if (res.synced) toast.push("Quota synced.", "success");
      else toast.push("This connection is paused or has no provider usage API.", "info");
      await load(true);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Quota sync failed.", "error");
    } finally {
      setRefreshingId(null);
    }
  };

  const toggleGroup = (key: string) => setExpandedGroups((map) => ({ ...map, [key]: !map[key] }));

  const checkinNow = async (id: string) => {
    setClaiming(id);
    try {
      const res = await api<CheckinState & { id: string }>("/api/usage/checkin", { method: "POST", json: { id } });
      toast.push(
        res.outcome === "claimed"
          ? `Checked in${res.credit ? `: +${res.credit} credits` : ""}.`
          : res.outcome === "done"
            ? "Already checked in today."
            : res.outcome === "inactive"
              ? "The check-in day hasn't opened yet."
              : res.outcome === "ineligible"
                ? "The check-in isn't available for this account today."
                : `Check-in failed: ${res.error ?? "unknown error"}`,
        res.outcome === "failed" ? "error" : "success"
      );
      await load(true);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Check-in failed.", "error");
    } finally {
      setClaiming(null);
    }
  };

  const cooling = (item: QuotaItem) => !!item.cooldownUntil && item.cooldownUntil > Date.now();

  const groups: { key: string; label: string; rows: QuotaItem[] }[] = [];
  {
    const byKey = new Map<string, (typeof groups)[number]>();
    for (const item of items ?? []) {
      let group = byKey.get(item.provider);
      if (!group) {
        group = { key: item.provider, label: item.providerLabel, rows: [] };
        byKey.set(item.provider, group);
        groups.push(group);
      }
      group.rows.push(item);
    }
  }

  return (
    <div>
      <PageHeader
        title="Quota"
        description="Subscription burn and cooldowns per connection."
        actions={
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-2 text-xs text-text-muted">
              <Toggle checked={auto} label="Auto refresh" onChange={setAutoPersist} />
              Auto refresh
            </span>
            <Button variant="secondary" size="sm" onClick={() => void refresh()} loading={syncing}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Refresh
            </Button>
          </div>
        }
      />

      {error && (
        <div className="mb-4">
          <Alert>{error}</Alert>
        </div>
      )}

      <Alert tone="info">
        Provider windows are read from each provider&rsquo;s own usage endpoint every 15 minutes
        (Claude, Codex, Copilot, Kiro, OpenRouter, Coarena, Antigravity, MiniMax Code). Antigravity
        shows its 5-hour and weekly family windows. MiniMax Code accounts also claim their daily
        check-in credits on a schedule. Refresh pulls the windows now; while Auto refresh is on this
        page reloads the counters every 30 seconds.
      </Alert>

      <Card className="mt-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Activity className="size-4 text-text-faint" aria-hidden="true" />
            <h2 className="text-sm font-semibold">Connections</h2>
          </div>
          {lastLoaded && (
            <p className="text-xs text-text-faint">
              updated {new Date(lastLoaded).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
            </p>
          )}
        </div>
        {loading || !items ? (
          <div className="p-4">
            <Skeleton className="h-28 w-full" />
          </div>
        ) : items.length === 0 ? (
          <div className="p-4">
            <EmptyState
              icon={<Activity className="size-5" />}
              title="No connections to track"
              body="Add a provider connection and its quota shows up here."
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-text-faint">
                  <th className="px-4 py-2.5 font-semibold">Connection</th>
                  <th className="px-4 py-2.5 font-semibold">State</th>
                  <th className="px-4 py-2.5 font-semibold">Provider limit</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Requests today</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Errors</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Tokens</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Cost</th>
                </tr>
              </thead>
              {groups.map((group) => {
                const isExpanded = !!expandedGroups[group.key];
                return (
                  <tbody key={group.key} className="divide-y divide-border border-b border-border last:border-b-0">
                    <tr>
                      <td colSpan={7} className="bg-surface-2/60 px-2 py-1">
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          onClick={() => toggleGroup(group.key)}
                          className={cx(
                            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left",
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
                          <Badge tone="neutral">{group.rows.length}</Badge>
                        </button>
                      </td>
                    </tr>
                    {isExpanded &&
                      group.rows.map((item) => (
                        <tr key={item.id}>
                          <td className="px-4 py-3 pl-10">
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <p className="font-medium">{item.name || item.provider}</p>
                                <p className="font-mono text-xs text-text-faint">
                                  {item.provider} · priority {item.priority}
                                </p>
                              </div>
                              <IconButton
                                size="sm"
                                label={`Refresh quota for ${item.name || item.provider}`}
                                disabled={!item.quotaSupported || !item.isActive || refreshingId === item.id}
                                onClick={() => void refreshOne(item.id)}
                              >
                                <RefreshCw className={cx("size-3.5", refreshingId === item.id && "animate-spin")} />
                              </IconButton>
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            {cooling(item) ? (
                              <StatusBadge tone="warning">
                                Cooling until {formatDateTime(item.cooldownUntil!)}
                              </StatusBadge>
                            ) : !item.isActive ? (
                              <Badge tone="neutral">Off</Badge>
                            ) : item.testStatus === "failed" ? (
                              <StatusBadge tone="danger">Failing</StatusBadge>
                            ) : (
                              <StatusBadge tone="success">Ready</StatusBadge>
                            )}
                            {item.lastError && (
                              <p className="mt-1 max-w-[260px] truncate text-xs text-danger" title={item.lastError}>
                                {item.lastError}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            {item.providerQuota ? (
                              item.providerQuota.error ? (
                                <div className="max-w-[240px]">
                                  <StatusBadge tone="warning">Read failed</StatusBadge>
                                  <p className="mt-1 text-xs text-text-faint" title={item.providerQuota.error}>
                                    {item.providerQuota.error}
                                  </p>
                                </div>
                              ) : (
                                <div className="min-w-[180px] max-w-[240px] space-y-2">
                                  {item.providerQuota.windows.map((win) => (
                                    <WindowBar key={win.id} item={item} win={win} />
                                  ))}
                                  {item.providerQuota.windows.length === 0 && (
                                    <p className="text-xs text-text-muted">
                                      {item.providerQuota.note ?? "The provider returned no numeric quota for this key."}
                                    </p>
                                  )}
                                  <p className="text-xs text-text-faint">
                                    {item.providerQuota.plan ? `${item.providerQuota.plan} · ` : ""}
                                    synced {formatDateTime(item.providerQuota.fetchedAt)}
                                  </p>
                                </div>
                              )
                            ) : item.quotaSupported ? (
                              <span className="text-xs text-text-muted">Not synced yet — Refresh</span>
                            ) : (
                              <div className="max-w-[240px]">
                                <span className="text-xs text-text-faint">Gateway counters only</span>
                                {item.quotaNote && <p className="mt-1 text-xs text-text-muted">{item.quotaNote}</p>}
                              </div>
                            )}
                            {item.provider.startsWith("minimax-code") && (
                              <div className="mt-3 max-w-[240px] space-y-1.5 border-t border-border pt-2">
                                <p className="text-xs font-medium text-text-muted">Daily check-in</p>
                                <div className="flex flex-wrap items-center gap-2">
                                  <CheckinLine item={item} />
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => void checkinNow(item.id)}
                                    loading={claiming === item.id}
                                  >
                                    Claim now
                                  </Button>
                                </div>
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right tabular-nums">{item.requestsToday}</td>
                          <td className="px-4 py-3 text-right tabular-nums">
                            <span className={item.errorsToday > 0 ? "font-semibold text-danger" : ""}>
                              {item.errorsToday}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right tabular-nums">{formatTokens(item.tokensToday)}</td>
                          <td className="px-4 py-3 text-right tabular-nums">{formatCost(item.costMicroToday)}</td>
                        </tr>
                      ))}
                  </tbody>
                );
              })}
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
