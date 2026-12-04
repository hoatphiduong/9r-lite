// UI smoke: login, create/disable/revoke a key, add/remove a connection, Escape closes modals.
import { chromium } from "playwright-core";

const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error" && !m.text().includes("401")) errors.push(m.text());
});

const step = (name) => console.log(`  ok   ${name}`);

await page.goto("http://localhost:20241/login", { waitUntil: "networkidle" });
await page.fill("#password", "9r-demo-password");
await page.click('button[type="submit"]');
await page.waitForURL("**/dashboard/endpoint");
await page.waitForLoadState("networkidle");
step("login");

// create key
await page.getByRole("button", { name: "Create key" }).first().click();
await page.waitForSelector('[role="dialog"]');
await page.fill("#key-name", "ui-smoke");
await page.getByRole("button", { name: "Create key" }).last().click();
await page.waitForSelector("text=Key created");
const shownKey = await page.locator('[role="dialog"] code').textContent();
if (!shownKey?.startsWith("sk-9r-")) throw new Error("one-time key not shown");
step("key created and shown once");
await page.getByRole("button", { name: "Done" }).click();

// disable then revoke
await page.getByRole("switch", { name: "Enable ui-smoke" }).click();
await page.waitForTimeout(300);
const checked = await page
  .getByRole("switch", { name: "Enable ui-smoke" })
  .getAttribute("aria-checked");
if (checked !== "false") throw new Error("key toggle did not persist");
step("key toggled off");

await page.getByRole("button", { name: "Revoke ui-smoke" }).click();
await page.waitForSelector('[role="dialog"]');
await page.getByRole("button", { name: "Revoke key" }).click();
await page.waitForSelector("text=No keys yet", { timeout: 5000 }).catch(() => {});
if ((await page.getByText("ui-smoke").count()) > 0) throw new Error("key row still present");
step("key revoked");

// add connection via UI, Escape closes a modal
await page.goto("http://localhost:20241/dashboard/providers", { waitUntil: "networkidle" });
await page.getByRole("button", { name: "Add connection" }).first().click();
await page.waitForSelector('[role="dialog"]');
await page.keyboard.press("Escape");
await page.waitForSelector('[role="dialog"]', { state: "detached" });
step("Escape closes modal");

await page.getByRole("button", { name: "Add connection" }).first().click();
await page.waitForSelector('[role="dialog"]');
await page.fill("#conn-name", "UI smoke");
await page.fill("#conn-url", "http://localhost:20129/v1");
await page.fill("#conn-key", "test-key");
await page.getByRole("button", { name: "Add connection" }).last().click();
await page.waitForSelector("text=UI smoke");
step("connection added via UI");

await page.getByRole("button", { name: "Remove UI smoke" }).click();
await page.waitForSelector('[role="dialog"]');
await page.getByRole("button", { name: "Remove connection" }).click();
await page.waitForTimeout(500);
if ((await page.getByText("UI smoke").count()) > 0) throw new Error("connection still listed");
step("connection removed");

console.log("console errors:", errors.length ? errors : "none");
await browser.close();
console.log("UI SMOKE PASS");
