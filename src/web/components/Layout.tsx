import React, { useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  BarChart3,
  Gauge,
  Layers,
  MessageSquare,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Server,
  Settings,
  Sun,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import { api } from "../lib/api";
import { useTheme } from "../lib/theme";
import { VERSION } from "../../version";
import { FOCUS, IconButton, StatusBadge, cx } from "./ui";

const NAV = [
  { to: "/dashboard/endpoint", label: "Endpoint", icon: Gauge },
  { to: "/dashboard/providers", label: "Providers", icon: Server },
  { to: "/dashboard/combos", label: "Combos", icon: Layers },
  { to: "/dashboard/chat", label: "Chat", icon: MessageSquare },
  { to: "/dashboard/usage", label: "Usage", icon: BarChart3 },
  { to: "/dashboard/quota", label: "Quota", icon: Activity },
  { to: "/dashboard/token-saver", label: "Token Saver", icon: Zap },
  { to: "/dashboard/cli-tools", label: "CLI Tools", icon: Terminal },
  { to: "/dashboard/settings", label: "Settings", icon: Settings },
];

const TITLES: Record<string, string> = {
  endpoint: "Endpoint",
  providers: "Providers",
  combos: "Combos",
  chat: "Chat",
  usage: "Usage",
  quota: "Quota",
  "token-saver": "Token Saver",
  "cli-tools": "CLI Tools",
  settings: "Settings",
};

function Brand() {
  return (
    <div className="flex items-center gap-3 px-2 py-1">
      <span className="grid size-9 place-items-center rounded-lg bg-accent text-md font-bold text-on-accent">
        9d
      </span>
      <div>
        <p className="text-sm font-semibold leading-tight text-text">9deep-seek</p>
        <p className="text-xs text-text-muted">v{VERSION} · local</p>
      </div>
    </div>
  );
}

function Nav({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav className="mt-4 flex-1 space-y-0.5">
      <p className="px-3 pb-2 pt-1 text-xs font-semibold uppercase tracking-wide text-text-faint">
        Control
      </p>
      {NAV.map(({ to, label, icon: Icon }) => (
        <NavLink
          key={to}
          to={to}
          onClick={onNavigate}
          className={({ isActive }) =>
            cx(
              "flex h-9 items-center gap-2.5 rounded-md px-3 text-sm font-medium transition-colors duration-100 ease-product",
              FOCUS,
              isActive
                ? "bg-accent-soft font-semibold text-accent"
                : "text-text-muted hover:bg-surface-2 hover:text-text"
            )
          }
        >
          <Icon className="size-4" />
          {label}
        </NavLink>
      ))}
    </nav>
  );
}

export default function Layout({ onLoggedOut }: { onLoggedOut: () => void }) {
  const [drawer, setDrawer] = useState(false);
  const { mode, setMode, resolved } = useTheme();
  const location = useLocation();
  const navigate = useNavigate();

  const parts = location.pathname.split("/").filter(Boolean);
  const last = parts.pop() || "endpoint";
  const parent = parts.pop() || "";
  const title = TITLES[last] || TITLES[parent] || "Endpoint";

  const cycleTheme = () => setMode(mode === "light" ? "dark" : mode === "dark" ? "system" : "light");
  const ThemeIcon = resolved === "dark" ? Moon : mode === "system" ? Monitor : Sun;

  const logout = async () => {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } finally {
      navigate("/login");
      onLoggedOut();
    }
  };

  const sidebarInner = (
    <>
      <div className="px-1">
        <Brand />
      </div>
      <Nav onNavigate={() => setDrawer(false)} />
      <div className="mt-4 rounded-lg border border-border bg-surface-2 p-3">
        <div className="flex items-center justify-between">
          <p className="text-xs font-semibold text-text">Local mode</p>
          <StatusBadge tone="success">On</StatusBadge>
        </div>
        <p className="mt-1 text-xs text-text-muted">Data stays in your data folder.</p>
      </div>
    </>
  );

  return (
    <div className="min-h-screen bg-bg text-text">
      {/* desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[288px] flex-col border-r border-border bg-surface p-4 lg:flex">
        {sidebarInner}
      </aside>

      {/* mobile drawer */}
      {drawer && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div
            className="absolute inset-0 bg-overlay/40"
            onClick={() => setDrawer(false)}
            aria-hidden="true"
          />
          <div className="absolute inset-y-0 left-0 flex w-72 flex-col border-r border-border bg-surface p-4 shadow-modal">
            <div className="mb-2 flex justify-end">
              <IconButton label="Close menu" size="sm" onClick={() => setDrawer(false)}>
                <X className="size-4" />
              </IconButton>
            </div>
            {sidebarInner}
          </div>
        </div>
      )}

      <div className="lg:pl-[288px]">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between gap-3 border-b border-border bg-bg/90 px-4 backdrop-blur lg:px-8">
          <div className="flex items-center gap-2">
            <IconButton
              label="Open menu"
              className="lg:hidden"
              onClick={() => setDrawer(true)}
            >
              <Menu className="size-5" />
            </IconButton>
            <p className="text-sm text-text-muted">
              9deep-seek <span className="mx-1 text-text-faint">/</span>
              <span className="font-semibold text-text">{title}</span>
            </p>
          </div>
          <div className="flex items-center gap-1">
            <IconButton label={`Theme: ${mode}`} onClick={cycleTheme}>
              <ThemeIcon className="size-5" />
            </IconButton>
            <IconButton label="Sign out" onClick={logout}>
              <LogOut className="size-5" />
            </IconButton>
          </div>
        </header>

        <main className="mx-auto max-w-[1280px] px-4 py-6 lg:px-8 lg:py-8">
          {/* Keyed so the fade replays on navigation without remounting stateful pages mid-visit. */}
          <div key={location.pathname} className="motion-page">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
