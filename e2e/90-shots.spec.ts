import { test, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";

// Baseline captures for replica-diff. Reference framing: 1440x900 viewport.
// Run this file alone (playwright test e2e/90-shots.spec.ts) so the test DB
// is fresh and the empty states match the reference screenshots.
const OUT = "../replica/clone-screens";

test("capture clone screens", async ({ page }) => {
  mkdirSync(OUT, { recursive: true });

  // Seed the two key rows the reference endpoint screenshot shows.
  for (const name of ["Laptop", "Desktop"]) {
    await page.request.post("/api/keys", { data: { name } });
  }

  const shots: [string, string][] = [
    ["S04", "/dashboard/endpoint"],
    ["S05", "/dashboard/providers"],
  ];
  for (const [id, path] of shots) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: `${OUT}/${id}.png` });
  }

  // S06 reference is the add-provider form.
  await page.getByRole("button", { name: "Add connection" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.screenshot({ path: `${OUT}/S06.png` });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  for (const [id, path] of [
    ["S08", "/dashboard/combos"],
    ["S09", "/dashboard/usage"],
    ["S10", "/dashboard/quota"],
    ["S11", "/dashboard/token-saver"],
    ["S12", "/dashboard/cli-tools"],
    ["S25", "/dashboard/settings"],
    ["S03", "/callback?oauth=ok&provider=mock"],
  ] as [string, string][]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: `${OUT}/${id}.png` });
  }

  // Login last: clear the session and capture the signed-out screen.
  await page.context().clearCookies();
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: `${OUT}/S02.png` });
});
