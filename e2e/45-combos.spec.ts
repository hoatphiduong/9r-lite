import { test, expect } from "@playwright/test";
import { MOCK_BASE, TEST_KEY, watchPage } from "./helpers";

const MOCK_ORIGIN = new URL(MOCK_BASE).origin;

test.describe("S06 combo model picker", () => {
  test("offers only models from connections that passed a test", async ({ page }) => {
    const w = watchPage(page);

    // An untested connection must not contribute models to the picker.
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: "Add connection", exact: true }).first().click();
    const add = page.getByRole("dialog", { name: "Add OpenAI-compatible connection" });
    await add.getByLabel("Name", { exact: true }).fill("Picker mock");
    await add.getByLabel("Base URL", { exact: true }).fill(MOCK_BASE);
    await add.getByLabel("Prefix", { exact: true }).fill("ui");
    await add.getByLabel("API keys", { exact: true }).fill(TEST_KEY);
    await add.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(add).toBeHidden();

    await page.getByRole("button", { name: "Add connection", exact: true }).first().click();
    const secondAdd = page.getByRole("dialog", { name: "Add OpenAI-compatible connection" });
    await secondAdd.getByLabel("Name", { exact: true }).fill("Picker mock duplicate");
    await secondAdd.getByLabel("Base URL", { exact: true }).fill(MOCK_BASE);
    await secondAdd.getByLabel("Prefix", { exact: true }).fill("ui");
    await secondAdd.getByLabel("API keys", { exact: true }).fill(TEST_KEY);
    await secondAdd.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(secondAdd).toBeHidden();

    await page.goto("/dashboard/combos");
    await page.getByRole("button", { name: "New combo", exact: true }).first().click();
    const form = page.getByRole("dialog", { name: "New combo" });
    await form.getByRole("button", { name: "Browse tested models" }).click();
    const picker = page.getByRole("dialog", { name: "Tested models" });
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("button", { name: "ui/mock-1", exact: true })).toHaveCount(0);
    await picker.getByRole("button", { name: "Done", exact: true }).click();
    await form.getByRole("button", { name: "Cancel", exact: true }).click();

    // Testing the connection vouches for its live model list.
    await page.goto("/dashboard/providers");
    await page.locator('section[aria-label="Picker mock connections"]').getByRole("button", { name: "Picker mock 1", exact: true }).click();
    await page.locator('section[aria-label="Picker mock duplicate connections"]').getByRole("button", { name: "Picker mock duplicate 1", exact: true }).click();
    const row = page.locator("li", { has: page.getByText("Picker mock", { exact: true }) });
    await row.getByRole("button", { name: "Test", exact: true }).click();
    await expect(row.getByText("Connected", { exact: true })).toBeVisible();
    const duplicateRow = page.locator("li", { has: page.getByText("Picker mock duplicate", { exact: true }) });
    await duplicateRow.getByRole("button", { name: "Test", exact: true }).click();
    await expect(duplicateRow.getByText("Connected", { exact: true })).toBeVisible();

    await page.goto("/dashboard/combos");
    await page.getByRole("button", { name: "New combo", exact: true }).first().click();
    await form.getByLabel("Name", { exact: true }).fill("picker-combo");
    await form.getByRole("button", { name: "Browse tested models" }).click();
    await expect(picker.getByRole("heading", { name: "Picker mock", exact: true })).toHaveCount(1);
    await expect(picker.getByRole("heading", { name: "Picker mock duplicate", exact: true })).toHaveCount(1);
    const mockOne = picker.getByRole("button", { name: "ui/mock-1", exact: true });
    await expect(mockOne).toHaveCount(2);
    await expect(mockOne.nth(0)).toHaveAttribute("aria-pressed", "false");
    await mockOne.nth(1).click();
    await expect(mockOne.nth(1)).toHaveAttribute("aria-pressed", "true");
    await picker.getByRole("button", { name: "ui/mock-claude", exact: true }).first().click();
    await picker.getByRole("button", { name: "Done", exact: true }).click();

    await expect(form.getByLabel("Models", { exact: true })).toHaveValue(
      /ui\/mock-1\nui\/mock-claude/
    );
    await expect(form.getByLabel("Models", { exact: true })).not.toHaveValue(/connection:/);
    await form.getByRole("button", { name: "Create combo", exact: true }).click();
    const comboRow = page.getByRole("listitem").filter({ hasText: "picker-combo" });
    await expect(comboRow.getByText("picker-combo", { exact: true })).toBeVisible();

    let comboList = await page.request.get("/api/combos");
    let saved = ((await comboList.json()).items ?? []).find((item: any) => item.name === "picker-combo");
    const connections = await page.request.get("/api/connections");
    const connectionItems = (await connections.json()).items ?? [];
    const chosenConnection = connectionItems.find((item: any) => item.name === "Picker mock duplicate");
    const firstConnection = connectionItems.find((item: any) => item.name === "Picker mock");
    expect(saved.models).toEqual(["ui/mock-1", "ui/mock-claude"]);
    expect(saved.modelConnections).toEqual([chosenConnection.id, firstConnection.id]);

    await comboRow.getByRole("button", { name: "Edit picker-combo", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Edit “picker-combo”" });
    await edit.getByRole("button", { name: "Browse tested models" }).click();
    const editPicker = page.getByRole("dialog", { name: "Tested models" });
    await expect(editPicker.getByRole("button", { name: "ui/mock-1", exact: true }).nth(1)).toHaveAttribute("aria-pressed", "true");
    await expect(editPicker.getByRole("button", { name: "ui/mock-claude", exact: true }).first()).toHaveAttribute("aria-pressed", "true");
    await editPicker.getByRole("button", { name: "Done", exact: true }).click();
    await edit.getByRole("button", { name: "Save combo", exact: true }).click();
    comboList = await page.request.get("/api/combos");
    saved = ((await comboList.json()).items ?? []).find((item: any) => item.name === "picker-combo");
    expect(saved.modelConnections).toEqual([chosenConnection.id, firstConnection.id]);

    // Preview renders the stored order without contacting the upstream.
    const statsBefore = await (await page.request.get(`${MOCK_ORIGIN}/__stats`)).json();
    await comboRow.getByRole("button", { name: "Preview route for picker-combo", exact: true }).click();
    const preview = page.getByRole("list", { name: "Route preview for picker-combo" });
    await expect(preview).toBeVisible();
    const previewItems = preview.getByRole("listitem");
    await expect(previewItems).toHaveCount(2);
    await expect(previewItems.nth(0)).toContainText("openai-compatible/mock-1");
    await expect(previewItems.nth(0)).toContainText("Picker mock duplicate");
    await expect(previewItems.nth(0)).toContainText("pinned");
    await expect(previewItems.nth(1)).toContainText("openai-compatible/mock-claude");
    await expect(previewItems.nth(1)).toContainText("Picker mock");
    const statsAfter = await (await page.request.get(`${MOCK_ORIGIN}/__stats`)).json();
    expect(statsAfter.chatRequests).toBe(statsBefore.chatRequests);

    await page.getByRole("button", { name: "New combo", exact: true }).first().click();
    const smartForm = page.getByRole("dialog", { name: "New combo" });
    await smartForm.getByLabel("Strategy", { exact: true }).selectOption("smart");
    await expect(smartForm.getByLabel("Strategy", { exact: true })).toHaveValue("smart");
    await smartForm.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("button", { name: "auto/coding", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "auto/cheap", exact: true })).toBeVisible();

    await w.expectClean();

    for (const combo of ((await comboList.json()).items ?? []) as { id: string; name: string }[]) {
      if (combo.name === "picker-combo") await page.request.delete(`/api/combos/${combo.id}`);
    }
    const connList = await page.request.get("/api/connections");
    for (const conn of ((await connList.json()).items ?? []) as { id: string; name: string | null }[]) {
      if (conn.name === "Picker mock" || conn.name === "Picker mock duplicate") {
        await page.request.delete(`/api/connections/${conn.id}`);
      }
    }
  });

  test("folds multi-key connections into one endpoint group", async ({ page }) => {
    const w = watchPage(page);
    const stamp = Date.now();
    const name = `Fold picker ${stamp}`;
    // The auto-suffix names a multi-key add produces ("name #1..#n").
    const created: { id: string; name: string }[] = [];
    for (const suffix of ["#1", "#2"]) {
      const res = await page.request.post("/api/connections", {
        data: { name: `${name} ${suffix}`, baseUrl: MOCK_BASE, prefix: "ui", apiKey: TEST_KEY },
      });
      expect(res.status()).toBe(201);
      created.push((await res.json()).item);
    }
    try {
      for (const conn of created) {
        const probe = await page.request.post(`/api/connections/${conn.id}/test`);
        expect(probe.status()).toBe(200);
      }
      await page.goto("/dashboard/combos");
      await page.getByRole("button", { name: "New combo", exact: true }).first().click();
      const form = page.getByRole("dialog", { name: "New combo" });
      await form.getByRole("button", { name: "Browse tested models" }).click();
      const picker = page.getByRole("dialog", { name: "Tested models" });
      // Both keys share the endpoint, so their models fold into one group.
      await expect(picker.getByRole("heading", { name, exact: true })).toHaveCount(1);
      const section = picker.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });
      const mockOne = section.getByRole("button", { name: "ui/mock-1", exact: true });
      await expect(mockOne).toHaveCount(1);
      await mockOne.click();
      await expect(mockOne).toHaveAttribute("aria-pressed", "true");
      await picker.getByRole("button", { name: "Done", exact: true }).click();

      const comboName = `fold-picker-${stamp}`;
      await form.getByLabel("Name", { exact: true }).fill(comboName);
      await form.getByRole("button", { name: "Create combo", exact: true }).click();
      await expect(form).toBeHidden();

      const comboList = await page.request.get("/api/combos");
      const saved = ((await comboList.json()).items ?? []).find((item: { name: string }) => item.name === comboName);
      expect(saved.models).toEqual(["ui/mock-1"]);
      // Unpinned, so the combo pools every key of the endpoint.
      expect(saved.modelConnections).toEqual([null]);
      await page.request.delete(`/api/combos/${saved.id}`);
      await w.expectClean();
    } finally {
      for (const conn of created) await page.request.delete(`/api/connections/${conn.id}`);
    }
  });
});
