import { test, expect } from "@playwright/test";
import { watchPage } from "./helpers";

test.use({ storageState: { cookies: [], origins: [] } });

// Runs last: exhausts the login limiter, so no test may sign in after this.
test("F09-E4 six bad attempts hit the rate limiter", async ({ page }) => {
  const w = watchPage(page);
  await page.goto("/login");
  const password = page.getByLabel("Password", { exact: true });
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  for (let i = 0; i < 6; i++) {
    await password.fill(`nope-${i}`);
    await submit.click();
    await expect(page.getByRole("alert")).toBeVisible();
  }
  await expect(page.getByRole("alert")).toContainText("Too many attempts. Wait a minute.");
  await w.expectClean({ allowConsole: [/status of 401/, /status of 429/] });
});
