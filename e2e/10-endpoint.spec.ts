import { test, expect } from "@playwright/test";
import { BASE_URL, watchPage } from "./helpers";

test.describe("S04 endpoint and F07 keys", () => {
  test("S04-H1 default key is ready, base URL and require toggle", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/endpoint");
    await expect(page.getByRole("heading", { level: 1, name: "Endpoint" })).toBeVisible();
    await expect(page.getByText("Default key", { exact: true })).toBeVisible();
    await expect(page.getByText(/^sk-9r-[A-Za-z0-9]{20,}$/).first()).toBeVisible();
    await expect(page.getByText("ready to use", { exact: true })).toBeVisible();
    await expect(page.getByText("default", { exact: true })).toBeVisible();
    await expect(page.getByText(`${BASE_URL}/v1`, { exact: true })).toBeVisible();
    await expect(page.getByText("Tailscale base URL", { exact: true })).toBeVisible();
    await expect(
      page.getByText("https://test-device.example.ts.net/v1", { exact: true })
    ).toBeVisible();
    await expect(
      page.getByRole("switch", { name: "Require API key", exact: true })
    ).toHaveAttribute("aria-checked", "true");
    await w.expectClean();
  });

  test("F07-H1 create a key, see it once, then masked", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/endpoint");
    await page.getByRole("button", { name: "Create key", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "New API key" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Name", { exact: true }).fill("laptop CLI");
    await dialog.getByRole("button", { name: "Create key", exact: true }).click();

    const created = page.getByRole("dialog", { name: "Key created" });
    await expect(created).toBeVisible();
    const shown = (await created.locator("code").textContent()) ?? "";
    expect(shown).toMatch(/^sk-9r-[A-Za-z0-9]{20,}$/);
    await created.getByRole("button", { name: "Done", exact: true }).click();

    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText("laptop CLI", { exact: true })).toBeVisible();
    const laptopRow = page.getByRole("listitem").filter({ hasText: "laptop CLI" });
    await expect(laptopRow.getByText(/sk-9r-•{24}/)).toBeVisible();
    await expect(page.getByText(shown, { exact: true })).toHaveCount(0);
    await w.expectClean();
  });

  test("F07-E1 disabling a key persists across reloads", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/endpoint");
    const toggle = page.getByRole("switch", { name: "Enable laptop CLI", exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await page.reload();
    await expect(
      page.getByRole("switch", { name: "Enable laptop CLI", exact: true })
    ).toHaveAttribute("aria-checked", "false");
    await expect(page.getByText("Revoked", { exact: true })).toBeVisible();
    await w.expectClean();
  });

  test("F07-H2 copy multiple selected keys to the clipboard", async ({ page, context }) => {
    const w = watchPage(page);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
    const created: { id: string; key: string }[] = [];
    try {
      for (const name of ["clip one", "clip two"]) {
        const res = await page.request.post("/api/keys", { data: { name } });
        const body = await res.json();
        created.push({ id: body.item.id, key: body.key });
      }
      await page.goto("/dashboard/endpoint");
      await page.getByRole("checkbox", { name: "Select clip one", exact: true }).check();
      await page.getByRole("checkbox", { name: "Select clip two", exact: true }).check();
      await page.getByRole("button", { name: "Copy selected (2)", exact: true }).click();
      await expect(page.getByText("Copied 2 keys.", { exact: true })).toBeVisible();
      const clip = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
      expect(clip.split("\n").sort()).toEqual(created.map((c) => c.key).sort());
      for (const c of created) await expect(page.getByText(c.key, { exact: true })).toHaveCount(0);
    } finally {
      for (const c of created) await page.request.delete(`/api/keys/${c.id}`);
    }
    await w.expectClean();
  });

  test("F07-N1 revoking a key removes it from the list", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/endpoint");
    await page.getByRole("button", { name: "Revoke laptop CLI", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: /^Revoke .*laptop CLI/ });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Revoke key", exact: true }).click();
    await expect(page.getByText("laptop CLI", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Default key", { exact: true })).toBeVisible();
    await w.expectClean();
  });

  test("F07-E2 long names and emoji render without breaking the row", async ({ page }) => {
    const w = watchPage(page);
    const longName = "🚀 café-résumé " + "x".repeat(45);
    await page.goto("/dashboard/endpoint");
    await page.getByRole("button", { name: "Create key", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "New API key" });
    await dialog.getByLabel("Name", { exact: true }).fill(longName);
    await dialog.getByRole("button", { name: "Create key", exact: true }).click();
    await page.getByRole("dialog", { name: "Key created" }).getByRole("button", { name: "Done", exact: true }).click();
    await expect(page.getByText(longName, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: `Revoke ${longName}`, exact: true }).click();
    await page
      .getByRole("dialog", { name: /^Revoke / })
      .getByRole("button", { name: "Revoke key", exact: true })
      .click();
    await expect(page.getByText(longName, { exact: true })).toHaveCount(0);
    await w.expectClean();
  });

  test("S04-E1 require-API-key toggle round-trips and persists", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/endpoint");
    const req = page.getByRole("switch", { name: "Require API key", exact: true });
    await req.click();
    await expect(req).toHaveAttribute("aria-checked", "false");
    await expect(page.getByText("The gateway is open on this network.")).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("switch", { name: "Require API key", exact: true })
    ).toHaveAttribute("aria-checked", "false");
    await page.getByRole("switch", { name: "Require API key", exact: true }).click();
    await page.reload();
    await expect(
      page.getByRole("switch", { name: "Require API key", exact: true })
    ).toHaveAttribute("aria-checked", "true");
    await w.expectClean();
  });
});
