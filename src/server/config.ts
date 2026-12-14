import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

export const PORT = Number(process.env.PORT || 20128);
export const HOST = process.env.HOST || "127.0.0.1";
export const TAILSCALE_URL = (process.env.TAILSCALE_URL || "").trim().replace(/\/+$/, "");
export const DATA_DIR = resolve(process.env.DATA_DIR || "./data");

export const DEV_JWT_SECRET = "dev-insecure-jwt-secret-change-me";
export const DEV_INITIAL_PASSWORD = "123456";
export const ALLOW_INSECURE_DEFAULTS = process.env.ALLOW_INSECURE_DEFAULTS === "1";

export const JWT_SECRET = process.env.JWT_SECRET || DEV_JWT_SECRET;
export const APP_SECRET = process.env.APP_SECRET || JWT_SECRET;
export const INITIAL_PASSWORD = process.env.INITIAL_PASSWORD || DEV_INITIAL_PASSWORD;
export const COOKIE_SECURE = process.env.AUTH_COOKIE_SECURE === "true";

mkdirSync(DATA_DIR, { recursive: true });

// A known signing key lets anyone mint a valid session cookie, so the built-in
// dev default must never reach a running server.
if (JWT_SECRET === DEV_JWT_SECRET && !ALLOW_INSECURE_DEFAULTS) {
  console.error(
    "[9deep-seek] refusing to start: JWT_SECRET is the built-in dev default. " +
      "Set JWT_SECRET in .env, or ALLOW_INSECURE_DEFAULTS=1 for throwaway local runs."
  );
  process.exit(1);
}
