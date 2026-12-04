import { test, expect } from "@playwright/test";
import { PASSWORD, signIn, watchPage } from "./helpers";

test.use({ storageState: { cookies: [], origins: [] } });

test.describe("F09 login", () => {
  test("F09-H1 sign in lands on the endpoint page", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Endpoint" })).toBeVisible();
    await expect(page).toHaveURL(/\/dashboard\/endpoint$/);
    await w.expectClean();
  });

  test("F09-E1 session survives reloads and deep links", async ({ page }) => {
    const w = watchPage(page);
    await signIn(page);
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Endpoint" })).toBeVisible();
    await page.goto("/dashboard/usage");
    await expect(page.getByRole("heading", { level: 1, name: "Usage" })).toBeVisible();
    await w.expectClean();
  });

  test("F09-N1 wrong password shows an error and stays put", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/login");
    await page.getByLabel("Password", { exact: true }).fill("definitely-wrong");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Wrong password.");
    await expect(page).toHaveURL(/\/login$/);
    await w.expectClean({ allowConsole: [/status of 401/] });
  });

  test("F09-N2 empty password is blocked with a hint", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/login");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Enter your password.");
    await w.expectClean();
  });

  test("F09-E2 keyboard only: type the password and press Enter", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/login");
    await page.getByLabel("Password", { exact: true }).focus();
    await page.keyboard.type(PASSWORD);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Endpoint" })).toBeVisible();
    await w.expectClean();
  });

  test("F09-E3 sign out ends the session", async ({ page }) => {
    const w = watchPage(page);
    await signIn(page);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await page.goto("/dashboard/usage");
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await w.expectClean();
  });
});
