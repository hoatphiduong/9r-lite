// M0 end-to-end: login → connection → key → routed chat (JSON + SSE) → usage rows.
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const BASE = process.env.BASE || "http://localhost:20128";
const PASSWORD = process.env.INITIAL_PASSWORD || "9r-demo-password";
const DATA_DIR = resolve(process.env.DATA_DIR || "./data");
const MOCK_BASE = process.env.MOCK_BASE || "http://127.0.0.1:20129";
const MOCK_BASE_URL = new URL(MOCK_BASE);

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) console.log(`  ok   ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${name}`, detail ?? "");
  }
}

async function json<T = any>(path: string, init: RequestInit & { cookie?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  if (init.cookie) headers.set("cookie", init.cookie);
  const res = await fetch(`${BASE}${path}`, { ...init, headers });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

const health = await json("/api/health");
check("health responds", health.status === 200 && health.data?.ok === true, health.data);

const wrong = await json("/api/auth/login", {
  method: "POST",
  body: JSON.stringify({ password: "definitely-wrong" }),
});
check("wrong password rejected", wrong.status === 401, wrong.status);

const login = await json("/api/auth/login", {
  method: "POST",
  body: JSON.stringify({ password: PASSWORD }),
});
check("login accepted", login.status === 200, login.data);
const cookie = login.headers
  .getSetCookie()
  .map((c) => c.split(";")[0])
  .join("; ");
check("session cookie issued", cookie.includes("9r_session="), cookie);

const status = await json("/api/auth/status", { cookie });
check("status shows authenticated", status.data?.authenticated === true, status.data);
const updateCheck = await json("/api/settings/updates", { cookie });
check("authenticated update check returns a defined status", ["update_available", "up_to_date", "unknown_local_build", "local_ahead", "diverged", "check_failed"].includes(updateCheck.data?.status), updateCheck.data);
const unauthenticatedUpdateCheck = await json("/api/settings/updates");
check("update check requires an authenticated session", unauthenticatedUpdateCheck.status === 401, unauthenticatedUpdateCheck.status);
const unauthenticatedApply = await json("/api/settings/updates/apply", { method: "POST" });
check("update apply requires an authenticated session", unauthenticatedApply.status === 401, unauthenticatedApply.status);
const disabledApply = await json("/api/settings/updates/apply", { method: "POST", cookie });
check(
  "self-update is disabled in the test harness",
  disabledApply.status === 409 && disabledApply.data?.error === "disabled",
  disabledApply.data
);

// ---------------------------------------------------------------- M3: default keys
let defaultKey = "";
{
  const defaults = await json("/api/keys/defaults", { cookie });
  const item = defaults.data?.items?.[0];
  defaultKey = typeof item?.key === "string" ? item.key : "";
  check(
    "default key auto-created on first run",
    defaults.status === 200 && (defaults.data?.items ?? []).length >= 1 && defaultKey.startsWith("sk-9r-") && item?.name === "Default",
    defaults.data
  );
  const list = await json("/api/keys", { cookie });
  check(
    "default key flagged in the key list",
    (list.data?.items ?? []).some((k: any) => k.isDefault === true),
    list.data?.items
  );
  const noSession = await fetch(`${BASE}/api/keys/defaults`);
  check("default key reveal needs a session", noSession.status === 401, noSession.status);
}

// clean any leftovers from a previous run
const existing = await json("/api/connections", { cookie });
const existingCombos = await json("/api/combos", { cookie });
for (const combo of existingCombos.data?.items ?? []) {
  if (combo.name === "e2e-combo" || combo.name === "e2e-pinned-combo" || combo.name === "e2e-off-combo") {
    await json(`/api/combos/${combo.id}`, { method: "DELETE", cookie });
  }
}
for (const conn of existing.data?.items ?? []) {
  if (
    conn.name === "E2E mock upstream" ||
    conn.name === "E2E hanging upstream" ||
    conn.name === "E2E exhausted quota upstream" ||
    conn.name === "E2E rate limited upstream" ||
    conn.name === "E2E anthropic" ||
    conn.name === "E2E sticky B" ||
    conn.name === "E2E pinned B" ||
    conn.name === "E2E vendor A" ||
    conn.name === "E2E vendor B" ||
    ["claude", "codex", "kiro", "antigravity", "free-pi"].includes(conn.provider)
  ) {
    await json(`/api/connections/${conn.id}`, { method: "DELETE", cookie });
  }
}
const existingKeys = await json("/api/keys", { cookie });
for (const key of existingKeys.data?.items ?? []) {
  if (key.name === "E2E key" || key.name === "E2E restricted" || key.name === "E2E vendor key") {
    await json(`/api/keys/${key.id}`, { method: "DELETE", cookie });
  }
}
const existingNodes = await json("/api/nodes", { cookie });
for (const node of existingNodes.data?.items ?? []) {
  if (node.prefix === "e2enode" || node.prefix === "e2efail") {
    await json(`/api/nodes/${node.id}`, { method: "DELETE", cookie });
  }
}
await json("/api/aliases/e2e-alias", { method: "DELETE", cookie });
await json("/api/aliases/e2e-alias-b", { method: "DELETE", cookie });

const conn = await json("/api/connections", {
  method: "POST",
  cookie,
  body: JSON.stringify({
    name: "E2E mock upstream",
    baseUrl: `${MOCK_BASE}/v1`,
    apiKey: "test-key",
    prefix: "e2e",
  }),
});
check("connection created", conn.status === 201, conn.data);

const key = await json("/api/keys", {
  method: "POST",
  cookie,
  body: JSON.stringify({ name: "E2E key" }),
});
check("key created", key.status === 201 && String(key.data?.key).startsWith("sk-9r-"), key.status);
const plaintextKey = key.data?.key as string;

// The dashboard exports only the rows the owner ticked, with their plaintext.
const otherKey = await json("/api/keys", { method: "POST", cookie, body: JSON.stringify({ name: "E2E export other" }) });
const exported = await json("/api/keys/export", {
  method: "POST",
  cookie,
  body: JSON.stringify({ ids: [key.data?.item?.id, otherKey.data?.item?.id] }),
});
const exportedById = new Map<string, any>((exported.data?.items ?? []).map((item: any) => [item.id, item]));
check(
  "export returns only the selected keys as plaintext",
  exported.status === 200 &&
    exported.data.items.length === 2 &&
    exportedById.get(key.data?.item?.id)?.key === plaintextKey &&
    exportedById.get(otherKey.data?.item?.id)?.key === otherKey.data?.key,
  exported.data
);
const unselectedExport = await json("/api/keys/export", {
  method: "POST",
  cookie,
  body: JSON.stringify({ ids: [otherKey.data?.item?.id] }),
});
check(
  "export leaves unselected keys out",
  unselectedExport.status === 200 &&
    unselectedExport.data.items.length === 1 &&
    unselectedExport.data.items[0].id === otherKey.data?.item?.id,
  unselectedExport.data
);
const emptyExport = await json("/api/keys/export", { method: "POST", cookie, body: JSON.stringify({ ids: [] }) });
check("export requires at least one selected key", emptyExport.status === 400, emptyExport.status);
const noSessionExport = await fetch(`${BASE}/api/keys/export`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ ids: [key.data?.item?.id] }),
});
check("export requires a session", noSessionExport.status === 401, noSessionExport.status);
await json(`/api/keys/${otherKey.data?.item?.id}`, { method: "DELETE", cookie });

// Provider connections export hands back the plaintext of exactly the ticked rows.
const connId = conn.data?.item?.id as string;
const connExport = await json("/api/connections/export", {
  method: "POST",
  cookie,
  body: JSON.stringify({ ids: [connId] }),
});
check(
  "connection export returns the selected key",
  connExport.status === 200 && connExport.data.items.length === 1 && connExport.data.items[0].id === connId && connExport.data.items[0].key === "test-key",
  connExport.data
);
const connExportEmpty = await json("/api/connections/export", { method: "POST", cookie, body: JSON.stringify({ ids: [] }) });
check("connection export requires a selection", connExportEmpty.status === 400, connExportEmpty.status);
const noSessionConnExport = await fetch(`${BASE}/api/connections/export`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ ids: [connId] }),
});
check("connection export requires a session", noSessionConnExport.status === 401, noSessionConnExport.status);
{
  // A row saved under a different APP_SECRET must not fail the whole export or
  // crash the probe; it comes back with an empty key and a test failure instead.
  const rw = new Database(join(DATA_DIR, "9r-lite.sqlite"));
  const original = rw.query("SELECT data FROM provider_connections WHERE id = ?").get(connId) as { data: string };
  const tampered = { ...JSON.parse(original.data), apiKeyEnc: Buffer.from("saved-under-another-secret").toString("base64") };
  rw.run("UPDATE provider_connections SET data = ? WHERE id = ?", [JSON.stringify(tampered), connId]);
  rw.close();

  const broken = await json("/api/connections/export", { method: "POST", cookie, body: JSON.stringify({ ids: [connId] }) });
  check(
    "connection export blanks keys that cannot be decrypted",
    broken.status === 200 && broken.data.items.length === 1 && broken.data.items[0].key === "",
    broken.data
  );
  const brokenTest = await json(`/api/connections/${connId}/test`, { method: "POST", cookie });
  check(
    "testing an undecryptable connection reports instead of crashing",
    brokenTest.status === 502 && brokenTest.data?.ok === false && String(brokenTest.data?.message).includes("decrypted"),
    brokenTest.data
  );

  const rw2 = new Database(join(DATA_DIR, "9r-lite.sqlite"));
  rw2.run("UPDATE provider_connections SET data = ? WHERE id = ?", [original.data, connId]);
  rw2.close();
  const restoredTest = await json(`/api/connections/${connId}/test`, { method: "POST", cookie });
  check("restored connection tests clean again", restoredTest.status === 200 && restoredTest.data?.ok === true, restoredTest.data);
}

const noAuth = await fetch(`${BASE}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "mock-1", messages: [{ role: "user", content: "ping" }] }),
});
check("missing key rejected", noAuth.status === 401, noAuth.status);

const chatBody = { model: "e2e/mock-1", messages: [{ role: "user", content: "ping" }] };
const chat = await json("/v1/chat/completions", {
  method: "POST",
  headers: { authorization: `Bearer ${plaintextKey}` },
  body: JSON.stringify(chatBody),
});
check("chat JSON routed", chat.status === 200 && chat.data?.choices?.[0]?.message?.content === "pong", chat.data);

const toolText = `${"start line\n".repeat(300)}\n\`\`\`ts\nconst preserveExact = true;\n\`\`\`\n${"end line\n".repeat(300)}`;
const localCompression = await json("/v1/chat/completions", {
  method: "POST",
  headers: { authorization: `Bearer ${plaintextKey}`, "x-9r-compression": "local" },
  body: JSON.stringify({ model: "e2e/mock-1", messages: [{ role: "tool", content: toolText }] }),
});
const localStats = await (await fetch(`${MOCK_BASE}/__stats`)).json() as any;
const localToolText = localStats.lastChatBody?.messages?.[0]?.content ?? "";
check(
  "local compression trims prose but preserves fenced code",
  localCompression.status === 200 && localToolText.includes("characters elided") && localToolText.includes("const preserveExact = true;") && !localToolText.includes("start line\n".repeat(300)),
  localToolText.length
);
const bypassCompression = await json("/v1/chat/completions", {
  method: "POST",
  headers: { authorization: `Bearer ${plaintextKey}`, "x-9r-compression": "off" },
  body: JSON.stringify({ model: "e2e/mock-1", messages: [{ role: "tool", content: "unchanged-tool-output" }] }),
});
const bypassStats = await (await fetch(`${MOCK_BASE}/__stats`)).json() as any;
check(
  "request compression off bypasses configured savers",
  bypassCompression.status === 200 && bypassStats.lastChatBody?.messages?.[0]?.content === "unchanged-tool-output",
  bypassStats.lastChatBody
);

const streamRes = await fetch(`${BASE}/v1/chat/completions`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${plaintextKey}`,
  },
  body: JSON.stringify({ ...chatBody, stream: true }),
});
const streamText = await streamRes.text();
check("chat SSE routed", streamRes.status === 200 && streamText.includes("[DONE]"), streamRes.status);
check("SSE carried content", streamText.includes("pong"), streamText.slice(0, 200));

await Bun.sleep(400);

const db = new Database(join(DATA_DIR, "9r-lite.sqlite"), { readonly: true });
const rows = db
  .query(
    "SELECT status, prompt_tokens, completion_tokens, connection_id, api_key_id, endpoint FROM usage_history ORDER BY id DESC LIMIT 2"
  )
  .all() as any[];
check("two usage rows recorded", rows.length === 2, rows.length);
check(
  "usage rows ok with tokens",
  rows.every((r) => r.status === "ok" && r.prompt_tokens === 7 && r.completion_tokens === 2),
  rows
);
check(
  "usage rows linked to key and connection",
  rows.every((r) => !!r.api_key_id && !!r.connection_id && r.endpoint === "/v1/chat/completions"),
  rows
);

// abort mid-stream: the row is marked aborted and the gateway keeps serving
const ac = new AbortController();
const abortRes = await fetch(`${BASE}/v1/chat/completions`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${plaintextKey}`,
  },
  body: JSON.stringify({ ...chatBody, stream: true, messages: [{ role: "user", content: "slow stream" }] }),
  signal: ac.signal,
});
const abortReader = abortRes.body!.getReader();
await abortReader.read();
ac.abort();
await Bun.sleep(500);
const abortedRow = db
  .query("SELECT status FROM usage_history ORDER BY id DESC LIMIT 1")
  .get() as any;
check("aborted stream recorded", abortedRow?.status === "aborted", abortedRow);

{
  const previewBefore = await json(`/api/routing/preview?model=${encodeURIComponent("openai-compatible/mock-1")}`, { cookie });
  const previewsRaw = JSON.stringify(previewBefore.data);
  check(
    "route preview returns sanitized active candidates",
    previewBefore.status === 200 &&
      previewBefore.data?.candidates?.some((item: any) => item.connectionId === conn.data?.item?.id && item.reason === "eligible") &&
      !previewsRaw.includes("test-key") && !previewsRaw.includes(MOCK_BASE_URL.host),
    previewBefore.data
  );
  const beforePreview = db.query("SELECT COUNT(*) AS n FROM usage_history").get() as { n: number };
  await json(`/api/routing/preview?model=${encodeURIComponent("openai-compatible/mock-1")}`, { cookie });
  const afterPreview = db.query("SELECT COUNT(*) AS n FROM usage_history").get() as { n: number };
  check("route preview makes no upstream request", beforePreview.n === afterPreview.n, { beforePreview, afterPreview });

  const conns = await json("/api/connections", { cookie });
  const mainConn = (conns.data?.items ?? []).find((item: any) => item.id === conn.data?.item?.id);
  check("client abort does not cool the connection", !!mainConn && !mainConn.rateLimitedUntil, mainConn);
}

