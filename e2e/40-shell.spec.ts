import { test, expect } from "@playwright/test";
import { watchPage } from "./helpers";

const ROUTES: [string, string][] = [
  ["Endpoint", "/dashboard/endpoint"],
  ["Providers", "/dashboard/providers"],
  ["Combos", "/dashboard/combos"],
  ["Chat", "/dashboard/chat"],
  ["Usage", "/dashboard/usage"],
  ["Quota", "/dashboard/quota"],
  ["Token Saver", "/dashboard/token-saver"],
  ["CLI Tools", "/dashboard/cli-tools"],
  ["Settings", "/dashboard/settings"],
];

test.describe("dashboard shell", () => {
  test("nav reaches every page with a level-1 heading", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/endpoint");
    for (const [label, path] of ROUTES) {
      await page
        .getByRole("navigation")
        .getByRole("link", { name: label, exact: true })
        .click();
      await expect(page.getByRole("heading", { level: 1, name: label })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(path.replace(/\//g, "\\/") + "$"));
    }
    await w.expectClean();
  });

  test("theme cycles and persists across reloads", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/endpoint");
    const html = page.locator("html");
    const button = page.getByRole("button", { name: /^Theme: / });
    const mode = async () =>
      ((await button.getAttribute("aria-label")) ?? "").replace("Theme: ", "");

    const before = await mode();
    await button.click();
    const after = await mode();
    expect(after).not.toBe(before);

    if (after === "system") expect(await html.getAttribute("data-theme")).toBeNull();
    else await expect(html).toHaveAttribute("data-theme", after);

    await page.reload();
    expect(await mode()).toBe(after);
    if (after === "system") expect(await html.getAttribute("data-theme")).toBeNull();
    else await expect(html).toHaveAttribute("data-theme", after);

    await w.expectClean();
  });

  test("sign out returns to the login page", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/endpoint");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await w.expectClean();
  });

  test.describe("mobile 390px", () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test("drawer opens, navigates and closes", async ({ page }) => {
      const w = watchPage(page);
      await page.goto("/dashboard/endpoint");
      await page.getByRole("button", { name: "Open menu", exact: true }).click();
      await expect(page.getByRole("button", { name: "Close menu", exact: true })).toBeVisible();
      await page
        .getByRole("navigation")
        .getByRole("link", { name: "Providers", exact: true })
        .click();
      await expect(page.getByRole("heading", { level: 1, name: "Providers" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Close menu", exact: true })).toHaveCount(0);
      await w.expectClean();
    });
  });
});
