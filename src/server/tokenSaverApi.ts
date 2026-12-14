// Token saver switches (stored in the settings row).

import { Hono } from "hono";
import { db } from "./db";
import { getSettings, requireSession } from "./auth";

type Row = {
  rtk_enabled: number;
  caveman_enabled: number;
  ponytail_mode: string;
  custom_system_prompt: string | null;
  headroom_enabled: number;
  headroom_url: string | null;
  rea_allow_enabled: number;
};

function read(): Row {
  return getSettings() as unknown as Row;
}

function toItem(row: Row) {
  return {
    rtk: !!row.rtk_enabled,
    caveman: !!row.caveman_enabled,
    ponytail: row.ponytail_mode,
    customPrompt: row.custom_system_prompt ?? "",
    headroom: { enabled: !!row.headroom_enabled, url: row.headroom_url ?? "" },
    reaAllow: !!row.rea_allow_enabled,
  };
}

export const tokenSaverRoutes = new Hono();
tokenSaverRoutes.use("*", requireSession);

tokenSaverRoutes.get("/", (c) => c.json(toItem(read())));

tokenSaverRoutes.patch("/", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  if (typeof body.rtk === "boolean") {
    db.run("UPDATE settings SET rtk_enabled = ? WHERE id = 1", [body.rtk ? 1 : 0]);
  }
  if (typeof body.caveman === "boolean") {
    db.run("UPDATE settings SET caveman_enabled = ? WHERE id = 1", [body.caveman ? 1 : 0]);
  }
  if (typeof body.ponytail === "string" && ["off", "lite", "full", "ultra"].includes(body.ponytail)) {
    db.run("UPDATE settings SET ponytail_mode = ? WHERE id = 1", [body.ponytail]);
  }
  if (typeof body.customPrompt === "string") {
    db.run("UPDATE settings SET custom_system_prompt = ? WHERE id = 1", [body.customPrompt.slice(0, 4000) || null]);
  }
  if (typeof body.reaAllow === "boolean") {
    db.run("UPDATE settings SET rea_allow_enabled = ? WHERE id = 1", [body.reaAllow ? 1 : 0]);
  }
  if (body.headroom && typeof body.headroom === "object") {
    const headroom = body.headroom as { enabled?: unknown; url?: unknown };
    if (typeof headroom.enabled === "boolean") {
      db.run("UPDATE settings SET headroom_enabled = ? WHERE id = 1", [headroom.enabled ? 1 : 0]);
    }
    if (typeof headroom.url === "string") {
      db.run("UPDATE settings SET headroom_url = ? WHERE id = 1", [headroom.url.trim().slice(0, 400) || null]);
    }
  }
  db.run("UPDATE settings SET updated_at = ? WHERE id = 1", [Date.now()]);
  return c.json(toItem(read()));
});