// ------------------------------------------------- transient 502 resilience
{
  // One quick retry on the same key covers a congested upstream (Free-Pi 502s
  // under bursts), so the client still gets 200.
  const flaky = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e/mock-flaky-502", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "a transient upstream 502 is retried once and answers 200",
    flaky.status === 200 && flaky.data?.choices?.[0]?.message?.content === "pong",
    flaky.data
  );
  const flakyConn = (await json("/api/connections", { cookie })).data?.items?.find((item: any) => item.id === connId);
  check("the retried key ends healthy", !!flakyConn && !flakyConn.rateLimitedUntil, flakyConn);

  // A key whose upstream keeps failing for this model is parked only briefly,
  // so siblings on the same endpoint can serve the request immediately.
  const deadConn = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E always-502", baseUrl: `${MOCK_BASE}/sib/v1`, apiKey: "always-502-key", prefix: "sib" }),
  });
  const deadId = deadConn.data?.item?.id ?? "";
  const siblingConn = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E sibling", baseUrl: `${MOCK_BASE}/sib/v1`, apiKey: "test-key", prefix: "sib" }),
  });
  const siblingId = siblingConn.data?.item?.id ?? "";
  const servedBySibling = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "sib/mock-1", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "a failing key does not block its siblings on the same endpoint",
    servedBySibling.status === 200 && servedBySibling.data?.choices?.[0]?.message?.content === "pong",
    servedBySibling.data
  );
  const deadAfter = (await json("/api/connections", { cookie })).data?.items?.find((item: any) => item.id === deadId);
  check(
    "the failing key rests in a short cooldown",
    !!deadAfter?.rateLimitedUntil && deadAfter.rateLimitedUntil - Date.now() <= 15_000,
    deadAfter
  );
  for (const id of [deadId, siblingId]) if (id) await json(`/api/connections/${id}`, { method: "DELETE", cookie });
}

{
  // Created here rather than up front so the basic routing checks above only
  // see the healthy account.
  const hangConn = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E hanging upstream", baseUrl: `${MOCK_BASE}/hang/v1`, apiKey: "test-key", prefix: "e2e-hang" }),
  });
  const quotaConn = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E exhausted quota upstream", baseUrl: `${MOCK_BASE}/quota/v1`, apiKey: "test-key", prefix: "e2e-quota" }),
  });
  const rateConn = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E rate limited upstream", baseUrl: `${MOCK_BASE}/rate/v1`, apiKey: "test-key", prefix: "e2e-rate" }),
  });
  const capConn = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E daily cap upstream", baseUrl: `${MOCK_BASE}/cap/v1`, apiKey: "test-key", prefix: "e2e-cap" }),
  });
  const send = () =>
    json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${plaintextKey}` },
      body: JSON.stringify({ model: "openai-compatible/mock-1", messages: [{ role: "user", content: "ping" }] }),
    });
  const setPriority = (id: string, priority: number) =>
    json(`/api/connections/${id}`, { method: "PATCH", cookie, body: JSON.stringify({ priority }) });
  const cooldownOf = async (id: string) => {
    const list = await json("/api/connections", { cookie });
    return ((list.data?.items ?? []) as any[]).find((item) => item.id === id)?.rateLimitedUntil ?? null;
  };

  await setPriority(hangConn.data.item.id, 1);
  const timedOut = await send();
  const hangUntil = await cooldownOf(hangConn.data.item.id);
  check(
    "transport timeout cools the account and falls back to a healthy sibling",
    timedOut.status === 200 && typeof hangUntil === "number" && hangUntil - Date.now() > 20_000,
    { status: timedOut.status, hangUntil }
  );
  await setPriority(hangConn.data.item.id, 999);

  await setPriority(rateConn.data.item.id, 1);
  const rateLimited = await send();
  const rateUntil = await cooldownOf(rateConn.data.item.id);
  check(
    "generic 429 keeps the retry-after cooldown",
    rateLimited.status === 200 && typeof rateUntil === "number" && rateUntil - Date.now() < 10_000,
    { status: rateLimited.status, rateUntil }
  );
  await setPriority(rateConn.data.item.id, 999);

  await setPriority(quotaConn.data.item.id, 1);
  const quotaBefore = Date.now();
  const quotaLimited = await send();
  const quotaUntil = await cooldownOf(quotaConn.data.item.id);
  const dayMs = 86_400_000;
  const expectedQuotaUntil = Math.max(quotaBefore + 3_600_000, (Math.floor(quotaBefore / dayMs) + 1) * dayMs);
  check(
    "an exhausted key is parked until the day boundary, not retried hourly",
    quotaLimited.status === 200 &&
      typeof quotaUntil === "number" &&
      Math.abs(quotaUntil - expectedQuotaUntil) < 10_000,
    { status: quotaLimited.status, quotaUntil, expectedQuotaUntil }
  );

  const quotaRowBefore = db.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM usage_history").get() as { maxId: number };
  const afterPark = await send();
  await Bun.sleep(200);
  const quotaReprobes = db
    .query("SELECT id FROM usage_history WHERE id > ? AND connection_id = ?")
    .all(quotaRowBefore.maxId, quotaConn.data.item.id) as { id: number }[];
  check(
    "later requests skip the parked key without touching it",
    afterPark.status === 200 && quotaReprobes.length === 0,
    { status: afterPark.status, reprobes: quotaReprobes.length }
  );

  const probed = await json(`/api/connections/${quotaConn.data.item.id}/test`, { method: "POST", cookie });
  const quotaCleared = await cooldownOf(quotaConn.data.item.id);
  check(
    "a passing test lifts the day-long park",
    probed.status === 200 && probed.data?.ok === true && !quotaCleared,
    { status: probed.status, cleared: quotaCleared }
  );
  await setPriority(quotaConn.data.item.id, 999);

  await setPriority(capConn.data.item.id, 1);
  const capBefore = Date.now();
  const capLimited = await send();
  const capUntil = await cooldownOf(capConn.data.item.id);
  const expectedCapUntil = Math.max(capBefore + 3_600_000, (Math.floor(capBefore / dayMs) + 1) * dayMs);
  check(
    "a daily-cap message parks the key until UTC midnight",
    capLimited.status === 200 && typeof capUntil === "number" && Math.abs(capUntil - expectedCapUntil) < 10_000,
    { status: capLimited.status, capUntil, expectedCapUntil }
  );
  await setPriority(capConn.data.item.id, 999);

  for (const item of [hangConn, quotaConn, rateConn, capConn]) {
    if (item.data?.item?.id) await json(`/api/connections/${item.data.item.id}`, { method: "DELETE", cookie });
  }
}

{
  const viaDefault = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${defaultKey}` },
    body: JSON.stringify(chatBody),
  });
  check(
    "default key routes a chat out of the box",
    viaDefault.status === 200 && viaDefault.data?.choices?.[0]?.message?.content === "pong",
    viaDefault.data
  );
}

// ---------------------------------------------------------------- M4: endpoint prefixes
// Two compatible endpoints report the same upstream model id; each endpoint
// keeps its own prefix so the public ids stay distinguishable and requests
// land on exactly the endpoint the caller named.
{
  const vendorA = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      name: "E2E vendor A",
      baseUrl: `${MOCK_BASE}/vendor-a/v1`,
      apiKey: "test-key",
      prefix: "vendor-a",
    }),
  });
  const vendorB = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      name: "E2E vendor B",
      baseUrl: `${MOCK_BASE}/vendor-b/v1`,
      apiKey: "test-key",
      prefix: "vendor-b",
    }),
  });
  const vendorAId = vendorA.data?.item?.id ?? "";
  const vendorBId = vendorB.data?.item?.id ?? "";
  check(
    "compatible connections keep their prefix",
    vendorA.status === 201 &&
      vendorB.status === 201 &&
      vendorA.data?.item?.prefix === "vendor-a" &&
      vendorB.data?.item?.prefix === "vendor-b",
    { a: vendorA.data, b: vendorB.data }
  );

  const testedA = await json(`/api/connections/${vendorAId}/test`, { method: "POST", cookie });
  const testedB = await json(`/api/connections/${vendorBId}/test`, { method: "POST", cookie });
  check("vendor endpoints answer their test", testedA.data?.ok === true && testedB.data?.ok === true, { testedA: testedA.data, testedB: testedB.data });

  const shared = "deepseek/deepseek-v4.1-flash";
  const available = await json("/api/connections/available-models", { cookie });
  const groupA = (available.data?.items ?? []).find((g: any) => g.connectionId === vendorAId);
  const groupB = (available.data?.items ?? []).find((g: any) => g.connectionId === vendorBId);
  check(
    "available models use the endpoint prefix",
    groupA?.models?.includes(`vendor-a/${shared}`) &&
      groupB?.models?.includes(`vendor-b/${shared}`) &&
      !groupA?.models?.includes(shared) &&
      !groupB?.models?.includes(shared),
    { groupA, groupB }
  );

  const modelsRes = await json("/v1/models", { headers: { authorization: `Bearer ${plaintextKey}` } });
  const modelIds = (modelsRes.data?.data ?? []).map((m: any) => m.id);
  check(
    "models list exposes both prefixed ids",
    modelIds.includes(`vendor-a/${shared}`) && modelIds.includes(`vendor-b/${shared}`),
    modelIds
  );

  const viaA = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: `vendor-a/${shared}`, messages: [{ role: "user", content: "ping" }] }),
  });
  const viaB = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: `vendor-b/${shared}`, messages: [{ role: "user", content: "ping" }] }),
  });
  check("both prefixed models route", viaA.status === 200 && viaB.status === 200, { a: viaA.data, b: viaB.data });
  const mockStats = (await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any;
  check(
    "each endpoint receives the unprefixed upstream model",
    mockStats.pathModels?.["/vendor-a/v1/chat/completions"] === shared &&
      mockStats.pathModels?.["/vendor-b/v1/chat/completions"] === shared,
    mockStats.pathModels
  );

  const vendorKey = await json("/api/keys", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      name: "E2E vendor key",
      accessRestricted: true,
      accessAllow: [`vendor-a/${shared}`],
    }),
  });
  const vendorKeyId = vendorKey.data?.item?.id ?? "";
  const vendorKeyPlain = vendorKey.data?.key as string;
  check("vendor-scoped key created", vendorKey.status === 201 && typeof vendorKeyPlain === "string", vendorKey.data?.item);

  const allowed = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${vendorKeyPlain}` },
    body: JSON.stringify({ model: `vendor-a/${shared}`, messages: [{ role: "user", content: "ping" }] }),
  });
  const denied = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${vendorKeyPlain}` },
    body: JSON.stringify({ model: `vendor-b/${shared}`, messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "allowlist is scoped to the public id, not the upstream model",
    allowed.status === 200 && denied.status === 403 && denied.data?.error?.code === "model_not_allowed",
    { allowed: allowed.status, denied: denied.data }
  );

  const missingPrefix = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E vendor C", baseUrl: `${MOCK_BASE}/vendor-c/v1`, apiKey: "test-key" }),
  });
  check(
    "a new compatible connection requires a prefix",
    missingPrefix.status === 400 && missingPrefix.data?.error === "prefix_required",
    missingPrefix.data
  );

  const reusedPrefix = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      name: "E2E vendor D",
      baseUrl: `${MOCK_BASE}/vendor-d/v1`,
      apiKey: "test-key",
      prefix: "vendor-a",
    }),
  });
  check(
    "a prefix cannot point at a second base URL",
    reusedPrefix.status === 400 && reusedPrefix.data?.error === "prefix_in_use",
    reusedPrefix.data
  );

  await json(`/api/keys/${vendorKeyId}`, { method: "DELETE", cookie });
  await json(`/api/connections/${vendorAId}`, { method: "DELETE", cookie });
  await json(`/api/connections/${vendorBId}`, { method: "DELETE", cookie });
  // Until prefix validation rejects them, the C/D attempts may have created rows.
  const leftovers = await json("/api/connections", { cookie });
  for (const item of leftovers.data?.items ?? []) {
    if (item.name === "E2E vendor C" || item.name === "E2E vendor D") {
      await json(`/api/connections/${item.id}`, { method: "DELETE", cookie });
    }
  }
}

// ---------------------------------------------------------------- M1: Claude surface
{
  const msg = await json("/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e/mock-1", max_tokens: 64, messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "claude surface JSON",
    msg.status === 200 && msg.data?.type === "message" && msg.data?.content?.[0]?.text === "pong",
    msg.data
  );
  check(
    "claude surface usage",
    msg.data?.usage?.input_tokens === 7 && msg.data?.usage?.output_tokens === 2,
    msg.data?.usage
  );

  const msgStream = await fetch(`${BASE}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e/mock-1", max_tokens: 64, stream: true, messages: [{ role: "user", content: "ping" }] }),
  });
  const msgStreamText = await msgStream.text();
  check(
    "claude surface SSE sequence",
    msgStream.status === 200 &&
      msgStreamText.includes("message_start") &&
      msgStreamText.includes("content_block_delta") &&
      msgStreamText.includes("message_stop") &&
      msgStreamText.includes("pong"),
    msgStreamText.slice(0, 300)
  );

  const xkey = await json("/v1/messages", {
    method: "POST",
    headers: { "x-api-key": plaintextKey },
    body: JSON.stringify({ model: "e2e/mock-1", max_tokens: 64, messages: [{ role: "user", content: "ping" }] }),
  });
  check("claude surface accepts x-api-key", xkey.status === 200 && xkey.data?.content?.[0]?.text === "pong", xkey.status);

  const count = await json("/v1/messages/count_tokens", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ messages: [{ role: "user", content: "count these tokens please" }] }),
  });
  check("count_tokens estimates", count.status === 200 && count.data?.input_tokens > 0, count.data);
}

// ---------------------------------------------------------------- M1: anthropic upstream
const anth = await json("/api/connections", {
  method: "POST",
  cookie,
  body: JSON.stringify({
    provider: "anthropic",
    name: "E2E anthropic",
    baseUrl: `${MOCK_BASE}/v1/messages`,
    apiKey: "test-key",
  }),
});
check("anthropic connection created", anth.status === 201, anth.data);

{
  const routed = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "openai client → anthropic upstream",
    routed.status === 200 && routed.data?.choices?.[0]?.message?.content === "pong-claude",
    routed.data
  );

  const routedStream = await fetch(`${BASE}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "anthropic/claude-sonnet-5-5",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "ping" }],
    }),
  });
  const routedStreamText = await routedStream.text();
  check(
    "claude client → anthropic upstream SSE",
    routedStream.status === 200 && routedStreamText.includes("pong-claude") && routedStreamText.includes("message_stop"),
    routedStreamText.slice(0, 300)
  );
}

