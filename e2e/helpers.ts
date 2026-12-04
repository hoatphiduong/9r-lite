import { expect, type Page } from "@playwright/test";

export const BASE_URL = "http://127.0.0.1:20242";
export const PASSWORD = "test-password-123";
export const TEST_KEY = "test-key";
export const MOCK_BASE = "http://127.0.0.1:20129/v1";

export function watchPage(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const serverErrors: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("response", (res) => {
    if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
  });

  return {
    async expectClean(opts: { allowConsole?: RegExp[]; allowServer?: RegExp[] } = {}) {
      const allow = opts.allowConsole ?? [];
      const allowServer = opts.allowServer ?? [];
      const unexpected = consoleErrors.filter((e) => !allow.some((re) => re.test(e)));
      const unexpectedServer = serverErrors.filter((e) => !allowServer.some((re) => re.test(e)));
      expect(pageErrors, "uncaught page errors").toEqual([]);
      expect(unexpected, `console errors:\n${unexpected.join("\n")}`).toEqual([]);
      expect(unexpectedServer, "5xx responses seen by the page").toEqual([]);
    },
  };
}

export async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Endpoint" })).toBeVisible();
}
