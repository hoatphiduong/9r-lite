import React, { useCallback, useEffect, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { Zap } from "lucide-react";
import { api, ApiError, TokenSaverSettings } from "../lib/api";
import {
  Alert,
  Button,
  Card,
  Field,
  Input,
  PageHeader,
  Skeleton,
  Toggle,
  useToast,
} from "../components/ui";

function SettingRow({
  title,
  description,
  checked,
  onChange,
  children,
}: {
  title: string;
  description: string;
  checked?: boolean;
  onChange?: (next: boolean) => void;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-4">
      <div className="min-w-0">
        <p className="text-sm font-semibold">{title}</p>
        <p className="mt-0.5 text-sm text-text-muted">{description}</p>
        {children && <div className="mt-3">{children}</div>}
      </div>
      {onChange && <Toggle checked={!!checked} label={title} onChange={onChange} />}
    </div>
  );
}

const PONYTAIL_LEVELS: { id: TokenSaverSettings["ponytail"]; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "lite", label: "Lite" },
  { id: "full", label: "Full" },
  { id: "ultra", label: "Ultra" },
];

export default function TokenSaver() {
  const toast = useToast();
  const [original, setOriginal] = useState<TokenSaverSettings | null>(null);
  const [form, setForm] = useState<TokenSaverSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (quiet = false) => {
    try {
      const res = await api<TokenSaverSettings>("/api/token-saver");
      if (!quiet || !dirtyRef.current) {
        setOriginal(res);
        setForm(res);
      }
      setError(null);
    } catch (err) {
      if (!quiet) setError(err instanceof ApiError ? err.message : "Could not load token saver settings.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  const dirtyRef = React.useRef(false);
  dirtyRef.current = JSON.stringify(form) !== JSON.stringify(original);

  useEffect(() => {
    void load();
  }, [load]);
  useAutoRefresh(() => load(true));

  const dirty = JSON.stringify(form) !== JSON.stringify(original);

  const save = async () => {
    if (!form) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api<TokenSaverSettings>("/api/token-saver", {
        method: "PATCH",
        json: form,
      });
      setOriginal(res);
      setForm(res);
      toast.push("Token savers saved.");
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : "Could not save.", "error");
    } finally {
      setSaving(false);
    }
  };

  if (loading || !form) {
    return (
      <div>
        <PageHeader title="Token Saver" description="Trim prompts and tool output before they reach a provider." />
        {error ? <Alert>{error}</Alert> : <Skeleton className="h-64 w-full" />}
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Token Saver"
        description="Trim prompts and tool output before they reach a provider."
        actions={
          <Button size="sm" onClick={() => void save()} loading={saving} disabled={!dirty}>
            Save changes
          </Button>
        }
      />

      <Alert tone="info">
        Savers run after translation on the gateway and fail open: if one errors, the request goes
        through unchanged. Per request, use{" "}
        <code className="font-mono">X-9R-Compression: configured|local|aggressive|off</code>;{" "}
        <code className="font-mono">X-9r-Token-Saver: off</code> bypasses the compression savers
        but not REA allow, which has its own switch.
      </Alert>

      <Card className="mt-4 divide-y divide-border px-4">
        <SettingRow
          title="RTK — compress tool output"
          description="Long tool results keep their first 1,200 and last 600 characters; the middle is elided with a marker."
          checked={form.rtk}
          onChange={(rtk) => setForm({ ...form, rtk })}
        />
        <SettingRow
          title="Caveman — terser replies"
          description="Appends a short style instruction to the system prompt: no greetings, no restating, exact code."
          checked={form.caveman}
          onChange={(caveman) => setForm({ ...form, caveman })}
        />
        <SettingRow
          title="Ponytail — brevity level"
          description="Adds one of three brevity instructions to the system prompt. Levels stack with the other savers."
        >
          <div className="flex gap-1 rounded-lg border border-border bg-surface-2 p-1" role="radiogroup" aria-label="Ponytail level">
            {PONYTAIL_LEVELS.map((level) => (
              <button
                key={level.id}
                type="button"
                role="radio"
                aria-checked={form.ponytail === level.id}
                onClick={() => setForm({ ...form, ponytail: level.id })}
                className={
                  form.ponytail === level.id
                    ? "h-7 rounded-md bg-surface px-3 text-xs font-semibold text-text shadow-card"
                    : "h-7 rounded-md px-3 text-xs font-semibold text-text-muted hover:text-text"
                }
              >
                {level.label}
              </button>
            ))}
          </div>
        </SettingRow>
        <SettingRow
          title="Custom system prompt"
          description="Appended to the system prompt of every request. Up to 4,000 characters; leave empty for none."
        >
          <textarea
            value={form.customPrompt}
            onChange={(e) => setForm({ ...form, customPrompt: e.target.value.slice(0, 4000) })}
            rows={4}
            aria-label="Custom system prompt"
            placeholder="Example: Answer in Vietnamese unless the code needs English identifiers."
            className="w-full rounded-md border border-border-input bg-surface px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
          />
          <p className="mt-1 text-right text-xs text-text-faint">{form.customPrompt.length}/4000</p>
        </SettingRow>
        <SettingRow
          title="REA allow"
          description="Replaces the built-in security-policy paragraphs with REA reverse-engineering guidance and injects it into requests that carry none. Applies even when a request skips the compression savers."
          checked={form.reaAllow}
          onChange={(reaAllow) => setForm({ ...form, reaAllow })}
        >
          <a
            href="https://github.com/morluto/rea"
            target="_blank"
            rel="noreferrer"
            className="text-xs font-medium text-accent underline-offset-2 hover:underline"
          >
            morluto/rea
          </a>
        </SettingRow>
        <SettingRow
          title="Headroom — remote compression"
          description="Before sending, POST the messages to your own compression service. A 4-second timeout applies and failures are ignored."
          checked={form.headroom.enabled}
          onChange={(enabled) => setForm({ ...form, headroom: { ...form.headroom, enabled } })}
        >
          <Field label="Service URL" htmlFor="headroom-url">
            <Input
              id="headroom-url"
              placeholder="http://localhost:8080"
              value={form.headroom.url}
              onChange={(e) => setForm({ ...form, headroom: { ...form.headroom, url: e.target.value } })}
            />
          </Field>
        </SettingRow>
      </Card>

      <p className="mt-3 flex items-center gap-1.5 text-xs text-text-faint">
        <Zap className="size-3.5" aria-hidden="true" />
        Changes apply to the next request; no restart needed.
      </p>
    </div>
  );
}