// ---------------------------------------------------------------- M1: alias + combo fallback
let comboId = "";
let failNodeId = "";
{
  const put = await json("/api/aliases/e2e-alias", {
    method: "PUT",
    cookie,
    body: JSON.stringify({ target: "e2e/mock-1" }),
  });
  check("alias saved", put.status === 200 && put.data?.item?.target === "e2e/mock-1", put.data);

  const cycleB = await json("/api/aliases/e2e-alias-b", {
    method: "PUT",
    cookie,
    body: JSON.stringify({ target: "e2e-alias" }),
  });
  const cycleA = await json("/api/aliases/e2e-alias", {
    method: "PUT",
    cookie,
    body: JSON.stringify({ target: "e2e-alias-b" }),
  });
  const aliasList = await json("/api/aliases", { cookie });
  const aliasRow = (aliasList.data?.items ?? []).find((r: any) => r.alias === "e2e-alias");
  check(
    "alias cycles are rejected without changing the alias",
    cycleB.status === 200 && cycleA.status === 400 && aliasRow?.target === "e2e/mock-1",
    { cycleB: cycleB.status, cycleA: cycleA.status, alias: aliasRow }
  );

  const viaAlias = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e-alias", messages: [{ role: "user", content: "ping" }] }),
  });
  check("alias routes to target", viaAlias.status === 200 && viaAlias.data?.choices?.[0]?.message?.content === "pong", viaAlias.data);

  const failNode = await json("/api/nodes", {
    method: "POST",
    cookie,
    body: JSON.stringify({ type: "openai", name: "E2E fail node", prefix: "e2efail", baseUrl: `${MOCK_BASE}/v1`, apiKey: "bad-key" }),
  });
  check("failing node created", failNode.status === 201, failNode.data);
  failNodeId = failNode.data?.item?.id ?? "";

  const combo = await json("/api/combos", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "e2e-combo", strategy: "fallback", models: ["e2efail/mock-1", "e2e/mock-1"] }),
  });
  check("combo created", combo.status === 201, combo.data);
  comboId = combo.data?.item?.id ?? "";

  const badPatch = await json(`/api/combos/${comboId}`, {
    method: "PATCH",
    cookie,
    body: JSON.stringify({ name: "e2e-renamed", strategy: "fusion" }),
  });
  const comboAfterBadPatch = await json(`/api/combos/${comboId}`, { cookie });
  check(
    "unsupported combo strategy PATCH applies nothing",
    badPatch.status === 400 &&
      comboAfterBadPatch.data?.item?.name === "e2e-combo" &&
      comboAfterBadPatch.data?.item?.strategy === "fallback",
    { status: badPatch.status, item: comboAfterBadPatch.data?.item }
  );

  const viaCombo = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e-combo", messages: [{ role: "user", content: "ping" }] }),
  });
  check("combo falls through to a working model", viaCombo.status === 200 && viaCombo.data?.choices?.[0]?.message?.content === "pong", viaCombo.data);

  const profilePresets = await json("/api/combos/presets", { cookie });
  const codingPreset = profilePresets.data?.items?.find((item: any) => item.name === "auto/coding");
  const cheapPreset = profilePresets.data?.items?.find((item: any) => item.name === "auto/cheap");
  check("agent routing presets expose coding and cheap profiles", profilePresets.status === 200 && codingPreset?.strategy === "fallback" && cheapPreset?.strategy === "smart", profilePresets.data?.items);

  const smartCombo = await json("/api/combos", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      name: "e2e-smart",
      strategy: "smart",
      models: ["openai-compatible/gpt-5.5", "openai-compatible/gpt-5.4-mini", "openai-compatible/unknown-e2e-model"],
    }),
  });
  const smartComboId = smartCombo.data?.item?.id ?? "";
  const smartPreview = await json("/api/routing/preview?model=e2e-smart", { cookie });
  const previewModels = (smartPreview.data?.candidates ?? []).map((item: any) => `${item.provider}/${item.model}`);
  check(
    "smart profile preview sorts known prices first and unknown prices last",
    smartCombo.status === 201 && previewModels[0] === "openai-compatible/gpt-5.4-mini" && previewModels.at(-1) === "openai-compatible/unknown-e2e-model",
    previewModels
  );
  await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e-smart", messages: [{ role: "user", content: "ping" }] }),
  });
  const smartStats = await (await fetch(`${MOCK_BASE}/__stats`)).json() as any;
  check("smart profile dispatch uses the same first target as preview", smartStats.lastChatBody?.model === "gpt-5.4-mini", smartStats.lastChatBody?.model);
  await json("/api/pricing", {
    method: "PUT",
    cookie,
    body: JSON.stringify({ provider: "openai-compatible", model: "gpt-5.5", inputMicroPerMtok: 0, outputMicroPerMtok: 0 }),
  });
  const overridePreview = await json("/api/routing/preview?model=e2e-smart", { cookie });
  const overrideModels = (overridePreview.data?.candidates ?? []).map((item: any) => `${item.provider}/${item.model}`);
  check("smart profile honors explicit pricing overrides", overrideModels[0] === "openai-compatible/gpt-5.5", overrideModels);
  await json("/api/pricing/openai-compatible/gpt-5.5", { method: "DELETE", cookie });
  await json(`/api/combos/${smartComboId}`, { method: "DELETE", cookie });

  const pinnedConnection = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E pinned B", baseUrl: `${MOCK_BASE}/v1`, apiKey: "test-key", prefix: "e2e" }),
  });
  const pinnedConnectionId = pinnedConnection.data?.item?.id as string;
  const pinnedCombo = await json("/api/combos", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      name: "e2e-pinned-combo",
      strategy: "fallback",
      models: ["e2e/mock-1"],
      modelConnections: [pinnedConnectionId],
    }),
  });
  check("pinned combo stores valid model ref and connection", pinnedCombo.status === 201 && pinnedCombo.data?.item?.models?.[0] === "e2e/mock-1" && pinnedCombo.data?.item?.modelConnections?.[0] === pinnedConnectionId, pinnedCombo.data);
  const pinnedRequest = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e-pinned-combo", messages: [{ role: "user", content: "ping" }] }),
  });
  const pinnedUsage = db.query("SELECT connection_id FROM usage_history WHERE model = 'mock-1' ORDER BY id DESC LIMIT 1").get() as { connection_id: string } | null;
  check("pinned combo uses only its selected connection", pinnedRequest.status === 200 && pinnedUsage?.connection_id === pinnedConnectionId, { status: pinnedRequest.status, pinnedUsage, pinnedConnectionId });
  const pinnedDelete = await json(`/api/connections/${pinnedConnectionId}`, { method: "DELETE", cookie });
  check(
    "pinned connection cannot be deleted",
    pinnedDelete.status === 409 && pinnedDelete.data?.error === "in_use",
    pinnedDelete.data
  );
  await json(`/api/combos/${pinnedCombo.data?.item?.id}`, { method: "DELETE", cookie });
  await json(`/api/connections/${pinnedConnectionId}`, { method: "DELETE", cookie });

  const models = await json("/v1/models", { headers: { authorization: `Bearer ${plaintextKey}` } });
  const ids = (models.data?.data ?? []).map((m: any) => m.id);
  check("models lists alias + combo", ids.includes("e2e-alias") && ids.includes("e2e-combo"), ids);
}

// ---------------------------------------------------------------- M1b: request-scoped 4xx fallback
let offComboId = "";
{
  const combo = await json("/api/combos", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      name: "e2e-off-combo",
      strategy: "fallback",
      models: ["e2e/mock-off", "e2e/mock-1"],
    }),
  });
  check("off combo created", combo.status === 201, combo.data);
  offComboId = combo.data?.item?.id ?? "";

  const viaCombo = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e-off-combo", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "combo rotates past a request-scoped 400",
    viaCombo.status === 200 && viaCombo.data?.choices?.[0]?.message?.content === "pong",
    viaCombo.data
  );

  const direct = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2e/mock-off", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "request-scoped 400 reaches the client with the upstream message",
    direct.status === 400 && String(direct.data?.error?.message ?? "").includes("turned off"),
    direct.data
  );

  const conns = await json("/api/connections", { cookie });
  const mainConn = (conns.data?.items ?? []).find((c: any) => c.name === "E2E mock upstream");
  check(
    "request-scoped 400 does not cool the connection",
    !!mainConn && !mainConn.rateLimitedUntil,
    mainConn
  );
}

// ---------------------------------------------------------------- M2: codex OAuth (code flow + forced refresh)
let codexChats = 0;
{
  const providers = await json("/api/providers", { cookie });
  const byId = new Map<string, any>((providers.data?.items ?? []).map((p: any) => [p.id, p] as [string, any]));
  check(
    "codex/kiro/antigravity executable with oauth",
    ["codex", "kiro", "antigravity"].every(
      (id) => byId.get(id)?.executable === true && byId.get(id)?.oauth?.available === true
    ),
    ["codex", "kiro", "antigravity"].map((id) => byId.get(id))
  );

  const start = await json("/api/oauth/codex/start", { method: "POST", cookie });
  check("codex oauth start issues authorize url", start.status === 200 && typeof start.data?.url === "string", start.data);
  check(
    "codex oauth redirects to the CLI loopback callback",
    start.data?.loopback === true &&
      String(start.data?.redirectUri).startsWith("http://localhost:") &&
      String(start.data?.redirectUri).endsWith("/auth/callback"),
    start.data
  );
  const authorize = await fetch(start.data.url, { redirect: "manual" });
  const redirectTo = authorize.headers.get("location") ?? "";
  check(
    "mock authorize redirects to the loopback callback",
    authorize.status === 302 && redirectTo.startsWith(start.data.redirectUri),
    { status: authorize.status, redirectTo }
  );
  const callback = await fetch(redirectTo);
  const callbackText = await callback.text();
  check(
    "codex loopback callback completes",
    callback.status === 200 && callbackText.includes("Signed in"),
    { status: callback.status, body: callbackText.slice(0, 200) }
  );
  const oauthStatusRes = await json(`/api/oauth/codex/status?state=${encodeURIComponent(start.data.state)}`, { cookie });
  check("codex oauth status ok", oauthStatusRes.data?.status === "ok", oauthStatusRes.data);

  const codexModels = await json(`/api/connections/${oauthStatusRes.data?.connectionId}/models`, { cookie });
  const codexIds = (codexModels.data?.items ?? []).map((m: any) => m.id);
  check(
    "codex model sync returns the built-in catalog",
    codexModels.status === 200 &&
      ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"].every((id) => codexIds.includes(id)),
    codexModels.data
  );

  // expires_in was 300s, so the executor had to refresh before the first call;
  // the mock only accepts the refreshed bearer.
  const chat = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "codex/gpt-6.2-sol",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "ping" },
      ],
    }),
  });
  check("codex chat JSON aggregated", chat.status === 200 && chat.data?.choices?.[0]?.message?.content === "pong-codex", chat.data);
  check(
    "codex usage carried",
    chat.data?.usage?.prompt_tokens === 7 && chat.data?.usage?.completion_tokens === 2 && chat.data?.usage?.prompt_tokens_details?.cached_tokens === 1,
    chat.data?.usage
  );
  if (chat.status === 200) codexChats++;

  const streamRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "codex/gpt-6.2-sol",
      stream: true,
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "ping" },
      ],
    }),
  });
  const streamText = await streamRes.text();
  check(
    "codex SSE stream",
    streamRes.status === 200 && streamText.includes("pong-") && streamText.includes("codex") && streamText.includes("[DONE]"),
    streamText.slice(0, 300)
  );
  if (streamRes.status === 200) codexChats++;

  const claudeSurface = await json("/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "codex/gpt-6.2-sol",
      max_tokens: 64,
      system: "Be brief.",
      messages: [{ role: "user", content: "ping" }],
    }),
  });
  check(
    "claude client → codex upstream",
    claudeSurface.status === 200 && claudeSurface.data?.content?.[0]?.text === "pong-codex",
    claudeSurface.data
  );
  if (claudeSurface.status === 200) codexChats++;
}

// ---------------------------------------------------------------- M2: kiro device flow
{
  const device = await json("/api/oauth/kiro/start", { method: "POST", cookie });
  check(
    "kiro device start",
    device.status === 200 && device.data?.flow === "device" && typeof device.data?.deviceCode === "string",
    device.data
  );
  const poll = await json("/api/oauth/kiro/poll", {
    method: "POST",
    cookie,
    body: JSON.stringify({ deviceCode: device.data.deviceCode }),
  });
  check("kiro device poll connects", poll.data?.status === "ok" && typeof poll.data?.connectionId === "string", poll.data);

  const chat = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "kiro/claude-opus-5-5",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "ping" },
      ],
    }),
  });
  check("kiro chat JSON aggregated", chat.status === 200 && chat.data?.choices?.[0]?.message?.content === "pong-kiro", chat.data);
  check("kiro usage carried", chat.data?.usage?.prompt_tokens === 5 && chat.data?.usage?.completion_tokens === 2, chat.data?.usage);
}

// ---------------------------------------------------------------- M4: minimax code device flow (PKCE, user-code polls)
{
  const providers = await json("/api/providers", { cookie });
  const mm = (providers.data?.items ?? []).find((p: any) => p.id === "minimax-code-global");
  check(
    "minimax code executable with device oauth",
    mm?.executable === true && mm?.oauth?.kind === "device" && mm?.oauth?.available === true,
    mm
  );

  const device = await json("/api/oauth/minimax-code-global/start", { method: "POST", cookie });
  check(
    "minimax device start polls by user code",
    device.status === 200 &&
      device.data?.flow === "device" &&
      device.data?.userCode === "MM-CODE-1" &&
      device.data?.deviceCode === "MM-CODE-1",
    device.data
  );

  const pendingPoll = await json("/api/oauth/minimax-code-global/poll", {
    method: "POST",
    cookie,
    body: JSON.stringify({ deviceCode: device.data.deviceCode }),
  });
  check("minimax poll reports pending envelope", pendingPoll.status === 200 && pendingPoll.data?.status === "pending", pendingPoll.data);

  const poll = await json("/api/oauth/minimax-code-global/poll", {
    method: "POST",
    cookie,
    body: JSON.stringify({ deviceCode: device.data.deviceCode }),
  });
  check("minimax poll connects", poll.data?.status === "ok" && typeof poll.data?.connectionId === "string", poll.data);

  // expires_in was 300s: the first request must refresh with scope+audience;
  // the mock spends refresh-mm-1 and only accepts the rotated bearer.
  const chat = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "minimax-code-global/MiniMax-M3",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "ping" },
      ],
    }),
  });
  check("minimax chat JSON aggregated", chat.status === 200 && chat.data?.choices?.[0]?.message?.content === "pong-minimax", chat.data);
  check(
    "minimax usage carried",
    chat.data?.usage?.prompt_tokens === 7 && chat.data?.usage?.completion_tokens === 2,
    chat.data?.usage
  );

  const streamRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "minimax-code-global/MiniMax-M3",
      stream: true,
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "ping" },
      ],
    }),
  });
  const streamText = await streamRes.text();
  check(
    "minimax SSE stream",
    streamRes.status === 200 && streamText.includes("pong-minimax") && streamText.includes("[DONE]"),
    streamText.slice(0, 300)
  );

  const claudeSurface = await json("/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "minimax-code-global/MiniMax-M3",
      max_tokens: 64,
      system: "Be brief.",
      messages: [{ role: "user", content: "ping" }],
    }),
  });
  check(
    "claude client → minimax upstream",
    claudeSurface.status === 200 && claudeSurface.data?.content?.[0]?.text === "pong-minimax",
    claudeSurface.data
  );

  const modelsSync = await json(`/api/connections/${poll.data.connectionId}/models`, { cookie });
  const synced = (modelsSync.data?.items ?? []).map((m: any) => m.id);
  check(
    "minimax model sync reads providers shape",
    modelsSync.status === 200 && synced.includes("MiniMax-M3") && synced.includes("MiniMax-M2.7"),
    synced
  );

  // Quota: signed account API (identity, membership, plan windows, credits
  // ledger). The mock verifies yy and x-signature on every call.
  const quotaRefresh = await json("/api/usage/quota/refresh", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: poll.data.connectionId }),
  });
  check(
    "minimax quota refresh reads the account API",
    quotaRefresh.status === 200 && quotaRefresh.data?.synced === 1 && quotaRefresh.data?.failed === 0,
    quotaRefresh.data
  );

  const quotaList = await json("/api/usage/quota", { cookie });
  const mmQuota = (quotaList.data?.items ?? []).find((i: any) => i.id === poll.data.connectionId);
  const mmWindows = (mmQuota?.providerQuota?.windows ?? []).map((w: any) => w.label);
  check(
    "minimax quota windows: plan + credits",
    mmQuota?.quotaSupported === true &&
      mmQuota?.providerQuota?.error === null &&
      mmWindows.includes("5 hours") &&
      mmWindows.includes("7 days") &&
      mmWindows.includes("Credits"),
    mmQuota?.providerQuota
  );
  check(
    "minimax quota plan label",
    String(mmQuota?.providerQuota?.plan ?? "").includes("Token Plan Max") &&
      String(mmQuota?.providerQuota?.plan ?? "").includes("12.5"),
    mmQuota?.providerQuota?.plan
  );
  const creditsWin = (mmQuota?.providerQuota?.windows ?? []).find((w: any) => w.id === "credits");
  check(
    "minimax credits window shows burn and expiry",
    Math.round(creditsWin?.usedPercent ?? -1) === 25 && creditsWin?.resetsAt > Date.now(),
    creditsWin
  );

  // Daily check-in: panel read, claim, second run sees today already done.
  const claim = await json("/api/usage/checkin", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: poll.data.connectionId }),
  });
  check(
    "minimax daily check-in claims",
    claim.status === 200 && claim.data?.outcome === "claimed" && claim.data?.credit === 5 && claim.data?.streak === 4,
    claim.data
  );
  const claimAgain = await json("/api/usage/checkin", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: poll.data.connectionId }),
  });
  check(
    "minimax check-in is idempotent",
    claimAgain.status === 200 && claimAgain.data?.outcome === "done" && claimAgain.data?.streak === 4,
    claimAgain.data
  );
  const afterCheckin = await json("/api/usage/quota", { cookie });
  const mmAfter = (afterCheckin.data?.items ?? []).find((i: any) => i.id === poll.data.connectionId);
  check(
    "minimax check-in state persisted",
    mmAfter?.checkin?.outcome === "done" && mmAfter?.checkin?.streak === 4 && mmAfter?.checkin?.nextAt > Date.now(),
    mmAfter?.checkin
  );
  const checkinUnknown = await json("/api/usage/checkin", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: "no-such-connection" }),
  });
  check("check-in rejects unknown connection", checkinUnknown.status === 404, checkinUnknown.data);
}

