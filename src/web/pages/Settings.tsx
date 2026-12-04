import React, { useCallback, useEffect, useRef, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { Database, Download, KeyRound, Languages, Palette, ShieldCheck, Upload } from "lucide-react";
import { api, ApiError, Settings as SettingsData } from "../lib/api";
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

  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [changing, setChanging] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);

  const load = useCallback(async (initial = false) => {
    try {
      const res = await api<SettingsData>("/api/settings");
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
    try {
      const res = await api<SettingsData>("/api/settings", { method: "PATCH", json: body });
      setData((d) => (d ? { ...res, tokenSaver: res.tokenSaver ?? d.tokenSaver } : res));
      toast.push("Saved.", "success");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not save.", "error");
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
      toast.push("Password updated.");
      setCurrent("");
      setNext("");
      setConfirm("");
      setData((d) => (d ? { ...d, passwordSet: true, defaultPassword: false } : d));
    } catch (err) {
      setPasswordError(err instanceof ApiError ? err.message : "Could not change the password.");
    } finally {
      setChanging(false);
    }
  };

  const runImport = async () => {
    if (!importFile) return;
    setImporting(true);
    try {
      const form = new FormData();
      form.set("file", importFile);
      form.set("confirm", "replace");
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
          icon={<ShieldCheck className="size-4" />}
          title="Gateway access"
          description="When on, /v1 needs a 9r API key and this dashboard needs the password."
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
              onChange={(requireLogin) => void patch({ requireLogin })}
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
                  the window resets.
                </p>
              </div>
              <Toggle
                checked={data.evenUsage}
                onChange={(evenUsage) => void patch({ evenUsage })}
                label="Even key usage"
              />
            </div>
            <Field label="Sticky limit" htmlFor="sticky">
              <Input
                id="sticky"
                type="number"
                min={0}
                max={20}
                value={data.stickyLimit}
                disabled={data.evenUsage}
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
                Download a consistent copy, or replace everything from a backup. Both actions only
                work from this machine.
              </p>
            </div>
          </div>
          <div className="mt-4 space-y-3">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                window.location.assign("/api/settings/db/backup");
              }}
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

      <p className="mt-6 text-center text-xs text-text-faint">9r-lite v{data.version}</p>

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
