import { test, expect } from "@playwright/test";
import { MOCK_BASE, TEST_KEY, watchPage } from "./helpers";

test.describe("S10 quota page", () => {
  test("S10-H1 connections group by provider and auto refresh is on", async ({ page }) => {
    const w = watchPage(page);
    const name = `Quota page ${Date.now()}`;
    const res = await page.request.post("/api/connections", { data: { name, baseUrl: MOCK_BASE, prefix: "ui", apiKey: TEST_KEY } });
    const id = (await res.json()).item.id as string;

    await page.goto("/dashboard/quota");
    await expect(page.getByRole("heading", { level: 1, name: "Quota" })).toBeVisible();

    const group = page.getByRole("button", { name: /^OpenAI-compatible/ });
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);

    await group.click();
    await expect(group).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    await group.click();
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);

    const toggle = page.getByRole("switch", { name: "Auto refresh", exact: true });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");

    await page.request.delete(`/api/connections/${id}`);
    await page.reload();
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);
    await w.expectClean();
  });

  test("explains inference-key quota is unavailable while keeping gateway counters", async ({ page }) => {
    const w = watchPage(page);
    const name = `Free-Pi inference ${Date.now()}`;
    const res = await page.request.post("/api/connections", {
      data: { provider: "free-pi", name, apiKey: TEST_KEY },
    });
    expect(res.status()).toBe(201);
    const id = (await res.json()).item.id as string;
    try {
      await page.goto("/dashboard/quota");
      const group = page.getByRole("button", { name: /^Free-Pi/ });
      await group.click();
      const row = page.locator("tr", { has: page.getByText(name, { exact: true }) });
      await expect(row.getByText("Gateway counters only", { exact: true })).toBeVisible();
      await expect(row.getByText(/does not provide quota details for inference API keys/)).toBeVisible();
      await expect(row.getByRole("button", { name: `Refresh quota for ${name}` })).toBeDisabled();
    } finally {
      await page.request.delete(`/api/connections/${id}`);
    }
    await w.expectClean();
  });
});