// ---------------------------------------------------------------- M2: antigravity (project via loadCodeAssist)
{
  const start = await json("/api/oauth/antigravity/start", { method: "POST", cookie });
  check("antigravity oauth start", start.status === 200 && typeof start.data?.url === "string", start.data);
  check(
    "antigravity oauth redirects to a localhost callback",
    start.data?.loopback === true && String(start.data?.redirectUri).startsWith("http://localhost:"),
    start.data
  );
  const authorize = await fetch(start.data.url, { redirect: "manual" });
  const redirectTo = authorize.headers.get("location") ?? "";
  check(
    "mock authorize redirects to the antigravity loopback callback",
    authorize.status === 302 && redirectTo.startsWith(start.data.redirectUri),
    { status: authorize.status, redirectTo }
  );
  const callback = await fetch(redirectTo);
  const callbackText = await callback.text();
  check(
    "antigravity loopback callback completes",
    callback.status === 200 && callbackText.includes("Signed in"),
    { status: callback.status, body: callbackText.slice(0, 200) }
  );

  // The same loopback flow when the sign-in browser runs on another machine:
  // the user pastes the callback URL from the address bar instead.
  const startPaste = await json("/api/oauth/antigravity/start", { method: "POST", cookie });
  check("antigravity oauth start for pasted callback", startPaste.status === 200 && typeof startPaste.data?.url === "string", startPaste.data);
  const authorizePaste = await fetch(startPaste.data.url, { redirect: "manual" });
  const pasteUrl = authorizePaste.headers.get("location") ?? "";
  check(
    "mock authorize redirects to a paste-ready callback URL",
    authorizePaste.status === 302 && pasteUrl.startsWith(startPaste.data.redirectUri) && pasteUrl.includes("code="),
    { status: authorizePaste.status, pasteUrl: pasteUrl.slice(0, 120) }
  );
  const pasteBad = await json("/api/oauth/antigravity/complete", {
    method: "POST",
    cookie,
    body: JSON.stringify({ url: "not a url" }),
  });
  check("pasted callback rejects a non-URL", pasteBad.status === 400, pasteBad.data);
  const paste = await json("/api/oauth/antigravity/complete", {
    method: "POST",
    cookie,
    body: JSON.stringify({ url: pasteUrl }),
  });
  check(
    "pasted callback completes the sign-in without a loopback hit",
    paste.status === 200 && paste.data?.ok === true && typeof paste.data?.connectionId === "string",
    paste.data
  );
  const pasteAgain = await json("/api/oauth/antigravity/complete", {
    method: "POST",
    cookie,
    body: JSON.stringify({ url: pasteUrl }),
  });
  check(
    "pasting the same callback URL again replays the connection",
    pasteAgain.status === 200 && pasteAgain.data?.connectionId === paste.data?.connectionId,
    pasteAgain.data
  );
  const pasteAfterLoopback = await json("/api/oauth/antigravity/complete", {
    method: "POST",
    cookie,
    body: JSON.stringify({ url: redirectTo }),
  });
  check(
    "pasting a URL the loopback listener already completed replays the connection",
    pasteAfterLoopback.status === 200 && pasteAfterLoopback.data?.ok === true && typeof pasteAfterLoopback.data?.connectionId === "string",
    pasteAfterLoopback.data
  );
  const pasteState = new URL(pasteUrl).searchParams.get("state") ?? "";
  const storedOutcome = db
    .query("SELECT connection_id FROM oauth_outcomes WHERE state = ?")
    .get(pasteState) as { connection_id: string | null } | null;
  check(
    "spent oauth state keeps its outcome in the database across restarts",
    storedOutcome?.connection_id === paste.data?.connectionId,
    storedOutcome
  );
  const pastedStatus = await json(`/api/oauth/antigravity/status?state=${encodeURIComponent(pasteState)}`, { cookie });
  check("oauth status of a pasted sign-in reads ok", pastedStatus.data?.status === "ok", pastedStatus.data);
  const staleUrl = new URL(pasteUrl);
  staleUrl.searchParams.set("state", "state-from-an-older-attempt");
  const pasteStale = await json("/api/oauth/antigravity/complete", {
    method: "POST",
    cookie,
    body: JSON.stringify({ url: staleUrl.toString() }),
  });
  check(
    "pasting a callback from another attempt explains the mismatch",
    pasteStale.status === 400 && String(pasteStale.data?.message).includes("does not belong to the current sign-in"),
    pasteStale.data
  );
  const staleStatus = await json("/api/oauth/antigravity/status?state=state-from-an-older-attempt", { cookie });
  check("oauth status of an unknown state reads expired", staleStatus.data?.status === "expired", staleStatus.data);

  const agConn = db
    .query("SELECT data FROM provider_connections WHERE provider = 'antigravity' LIMIT 1")
    .get() as { data: string } | null;
  check("antigravity project stored", !!agConn && JSON.parse(agConn.data).project === "mock-project", agConn && JSON.parse(agConn.data));

  const chat = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "antigravity/gemini-4-hydrogen", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "antigravity chat JSON aggregated",
    chat.status === 200 && chat.data?.choices?.[0]?.message?.content === "pong-antigravity",
    chat.data
  );
  check(
    "antigravity usage carried",
    chat.data?.usage?.prompt_tokens === 6 && chat.data?.usage?.completion_tokens === 2 && chat.data?.usage?.prompt_tokens_details?.cached_tokens === 1,
    chat.data?.usage
  );

  const chatClaude = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "antigravity/claude-sonnet-5-5", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "antigravity claude chat resolves the entity",
    chatClaude.status === 200 && chatClaude.data?.choices?.[0]?.message?.content === "pong-antigravity",
    chatClaude.data
  );
  check(
    "antigravity claude chat labels the trajectory",
    chatClaude.data?.usage?.prompt_tokens === 6,
    chatClaude.data?.usage
  );

  // Plans grant individual effort tiers: this mock account has Opus only at
  // high, so the base id (medium) must resolve to the granted tier.
  const chatOpus = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "antigravity/claude-opus-5-5", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "antigravity base claude id routes to the granted effort tier",
    chatOpus.status === 200 && chatOpus.data?.choices?.[0]?.message?.content === "pong-antigravity",
    chatOpus.data
  );

  // The same account without the Claude family: the opaque Cloud Code 404 must
  // be answered with the account's real grant list.
  await fetch(`${MOCK_BASE}/__ag-claude`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  const chatUngranted = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "antigravity/claude-sonnet-5-5", messages: [{ role: "user", content: "ping" }] }),
  });
  const ungrantedMessage = String(chatUngranted.data?.error?.message ?? "");
  check(
    "an ungranted claude family error names the granted models",
    chatUngranted.status === 404 &&
      ungrantedMessage.includes("Requested entity was not found") &&
      ungrantedMessage.includes("gemini-4-argon-high") &&
      !ungrantedMessage.includes("chat_20706"),
    chatUngranted.data
  );
  // Newer projects list some generations under a "-tiered" entity name; the
  // catalog id must resolve onto it and the effort rides along.
  const chatTiered = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "antigravity/gemini-3.8-flash", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "antigravity tiered entity families adapt the configured id",
    chatTiered.status === 200 && chatTiered.data?.choices?.[0]?.message?.content === "pong-antigravity",
    chatTiered.data
  );
  // Qoder and MCP bridges send full JSON Schema in tool parameters; Cloud Code
  // rejects keywords its Schema proto does not define, so they are stripped.
  const chatTools = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({
      model: "antigravity/gemini-4-hydrogen",
      messages: [{ role: "user", content: "ping" }],
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a file",
            parameters: {
              $schema: "http://json-schema.org/draft-07/schema#",
              type: "object",
              additionalProperties: false,
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        },
      ],
    }),
  });
  check(
    "antigravity chat accepts Qoder-style tool schemas",
    chatTools.status === 200 && chatTools.data?.choices?.[0]?.message?.content === "pong-antigravity",
    chatTools.data
  );
  await fetch(`${MOCK_BASE}/__ag-claude`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });

  // 9router parity: an account that never ran the Antigravity IDE has no Cloud
  // Code project, so the sign-in has to provision one through onboardUser.
  const modeSwitch = await fetch(`${MOCK_BASE}/__ag-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "onboard" }),
  });
  check("mock switches to the no-project account", modeSwitch.status === 200, modeSwitch.status);
  const startOnboard = await json("/api/oauth/antigravity/start", { method: "POST", cookie });
  const authorizeOnboard = await fetch(startOnboard.data.url, { redirect: "manual" });
  const onboardRedirect = authorizeOnboard.headers.get("location") ?? "";
  check(
    "onboarding sign-in reaches the loopback callback",
    authorizeOnboard.status === 302 && onboardRedirect.startsWith(startOnboard.data.redirectUri),
    { status: authorizeOnboard.status, onboardRedirect: onboardRedirect.slice(0, 120) }
  );
  const onboardCallback = await fetch(onboardRedirect);
  check("onboarding sign-in completes", onboardCallback.status === 200, onboardCallback.status);
  const onboardState = new URL(onboardRedirect).searchParams.get("state") ?? "";
  const onboardOutcome = db
    .query("SELECT connection_id, error FROM oauth_outcomes WHERE state = ?")
    .get(onboardState) as { connection_id: string | null; error: string | null } | null;
  const onboardConn = onboardOutcome?.connection_id
    ? (db
        .query("SELECT data, test_status, last_error FROM provider_connections WHERE id = ?")
        .get(onboardOutcome.connection_id) as { data: string; test_status: string; last_error: string | null } | null)
    : null;
  const onboardData = onboardConn ? JSON.parse(onboardConn.data) : {};
  check(
    "a project-less account is onboarded instead of rejected",
    !!onboardConn &&
      onboardConn.test_status === "ok" &&
      onboardData.project === "onboard-project" &&
      onboardData.account === "ag-user@example.com",
    { outcome: onboardOutcome, status: onboardConn?.test_status, data: onboardData }
  );
  const agStats = (await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any;
  check("onboarding called onboardUser once", agStats.antigravityOnboardCalls === 1, agStats.antigravityOnboardCalls);
  await fetch(`${MOCK_BASE}/__ag-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "ready" }),
  });

  const agFirst = db
    .query("SELECT id FROM provider_connections WHERE provider = 'antigravity' ORDER BY created_at ASC LIMIT 1")
    .get() as { id: string } | null;
  const quotaRefresh = await json("/api/usage/quota/refresh", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: agFirst?.id }),
  });
  check("antigravity quota refresh reads the summary", quotaRefresh.data?.synced === 1, quotaRefresh.data);
  const quotaList = await json("/api/usage/quota", { cookie });
  const agItem = (quotaList.data?.items ?? []).find((i: any) => i.id === agFirst?.id);
  const agWindows = agItem?.providerQuota?.windows ?? [];
  check(
    "antigravity quota shows 5h and weekly family windows",
    agWindows.length === 3 &&
      agWindows.some((w: any) => w.label === "Gemini 4 Argon (5h)" && w.usedPercent === 50) &&
      agWindows.some((w: any) => w.label === "Gemini 4 Argon (Weekly)" && w.usedPercent === 10) &&
      agWindows.some((w: any) => w.label === "Claude & GPT (5h)" && w.usedPercent === 100),
    agWindows
  );
  check("antigravity quota plan comes from loadCodeAssist", agItem?.providerQuota?.plan === "Pro", agItem?.providerQuota);

  // A Pro account the Claude family is not granted to yet: available models
  // carry no claude entries, so the summary's Claude bucket must stay hidden.
  await fetch(`${MOCK_BASE}/__ag-claude`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  await json("/api/usage/quota/refresh", { method: "POST", cookie, body: JSON.stringify({ id: agFirst?.id }) });
  const noClaudeList = await json("/api/usage/quota", { cookie });
  const noClaudeItem = (noClaudeList.data?.items ?? []).find((i: any) => i.id === agFirst?.id);
  const noClaudeWindows = noClaudeItem?.providerQuota?.windows ?? [];
  check(
    "antigravity hides families the account has no models for",
    noClaudeWindows.length === 2 && noClaudeWindows.every((w: any) => !String(w.label).includes("Claude")),
    noClaudeWindows
  );
  const grantedNote = String(noClaudeItem?.providerQuota?.note ?? "");
  check(
    "antigravity quota note lists the granted models",
    /Granted models: .*gemini-4-argon-high/.test(grantedNote) && !grantedNote.includes("chat_20706"),
    grantedNote
  );
  // Grants are per account: when the first account lacks the family, the chat
  // must fall through to the connected account that is granted it.
  const chatFallthrough = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "antigravity/claude-sonnet-5-5", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "a chat falls through to the antigravity account granted the model",
    chatFallthrough.status === 200 && chatFallthrough.data?.choices?.[0]?.message?.content === "pong-antigravity",
    chatFallthrough.data
  );
  await Bun.sleep(200);
  const fallthroughRow = db
    .query("SELECT connection_id FROM usage_history ORDER BY id DESC LIMIT 1")
    .get() as { connection_id: string | null } | null;
  check(
    "the fallthrough chat is served by the account that holds the grant",
    !!onboardOutcome?.connection_id && fallthroughRow?.connection_id === onboardOutcome.connection_id,
    { served: fallthroughRow, onboard: onboardOutcome?.connection_id }
  );
  await fetch(`${MOCK_BASE}/__ag-claude`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });

  // A sign-in Google refuses to provision keeps the account (project-less,
  // test_status failed); chat-time healing must resolve and persist the
  // project instead of failing until a manual reconnect.
  await fetch(`${MOCK_BASE}/__ag-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "refuse" }),
  });
  const startRefused = await json("/api/oauth/antigravity/start", { method: "POST", cookie });
  const authorizeRefused = await fetch(startRefused.data.url, { redirect: "manual" });
  const refusedRedirect = authorizeRefused.headers.get("location") ?? "";
  const refusedCallback = await fetch(refusedRedirect);
  check("a refused onboarding still completes the sign-in", refusedCallback.status === 200, refusedCallback.status);
  const refusedState = new URL(refusedRedirect).searchParams.get("state") ?? "";
  const refusedOutcome = db
    .query("SELECT connection_id, error FROM oauth_outcomes WHERE state = ?")
    .get(refusedState) as { connection_id: string | null; error: string | null } | null;
  const refusedConnRow = refusedOutcome?.connection_id
    ? (db
        .query("SELECT data, test_status, last_error FROM provider_connections WHERE id = ?")
        .get(refusedOutcome.connection_id) as { data: string; test_status: string; last_error: string | null } | null)
    : null;
  check(
    "a project-less sign-in keeps the account for a later retry",
    !!refusedConnRow &&
      refusedConnRow.test_status === "failed" &&
      !JSON.parse(refusedConnRow.data).project &&
      /Cloud Code project/.test(String(refusedConnRow.last_error)),
    { outcome: refusedOutcome, conn: refusedConnRow }
  );
  if (refusedOutcome?.connection_id) {
    await fetch(`${MOCK_BASE}/__ag-mode`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "ready" }),
    });
    // Pin routing to the project-less account: every other one steps aside.
    const rwAg = new Database(join(DATA_DIR, "9r-lite.sqlite"));
    rwAg.run("UPDATE provider_connections SET is_active = 0 WHERE provider = 'antigravity' AND id != ?", [
      refusedOutcome.connection_id,
    ]);
    rwAg.close();
    const loadCallsBefore = ((await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any).antigravityLoadCalls;
    const healed = await json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${plaintextKey}` },
      body: JSON.stringify({ model: "antigravity/gemini-4-hydrogen", messages: [{ role: "user", content: "ping" }] }),
    });
    check(
      "a project-less account is provisioned on first chat use",
      healed.status === 200 && healed.data?.choices?.[0]?.message?.content === "pong-antigravity",
      healed.data
    );
    await Bun.sleep(200);
    const healedRow = db
      .query("SELECT connection_id FROM usage_history ORDER BY id DESC LIMIT 1")
      .get() as { connection_id: string | null } | null;
    check(
      "the healed account serves the chat",
      healedRow?.connection_id === refusedOutcome.connection_id,
      { served: healedRow, healed: refusedOutcome.connection_id }
    );
    const healedConn = db
      .query("SELECT data, test_status, last_error FROM provider_connections WHERE id = ?")
      .get(refusedOutcome.connection_id) as { data: string; test_status: string; last_error: string | null } | null;
    const healedStats = (await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any;
    check(
      "the provisioned project is persisted and marked healthy",
      !!healedConn &&
        JSON.parse(healedConn.data).project === "mock-project" &&
        healedConn.test_status === "ok" &&
        healedConn.last_error === null &&
        healedStats.antigravityLoadCalls === loadCallsBefore + 1,
      { conn: healedConn, loadCalls: { before: loadCallsBefore, after: healedStats.antigravityLoadCalls } }
    );
    const healedAgain = await json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${plaintextKey}` },
      body: JSON.stringify({ model: "antigravity/gemini-4-hydrogen", messages: [{ role: "user", content: "ping" }] }),
    });
    check(
      "the healed account keeps serving without re-provisioning",
      healedAgain.status === 200 &&
        ((await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any).antigravityLoadCalls === healedStats.antigravityLoadCalls,
      healedAgain.data
    );
    const rwAgRestore = new Database(join(DATA_DIR, "9r-lite.sqlite"));
    rwAgRestore.run("UPDATE provider_connections SET is_active = 1 WHERE provider = 'antigravity'");
    rwAgRestore.close();
  }

  // One account that cannot be prepared must not mask another account's real
  // answer about the model: the grant list explains the 404, the local 502 is
  // just one broken connection.
  await fetch(`${MOCK_BASE}/__ag-claude`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  await fetch(`${MOCK_BASE}/__ag-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "refuse" }),
  });
  const unmaskedSink = new Database(join(DATA_DIR, "9r-lite.sqlite"));
  // The onboarding account always holds Claude in the mock; step it aside so
  // the only possible outcomes are grant 404s and the broken prep.
  unmaskedSink.run("UPDATE provider_connections SET is_active = 0 WHERE id = ?", [onboardOutcome?.connection_id ?? ""]);
  unmaskedSink.close();
  const startUnhealed = await json("/api/oauth/antigravity/start", { method: "POST", cookie });
  const authorizeUnhealed = await fetch(startUnhealed.data.url, { redirect: "manual" });
  const unhealedCallback = await fetch(authorizeUnhealed.headers.get("location") ?? "");
  check("a second refused sign-in completes", unhealedCallback.status === 200, unhealedCallback.status);
  const masked = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "antigravity/claude-sonnet-5-5", messages: [{ role: "user", content: "ping" }] }),
  });
  const maskedMessage = String(masked.data?.error?.message ?? "");
  check(
    "a broken account does not mask another account's grant message",
    masked.status === 404 && /granted only/.test(maskedMessage) && !/Cloud Code project/.test(maskedMessage),
    { status: masked.status, maskedMessage }
  );
  const unmaskedRestore = new Database(join(DATA_DIR, "9r-lite.sqlite"));
  unmaskedRestore.run("UPDATE provider_connections SET is_active = 1 WHERE id = ?", [onboardOutcome?.connection_id ?? ""]);
  unmaskedRestore.close();
  await fetch(`${MOCK_BASE}/__ag-claude`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  await fetch(`${MOCK_BASE}/__ag-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "ready" }),
  });
}

// ---------------------------------------------------------------- M2: usage routing graph data
{
  await Bun.sleep(300);
  const summary = await json("/api/usage/summary?range=24h", { cookie });
  const routes = summary.data?.routes;
  const codexRoute = (routes?.connections ?? []).find((r: any) => r.provider === "codex");
  check(
    "routing graph lists per-connection traffic",
    !!codexRoute && codexRoute.requests === codexChats && codexRoute.errors === 0,
    { expected: codexChats, codexRoute, connections: routes?.connections?.length }
  );
  check(
    "routing graph total matches totals",
    routes?.totalRequests === summary.data?.totals?.requests,
    { routes: routes?.totalRequests, totals: summary.data?.totals?.requests }
  );
  const compatibleTop = (summary.data?.byModel ?? []).find((m: any) => m.provider === "openai-compatible");
  check(
    "top models show the endpoint prefix for compatible rows",
    !!compatibleTop && String(compatibleTop.model).startsWith("e2e/"),
    summary.data?.byModel
  );
  const history = await json("/api/usage/history?limit=50", { cookie });
  const compatibleHistory = (history.data?.items ?? []).find(
    (h: any) => h.provider === "openai-compatible" && h.rawModel === "mock-1"
  );
  check(
    "usage history shows the prefixed model with the bare upstream id kept",
    !!compatibleHistory && compatibleHistory.model === "e2e/mock-1",
    compatibleHistory
  );
  const today = await json("/api/usage/summary?range=today&tz=-420", { cookie });
  check(
    "usage today range counts requests from the viewer's local day",
    today.status === 200 &&
      today.data?.range === "today" &&
      Number(today.data?.totals?.requests) > 0 &&
      Number(today.data?.totals?.requests) <= Number(summary.data?.totals?.requests),
    { today: today.data?.totals, last24h: summary.data?.totals }
  );
}

// ---------------------------------------------------------------- M3: sticky account rotation
{
  const limit = await json("/api/settings", {
    method: "PATCH",
    cookie,
    body: JSON.stringify({ stickyLimit: 2, evenUsage: false }),
  });
  check("sticky limit saved", limit.data?.stickyLimit === 2 && limit.data?.evenUsage === false, limit.data);
  {
    // Earlier successful requests left sticky counters behind; start clean.
    const rw = new Database(join(DATA_DIR, "9r-lite.sqlite"));
    rw.run("DELETE FROM sticky_state WHERE provider = 'openai-compatible' AND model = 'mock-1'");
    rw.close();
  }

  const second = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E sticky B", baseUrl: `${MOCK_BASE}/v1`, apiKey: "test-key", prefix: "e2e" }),
  });
  const secondId = second.data?.item?.id ?? "";
  check("second openai-compatible connection added", second.status === 201 && !!secondId, second.data);

  const before = db.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM usage_history").get() as { maxId: number };
  let stickyChatsOk = true;
  for (let i = 0; i < 3; i++) {
    const r = await json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${plaintextKey}` },
      body: JSON.stringify({ model: "openai-compatible/mock-1", messages: [{ role: "user", content: "ping" }] }),
    });
    if (r.status !== 200) stickyChatsOk = false;
  }
  check("sticky test chats routed", stickyChatsOk);

  await Bun.sleep(200);
  const served = db
    .query("SELECT connection_id FROM usage_history WHERE id > ? ORDER BY id ASC")
    .all(before.maxId) as { connection_id: string | null }[];
  const stickyRow = db
    .query("SELECT connection_id, hits FROM sticky_state WHERE provider = 'openai-compatible' AND model = 'mock-1'")
    .get() as any;
  check(
    "sticky serves two requests on one account then rotates",
    served.length === 3 &&
      served[0].connection_id === served[1].connection_id &&
      served[2].connection_id === secondId,
    served
  );
  check("sticky state tracks the current account", stickyRow?.connection_id === secondId, stickyRow);

  await json("/api/settings", { method: "PATCH", cookie, body: JSON.stringify({ stickyLimit: 3, evenUsage: true }) });
  await json(`/api/connections/${secondId}`, { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M3b: sequential key groups
{
  const dead = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E seq A", baseUrl: `${MOCK_BASE}/seq/v1`, apiKey: "seq-dead-key", prefix: "seqe2e" }),
  });
  const live = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E seq B", baseUrl: `${MOCK_BASE}/seq/v1`, apiKey: "test-key", prefix: "seqe2e" }),
  });
  const deadId = dead.data?.item?.id ?? "";
  const liveId = live.data?.item?.id ?? "";
  check("sequential pair created", dead.status === 201 && live.status === 201 && !!deadId && !!liveId, { dead: dead.data, live: live.data });

  const toggled = await json("/api/connections/sequential", {
    method: "POST",
    cookie,
    body: JSON.stringify({ ids: [deadId, liveId], sequential: true }),
  });
  const listAfter = await json("/api/connections", { cookie });
  const deadRow = (listAfter.data?.items ?? []).find((item: any) => item.id === deadId);
  const liveRow = (listAfter.data?.items ?? []).find((item: any) => item.id === liveId);
  check(
    "sequential toggle marks every key in the group",
    toggled.status === 200 && toggled.data?.updated === 2 && !!deadRow?.sequential && !!liveRow?.sequential,
    { toggled: toggled.data, dead: deadRow?.sequential, live: liveRow?.sequential }
  );

  const seqChat = () =>
    json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${plaintextKey}` },
      body: JSON.stringify({ model: "seqe2e/mock-1", messages: [{ role: "user", content: "ping" }] }),
    });
  const usageAfter = (maxId: number) =>
    db
      .query("SELECT connection_id, status FROM usage_history WHERE id > ? ORDER BY id ASC")
      .all(maxId) as { connection_id: string | null; status: string }[];

  const seqBefore = db.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM usage_history").get() as { maxId: number };
  const served = await seqChat();
  await Bun.sleep(200);
  const seqRows = usageAfter(seqBefore.maxId);
  check(
    "an exhausted key fails over to the next in the same request",
    served.status === 200 &&
      served.data?.choices?.[0]?.message?.content === "pong" &&
      seqRows.length === 2 &&
      seqRows[0].connection_id === deadId &&
      seqRows[0].status === "error" &&
      seqRows[1].connection_id === liveId &&
      seqRows[1].status === "ok",
    { status: served.status, rows: seqRows }
  );
  const deadCooling = (await json("/api/connections", { cookie })).data?.items?.find((item: any) => item.id === deadId);
  check(
    "the exhausted sequential key is switched off",
    typeof deadCooling?.rateLimitedUntil === "number" && deadCooling.rateLimitedUntil - Date.now() > 10 * 60_000,
    deadCooling
  );

  const againBefore = db.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM usage_history").get() as { maxId: number };
  const servedAgain = await seqChat();
  await Bun.sleep(200);
  const againRows = usageAfter(againBefore.maxId);
  check(
    "later requests skip the resting key without touching it",
    servedAgain.status === 200 &&
      againRows.length === 1 &&
      againRows[0].connection_id === liveId &&
      againRows[0].status === "ok",
    againRows
  );

  await json("/api/connections/sequential", {
    method: "POST",
    cookie,
    body: JSON.stringify({ ids: [deadId, liveId], sequential: false }),
  });
  for (const id of [deadId, liveId]) if (id) await json(`/api/connections/${id}`, { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M1: key allowlist
let restrictedKeyId = "";
{
  const restricted = await json("/api/keys", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "E2E restricted", accessRestricted: true, accessAllow: ["other-model"] }),
  });
  check(
    "restricted key created",
    restricted.status === 201 && restricted.data?.item?.accessRestricted === true,
    restricted.data?.item
  );
  restrictedKeyId = restricted.data?.item?.id ?? "";
  const rk = restricted.data?.key as string;

  const denied = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${rk}` },
    body: JSON.stringify({ model: "e2e/mock-1", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "allowlist blocks other models",
    denied.status === 403 && denied.data?.error?.code === "model_not_allowed",
    denied.data
  );

  const filtered = await json("/v1/models", { headers: { authorization: `Bearer ${rk}` } });
  check("models filtered by allowlist", Array.isArray(filtered.data?.data) && filtered.data.data.length === 0, filtered.data);

  await json(`/api/keys/${restrictedKeyId}`, {
    method: "PATCH",
    cookie,
    body: JSON.stringify({ accessAllow: ["e2e/mock-1"] }),
  });
  const allowed = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${rk}` },
    body: JSON.stringify({ model: "e2e/mock-1", messages: [{ role: "user", content: "ping" }] }),
  });
  check("allowlist patch opens the model", allowed.status === 200 && allowed.data?.choices?.[0]?.message?.content === "pong", allowed.data);

  await json(`/api/keys/${restrictedKeyId}`, {
    method: "PATCH",
    cookie,
    body: JSON.stringify({ accessAllow: ["e2e/mock-1"] }),
  });
  const partiallyAllowedCombo = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${rk}` },
    body: JSON.stringify({ model: "e2e-combo", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "allowlist rejects combos containing a disallowed target",
    partiallyAllowedCombo.status === 403 && partiallyAllowedCombo.data?.error?.code === "model_not_allowed",
    partiallyAllowedCombo.data
  );
}

