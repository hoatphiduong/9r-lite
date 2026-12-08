import { test, expect, type APIRequestContext } from "@playwright/test";
import { MOCK_BASE, TEST_KEY, watchPage } from "./helpers";

const CHAT_BODY = { model: "ui/mock-1", messages: [{ role: "user", content: "ping" }] };

async function cleanup(request: APIRequestContext, ids: { conn: string; key: string }) {
  await request.delete(`/api/keys/${ids.key}`);
  await request.delete(`/api/connections/${ids.conn}`);
}


test.describe("S09 usage", () => {
  test("shows usage summary and breakdowns", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/usage");
    await expect(page.getByRole("heading", { level: 1, name: "Usage" })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Range" })).toBeVisible();
    for (const label of ["Requests", "Input tokens", "Output tokens", "Estimated cost"]) {
      await expect(page.locator("p", { hasText: new RegExp(`^${label}$`) })).toBeVisible();
    }
    await expect(page.getByRole("heading", { name: "By provider" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Top models" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Recent requests" })).toBeVisible();
    await w.expectClean();
  });

  test("changes the usage summary range", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/usage");
    const summary = page.waitForResponse((res) => res.url().includes("/api/usage/summary?range=7d"));
    await page.getByRole("tab", { name: "7 days" }).click();
    await summary;
    await expect(page.getByRole("tab", { name: "7 days" })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("p", { hasText: /^Estimated cost$/ })).toBeVisible();
    await w.expectClean();
  });

  test("shows input, output, and cached tokens for recent requests", async ({ page, request }) => {
    const w = watchPage(page);
    const connectionRes = await request.post("/api/connections", {
      data: { name: `Usage cache ${Date.now()}`, baseUrl: MOCK_BASE, prefix: "ui", apiKey: TEST_KEY },
    });
    expect(connectionRes.status()).toBe(201);
    const connectionId = (await connectionRes.json()).item.id as string;
    const keyRes = await request.post("/api/keys", { data: { name: `Usage cache ${Date.now()}` } });
    expect(keyRes.status()).toBe(201);
    const keyBody = await keyRes.json();
    const keyId = keyBody.item.id as string;

    try {
      const completion = await request.post("/v1/chat/completions", {
        headers: { authorization: `Bearer ${keyBody.key}`, "content-type": "application/json" },
        data: CHAT_BODY,
      });
      expect(completion.status()).toBe(200);

      await page.goto("/dashboard/usage");
      const recentRow = page.locator("li").filter({ hasText: "/v1/chat/completions" }).first();
      await expect(recentRow).toContainText("7 in · 2 out · 3 cache");
      await w.expectClean();
    } finally {
      await cleanup(request, { conn: connectionId, key: keyId });
    }
  });
});
