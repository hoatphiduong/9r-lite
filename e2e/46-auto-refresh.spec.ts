import { test, expect } from "@playwright/test";

const REFRESH_COMBO = "auto-refresh-e2e-check";

test("refreshes visible dashboard data and stops polling after navigation", async ({ page }) => {
  test.setTimeout(60_000);
  const comboReads: number[] = [];
  let comboId: string | undefined;
  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/combos") {
      comboReads.push(Date.now());
    }
  });

  try {
    await page.goto("/dashboard/combos");
    await expect(page.getByRole("heading", { level: 1, name: "Combos" })).toBeVisible();
    await expect.poll(() => comboReads.length).toBeGreaterThan(0);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const readsWhileHidden = comboReads.length;

    const response = await page.request.post("/api/combos", {
      data: { name: REFRESH_COMBO, kind: "chat", strategy: "fallback", models: ["openai/mock-1"] },
    });
    expect(response.status()).toBe(201);
    comboId = (await response.json()).item.id;

    await page.waitForTimeout(16_000);
    await expect(page.getByRole("listitem").filter({ hasText: REFRESH_COMBO })).toHaveCount(0);
    expect(comboReads).toHaveLength(readsWhileHidden);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(page.getByRole("listitem").filter({ hasText: REFRESH_COMBO })).toBeVisible();

    await page.goto("/dashboard/endpoint");
    const readsAfterUnmount = comboReads.length;
    await page.waitForTimeout(16_000);
    expect(comboReads).toHaveLength(readsAfterUnmount);
  } finally {
    if (comboId) await page.request.delete(`/api/combos/${comboId}`);
  }
});