// ---------------------------------------------------------------- M1: custom node
const node = await json("/api/nodes", {
  method: "POST",
  cookie,
  body: JSON.stringify({ type: "openai", name: "E2E node", prefix: "e2enode", baseUrl: `${MOCK_BASE}/v1`, apiKey: "test-key" }),
});
check("node created", node.status === 201, node.data);
{
  const viaNode = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "e2enode/mock-1", messages: [{ role: "user", content: "ping" }] }),
  });
  check("node prefix routes", viaNode.status === 200 && viaNode.data?.choices?.[0]?.message?.content === "pong", viaNode.data);
}

// ---------------------------------------------------------------- M1: pricing override → cost
{
  const pricing = await json("/api/pricing", {
    method: "PUT",
    cookie,
    body: JSON.stringify({
      provider: "openai-compatible",
      model: "mock-1",
      inputMicroPerMtok: 1_000_000,
      outputMicroPerMtok: 1_000_000,
      cachedInputMicroPerMtok: 0,
    }),
  });
  check("pricing override saved", pricing.status === 200, pricing.data);

  const priced = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "openai-compatible/mock-1", messages: [{ role: "user", content: "price me" }] }),
  });
  check("priced chat routed", priced.status === 200, priced.status);
  await Bun.sleep(300);
  const costRow = db
    .query("SELECT cost_micro, endpoint FROM usage_history WHERE model = 'mock-1' ORDER BY id DESC LIMIT 1")
    .get() as any;
  check("usage row carries cost", Number(costRow?.cost_micro) > 0 && costRow?.endpoint === "/v1/chat/completions", costRow);

  await json("/api/pricing/openai-compatible/mock-1", { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M3: request details
{
  await Bun.sleep(300);
  const recent = await json("/api/logs/recent?limit=1", { cookie });
  const lastId = recent.data?.items?.[0]?.id;
  const detail = await json(`/api/logs/requests/${lastId}`, { cookie });
  const attempts = detail.data?.item?.details ?? [];
  check(
    "request details stored for an attempt",
    detail.status === 200 &&
      attempts.length >= 1 &&
      typeof attempts[0]?.data?.url === "string" &&
      attempts[0].data.url.includes(MOCK_BASE_URL.host),
    detail.data
  );
  const failed = db.query("SELECT COUNT(*) AS n FROM request_details WHERE status = 'error'").get() as any;
  check("request details include failures", Number(failed.n) > 0, failed);
  const missing = await json("/api/logs/requests/999999", { cookie });
  check("request details 404 for an unknown id", missing.status === 404, missing.status);
}

// ---------------------------------------------------------------- M3: model overrides
{
  const save = await json("/api/model-states", {
    method: "PATCH",
    cookie,
    body: JSON.stringify({ provider: "anthropic", model: "claude-sonnet-5-5", overrides: { temperature: 0.3, top_p: 0.5 } }),
  });
  check(
    "model overrides saved",
    save.data?.item?.overrides?.temperature === 0.3 && save.data?.item?.overrides?.top_p === 0.5,
    save.data
  );

  const catalog = await json("/api/models", { cookie });
  const anthropicCatalog = (catalog.data?.providers ?? []).find((p: any) => p.provider === "anthropic");
  const modelEntry = anthropicCatalog?.models?.find((m: any) => m.id === "claude-sonnet-5-5");
  check("catalog exposes model overrides", modelEntry?.overrides?.temperature === 0.3, modelEntry);

  const routed = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "overridden model still routes",
    routed.status === 200 && routed.data?.choices?.[0]?.message?.content === "pong-claude",
    routed.data
  );

  const cleared = await json("/api/model-states", {
    method: "PATCH",
    cookie,
    body: JSON.stringify({ provider: "anthropic", model: "claude-sonnet-5-5", overrides: {} }),
  });
  check(
    "model overrides clear",
    !!cleared.data?.item?.overrides && Object.keys(cleared.data.item.overrides).length === 0,
    cleared.data
  );
}

// ---------------------------------------------------------------- M4: provider quota
{
  const quota = await json("/api/usage/quota", { cookie });
  const kiroRow = (quota.data?.items ?? []).find((r: any) => r.provider === "kiro");
  check(
    "quota rows say which connections support provider usage",
    !!kiroRow && kiroRow.quotaSupported === true && kiroRow.authType === "oauth",
    kiroRow
  );

  const freePiQuotaImport = await json("/api/import/free-pi", { method: "POST", cookie });
  const freePiQuotaId = freePiQuotaImport.data?.item?.id ?? "";
  const [openRouterQuotaCreate, groqQuotaCreate] = await Promise.all(
    ["openrouter", "groq"].map((provider) =>
      json("/api/connections", {
        method: "POST",
        cookie,
        body: JSON.stringify({ provider, apiKey: `${provider}-quota-key` }),
      })
    )
  );
  const quotaAccountIds = [freePiQuotaId, openRouterQuotaCreate.data?.item?.id ?? "", groqQuotaCreate.data?.item?.id ?? ""];
  check(
    "Free-Pi/OpenRouter/Groq quota test connections added",
    freePiQuotaImport.status === 201 && openRouterQuotaCreate.status === 201 && groqQuotaCreate.status === 201,
    [freePiQuotaImport, openRouterQuotaCreate, groqQuotaCreate]
  );

  const quotaRowsBefore = await json("/api/usage/quota", { cookie });
  const freePiQuotaBefore = (quotaRowsBefore.data?.items ?? []).find((r: any) => r.id === quotaAccountIds[0]);
  const openRouterQuotaBefore = (quotaRowsBefore.data?.items ?? []).find((r: any) => r.id === quotaAccountIds[1]);
  const groqQuotaBefore = (quotaRowsBefore.data?.items ?? []).find((r: any) => r.id === quotaAccountIds[2]);
  check(
    "Free-Pi and OpenRouter quota APIs are supported and Groq explains its limitation",
    freePiQuotaBefore?.quotaSupported === true &&
      openRouterQuotaBefore?.quotaSupported === true &&
      groqQuotaBefore?.quotaSupported === true &&
      String(groqQuotaBefore?.quotaNote).toLowerCase().includes("rate-limit headers"),
    { freePiQuotaBefore, openRouterQuotaBefore, groqQuotaBefore }
  );

  for (const id of quotaAccountIds.slice(0, 2)) {
    const res = await json("/api/usage/quota/refresh", { method: "POST", cookie, body: JSON.stringify({ id }) });
    check(`quota refresh returns account values for ${id}`, res.status === 200 && res.data?.synced === 1, res.data);
  }
  const quotaRowsAfter = await json("/api/usage/quota", { cookie });
  const freePiQuota = (quotaRowsAfter.data?.items ?? []).find((r: any) => r.id === quotaAccountIds[0]);
  const openRouterQuota = (quotaRowsAfter.data?.items ?? []).find((r: any) => r.id === quotaAccountIds[1]);
  check(
    "Free-Pi quota shows exact remaining daily credits and USD",
    freePiQuota?.providerQuota?.windows?.some((w: any) => w.id === "daily_credits" && w.remaining === 3500 && w.limit === 4000 && w.unit === "credits") &&
      freePiQuota?.providerQuota?.windows?.some((w: any) => w.id === "daily_usd" && w.remaining === 0.21 && w.limit === 0.3 && w.unit === "USD"),
    freePiQuota?.providerQuota
  );
  check(
    "OpenRouter quota shows exact remaining credits",
    openRouterQuota?.providerQuota?.windows?.some((w: any) => w.id === "credits" && w.remaining === 14.5 && w.limit === 20 && w.unit === "USD"),
    openRouterQuota?.providerQuota
  );

  const freePiInference = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ provider: "free-pi", apiKey: "test-key" }),
  });
  const freePiInferenceId = freePiInference.data?.item?.id ?? "";
  const inferenceRowsBefore = await json("/api/usage/quota", { cookie });
  const freePiInferenceRow = (inferenceRowsBefore.data?.items ?? []).find((r: any) => r.id === freePiInferenceId);
  const freePiStatsBefore = (await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any;
  const freePiInferenceRefresh = await json("/api/usage/quota/refresh", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: freePiInferenceId }),
  });
  const freePiStatsAfter = (await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any;
  check(
    "inference API keys explain quota is not available and keep gateway counters",
    freePiInferenceRow?.quotaSupported === false &&
      String(freePiInferenceRow?.quotaNote).includes("does not provide quota details for inference API keys") &&
      freePiInferenceRow?.providerQuota === null &&
      typeof freePiInferenceRow?.requestsToday === "number",
    freePiInferenceRow
  );
  check(
    "quota refresh skips inference keys without calling the CLI account API",
    freePiInferenceRefresh.status === 200 &&
      freePiInferenceRefresh.data?.skipped === 1 &&
      JSON.stringify(freePiStatsBefore?.quotaPaths) === JSON.stringify(freePiStatsAfter?.quotaPaths),
    { refresh: freePiInferenceRefresh.data, before: freePiStatsBefore?.quotaPaths, after: freePiStatsAfter?.quotaPaths }
  );
  await json(`/api/connections/${freePiInferenceId}`, { method: "DELETE", cookie });

  const groqKey = await json("/api/keys", { method: "POST", cookie, body: JSON.stringify({ name: "E2E Groq quota" }) });
  const groqChat = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${groqKey.data?.key}` },
    body: JSON.stringify({ model: "groq/mock-groq", messages: [{ role: "user", content: "quota test" }] }),
  });
  const groqSynced = await json("/api/usage/quota/refresh", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: quotaAccountIds[2] }),
  });
  const groqQuotaAfter = await json("/api/usage/quota", { cookie });
  const groqQuotaRow = (groqQuotaAfter.data?.items ?? []).find((r: any) => r.id === quotaAccountIds[2]);
  const groqWindow = groqQuotaRow?.providerQuota?.windows?.find((w: any) => w.id === "requests");
  check(
    "Groq live model response headers expose exact remaining daily requests and TPM",
    groqChat.status === 200 && groqSynced.data?.synced === 1 &&
      groqWindow?.remaining === 14370 && groqWindow?.limit === 14400 && groqWindow?.unit === "requests" &&
      groqQuotaRow?.providerQuota?.windows?.some((w: any) => w.id === "tokens" && w.remaining === 17997 && w.limit === 18000),
    { groqChat: groqChat.status, groqSynced, groqQuota: groqQuotaRow?.providerQuota }
  );
  await json(`/api/keys/${groqKey.data?.item?.id}`, { method: "DELETE", cookie });
  for (const id of quotaAccountIds) await json(`/api/connections/${id}`, { method: "DELETE", cookie });

  const refreshed = await json("/api/usage/quota/refresh", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: kiroRow?.id }),
  });
  check("quota refresh syncs one connection", refreshed.status === 200 && refreshed.data?.synced === 1, refreshed.data);

  const after = await json("/api/usage/quota", { cookie });
  const kiroAfter = (after.data?.items ?? []).find((r: any) => r.id === kiroRow?.id);
  const window = kiroAfter?.providerQuota?.windows?.[0];
  check(
    "provider usage endpoint read into a window",
    window?.usedPercent === 42 && window?.label === "Agentic requests" && kiroAfter?.providerQuota?.plan === "Pro",
    kiroAfter?.providerQuota
  );
  check(
    "quota window carries a future reset time",
    typeof window?.resetsAt === "number" && window.resetsAt > Date.now(),
    window
  );

  const badRefresh = await json("/api/usage/quota/refresh", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: "not-a-connection" }),
  });
  check("quota refresh 404s for an unknown connection", badRefresh.status === 404, badRefresh.status);
}

// ---------------------------------------------------------------- M4: qoder (PAT) chat + credits
{
  const created = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ provider: "qoder", apiKey: "qoder-pat-key" }),
  });
  const qoderId = created.data?.item?.id ?? "";
  check(
    "qoder connection added with its CLI gateway base",
    created.status === 201 && String(created.data?.item?.baseUrl).endsWith("/qsvr/v1"),
    created.data
  );

  const synced = await json(`/api/connections/${qoderId}/models`, { cookie });
  check(
    "qoder model sync reads the gateway model list",
    synced.status === 200 && (synced.data?.items ?? []).some((m: any) => m.id === "qoder-max"),
    synced.data
  );

  const qoderKey = await json("/api/keys", { method: "POST", cookie, body: JSON.stringify({ name: "E2E qoder" }) });
  const chat = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${qoderKey.data?.key}` },
    body: JSON.stringify({ model: "qoder/qoder-max", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "qoder chat is routed through the qoder gateway",
    chat.status === 200 && chat.data?.choices?.[0]?.message?.content === "pong-qoder",
    chat.data
  );

  const qoderRefresh = await json("/api/usage/quota/refresh", { method: "POST", cookie, body: JSON.stringify({ id: qoderId }) });
  const qoderRows = await json("/api/usage/quota", { cookie });
  const row = (qoderRows.data?.items ?? []).find((r: any) => r.id === qoderId);
  const credits = row?.providerQuota?.windows?.find((w: any) => w.id === "credits");
  check(
    "qoder credits quota shows the exact remaining balance",
    qoderRefresh.data?.synced === 1 &&
      row?.quotaSupported === true &&
      credits?.remaining === 1200 &&
      credits?.limit === 1500 &&
      credits?.used === 300 &&
      credits?.unit === "credits",
    row?.providerQuota
  );
  await json(`/api/keys/${qoderKey.data?.item?.id}`, { method: "DELETE", cookie });
  await json(`/api/connections/${qoderId}`, { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M4: provider presets
{
  const providers = await json("/api/providers", { cookie });
  const byId = new Map<string, any>((providers.data?.items ?? []).map((p: any) => [p.id, p] as [string, any]));
  const presets = ["coarena", "oneaiapikey", "mistral", "groq", "xai", "together", "fireworks", "cerebras", "perplexity", "moonshot", "qwen"];
  check(
    "api-key presets are registered and executable",
    presets.every((id) => byId.get(id)?.executable === true && byId.get(id)?.auth?.includes("apikey")),
    presets.filter((id) => byId.get(id)?.executable !== true)
  );
  check(
    "coarena preset carries its public model catalog",
    (byId.get("coarena")?.models ?? []).some((m: any) => m.id === "claude-fable-5"),
    (byId.get("coarena")?.models ?? []).length
  );
}

// ---------------------------------------------------------------- M4: bulk API keys
{
  const bulk = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      provider: "groq",
      name: "Bulk test",
      apiKeys: ["bulk-key-1", "bulk-key-2", "bulk-key-1", "  "],
    }),
  });
  const items = bulk.data?.items ?? [];
  check(
    "bulk create makes one connection per unique key",
    bulk.status === 201 && items.length === 2 && bulk.data?.item?.id === items[0]?.id,
    bulk.data
  );
  check(
    "bulk-created connections are numbered",
    items[0]?.name === "Bulk test #1" && items[1]?.name === "Bulk test #2",
    items.map((i: any) => i.name)
  );
  const removed = await Promise.all(
    items.map((i: any) => json(`/api/connections/${i.id}`, { method: "DELETE", cookie }))
  );
  check(
    "bulk-created connections can be removed",
    removed.every((r) => r.status === 200),
    removed.map((r) => r.status)
  );
}

