import { Hono } from "hono";
import type { Context, Next } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { SignJWT, jwtVerify } from "jose";
import { db } from "./db";
import { COOKIE_SECURE, INITIAL_PASSWORD, JWT_SECRET } from "./config";

export type SettingsRow = {
  id: number;
  require_login: number;
  password_hash: string | null;
  locale: string;
  theme: string;
};

export function getSettings(): SettingsRow {
  return db.query("SELECT * FROM settings WHERE id = 1").get() as SettingsRow;
}

const COOKIE = "9r_session";
const secret = new TextEncoder().encode(JWT_SECRET);

async function issueSession(): Promise<string> {
  return new SignJWT({ sub: "owner" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(secret);
}

export async function isAuthenticated(c: Context): Promise<boolean> {
  const token = getCookie(c, COOKIE);
  if (!token) return false;
  try {
    await jwtVerify(token, secret);
    return true;
  } catch {
    return false;
  }
}

export async function requireSession(c: Context, next: Next) {
  if (!getSettings().require_login) return next();
  if (!(await isAuthenticated(c))) return c.json({ error: "unauthorized" }, 401);
  await next();
}

const attempts = new Map<string, number[]>();
const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;

function rateLimited(bucket: string): boolean {
  const now = Date.now();
  const list = (attempts.get(bucket) || []).filter((t) => now - t < WINDOW_MS);
  attempts.set(bucket, list);
  return list.length >= MAX_ATTEMPTS;
}

function noteAttempt(bucket: string) {
  const list = attempts.get(bucket) || [];
  list.push(Date.now());
  attempts.set(bucket, list);
}

export const authRoutes = new Hono();

authRoutes.post("/login", async (c) => {
  const bucket = "owner";
  if (rateLimited(bucket)) {
    return c.json({ error: "rate_limited", message: "Too many attempts. Wait a minute." }, 429);
  }
  let body: { password?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  const password = typeof body.password === "string" ? body.password : "";
  if (!password) return c.json({ error: "password_required" }, 400);

  const settings = getSettings();
  let ok = false;
  if (settings.password_hash) {
    try {
      ok = await Bun.password.verify(password, settings.password_hash);
    } catch {
      ok = false;
    }
  } else {
    ok = password === INITIAL_PASSWORD;
    if (ok) {
      const hash = await Bun.password.hash(password);
      db.run("UPDATE settings SET password_hash = ?, updated_at = ? WHERE id = 1", [hash, Date.now()]);
    }
  }

  if (!ok) {
    noteAttempt(bucket);
    return c.json({ error: "wrong_password", message: "Wrong password." }, 401);
  }

  attempts.delete(bucket);
  setCookie(c, COOKIE, await issueSession(), {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: COOKIE_SECURE,
    maxAge: 60 * 60 * 24 * 7,
  });
  return c.json({ ok: true });
});

authRoutes.post("/logout", (c) => {
  deleteCookie(c, COOKIE, { path: "/" });
  return c.json({ ok: true });
});

authRoutes.get("/status", async (c) => {
  const settings = getSettings();
  const requireLogin = !!settings.require_login;
  const authenticated = requireLogin ? await isAuthenticated(c) : true;
  return c.json({
    requireLogin,
    authenticated,
    defaultPassword: !settings.password_hash,
  });
});
