import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { Alert, Button, Card, Field, PasswordField } from "../components/ui";

export default function Login({
  defaultPassword,
  onSuccess,
}: {
  defaultPassword: boolean;
  onSuccess: () => void;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!password.trim()) {
      setError("Enter your password.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api("/api/auth/login", { method: "POST", json: { password } });
      onSuccess();
      navigate("/dashboard/endpoint", { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-h-screen place-items-center bg-bg px-4 py-10 text-text">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <span className="mx-auto grid size-11 place-items-center rounded-xl bg-accent text-md font-bold text-on-accent">
            9d
          </span>
          <h1 className="mt-4 text-xl font-semibold tracking-tight">Welcome back</h1>
          <p className="mt-1 text-sm text-text-muted">
            Sign in to the gateway dashboard on this device.
          </p>
        </div>

        <Card className="p-5">
          <form onSubmit={submit} className="space-y-4">
            <Field label="Password" htmlFor="password">
              <PasswordField
                id="password"
                name="password"
                autoFocus
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            {error && <Alert>{error}</Alert>}
            <Button type="submit" loading={busy} className="w-full">
              Sign in
            </Button>
          </form>
          {defaultPassword && (
            <p className="mt-4 text-center text-xs text-text-muted">
              First run? Use the <code className="font-mono">INITIAL_PASSWORD</code> from your{" "}
              <code className="font-mono">.env</code> file.
            </p>
          )}
        </Card>

        <p className="mt-6 text-center text-xs text-text-faint">
          9deep-seek · self-hosted, single user, stays on your network.
        </p>
      </div>
    </div>
  );
}