// ---------------------------------------------------------------- M4: coarena quota
{
  const created = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ provider: "coarena", apiKeys: ["coarena-key-one"] }),
  });
  const coarenaId = created.data?.item?.id ?? "";
  const quotaBefore = await json("/api/usage/quota", { cookie });
  const rowBefore = (quotaBefore.data?.items ?? []).find((r: any) => r.id === coarenaId);
  check(
    "coarena api-key connections report quota support",
    rowBefore?.quotaSupported === true && rowBefore?.authType === "apikey" && rowBefore?.providerLabel === "Coarena",
    rowBefore
  );

  const refreshed = await json("/api/usage/quota/refresh", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: coarenaId }),
  });
  check("coarena quota refresh syncs", refreshed.status === 200 && refreshed.data?.synced === 1, refreshed.data);

  const after = await json("/api/usage/quota", { cookie });
  const row = (after.data?.items ?? []).find((r: any) => r.id === coarenaId);
  const spend = (row?.providerQuota?.windows ?? []).find((w: any) => w.id === "daily_spend");
  const reqs = (row?.providerQuota?.windows ?? []).find((w: any) => w.id === "daily_requests");
  check(
    "coarena daily spend window is read from /limits",
    row?.providerQuota?.error === null && spend?.usedPercent === 25 && spend?.label === "Daily spend",
    row?.providerQuota
  );
  check(
    "coarena daily request window and plan are read",
    reqs?.usedPercent === 15 && row?.providerQuota?.plan === "Free plan",
    row?.providerQuota
  );
  check(
    "coarena windows carry a reset time",
    typeof spend?.resetsAt === "number" && spend.resetsAt > Date.now(),
    spend
  );

  await json(`/api/connections/${coarenaId}`, { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M4: oneaiapikey quota
{
  const created = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ provider: "oneaiapikey", apiKeys: ["oneai-key"] }),
  });
  const oneId = created.data?.item?.id ?? "";
  check("oneaiapikey connection added", created.status === 201 && !!oneId, created.data);

  const refreshed = await json("/api/usage/quota/refresh", {
    method: "POST",
    cookie,
    body: JSON.stringify({ id: oneId }),
  });
  check("oneaiapikey quota refresh syncs", refreshed.status === 200 && refreshed.data?.synced === 1, refreshed.data);

  const after = await json("/api/usage/quota", { cookie });
  const row = (after.data?.items ?? []).find((r: any) => r.id === oneId);
  const credit = (row?.providerQuota?.windows ?? []).find((w: any) => w.id === "credit");
  check(
    "oneaiapikey credit window is read from the billing API",
    row?.quotaSupported === true &&
      row?.providerQuota?.error === null &&
      credit?.usedPercent === 25 &&
      credit?.label === "Credit used",
    row?.providerQuota
  );
  check(
    "oneaiapikey balance is shown as the plan line",
    row?.providerQuota?.plan === "$15.00 left of $20.00",
    row?.providerQuota
  );

  await json(`/api/connections/${oneId}`, { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M4: model sync
{
  const created = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "Sync test", baseUrl: `${MOCK_BASE}/v1`, apiKey: "test-key", prefix: "e2e" }),
  });
  const id = created.data?.item?.id ?? "";
  const models = await json(`/api/connections/${id}/models`, { cookie });
  const ids = (models.data?.items ?? []).map((m: any) => m.id);
  check(
    "models sync pulls the provider list",
    models.status === 200 && ids.includes("mock-1") && ids.includes("mock-claude") && typeof models.data?.syncedAt === "number",
    models.data
  );
  const list = await json("/api/connections", { cookie });
  const row = (list.data?.items ?? []).find((r: any) => r.id === id);
  check(
    "synced model count is stored on the connection",
    row?.syncedModels === 2 && row?.modelsSyncedAt === models.data?.syncedAt,
    row
  );

  const badConn = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "Sync fail", baseUrl: `${MOCK_BASE}/v1`, apiKey: "bad-key", prefix: "e2e" }),
  });
  const badModels = await json(`/api/connections/${badConn.data?.item?.id}/models`, { cookie });
  check(
    "model sync surfaces provider errors",
    badModels.status === 502 && badModels.data?.error === "probe_failed",
    badModels.data
  );

  await json(`/api/connections/${badConn.data?.item?.id}`, { method: "DELETE", cookie });
  await json(`/api/connections/${id}`, { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M4: tested models for combos
{
  const created = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "Picker test", baseUrl: `${MOCK_BASE}/v1`, apiKey: "test-key", prefix: "e2e" }),
  });
  const id = created.data?.item?.id ?? "";
  check("picker connection added", created.status === 201 && !!id, created.data);

  const before = await json("/api/connections/available-models", { cookie });
  check(
    "untested connection's models are not offered",
    before.status === 200 && !(before.data?.items ?? []).some((g: any) => g.connectionId === id),
    before.data
  );

  const tested = await json(`/api/connections/${id}/test`, { method: "POST", cookie });
  check("connection test passes for the picker", tested.status === 200 && tested.data?.ok === true, tested.data);

  const after = await json("/api/connections/available-models", { cookie });
  const group = (after.data?.items ?? []).find((g: any) => g.connectionId === id);
  check(
    "a passing test offers its live model list",
    group?.provider === "openai-compatible" &&
      Array.isArray(group?.models) &&
      group.models.includes("e2e/mock-1") &&
      group.models.includes("e2e/mock-claude"),
    group
  );

  const bad = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "Picker fail", baseUrl: `${MOCK_BASE}/v1`, apiKey: "bad-key", prefix: "e2e" }),
  });
  const badId = bad.data?.item?.id ?? "";
  const badTest = await json(`/api/connections/${badId}/test`, { method: "POST", cookie });
  check("a failing test reports 502", badTest.status === 502, badTest.data);
  const afterBad = await json("/api/connections/available-models", { cookie });
  check(
    "failed connection's models are not offered",
    !(afterBad.data?.items ?? []).some((g: any) => g.connectionId === badId),
    afterBad.data
  );

  await json(`/api/connections/${badId}`, { method: "DELETE", cookie });
  await json(`/api/connections/${id}`, { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M4: even key usage and quota skip
{
  const addConn = async (name: string) => {
    const res = await json("/api/connections", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name, baseUrl: `${MOCK_BASE}/v1`, apiKey: "test-key", prefix: "e2e" }),
    });
    return res.data?.item?.id ?? "";
  };
  const evenA = await addConn("Even A");
  const evenB = await addConn("Even B");
  check("even usage test connections added", !!evenA && !!evenB, { evenA, evenB });

  // The harness opens the database read-only; quota snapshots are injected
  // through a short-lived writable handle (WAL keeps both connections happy).
  const rw = new Database(join(DATA_DIR, "9r-lite.sqlite"));
  rw.run("PRAGMA busy_timeout = 3000");

  const chat = () =>
    json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${plaintextKey}` },
      body: JSON.stringify({ model: "openai-compatible/mock-1", messages: [{ role: "user", content: "ping" }] }),
    });

  const beforeEven = db.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM usage_history").get() as { maxId: number };
  let evenChatsOk = true;
  for (let i = 0; i < 3; i++) {
    const r = await chat();
    if (r.status !== 200) evenChatsOk = false;
  }
  check("even usage test chats routed", evenChatsOk);

  await Bun.sleep(200);
  const evenServed = db
    .query("SELECT connection_id FROM usage_history WHERE id > ? ORDER BY id ASC")
    .all(beforeEven.maxId) as { connection_id: string | null }[];
  check(
    "requests spread across the least-used keys",
    evenServed.length === 3 &&
      evenServed[0].connection_id === evenA &&
      evenServed[1].connection_id === evenB &&
      evenServed[2].connection_id === evenA,
    evenServed
  );

  const markExhausted = (connId: string) =>
    rw.run(
      `INSERT INTO quota_state (connection_id, provider, data, fetched_at, error)
       VALUES (?, 'openai-compatible', ?, ?, NULL)
       ON CONFLICT(connection_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at, error = NULL`,
      [
        connId,
        JSON.stringify({
          windows: [{ id: "daily_spend", label: "Daily spend", usedPercent: 100, resetsAt: Date.now() + 3_600_000 }],
        }),
        Date.now(),
      ]
    );

  markExhausted(evenA);
  const beforeSkip = db.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM usage_history").get() as { maxId: number };
  const skip = await chat();
  await Bun.sleep(200);
  const skipped = db
    .query("SELECT connection_id FROM usage_history WHERE id > ? ORDER BY id ASC")
    .all(beforeSkip.maxId) as { connection_id: string | null }[];
  check(
    "a key the provider reports as out of quota is skipped",
    skip.status === 200 && skipped.length === 1 && skipped[0].connection_id === evenB,
    { status: skip.status, skipped }
  );

  const all = await json("/api/connections", { cookie });
  const connIds = ((all.data?.items ?? []) as any[])
    .filter((r) => r.provider === "openai-compatible")
    .map((r) => r.id as string);
  for (const cid of connIds) markExhausted(cid);
  const blocked = await chat();
  check(
    "all keys out of quota answers quota_exhausted",
    blocked.status === 429 &&
      (blocked.data?.error?.code === "quota_exhausted" ||
        String(blocked.data?.error?.message).includes("out of quota")),
    blocked.data
  );

  for (const cid of connIds) rw.run("DELETE FROM quota_state WHERE connection_id = ?", [cid]);
  await json(`/api/connections/${evenA}`, { method: "DELETE", cookie });
  await json(`/api/connections/${evenB}`, { method: "DELETE", cookie });
  rw.close();
}

// ---------------------------------------------------------------- M4: quota-headroom ordering
{
  const settings = await json("/api/settings", { cookie });
  const connList = await json("/api/connections", { cookie });
  const previouslyActive = ((connList.data?.items ?? []) as any[])
    .filter((item) => item.provider === "openai-compatible" && item.isActive)
    .map((item) => item.id as string);
  for (const id of previouslyActive) {
    await json(`/api/connections/${id}`, { method: "PATCH", cookie, body: JSON.stringify({ isActive: false }) });
  }
  const add = async (name: string, priority: number) => {
    const res = await json("/api/connections", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name, baseUrl: `${MOCK_BASE}/v1`, apiKey: "test-key", prefix: "e2e", priority }),
    });
    const id = res.data?.item?.id as string;
    await json(`/api/connections/${id}`, { method: "PATCH", cookie, body: JSON.stringify({ priority }) });
    return id;
  };
  const quotaA = await add("Quota headroom A", 1);
  const quotaB = await add("Quota headroom B", 2);
  const quotaC = await add("Quota headroom C", 3);
  check("quota headroom test accounts added", !!quotaA && !!quotaB && !!quotaC, { quotaA, quotaB, quotaC });

  const rw = new Database(join(DATA_DIR, "9r-lite.sqlite"));
  const putQuota = (id: string, usedPercent: number, fetchedAt = Date.now(), resetsAt: number | null = Date.now() + 3_600_000) =>
    rw.run(
      `INSERT INTO quota_state (connection_id, provider, data, fetched_at, error)
       VALUES (?, 'openai-compatible', ?, ?, NULL)
       ON CONFLICT(connection_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at, error = NULL`,
      [id, JSON.stringify({ windows: [{ id: "day", label: "Day", usedPercent, resetsAt }] }), fetchedAt]
    );
  const previewIds = async () => {
    const res = await json(`/api/routing/preview?model=${encodeURIComponent("openai-compatible/mock-1")}`, { cookie });
    return ((res.data?.candidates ?? []) as any[])
      .filter((item) => item.provider === "openai-compatible")
      .map((item) => item.connectionId as string);
  };

  await json("/api/settings", { method: "PATCH", cookie, body: JSON.stringify({ quotaHeadroom: true, evenUsage: false }) });
  putQuota(quotaA, 80);
  putQuota(quotaB, 20);
  const byHeadroom = await previewIds();
  check("quota headroom orders fresh snapshots above configured priority", byHeadroom[0] === quotaB && byHeadroom[1] === quotaA, byHeadroom);

  const beforeChat = db.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM usage_history").get() as { maxId: number };
  const chatRes = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "openai-compatible/mock-1", messages: [{ role: "user", content: "ping" }] }),
  });
  await Bun.sleep(200);
  const served = db
    .query("SELECT connection_id FROM usage_history WHERE id > ? ORDER BY id ASC LIMIT 1")
    .get(beforeChat.maxId) as { connection_id: string | null } | null;
  check("dispatch follows the previewed quota-headroom order", chatRes.status === 200 && served?.connection_id === quotaB, { status: chatRes.status, served });

  putQuota(quotaA, 50);
  putQuota(quotaB, 50);
  const tied = await previewIds();
  check("quota headroom ties preserve configured priority", tied[0] === quotaA && tied[1] === quotaB, tied);

  putQuota(quotaA, 100, Date.now(), Date.now() - 1_000);
  putQuota(quotaB, 80);
  const resetExpired = await previewIds();
  check("reset-expired quota windows stay neutral", resetExpired[0] === quotaA && resetExpired[1] === quotaB, resetExpired);

  putQuota(quotaA, 80, Date.now() - 3 * 60 * 60_000);
  putQuota(quotaB, 80);
  const stale = await previewIds();
  check("stale quota snapshots stay neutral", stale[0] === quotaA && stale[1] === quotaB, stale);

  rw.run("DELETE FROM quota_state WHERE connection_id IN (?, ?, ?)", [quotaA, quotaB, quotaC]);
  const unknown = await previewIds();
  check("unknown quota preserves configured priority", unknown[0] === quotaA && unknown[1] === quotaB && unknown[2] === quotaC, unknown);

  for (const id of [quotaA, quotaB, quotaC]) await json(`/api/connections/${id}`, { method: "DELETE", cookie });
  for (const id of previouslyActive) {
    await json(`/api/connections/${id}`, { method: "PATCH", cookie, body: JSON.stringify({ isActive: true }) });
  }
  await json("/api/settings", {
    method: "PATCH",
    cookie,
    body: JSON.stringify({
      quotaHeadroom: settings.data?.quotaHeadroom ?? false,
      evenUsage: settings.data?.evenUsage ?? true,
      stickyLimit: settings.data?.stickyLimit ?? 3,
    }),
  });
  rw.close();
}

// ---------------------------------------------------------------- M4: CLI token import
{
  const scan = await json("/api/import/scan", { cookie });
  const item = (scan.data?.items ?? []).find((i: any) => i.id === "claude-code");
  check(
    "scan finds a Claude Code login on disk",
    scan.status === 200 && item?.status === "available" && String(item?.path).includes(".claude"),
    item
  );
  const scanRaw = JSON.stringify(scan.data);
  check(
    "scan never returns token values",
    !scanRaw.includes("fixture-claude-access") && !scanRaw.includes("fixture-claude-refresh"),
    "token text leaked into /api/import/scan"
  );

  const imported = await json("/api/import/claude-code", { method: "POST", cookie });
  const importedId = imported.data?.item?.id ?? "";
  check(
    "import stores an oauth claude connection",
    imported.status === 201 &&
      imported.data?.item?.provider === "claude" &&
      imported.data?.item?.authType === "oauth" &&
      imported.data?.alreadyImported === false,
    imported.data
  );

  const again = await json("/api/import/claude-code", { method: "POST", cookie });
  check(
    "second import is a no-op",
    again.status === 200 && again.data?.alreadyImported === true && again.data?.item?.id === importedId,
    again.data
  );

  const rescan = await json("/api/import/scan", { cookie });
  const rescanItem = (rescan.data?.items ?? []).find((i: any) => i.id === "claude-code");
  check("scan reports the login as imported", rescanItem?.status === "imported", rescanItem);

  const raw = db.query("SELECT data FROM provider_connections WHERE id = ?").get(importedId) as any;
  check(
    "imported tokens are encrypted at rest",
    !!raw && !raw.data.includes("fixture-claude-access") && !!JSON.parse(raw.data).accessEnc,
    raw?.data?.slice(0, 120)
  );

  const unknown = await json("/api/import/not-a-cli", { method: "POST", cookie });
  check("unknown CLI answers 404", unknown.status === 404, unknown.status);

  const removed = await json(`/api/connections/${importedId}`, { method: "DELETE", cookie });
  check("imported connection can be removed", removed.status === 200, removed.status);
}

// ---------------------------------------------------------------- M4: Free-Pi import
{
  const scan = await json("/api/import/scan", { cookie });
  const item = (scan.data?.items ?? []).find((i: any) => i.id === "free-pi");
  check(
    "scan finds a Free-Pi token on disk",
    scan.status === 200 && item?.status === "available" && String(item?.path).includes(".free-pi"),
    item
  );
  const scanRaw = JSON.stringify(scan.data);
  check(
    "free-pi scan never returns the token",
    !scanRaw.includes("fixture-frepi-token"),
    "token text leaked into /api/import/scan"
  );

  const imported = await json("/api/import/free-pi", { method: "POST", cookie });
  const importedId = imported.data?.item?.id ?? "";
  check(
    "import stores an apikey free-pi connection",
    imported.status === 201 &&
      imported.data?.item?.provider === "free-pi" &&
      imported.data?.item?.authType === "apikey" &&
      imported.data?.alreadyImported === false,
    imported.data
  );

  const again = await json("/api/import/free-pi", { method: "POST", cookie });
  check(
    "second free-pi import keeps the connection and reports no token change",
    again.status === 200 &&
      again.data?.alreadyImported === true &&
      again.data?.item?.id === importedId &&
      again.data?.refreshed === false,
    again.data
  );

  // The CLI rotates its token on sign-in; a later import must store the new one.
  const credentialFile = resolve("./tests/fixtures/cli-home/.free-pi/agent/credentials.json");
  const originalCredential = readFileSync(credentialFile, "utf8");
  try {
    writeFileSync(credentialFile, JSON.stringify({ token: "fixture-frepi-token-v2", issuer: "https://api.freepi.ai" }));
    const rotated = await json("/api/import/free-pi", { method: "POST", cookie });
    check(
      "re-import replaces a rotated free-pi token",
      rotated.status === 200 && rotated.data?.refreshed === true && rotated.data?.item?.id === importedId,
      rotated.data
    );
    const rotatedRefresh = await json("/api/usage/quota/refresh", {
      method: "POST",
      cookie,
      body: JSON.stringify({ id: importedId }),
    });
    const rotatedRows = await json("/api/usage/quota", { cookie });
    const rotatedRow = (rotatedRows.data?.items ?? []).find((r: any) => r.id === importedId);
    check(
      "quota reads use the rotated free-pi token",
      rotatedRefresh.data?.synced === 1 && rotatedRow?.providerQuota?.windows?.some((w: any) => w.id === "daily_credits"),
      rotatedRow?.providerQuota
    );
  } finally {
    writeFileSync(credentialFile, originalCredential);
  }

  const rescan = await json("/api/import/scan", { cookie });
  const rescanItem = (rescan.data?.items ?? []).find((i: any) => i.id === "free-pi");
  check("scan reports the free-pi token as imported", rescanItem?.status === "imported", rescanItem);

  const raw = db.query("SELECT data FROM provider_connections WHERE id = ?").get(importedId) as any;
  check(
    "free-pi token is encrypted at rest",
    !!raw && !raw.data.includes("fixture-frepi-token") && !!JSON.parse(raw.data).apiKeyEnc,
    raw?.data?.slice(0, 120)
  );

  const tested = await json(`/api/connections/${importedId}/test`, { method: "POST", cookie });
  check(
    "free-pi connection syncs models from the account catalog",
    tested.status === 200 && Array.isArray(tested.data?.models) && tested.data.models.includes("mock-frepi-1"),
    tested.data
  );
  const catalogStats = (await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any;
  check(
    "free-pi model sync reads the catalog on the account host",
    catalogStats?.freePiCatalogPath === "/client-version",
    catalogStats
  );

  const models = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${plaintextKey}` } });
  const modelIds = ((await models.json())?.data ?? []).map((m: any) => m.id);
  check(
    "models list exposes free-pi models",
    modelIds.includes("free-pi/mock-frepi-1") && modelIds.includes("mock-frepi-1"),
    modelIds.filter((id: string) => id.includes("frepi"))
  );

  const chat = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "free-pi/mock-frepi-1", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "free-pi chat is routed with the raw model id",
    chat.status === 200 &&
      chat.data?.choices?.[0]?.message?.content === "pong-frepi" &&
      chat.data?.model === "free-pi/mock-frepi-1",
    chat.data
  );
  const frepiStats = (await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any;
  check(
    "free-pi upstream received the unprefixed model on the account host",
    frepiStats?.freePiChatPath === "/v1/chat/completions" && frepiStats?.freePiChatModel === "mock-frepi-1",
    frepiStats
  );
  check(
    "free-pi non-stream chat is sent upstream as SSE",
    frepiStats?.lastChatBody?.stream === true,
    frepiStats?.lastChatBody
  );

  const frepiStream = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "free-pi/mock-frepi-1", messages: [{ role: "user", content: "ping" }], stream: true }),
  });
  const frepiStreamText = await frepiStream.text();
  check(
    "free-pi SSE streams through",
    frepiStream.status === 200 && frepiStreamText.includes("pong-frepi") && frepiStreamText.includes("[DONE]"),
    frepiStreamText.slice(0, 200)
  );

  const available = await json("/api/connections/available-models", { cookie });
  const frepiAvail = (available.data?.items ?? []).find((i: any) => i.provider === "free-pi");
  check("available models include free-pi models", !!frepiAvail && frepiAvail.models.includes("mock-frepi-1"), frepiAvail);

  const preview = await json("/api/routing/preview?model=free-pi%2Fmock-frepi-1", { cookie });
  check(
    "free-pi route preview shows an eligible candidate",
    preview.status === 200 &&
      (preview.data?.candidates ?? []).some((c: any) => c.provider === "free-pi" && c.reason === "eligible"),
    preview.data
  );

  const removed = await json(`/api/connections/${importedId}`, { method: "DELETE", cookie });
  check("free-pi connection can be removed", removed.status === 200, removed.status);
}

