import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function scan(page: import("@playwright/test").Page, label: string) {
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const violations = results.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.map((n) => n.target.join(" ")),
  }));
  expect(violations, `${label} WCAG AA violations:\n${JSON.stringify(violations, null, 2)}`).toEqual([]);
}

test.describe("WCAG AA scan", () => {
  test("login", async ({ page }) => {
    await page.context().clearCookies();
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await scan(page, "S02 login");
  });

  test("endpoint", async ({ page }) => {
    await page.goto("/dashboard/endpoint");
    await expect(page.getByRole("heading", { level: 1, name: "Endpoint" })).toBeVisible();
    await scan(page, "S04 endpoint");
  });

  test("providers", async ({ page }) => {
    await page.goto("/dashboard/providers");
    await expect(page.getByRole("heading", { level: 1, name: "Providers" })).toBeVisible();
    await scan(page, "S05 providers");
  });

  test("providers import dialog", async ({ page }) => {
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: "Import from CLI", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Import CLI logins" });
    await expect(dialog.getByText("Claude Code", { exact: true })).toBeVisible();
    await scan(page, "S05 import dialog");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  const PAGES: [string, string, string][] = [
    ["Combos", "S06 combos", "/dashboard/combos"],
    ["Chat", "S07 chat", "/dashboard/chat"],
    ["Usage", "S09 usage", "/dashboard/usage"],
    ["Quota", "S10 quota", "/dashboard/quota"],
    ["Token Saver", "S11 token saver", "/dashboard/token-saver"],
    ["CLI Tools", "S12 cli tools", "/dashboard/cli-tools"],
    ["Settings", "S25 settings", "/dashboard/settings"],
  ];
  for (const [label, name, path] of PAGES) {
    test(name, async ({ page }) => {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1, name: label })).toBeVisible();
      await scan(page, name);
    });
  }

  test("oauth callback", async ({ page }) => {
    await page.goto("/callback?oauth=ok&provider=mock");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await scan(page, "S03 callback");
  });
});
