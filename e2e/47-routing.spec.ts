import { test, expect } from "@playwright/test";
import { watchPage } from "./helpers";

test.describe("S26 quota-headroom setting", () => {
  test("preferring quota headroom disables the key rotation controls", async ({ page }) => {
    const w = watchPage(page);
    const before = await (await page.request.get("/api/settings")).json();
    try {
      await page.request.patch("/api/settings", { data: { quotaHeadroom: false } });
      await page.goto("/dashboard/settings");
      await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();

      const headroom = page.getByRole("switch", { name: "Prefer quota headroom" });
      await expect(headroom).toHaveAttribute("aria-checked", "false");
      await headroom.click();
      await expect(headroom).toHaveAttribute("aria-checked", "true");
      await expect(page.getByRole("switch", { name: "Even key usage" })).toBeDisabled();
      await expect(page.getByLabel("Sticky limit", { exact: true })).toBeDisabled();

      const stored = await (await page.request.get("/api/settings")).json();
      expect(stored.quotaHeadroom).toBe(true);
      await w.expectClean();
    } finally {
      await page.request.patch("/api/settings", {
        data: {
          quotaHeadroom: before.quotaHeadroom,
          evenUsage: before.evenUsage,
          stickyLimit: before.stickyLimit,
        },
      });
    }
  });
});
