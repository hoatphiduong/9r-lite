import { test, expect } from "@playwright/test";
import { watchPage } from "./helpers";

type ConnItem = { id: string; provider: string; name: string | null };

test.describe("S05 CLI import and F11 provider quota", () => {
  test("S05-H3 import a Claude Code login and read provider quota", async ({ page }) => {
    const w = watchPage(page);
    try {
      // F11-E1: refreshing with nothing to sync says so instead of guessing.
      await page.goto("/dashboard/quota");
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(page.getByText("No provider usage APIs to read for these connections.")).toBeVisible();

      // F03-H1: the scan finds the local CLI login and imports it.
      await page.goto("/dashboard/providers");
      await page.getByRole("button", { name: "Import from CLI", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Import CLI logins" });
      await expect(dialog.getByText("Claude Code", { exact: true })).toBeVisible();
      await expect(dialog.getByText("OpenAI Codex CLI", { exact: true })).toBeVisible();
      await dialog.getByRole("button", { name: "Import Claude Code", exact: true }).click();
      await expect(dialog.getByText("Imported", { exact: true })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Import Claude Code", exact: true })).toHaveCount(0);

      // F03-E4: Escape closes the dialog.
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      // The imported login sits in its provider group, collapsed until opened.
      const claudeGroup = page.getByRole("button", { name: /^Claude Code/ });
      await expect(claudeGroup).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByText("Claude Code (imported)", { exact: true })).toHaveCount(0);
      await claudeGroup.click();
      await expect(page.getByText("Claude Code (imported)", { exact: true })).toBeVisible();

      // F11-H2: the provider's own usage windows land on the Quota page.
      await page.goto("/dashboard/quota");
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(page.getByText(/Quota synced: 1 ok/)).toBeVisible();
      await page.getByRole("button", { name: /^Claude Code/ }).click();
      await expect(page.getByRole("progressbar", { name: "Claude Code (imported) 5-hour used" })).toHaveAttribute(
        "aria-valuenow",
        "42"
      );
      await expect(page.getByRole("progressbar", { name: "Claude Code (imported) Weekly used" })).toHaveAttribute(
        "aria-valuenow",
        "12"
      );

      // F03-E2: deleting the connection makes the login importable again.
      const list = await page.request.get("/api/connections");
      const items = ((await list.json()) as { items: ConnItem[] }).items;
      for (const item of items) {
        if (item.name === "Claude Code (imported)") await page.request.delete(`/api/connections/${item.id}`);
      }
      await page.goto("/dashboard/providers");
      await page.getByRole("button", { name: "Import from CLI", exact: true }).click();
      const reopened = page.getByRole("dialog", { name: "Import CLI logins" });
      await expect(reopened.getByRole("button", { name: "Import Claude Code", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(reopened).toBeHidden();
    } finally {
      const list = await page.request.get("/api/connections");
      const items = ((await list.json()) as { items: ConnItem[] }).items;
      for (const item of items) {
        if (item.name === "Claude Code (imported)") await page.request.delete(`/api/connections/${item.id}`);
      }
    }
    await w.expectClean();
  });
});
