import React, { useCallback, useEffect, useRef, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { Database, Download, ExternalLink, KeyRound, Languages, Palette, RefreshCw, ShieldCheck, Upload } from "lucide-react";
import { api, ApiError, Settings as SettingsData, UpdateCheck } from "../lib/api";
import { useTheme, ThemeMode } from "../lib/theme";
import {
  Alert,
  Button,
  Card,
  ConfirmModal,
  Field,
  Input,
  PageHeader,
  PasswordField,
  Skeleton,
  Toggle,
  useToast,
  cx,
} from "../components/ui";

function Section({
  icon,
  title,
  description,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-surface-2 text-text-muted">
          {icon}
        </span>
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          <p className="mt-0.5 text-sm text-text-muted">{description}</p>
        </div>
      </div>
      <div className="mt-4">{children}</div>
    </Card>
  );
}

const THEMES: { id: ThemeMode; label: string }[] = [
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
  { id: "system", label: "System" },
];

export default function Settings() {
  const toast = useToast();
  const { mode, setMode } = useTheme();
  const [data, setData] = useState<SettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stickyDirty = useRef(false);
  const lastPatchAt = useRef(0);
  const patchSeq = useRef(0);
  const loadSeq = useRef(0);
  const appliedSeq = useRef(0);
  const patchesInFlight = useRef(0);
  const [confirmAuthOff, setConfirmAuthOff] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheck | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [changing, setChanging] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [dbPassword, setDbPassword] = useState("");
  const [backupBusy, setBackupBusy] = useState(false);

  const load = useCallback(async (initial = false) => {
    const startedAt = Date.now();
    const seqAtStart = patchSeq.current;
    const requestSeq = ++loadSeq.current;
    try {
      const res = await api<SettingsData>("/api/settings");
      if (
        requestSeq !== loadSeq.current ||
        startedAt < lastPatchAt.current ||
        patchesInFlight.current > 0 ||
        patchSeq.current !== seqAtStart
      ) {
        return;
      }
      setData((current) => current ? { ...res, tokenSaver: res.tokenSaver ?? current.tokenSaver, stickyLimit: stickyDirty.current ? current.stickyLimit : res.stickyLimit } : res);
      if (initial) setMode(
        res.theme === "light" || res.theme === "dark" ? (res.theme as ThemeMode) : "system"
      );
      setError(null);
    } catch (err) {
      if (initial) setError(err instanceof ApiError ? err.message : "Could not load settings.");
    }
  }, [setMode]);

  useEffect(() => {
    void load(true);
  }, [load]);
  useAutoRefresh(() => load());

  const patch = async (body: Record<string, unknown>) => {
    lastPatchAt.current = Date.now();
    const seq = ++patchSeq.current;
    patchesInFlight.current += 1;
    try {
      const res = await api<SettingsData>("/api/settings", { method: "PATCH", json: body });
      if (seq > appliedSeq.current) {
        appliedSeq.current = seq;
        setData((d) => (d ? { ...res, tokenSaver: res.tokenSaver ?? d.tokenSaver } : res));
      }
      toast.push("Saved.", "success");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not save.", "error");
    } finally {
      patchesInFlight.current -= 1;
      // Reconcile with the server after the last write settles: overlapping
      // PATCHes can commit in a different order than they were sent.
      if (patchesInFlight.current === 0) void load();
    }
  };

  const changePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError(null);
    if (next.length < 8) {
      setPasswordError("Use at least 8 characters.");
      return;
    }
    if (next !== confirm) {
      setPasswordError("The new passwords do not match.");
      return;
    }
    setChanging(true);
    try {
      await api("/api/settings/password", {
        method: "POST",
        json: { currentPassword: current, newPassword: next },
      });
      toast.push("Password updated. Sign in again with the new password.");
      setCurrent("");
      setNext("");
      setConfirm("");
      setData((d) => (d ? { ...d, passwordSet: true, defaultPassword: false } : d));
      setTimeout(() => window.location.assign("/login"), 1200);
    } catch (err) {
      setPasswordError(err instanceof ApiError ? err.message : "Could not change the password.");
    } finally {
      setChanging(false);
    }
  };

  const checkUpdates = async () => {
    setCheckingUpdates(true);
    setUpdateError(null);
    try {
      const result = await api<UpdateCheck>("/api/settings/updates");
      setUpdateCheck(result.status === "check_failed" ? null : result);
      if (result.status === "check_failed") setUpdateError("Could not check GitHub for updates.");
    } catch (err) {
      setUpdateCheck(null);
      setUpdateError(err instanceof ApiError ? err.message : "Could not check GitHub for updates.");
    } finally {
      setCheckingUpdates(false);
    }
  };

  const applyUpdate = async () => {
    setApplying(true);
    setApplyError(null);
    try {
      await api("/api/settings/updates/apply", { method: "POST" });
      setRestarting(true);
      // The gateway answers before it exits; wait out the handover, then poll.
      await new Promise((r) => setTimeout(r, 3_000));
      for (let i = 0; i < 60; i++) {
        try {
          const res = await fetch("/api/health", { cache: "no-store" });
          if (res.ok) {
            window.location.reload();
            return;
          }
        } catch {
          /* still restarting */
        }
        await new Promise((r) => setTimeout(r, 1_500));
      }
      setRestarting(false);
      setApplyError("The gateway did not come back after 90 seconds. Check update.log in the data directory.");
    } catch (err) {
      setApplyError(err instanceof ApiError ? err.message : "Could not start the update.");
    } finally {
      setApplying(false);
    }
  };

  const downloadBackup = async () => {
    if (!dbPassword) {
      toast.push("Enter the dashboard password first.", "error");
      return;
    }
    setBackupBusy(true);
    try {
      const res = await fetch("/api/settings/db/backup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: dbPassword }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.message ?? data?.error?.message ?? "Could not download the backup.");
      }
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `9deep-seek-${stamp}.sqlite`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : "Could not download the backup.", "error");
    } finally {
      setBackupBusy(false);
    }
  };

  const runImport = async () => {
    if (!importFile) return;
    if (!dbPassword) {
      toast.push("Enter the dashboard password first.", "error");
      return;
    }
    setImporting(true);
    try {
      const form = new FormData();
      form.set("file", importFile);
      form.set("confirm", "replace");
      form.set("password", dbPassword);
      await api("/api/settings/db/import", { method: "POST", body: form });
      toast.push("Database replaced. Reloading…");
      setTimeout(() => window.location.reload(), 800);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Import failed.", "error");
      setImporting(false);
      setImportFile(null);
    }
  };

  if (!data) {
    return (
      <div>
        <PageHeader title="Settings" description="Theme, security and database controls." />
        {error ? <Alert>{error}</Alert> : <Skeleton className="h-80 w-full" />}
      </div>
    );
  }

  return (
    <div>
      <PageHeader title="Settings" description="Theme, security and database controls." />

      {data.defaultPassword && (
        <div className="mb-4">
          <Alert tone="warning">
            You are still using the initial password. Change it below before exposing the gateway to
            your network.
          </Alert>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Section
          icon={<RefreshCw className="size-4" />}
          title="Software updates"
          description="Check the upstream master branch. Git checkouts update in place; Docker builds update from the host."
        >
          <div className="space-y-3">
            <Button variant="secondary" size="sm" loading={checkingUpdates} onClick={() => void checkUpdates()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Check for updates
            </Button>
            {updateError && <Alert tone="danger">{updateError}</Alert>}
            {updateCheck && updateCheck.status !== "check_failed" && (
              <div className="space-y-2 rounded-lg border border-border bg-surface-2 p-3">
                <p className="text-sm font-semibold">
                  {updateCheck.status === "update_available" && "A newer commit is available."}
                  {updateCheck.status === "up_to_date" && "This build is up to date."}
                  {updateCheck.status === "unknown_local_build" && "Latest upstream commit found; local build SHA is unknown."}
                  {updateCheck.status === "local_ahead" && "This build is ahead of the upstream branch."}
                  {updateCheck.status === "diverged" && "Local and upstream histories have diverged."}
                </p>
                <p className="text-sm text-text-muted">{updateCheck.message}</p>
                <p className="break-all font-mono text-xs text-text-faint">
                  {updateCheck.currentCommit ? `Installed: ${updateCheck.currentCommit.slice(0, 12)} · ` : ""}
                  Latest: {updateCheck.latestCommit.slice(0, 12)} · {new Date(updateCheck.committedAt).toLocaleString()}
                </p>
                <a
                  href={updateCheck.commitUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-sm font-semibold text-accent hover:underline"
                >
                  View commit <ExternalLink className="size-3.5" aria-hidden="true" />
                </a>
                {updateCheck.status === "update_available" && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <div className="flex flex-wrap items-center gap-3">
                      <Button size="sm" loading={applying} disabled={restarting} onClick={() => void applyUpdate()}>
                        Update now
                      </Button>
                      <span className="text-xs text-text-muted">
                        Pulls, rebuilds and restarts this gateway. Works for git checkouts; Docker images refuse and
                        update from the host instead.
                      </span>
                    </div>
                    {restarting && (
                      <Alert tone="info">
                        Installing the new build and restarting. This page reloads automatically when it is back.
                      </Alert>
                    )}
                    {applyError && <Alert tone="danger">{applyError}</Alert>}
                    <p className="pt-1 text-sm">On a Docker host, run this from the project directory instead:</p>
                    <pre className="overflow-x-auto rounded-md bg-surface px-3 py-2 text-xs"><code>scripts/update-docker.sh</code></pre>
                    <p className="text-xs text-text-muted">
                      The script runs git pull --ff-only, then GIT_COMMIT=$(git rev-parse HEAD) docker compose up -d
                      --build. Commit or stash any local changes before pulling.
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </Section>

        <Section
          icon={<ShieldCheck className="size-4" />}
          title="Gateway access"
          description="When on, /v1 needs a 9deep-seek API key and this dashboard needs the password."
        >
          <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
            <div>
              <p className="text-sm font-semibold">Require authentication</p>
              <p className="text-xs text-text-muted">
                {data.requireLogin ? "On — clients must send a key." : "Off — anything on the network can call it."}
              </p>
            </div>
            <Toggle
              checked={data.requireLogin}
              label="Require authentication"
              onChange={(requireLogin) => {
                if (!requireLogin) setConfirmAuthOff(true);
                else void patch({ requireLogin: true });
              }}
            />
          </div>
        </Section>

        <Section
          icon={<Palette className="size-4" />}
          title="Appearance"
          description="Follow the device or pick a side. Stored with your settings."
        >
          <div className="flex gap-1 rounded-lg border border-border bg-surface-2 p-1" role="radiogroup" aria-label="Theme">
            {THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={mode === t.id}
                onClick={() => {
                  setMode(t.id);
                  void patch({ theme: t.id });
                }}
                className={cx(
                  "h-8 flex-1 rounded-md text-sm font-semibold",
                  mode === t.id ? "bg-surface text-text shadow-card" : "text-text-muted hover:text-text"
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
        </Section>

        <Section
          icon={<Languages className="size-4" />}
          title="Language"
          description="Stored for the interface. Dashboard copy is English in this milestone."
        >
          <Field label="Dashboard language" htmlFor="locale">
            <select
              id="locale"
              value={data.locale}
              onChange={(e) => void patch({ locale: e.target.value })}
              className="h-10 w-full rounded-md border border-border-input bg-surface px-3 text-base text-text focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
            >
              <option value="en">English</option>
              <option value="vi">Tiếng Việt</option>
            </select>
          </Field>
        </Section>

        <Section
          icon={<KeyRound className="size-4" />}
          title="Key rotation"
          description="How the router picks between the keys of one provider."
        >
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-sm font-medium">Even key usage</p>
                <p className="mt-0.5 text-xs text-text-faint">
                  Pick the least-used key first (today's tokens, then requests) so one key's quota does not run
                  out while the others sit idle. Keys the provider reports as out of quota are skipped until
                  the window resets. This is used when quota-headroom ordering is off.
                </p>
              </div>
              <Toggle
                checked={data.evenUsage}
                disabled={data.quotaHeadroom}
                onChange={(evenUsage) => void patch({ evenUsage })}
                label="Even key usage"
              />
            </div>
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-sm font-medium">Prefer quota headroom</p>
                <p className="mt-0.5 text-xs text-text-faint">
                  Order accounts by the remaining quota in fresh provider snapshots. Unknown or stale quota stays neutral.
                  This takes precedence over even usage and sticky rotation.
                </p>
              </div>
              <Toggle
                checked={data.quotaHeadroom}
                onChange={(quotaHeadroom) => void patch({ quotaHeadroom })}
                label="Prefer quota headroom"
              />
            </div>
            <Field label="Sticky limit" htmlFor="sticky">
              <Input
                id="sticky"
                type="number"
                min={0}
                max={20}
                value={data.stickyLimit}
                disabled={data.evenUsage || data.quotaHeadroom}
                onChange={(e) => {
                  stickyDirty.current = true;
                  setData({ ...data, stickyLimit: Number(e.target.value) });
                }}
                onBlur={() => {
                  stickyDirty.current = false;
                  void patch({ stickyLimit: data.stickyLimit });
                }}
                wrapClassName="w-32"
              />
            </Field>
            <p className="text-xs text-text-faint">
              How many requests one account serves before rotating to the next. 0 rotates every request.
              Used only while even key usage is off.
            </p>
          </div>
        </Section>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card className="p-4">
          <div className="flex items-start gap-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-md bg-surface-2 text-text-muted">
              <KeyRound className="size-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Change password</h2>
              <p className="mt-0.5 text-sm text-text-muted">At least 8 characters. Used for this dashboard.</p>
            </div>
          </div>
          <form className="mt-4 space-y-3" onSubmit={(e) => void changePassword(e)}>
            <Field label="Current password" htmlFor="pw-current">
              <PasswordField
                id="pw-current"
                name="current-password"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                required
              />
            </Field>
            <Field label="New password" htmlFor="pw-next" hint="At least 8 characters.">
              <PasswordField
                id="pw-next"
                name="new-password"
                autoComplete="new-password"
                value={next}
                onChange={(e) => setNext(e.target.value)}
                required
              />
            </Field>
            <Field label="Repeat new password" htmlFor="pw-confirm">
              <PasswordField
                id="pw-confirm"
                name="repeat-password"
                autoComplete="new-password"
                invalid={!!confirm && confirm !== next}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
              />
            </Field>
            {passwordError && <Alert>{passwordError}</Alert>}
            <Button type="submit" size="sm" loading={changing}>
              Update password
            </Button>
          </form>
        </Card>

        <Card className="p-4">
          <div className="flex items-start gap-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-md bg-surface-2 text-text-muted">
              <Database className="size-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold">Database</h2>
              <p className="mt-0.5 text-sm text-text-muted">
                Download a consistent copy, or replace everything from a backup. Both actions ask
                for the dashboard password again.
              </p>
            </div>
          </div>
          <div className="mt-4 space-y-3">
            <Field
              label="Dashboard password"
              htmlFor="db-password"
              hint="Asked again for both actions below; it is not stored."
            >
              <PasswordField
                id="db-password"
                autoComplete="current-password"
                value={dbPassword}
                onChange={(e) => setDbPassword(e.target.value)}
              />
            </Field>
            <Button
              variant="secondary"
              size="sm"
              loading={backupBusy}
              onClick={() => void downloadBackup()}
            >
              <Download className="size-3.5" aria-hidden="true" />
              Download backup
            </Button>
            <div className="rounded-lg border border-border bg-surface-2 p-3">
              <p className="text-sm font-semibold">Import a backup</p>
              <p className="mt-0.5 text-xs text-text-muted">
                Every table is replaced with the file&rsquo;s contents. Download a backup first.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  ref={fileRef}
                  type="file"
                  name="backup"
                  accept=".sqlite,.db,application/vnd.sqlite3"
                  className="sr-only"
                  aria-label="Backup file"
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    setImportFile(file && file.size > 0 ? file : null);
                    e.target.value = "";
                  }}
                />
                <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>
                  <Upload className="size-3.5" aria-hidden="true" />
                  Choose file
                </Button>
                {importFile && (
                  <span className="max-w-[220px] truncate text-xs text-text-muted" title={importFile.name}>
                    {importFile.name}
                  </span>
                )}
              </div>
            </div>
          </div>
        </Card>
      </div>

      <p className="mt-6 text-center text-xs text-text-faint">9deep-seek v{data.version}</p>

      <ConfirmModal
        open={confirmAuthOff}
        onClose={() => setConfirmAuthOff(false)}
        onConfirm={() => {
          setConfirmAuthOff(false);
          void patch({ requireLogin: false });
        }}
        title="Disable gateway authentication?"
        body="Clients can call the gateway without an API key. Only do this on a trusted local network."
        confirmLabel="Disable authentication"
      />

      <ConfirmModal
        open={!!importFile}
        onClose={() => setImportFile(null)}
        onConfirm={() => void runImport()}
        title="Replace the database?"
        body={`Every setting, key, connection and log will be replaced with the contents of “${importFile?.name ?? ""}”. This cannot be undone.`}
        confirmLabel="Replace database"
        busy={importing}
      />
    </div>
  );
}