// ------------------------------------------------- Free-Pi pasted inference keys
{
  // Keys pasted through the provider preset are inference credentials: the
  // probe uses the OpenAI-style /models on the inference host, and chat runs
  // there without the CLI client headers.
  const preset = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ provider: "free-pi", apiKey: "test-key" }),
  });
  const presetId = preset.data?.item?.id ?? "";
  check(
    "free-pi preset stores the key at the inference endpoint",
    preset.status === 201 &&
      preset.data?.item?.provider === "free-pi" &&
      preset.data?.item?.baseUrl === `${MOCK_BASE}/v1`,
    preset.data?.item
  );
  const presetTest = await json(`/api/connections/${presetId}/test`, { method: "POST", cookie });
  check(
    "free-pi preset test validates the key against inference /models",
    presetTest.status === 200 && (presetTest.data?.models ?? []).includes("mock-1"),
    presetTest.data
  );
  const presetChat = await json("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${plaintextKey}` },
    body: JSON.stringify({ model: "free-pi/mock-1", messages: [{ role: "user", content: "ping" }] }),
  });
  check(
    "free-pi preset chat reaches the inference host without CLI headers",
    presetChat.status === 200 && presetChat.data?.choices?.[0]?.message?.content === "pong",
    presetChat.data
  );
  const presetStats = (await (await fetch(`${MOCK_BASE}/__stats`)).json()) as any;
  check(
    "free-pi preset non-stream chat is sent upstream as SSE",
    presetStats?.lastChatBody?.stream === true,
    presetStats?.lastChatBody
  );

  const dead = await json("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ provider: "free-pi", apiKey: "dead-key" }),
  });
  const deadId = dead.data?.item?.id ?? "";
  const deadTest = await json(`/api/connections/${deadId}/test`, { method: "POST", cookie });
  check("free-pi test rejects a dead inference key", deadTest.status === 502, deadTest.data);
  await json(`/api/connections/${deadId}`, { method: "DELETE", cookie });
  await json(`/api/connections/${presetId}`, { method: "DELETE", cookie });
}

