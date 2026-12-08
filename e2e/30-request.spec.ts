import { test, expect, type APIRequestContext } from "@playwright/test";
import { BASE_URL, MOCK_BASE, PASSWORD, TEST_KEY } from "./helpers";

const CHAT_BODY = { model: "ui/mock-1", messages: [{ role: "user", content: "ping" }] };

async function loginRequest(request: APIRequestContext) {
  const res = await request.post("/api/auth/login", { data: { password: PASSWORD } });
  expect(res.status(), await res.text()).toBe(200);
}

async function setRequire(request: APIRequestContext, on: boolean) {
  const res = await request.patch("/api/settings", { data: { requireLogin: on } });
  expect(res.status()).toBe(200);
}

async function createConnection(request: APIRequestContext, baseUrl = MOCK_BASE, prefix = "ui") {
  const res = await request.post("/api/connections", {
    data: { name: `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, baseUrl, prefix, apiKey: TEST_KEY },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).item.id as string;
}

async function createKey(request: APIRequestContext) {
  const res = await request.post("/api/keys", { data: { name: `e2e-key-${Date.now()}` } });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  return { id: body.item.id as string, secret: body.key as string };
}

async function cleanup(request: APIRequestContext, ids: { conn?: string; key?: string }) {
  if (ids.key) await request.delete(`/api/keys/${ids.key}`);
  if (ids.conn) await request.delete(`/api/connections/${ids.conn}`);
}

function chatHeaders(secret: string) {
  return { authorization: `Bearer ${secret}`, "content-type": "application/json" };
}

test.describe("F04 routed request", () => {
  test("playground requires a dashboard session and routes selected models", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const conn = await createConnection(request);
    try {
      const unauthorized = await fetch(`${BASE_URL}/api/playground/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(CHAT_BODY),
      });
      expect(unauthorized.status).toBe(401);

      const tested = await request.post(`/api/connections/${conn}/test`);
      expect(tested.status()).toBe(200);
      expect((await tested.json()).models).toContain("mock-1");

      const result = await request.post("/api/playground/chat", { data: CHAT_BODY });
      expect(result.status()).toBe(200);
      expect((await result.json()).choices[0].message.content).toBe("pong");
    } finally {
      await cleanup(request, { conn });
    }
  });

  test("F04-H1 JSON completion is routed to the upstream", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const conn = await createConnection(request);
    const key = await createKey(request);
    try {
      const res = await request.post("/v1/chat/completions", {
        headers: chatHeaders(key.secret),
        data: CHAT_BODY,
      });
      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(body.choices[0].message.content).toBe("pong");
      expect(body.usage.prompt_tokens).toBe(7);
      expect(body.usage.completion_tokens).toBe(2);
    } finally {
      await cleanup(request, { conn, key: key.id });
    }
  });

  test("F04-H2 SSE completion passes through with [DONE]", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const conn = await createConnection(request);
    const key = await createKey(request);
    try {
      const res = await request.post("/v1/chat/completions", {
        headers: chatHeaders(key.secret),
        data: { ...CHAT_BODY, stream: true },
      });
      expect(res.status()).toBe(200);
      expect(res.headers()["content-type"]).toContain("text/event-stream");
      const text = await res.text();
      expect(text).toContain("pong");
      expect(text).toContain("data: [DONE]");
    } finally {
      await cleanup(request, { conn, key: key.id });
    }
  });

  test("F04-N1 missing key is rejected when require-key is on", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const res = await request.post("/v1/chat/completions", { data: CHAT_BODY });
    expect(res.status()).toBe(401);
    expect((await res.json()).error.code).toBe("missing_api_key");
  });

  test("F04-N2 a made-up key is rejected", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const res = await request.post("/v1/chat/completions", {
      headers: chatHeaders("sk-9r-this-is-not-a-real-key-000000"),
      data: CHAT_BODY,
    });
    expect(res.status()).toBe(401);
    expect((await res.json()).error.code).toBe("invalid_api_key");
  });

  test("F04-N3 a revoked key stops working", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const conn = await createConnection(request);
    const key = await createKey(request);
    try {
      const patch = await request.patch(`/api/keys/${key.id}`, { data: { isActive: false } });
      expect(patch.status()).toBe(200);
      const res = await request.post("/v1/chat/completions", {
        headers: chatHeaders(key.secret),
        data: CHAT_BODY,
      });
      expect(res.status()).toBe(401);
    } finally {
      await cleanup(request, { conn, key: key.id });
    }
  });

  test("F04-E1 require-key off lets keyless requests through", async ({ request }) => {
    await loginRequest(request);
    const conn = await createConnection(request);
    try {
      await setRequire(request, false);
      const res = await request.post("/v1/chat/completions", { data: CHAT_BODY });
      expect(res.status()).toBe(200);
    } finally {
      await setRequire(request, true);
      await cleanup(request, { conn });
    }
  });

  test("F04-E2 no provider connected answers 503", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const key = await createKey(request);
    try {
      const res = await request.post("/v1/chat/completions", {
        headers: chatHeaders(key.secret),
        data: CHAT_BODY,
      });
      expect(res.status()).toBe(503);
      expect((await res.json()).error.code).toBe("no_provider");
    } finally {
      await cleanup(request, { key: key.id });
    }
  });

  test("F04-E3 unreachable upstream answers 502", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const conn = await createConnection(request, "http://127.0.0.1:9/v1", "dead");
    const key = await createKey(request);
    try {
      const res = await request.post("/v1/chat/completions", {
        headers: chatHeaders(key.secret),
        data: { ...CHAT_BODY, model: "dead/mock-1" },
      });
      expect(res.status()).toBe(502);
      expect((await res.json()).error.code).toBe("upstream_unreachable");
    } finally {
      await cleanup(request, { conn, key: key.id });
    }
  });

  test("F04-E4 aborting the client mid-stream does not break the gateway", async ({ request }) => {
    await loginRequest(request);
    await setRequire(request, true);
    const conn = await createConnection(request);
    const key = await createKey(request);
    try {
      const ac = new AbortController();
      const res = await fetch(`${BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: chatHeaders(key.secret),
        body: JSON.stringify({ ...CHAT_BODY, stream: true }),
        signal: ac.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      ac.abort();
      await new Promise((r) => setTimeout(r, 250));
      const health = await request.get("/api/health");
      expect(health.status()).toBe(200);
    } finally {
      await cleanup(request, { conn, key: key.id });
    }
  });
});
