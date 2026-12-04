import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

export const PORT = Number(process.env.PORT || 20128);
export const HOST = process.env.HOST || "127.0.0.1";
export const TAILSCALE_URL = (process.env.TAILSCALE_URL || "").trim().replace(/\/+$/, "");
export const DATA_DIR = resolve(process.env.DATA_DIR || "./data");
export const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-jwt-secret-change-me";
export const APP_SECRET = process.env.APP_SECRET || JWT_SECRET;
export const INITIAL_PASSWORD = process.env.INITIAL_PASSWORD || "123456";
export const COOKIE_SECURE = process.env.AUTH_COOKIE_SECURE === "true";

mkdirSync(DATA_DIR, { recursive: true });

if (JWT_SECRET.startsWith("dev-insecure")) {
  console.warn("[9r-lite] JWT_SECRET is the built-in dev default; set a real one in .env");
}