// ---------------------------------------------------------------- M1: backup + import round trip
{
  const backup = await fetch(`${BASE}/api/settings/db/backup`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const bytes = new Uint8Array(await backup.arrayBuffer());
  check(
    "backup download",
    backup.status === 200 && Buffer.from(bytes.slice(0, 16)).toString("latin1") === "SQLite format 3\u0000",
    backup.status
  );

  const form = new FormData();
  form.set("file", new File([bytes], "e2e-backup.sqlite", { type: "application/vnd.sqlite3" }));
  form.set("confirm", "replace");
  form.set("password", PASSWORD);
  const imported = await fetch(`${BASE}/api/settings/db/import`, { method: "POST", headers: { cookie }, body: form });
  const importedJson = (await imported.json().catch(() => null)) as any;
  check(
    "backup import round trip",
    imported.status === 200 && importedJson?.ok === true && Array.isArray(importedJson?.importedTables),
    importedJson
  );

  const after = await json("/api/auth/status", { cookie });
  check("session survives import", after.data?.authenticated === true, after.data);
}

// ---------------------------------------------------------------- cli tools

const cliToolsList = await json("/api/cli-tools", { cookie });
check(
  "cli tools list carries status fields",
  cliToolsList.status === 200 &&
    Array.isArray(cliToolsList.data?.items) &&
    cliToolsList.data.items.length >= 7 &&
    cliToolsList.data.items.every(
      (t: any) => typeof t.short === "string" && typeof t.color === "string" && typeof t.connected === "boolean"
    ),
  cliToolsList.data?.items?.map((t: any) => t.id)
);

const claudeToolDetail = await json("/api/cli-tools/claude-code", { cookie });
check(
  "cli tool detail exposes endpoint and install",
  claudeToolDetail.status === 200 &&
    String(claudeToolDetail.data?.baseUrl).startsWith("http") &&
    typeof claudeToolDetail.data?.install === "string" &&
    typeof claudeToolDetail.data?.snippet === "string",
  claudeToolDetail.data
);

const unknownTool = await json("/api/cli-tools/nope", { cookie });
check("unknown cli tool 404s", unknownTool.status === 404, unknownTool.status);

const FAKE_HOME = process.env.FAKE_HOME || "";
check(
  "claude detail carries model slots",
  Array.isArray(claudeToolDetail.data?.modelSlots) &&
    claudeToolDetail.data.modelSlots.length === 3 &&
    claudeToolDetail.data.modelSlots.every(
      (s: any) => typeof s.alias === "string" && String(s.envKey).startsWith("ANTHROPIC_DEFAULT_") &&
        String(s.envKey).endsWith("_MODEL")
    ) &&
    typeof claudeToolDetail.data?.modelValues === "object",
  claudeToolDetail.data?.modelSlots
);

const badKeyApply = await json("/api/cli-tools/claude-code/apply", {
  method: "POST",
  cookie,
  body: JSON.stringify({ apiKey: "not-a-key" }),
});
check("apply rejects a non-gateway key", badKeyApply.status === 400, badKeyApply.data);

const applied = await json("/api/cli-tools/claude-code/apply", {
  method: "POST",
  cookie,
  body: JSON.stringify({
    apiKey: plaintextKey,
    models: { sonnet: "gemini/gemini-4-hydrogen-high", haiku: "", rogue: "x/y" },
  }),
});
check("apply writes the claude config", applied.status === 200 && applied.data?.ok === true, applied.data);

const claudeSettings = JSON.parse(readFileSync(join(FAKE_HOME, ".claude", "settings.json"), "utf8"));
check(
  "apply maps sonnet slot and keeps the gateway env",
  claudeSettings.env?.ANTHROPIC_DEFAULT_SONNET_MODEL === "gemini/gemini-4-hydrogen-high" &&
    claudeSettings.env?.ANTHROPIC_AUTH_TOKEN === plaintextKey &&
    String(claudeSettings.env?.ANTHROPIC_BASE_URL).startsWith("http") &&
    !("ANTHROPIC_DEFAULT_HAIKU_MODEL" in (claudeSettings.env ?? {})) &&
    !Object.keys(claudeSettings.env ?? {}).some((k) => k.includes("ROGUE")),
  claudeSettings
);

const detailAfterApply = await json("/api/cli-tools/claude-code", { cookie });
check(
  "detail reflects the written slots and connected status",
  detailAfterApply.data?.connected === true &&
    detailAfterApply.data?.configExists === true &&
    detailAfterApply.data?.modelValues?.sonnet === "gemini/gemini-4-hydrogen-high" &&
    !("haiku" in (detailAfterApply.data?.modelValues ?? {})),
  detailAfterApply.data?.modelValues
);

// cleanup e2e artifacts (combos first: a pinned connection cannot be deleted)
if (comboId) await json(`/api/combos/${comboId}`, { method: "DELETE", cookie });
if (offComboId) await json(`/api/combos/${offComboId}`, { method: "DELETE", cookie });
await json(`/api/connections/${conn.data.item.id}`, { method: "DELETE", cookie });
const leftoverConns = await json("/api/connections", { cookie });
for (const leftover of leftoverConns.data?.items ?? []) {
  if (["claude", "codex", "kiro", "antigravity", "free-pi"].includes(leftover.provider)) {
    await json(`/api/connections/${leftover.id}`, { method: "DELETE", cookie });
  }
}
await json(`/api/keys/${key.data.item.id}`, { method: "DELETE", cookie });
if (restrictedKeyId) await json(`/api/keys/${restrictedKeyId}`, { method: "DELETE", cookie });
if (anth.data?.item?.id) await json(`/api/connections/${anth.data.item.id}`, { method: "DELETE", cookie });
if (node.data?.item?.id) await json(`/api/nodes/${node.data.item.id}`, { method: "DELETE", cookie });
if (failNodeId) await json(`/api/nodes/${failNodeId}`, { method: "DELETE", cookie });
await json("/api/aliases/e2e-alias", { method: "DELETE", cookie });
await json("/api/aliases/e2e-alias-b", { method: "DELETE", cookie });

console.log(failures === 0 ? "\nE2E PASS" : `\nE2E FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
