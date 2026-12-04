import { test, expect } from "@playwright/test";
import { MOCK_BASE, TEST_KEY, watchPage } from "./helpers";

test.describe("S07 chat playground", () => {
  test("chats with a tested model using the dashboard session", async ({ page }) => {
    const w = watchPage(page);
    const created = await page.request.post("/api/connections", {
      data: { name: `Chat mock ${Date.now()}`, baseUrl: MOCK_BASE, apiKey: TEST_KEY },
    });
    expect(created.status()).toBe(201);
    const conn = (await created.json()).item.id as string;
    try {
      const tested = await page.request.post(`/api/connections/${conn}/test`);
      expect(tested.status()).toBe(200);

      await page.goto("/dashboard/chat");
      await expect(page.getByRole("heading", { level: 1, name: "Chat" })).toBeVisible();
      await page.getByLabel("Model", { exact: true }).selectOption("openai-compatible/mock-1");
      await page.getByLabel("Message", { exact: true }).fill("ping");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByText(/pong/)).toBeVisible();
      await w.expectClean();
    } finally {
      await page.request.delete(`/api/connections/${conn}`);
    }
  });
});
