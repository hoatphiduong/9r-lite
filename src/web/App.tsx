import React, { useCallback, useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { api, AuthStatus } from "./lib/api";
import { ThemeProvider } from "./lib/theme";
import { Alert, Button, ToastProvider } from "./components/ui";
import Layout from "./components/Layout";
import Login from "./pages/Login";
import Endpoint from "./pages/Endpoint";
import Providers from "./pages/Providers";
import Combos from "./pages/Combos";
import Chat from "./pages/Chat";
import Usage from "./pages/Usage";
import Quota from "./pages/Quota";
import TokenSaver from "./pages/TokenSaver";
import CliTools from "./pages/CliTools";
import Settings from "./pages/Settings";
import Callback from "./pages/Callback";

function Dashboard() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setStatus(await api<AuthStatus>("/api/auth/status"));
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onUnauthorized = () =>
      setStatus((s) => (s ? { ...s, authenticated: false } : s));
    window.addEventListener("9r-unauthorized", onUnauthorized);
    return () => window.removeEventListener("9r-unauthorized", onUnauthorized);
  }, []);

  if (!status) {
    return (
      <div className="grid min-h-screen place-items-center bg-bg px-4 text-text">
        {failed ? (
          <div className="w-full max-w-sm space-y-3">
            <Alert>Could not reach the gateway. Is the server running?</Alert>
            <Button className="w-full" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-3 text-sm text-text-muted">
            <span
              aria-hidden="true"
              className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent"
            />
            Starting dashboard…
          </div>
        )}
      </div>
    );
  }

  const authed = status.authenticated;

  return (
    <Routes>
      <Route path="/callback" element={<Callback />} />
      <Route
        path="/login"
        element={
          authed ? (
            <Navigate to="/dashboard/endpoint" replace />
          ) : (
            <Login
              defaultPassword={status.defaultPassword}
              onSuccess={() => setStatus({ ...status, authenticated: true, defaultPassword: false })}
            />
          )
        }
      />
      {authed ? (
        <Route
          element={
            <Layout
              onLoggedOut={() =>
                setStatus((s) => (s ? { ...s, authenticated: false } : s))
              }
            />
          }
        >
          <Route path="/dashboard" element={<Navigate to="/dashboard/endpoint" replace />} />
          <Route path="/dashboard/endpoint" element={<Endpoint />} />
          <Route path="/dashboard/providers" element={<Providers />} />
          <Route path="/dashboard/combos" element={<Combos />} />
          <Route path="/dashboard/chat" element={<Chat />} />
          <Route path="/dashboard/usage" element={<Usage />} />
          <Route path="/dashboard/quota" element={<Quota />} />
          <Route path="/dashboard/token-saver" element={<TokenSaver />} />
          <Route path="/dashboard/cli-tools" element={<CliTools />} />
          <Route path="/dashboard/cli-tools/:id" element={<CliTools />} />
          <Route path="/dashboard/settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/dashboard/endpoint" replace />} />
        </Route>
      ) : (
        <Route path="*" element={<Navigate to="/login" replace />} />
      )}
    </Routes>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <BrowserRouter>
          <Dashboard />
        </BrowserRouter>
      </ToastProvider>
    </ThemeProvider>
  );
}
