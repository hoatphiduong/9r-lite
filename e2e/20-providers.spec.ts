import { test, expect } from "@playwright/test";
import { BASE_URL, MOCK_BASE, TEST_KEY, watchPage } from "./helpers";

test.describe("S05 providers and F06 add connection", () => {
  test("S05-H1 empty state", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    await expect(page.getByRole("heading", { level: 1, name: "Providers" })).toBeVisible();
    await expect(page.getByText("No connections yet")).toBeVisible();
    await w.expectClean();
  });

  test("F06-N1 client-side validation for base URL and key", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: "Add connection", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add OpenAI-compatible connection" });
    await dialog.getByLabel("Base URL", { exact: true }).fill("");
    await dialog.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Base URL is required.");
    await dialog.getByLabel("Base URL", { exact: true }).fill(MOCK_BASE);
    await dialog.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("API key is required.");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await w.expectClean();
  });

  test("F06-N2 invalid URL is rejected by the server", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: "Add connection", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add OpenAI-compatible connection" });
    await dialog.getByLabel("Base URL", { exact: true }).fill("not a url");
    await dialog.getByLabel("API keys", { exact: true }).fill("sk-test");
    await dialog.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Base URL must be a valid http(s) URL.");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await w.expectClean({ allowConsole: [/status of 400/] });
  });

  test("F06-H1 add a connection and find it after reload", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: "Add connection", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add OpenAI-compatible connection" });
    await dialog.getByLabel("Name", { exact: true }).fill("OpenAI workspace");
    await dialog.getByLabel("Base URL", { exact: true }).fill(MOCK_BASE);
    await dialog.getByLabel("Prefix", { exact: true }).fill("ui");
    await dialog.getByLabel("API keys", { exact: true }).fill(TEST_KEY);
    await dialog.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(page.getByText("Connection added.")).toBeVisible();
    const group = page.getByRole("button", { name: /^OpenAI workspace 1$/ });
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await group.click();
    const row = page.locator("li", { has: page.getByText("OpenAI workspace", { exact: true }) });
    await expect(row).toBeVisible();
    await expect(row.getByText(MOCK_BASE, { exact: true })).toBeVisible();
    await expect(row.getByText("Untested", { exact: true })).toBeVisible();
    await page.reload();
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await group.click();
    await expect(row).toBeVisible();
    await expect(row.getByText(MOCK_BASE, { exact: true })).toBeVisible();
    await w.expectClean();
  });

  test("F06-E1 search filters and clears", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: /^OpenAI workspace 1$/ }).click();
    const search = page.getByLabel("Search connections", { exact: true });
    await search.fill("workspace");
    await expect(page.locator("li").getByText("OpenAI workspace", { exact: true })).toBeVisible();
    await search.fill("zzz-nothing");
    await expect(page.getByText("Nothing matches “zzz-nothing”.")).toBeVisible();
    await search.fill("");
    await expect(page.locator("li").getByText("OpenAI workspace", { exact: true })).toBeVisible();
    await w.expectClean();
  });

  test("F06-E2 emoji names survive and can be removed", async ({ page }) => {
    const w = watchPage(page);
    const name = "😀 café résumé " + "y".repeat(40);
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: "Add connection", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add OpenAI-compatible connection" });
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByLabel("Base URL", { exact: true }).fill(MOCK_BASE);
    await dialog.getByLabel("Prefix", { exact: true }).fill("ui");
    await dialog.getByLabel("API keys", { exact: true }).fill(TEST_KEY);
    await dialog.getByRole("button", { name: "Add connection", exact: true }).click();
    await page.getByRole("button", { name: `${name} 1`, exact: true }).click();
    await expect(page.locator("li").getByText(name, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: `Remove ${name}`, exact: true }).click();
    await page
      .getByRole("dialog", { name: /^Remove / })
      .getByRole("button", { name: "Remove connection", exact: true })
      .click();
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);
    await w.expectClean();
  });

  test("F06-N3 remove the last connection", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: /^OpenAI workspace 1$/ }).click();
    await page.getByRole("button", { name: "Remove OpenAI workspace", exact: true }).click();
    await page
      .getByRole("dialog", { name: /^Remove “OpenAI workspace”/ })
      .getByRole("button", { name: "Remove connection", exact: true })
      .click();
    await expect(page.getByText("No connections yet")).toBeVisible();
    await w.expectClean();
  });

  test("S05-H2 provider presets are searchable", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    const search = page.getByLabel("Search providers", { exact: true });
    await search.fill("mistral");
    await expect(page.getByText("Mistral", { exact: true })).toBeVisible();
    await expect(page.getByText("Groq", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Use API key", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add Mistral API key" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Base URL", { exact: true })).toHaveAttribute("placeholder", "Provider default");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await search.fill("zzz-nothing");
    await expect(page.getByText("No provider matches “zzz-nothing”.")).toBeVisible();
    await search.fill("");
    await expect(page.getByText("OpenAI-compatible endpoint", { exact: true })).toBeVisible();
    await w.expectClean();
  });

  test("S05-H4 add several API keys at once", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    const search = page.getByLabel("Search providers", { exact: true });
    await search.fill("coarena");
    await expect(page.getByText("Coarena", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Use API key", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add Coarena API key" });
    await dialog
      .getByLabel("API keys", { exact: true })
      .fill("coarena-key-one\ncoarena-key-two\ncoarena-key-one");
    await dialog.getByRole("button", { name: "Add 2 connections", exact: true }).click();
    await expect(page.getByText("2 connections added.")).toBeVisible();
    const group = page.getByRole("button", { name: /^Coarena/ });
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText("Coarena #1", { exact: true })).toHaveCount(0);
    await group.click();
    await expect(group).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Coarena #1", { exact: true })).toBeVisible();
    await expect(page.getByText("Coarena #2", { exact: true })).toBeVisible();
    await group.click();
    await expect(page.getByText("Coarena #1", { exact: true })).toHaveCount(0);
    await group.click();
    await expect(page.getByText("Coarena #1", { exact: true })).toBeVisible();
    const conns = await (await page.request.get("/api/connections")).json();
    for (const conn of conns.items as { id: string; provider: string }[]) {
      if (conn.provider === "coarena") await page.request.delete(`/api/connections/${conn.id}`);
    }
    await page.reload();
    await expect(page.getByText("Coarena #1", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Coarena #2", { exact: true })).toHaveCount(0);
    await w.expectClean();
  });

  test("S05-H5 test all connections at once", async ({ page }) => {
    const w = watchPage(page);
    const suffix = Date.now();
    const ids: string[] = [];
    for (const name of [`Bulk probe A ${suffix}`, `Bulk probe B ${suffix}`]) {
      const res = await page.request.post("/api/connections", { data: { name, baseUrl: MOCK_BASE, prefix: "ui", apiKey: TEST_KEY } });
      expect(res.status()).toBe(201);
      ids.push((await res.json()).item.id);
    }
    await page.goto("/dashboard/providers");
    const total = ((await (await page.request.get("/api/connections")).json()).items as unknown[]).length;
    for (const name of [`Bulk probe A ${suffix}`, `Bulk probe B ${suffix}`]) {
      await page.getByRole("button", { name: `${name} 1`, exact: true }).click();
    }
    await page.getByRole("button", { name: "Test all", exact: true }).click();
    await expect(
      page.getByText(`Tested ${total} connection${total === 1 ? "" : "s"}: ${total} answered, 0 failed.`)
    ).toBeVisible();
    await expect(page.getByText("Connected", { exact: true })).toHaveCount(total);
    for (const id of ids) await page.request.delete(`/api/connections/${id}`);
    await page.reload();
    await expect(page.getByText(`Bulk probe A ${suffix}`, { exact: true })).toHaveCount(0);
    await w.expectClean();
  });

  test("S05-H6 sync models from a connection", async ({ page }) => {
    const w = watchPage(page);
    const name = `Model sync ${Date.now()}`;
    const res = await page.request.post("/api/connections", { data: { name, baseUrl: MOCK_BASE, prefix: "ui", apiKey: TEST_KEY } });
    const id = (await res.json()).item.id as string;
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: `${name} 1`, exact: true }).click();
    await page.getByRole("button", { name: "Models", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: `Models · ${name}` });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("ui/mock-1", { exact: true })).toBeVisible();
    await expect(dialog.getByText("ui/mock-claude", { exact: true })).toBeVisible();
    await expect(dialog.getByText("2 models from the provider")).toBeVisible();
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(page.getByText(/2 models synced/)).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: `${name} 1`, exact: true }).click();
    await expect(page.getByText(/2 models synced/)).toBeVisible();
    await page.request.delete(`/api/connections/${id}`);
    await w.expectClean();
  });

  test("S05-H7 edit a connection API key", async ({ page }) => {
    const w = watchPage(page);
    await page.goto("/dashboard/providers");
    await page.getByRole("button", { name: "Add connection", exact: true }).first().click();
    const add = page.getByRole("dialog", { name: "Add OpenAI-compatible connection" });
    await add.getByLabel("Name", { exact: true }).fill("Rotate key mock");
    await add.getByLabel("Base URL", { exact: true }).fill(MOCK_BASE);
    await add.getByLabel("Prefix", { exact: true }).fill("ui");
    await add.getByLabel("API keys", { exact: true }).fill("wrong-key");
    await add.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(add).toBeHidden();

    const section = page.locator('section[aria-label="Rotate key mock connections"]');
    await section.getByRole("button", { name: "Rotate key mock 1", exact: true }).click();
    const row = page.locator("li", { has: page.getByText("Rotate key mock", { exact: true }) });
    await row.getByRole("button", { name: "Test", exact: true }).click();
    await expect(row.getByText("Error", { exact: true })).toBeVisible();

    await row.getByRole("button", { name: "Edit Rotate key mock", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Edit “Rotate key mock”" });
    await expect(edit.getByLabel("Name", { exact: true })).toHaveValue("Rotate key mock");
    await expect(edit.getByLabel("Base URL", { exact: true })).toHaveValue(MOCK_BASE);
    await expect(edit.getByLabel("Replace API key (optional)", { exact: true })).toHaveValue("");
    await edit.getByLabel("Replace API key (optional)", { exact: true }).fill(TEST_KEY);
    await edit.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(edit).toBeHidden();

    await row.getByRole("button", { name: "Test", exact: true }).click();
    await expect(row.getByText("Connected", { exact: true })).toBeVisible();

    // Saving without a replacement key keeps the stored credential.
    await row.getByRole("button", { name: "Edit Rotate key mock", exact: true }).click();
    await edit.getByLabel("Name", { exact: true }).fill("Rotate key mock 2");
    await edit.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(edit).toBeHidden();
    // The rename moves the connection to a fresh group named after it.
    await page.getByRole("button", { name: "Rotate key mock 2 1", exact: true }).click();
    const renamed = page.locator("li", { has: page.getByText("Rotate key mock 2", { exact: true }) });
    await renamed.getByRole("button", { name: "Test", exact: true }).click();
    await expect(renamed.getByText("Connected", { exact: true })).toBeVisible();

    // The deliberate wrong-key probe is answered 502 by the test endpoint.
    await w.expectClean({
      allowConsole: [/the server responded with a status of 502/],
      allowServer: [/\/api\/connections\/[^/]+\/test$/],
    });

    const list = await page.request.get("/api/connections");
    for (const conn of ((await list.json()).items ?? []) as { id: string; name: string | null }[]) {
      if (conn.name === "Rotate key mock" || conn.name === "Rotate key mock 2") {
        await page.request.delete(`/api/connections/${conn.id}`);
      }
    }
  });

  test("S05-H9 add more keys to an endpoint group", async ({ page }) => {
    const w = watchPage(page);
    const name = `Grow keys ${Date.now()}`;
    const res = await page.request.post("/api/connections", { data: { name, baseUrl: MOCK_BASE, prefix: "ui", apiKey: TEST_KEY } });
    expect(res.status()).toBe(201);
    try {
      await page.goto("/dashboard/providers");
      const group = page.getByRole("button", { name: `${name} 1`, exact: true });
      await group.click();
      await page.getByRole("button", { name: `Add keys to ${name}`, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Add OpenAI-compatible connection" });
      // The dialog opens prefilled with the endpoint identity, so the extra key
      // lands in the same group instead of a new endpoint.
      await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue(name);
      await expect(dialog.getByLabel("Base URL", { exact: true })).toHaveValue(MOCK_BASE);
      await expect(dialog.getByLabel("Prefix", { exact: true })).toHaveValue("ui");
      await dialog.getByLabel("API keys", { exact: true }).fill(TEST_KEY);
      await dialog.getByRole("button", { name: "Add connection", exact: true }).click();
      await expect(page.getByText("Connection added.")).toBeVisible();
      const grown = page.getByRole("button", { name: `${name} 2`, exact: true });
      await expect(grown).toHaveAttribute("aria-expanded", "true");
      const section = page.locator(`section[aria-label="${name} connections"]`);
      await expect(section.locator("li")).toHaveCount(2);
    } finally {
      const list = await page.request.get("/api/connections");
      for (const conn of ((await list.json()).items ?? []) as { id: string; name: string | null }[]) {
        if (conn.name === name) await page.request.delete(`/api/connections/${conn.id}`);
      }
    }
    await w.expectClean();
  });

  test("S05-H8 copy selected provider keys to the clipboard", async ({ page, context }) => {
    const w = watchPage(page);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
    const stamp = Date.now();
    const keys = [`sk-export-one-${stamp}`, `sk-export-two-${stamp}`];
    const res = await page.request.post("/api/connections", {
      data: { name: "Export keys", baseUrl: MOCK_BASE, prefix: "ui", apiKeys: keys },
    });
    expect(res.status()).toBe(201);
    const items = (await res.json()).items as { id: string }[];
    try {
      await page.goto("/dashboard/providers");
      // Both keys share endpoint and base name, so they fold into one group.
      const group = page.getByRole("button", { name: "Export keys 2", exact: true });
      await expect(group).toHaveAttribute("aria-expanded", "false");
      await group.click();
      await page.getByRole("checkbox", { name: "Select Export keys #1", exact: true }).check();
      await page.getByRole("checkbox", { name: "Select Export keys #2", exact: true }).check();
      await page.getByRole("button", { name: "Copy selected (2)", exact: true }).click();
      await expect(page.getByText("Copied 2 keys.", { exact: true })).toBeVisible();
      const clip = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
      expect(clip.split("\n").sort()).toEqual([...keys].sort());
      for (const key of keys) await expect(page.getByText(key, { exact: true })).toHaveCount(0);
    } finally {
      for (const item of items) await page.request.delete(`/api/connections/${item.id}`);
    }
    await w.expectClean();
  });
});
