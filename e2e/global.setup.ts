import { test as setup, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { PASSWORD } from "./helpers";

setup("sign in once and save the session", async ({ request }) => {
  const res = await request.post("/api/auth/login", { data: { password: PASSWORD } });
  expect(res.status()).toBe(200);
  mkdirSync("e2e/.auth", { recursive: true });
  await request.storageState({ path: "e2e/.auth/state.json" });
});
